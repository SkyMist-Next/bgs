'use strict';

const { QueryTypes } = require('sequelize');
const { canonicalIP } = require('./admin-state');
const { failureDetail } = require('./failure-detail');

const DEFAULT_DAYS = 90;
const MAX_DAYS = 36500;
const DAY_MS = 86400000;
// Two of the pool's five default connections at most, so logins always keep the rest.
const MAX_IN_FLIGHT = 2;
const INSERT_TIMEOUT_MS = 2000;
const PRUNE_BATCH = 5000;
const PRUNE_PAUSE_MS = 250;
const PRUNE_INTERVAL_MS = 3600000;
const PRUNE_MIN_DELAY_MS = 60000;
const LOG_INTERVAL_MS = 60000;
const PRUNE_LOG_INTERVAL_MS = 86400000;
// Server-side deadlines, in seconds (MariaDB max_statement_time). They abort lock
// and metadata-lock waits, so a statement frees its pooled connection in time.
// The insert matches the client-side timer. The id lookup is an index range read
// of at most 5000 ids, normally milliseconds. A 5000-row delete also maintains
// three secondary indexes and, on Galera, certifies one writeset, so it gets
// more headroom; a run that hits either deadline ends and the next hour retries.
const INSERT_DEADLINE_S = 2;
const SELECT_DEADLINE_S = 5;
const DELETE_DEADLINE_S = 15;
const EVENTS = new Set(['client', 'web', 'join']);
const ID = /^[0-9]{1,19}$/;
const REALM_UID = /^[0-9A-Za-z-]{1,36}$/;

// SET STATEMENT applies the deadline to this statement only; nothing stays set on
// the pooled connection for the next user.
const INSERT = `SET STATEMENT max_statement_time=${INSERT_DEADLINE_S} FOR
    INSERT INTO account_logins
    (event, account_id, game_account_id, realm_uid, address, build, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`;
// ADR 0003: select ids with a plain read, then delete by primary key. A ranged
// DELETE would lock the created_at index before PRIMARY.
const SELECT_EXPIRED = `SET STATEMENT max_statement_time=${SELECT_DEADLINE_S} FOR
    SELECT id FROM account_logins
    WHERE created_at < ? ORDER BY created_at LIMIT ?`;
const DELETE_IDS = `SET STATEMENT max_statement_time=${DELETE_DEADLINE_S} FOR
    DELETE FROM account_logins WHERE id IN (?)`;

// A setting in whole days: unset or empty means the default; 0 turns the feature
// off. Anything else that is not a whole number of days up to MAX_DAYS is invalid
// and also turns it off (the caller logs it once at startup).
function daySetting(value, defaultDays) {
    if (value === undefined || value === null || value === '') {
        return { days: defaultDays, valid: true };
    }
    const text = String(value);
    if (!/^[0-9]{1,5}$/.test(text) || Number(text) > MAX_DAYS) {
        return { days: 0, valid: false };
    }
    return { days: Number(text), valid: true };
}

// LOGIN_HISTORY_DAYS: unset or empty means 90; 0 turns writing and pruning off.
// An invalid value also turns both off, so a typo never keeps addresses longer
// than the operator meant.
function retentionDays(value) {
    return daySetting(value, DEFAULT_DAYS);
}

// DATETIME(3) text in UTC; a Date replacement would lose the milliseconds.
function sqlTime(milliseconds) {
    return new Date(milliseconds).toISOString().replace('T', ' ').replace('Z', '');
}

function id(value) {
    const text = String(value);
    if (!ID.test(text)) {
        throw new Error('Invalid identifier');
    }
    return BigInt(text);
}

// A login must never wait behind history for a pooled connection.
function poolBusy(sequelize) {
    const pool = sequelize?.connectionManager?.pool;
    const counters = ['size', 'available', 'waiting', 'maxSize'];
    if (!pool || !counters.every((key) => Number.isInteger(pool[key]))) {
        return false;
    }
    return pool.waiting > 0 || (pool.available === 0 && pool.size >= pool.maxSize);
}

function hasCause(error, code, errno) {
    return [error, error?.original, error?.parent].some(
        (cause) => cause?.code === code || cause?.errno === errno,
    );
}
const deadlock = (error) => hasCause(error, 'ER_LOCK_DEADLOCK', 1213);
const deadlineExceeded = (error) => hasCause(error, 'ER_STATEMENT_TIMEOUT', 1969);

class LoginHistory {
    constructor({
        sequelize,
        logger,
        days = DEFAULT_DAYS,
        now = Date.now,
        random = Math.random,
        maxInFlight = MAX_IN_FLIGHT,
        insertTimeout = INSERT_TIMEOUT_MS,
        batch = PRUNE_BATCH,
        pause = PRUNE_PAUSE_MS,
        interval = PRUNE_INTERVAL_MS,
        minDelay = PRUNE_MIN_DELAY_MS,
    } = {}) {
        Object.assign(this, {
            sequelize,
            logger,
            days,
            now,
            random,
            maxInFlight,
            insertTimeout,
            batch,
            pause,
            interval,
            minDelay,
        });
        this.inFlight = new Set();
        this.counts = {
            recorded: 0,
            dropped: 0,
            invalid: 0,
            failed: 0,
            timedOut: 0,
            pruneDeadlines: 0,
        };
        this.lastLog = -Infinity;
        this.lastPruneLog = -Infinity;
        this.stopped = false;
        this.closed = false;
        this.pruning = null;
        this.timer = null;
        this.wake = null;
    }

    get enabled() {
        return this.days > 0;
    }

    // Fire and forget: never throws, never returns a promise, never waits.
    record(entry) {
        try {
            if (!this.enabled || this.closed) {
                return;
            }
            let row;
            try {
                row = this.row(entry);
            } catch {
                return this.note('invalid');
            }
            if (this.inFlight.size >= this.maxInFlight || poolBusy(this.sequelize)) {
                return this.note('dropped');
            }
            let settled = false;
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    this.note('timedOut');
                }
            }, this.insertTimeout);
            timer.unref?.();
            // The slot stays taken until the driver settles: a hung database holds
            // at most maxInFlight connections for history, never the whole pool.
            const task = Promise.resolve()
                .then(() =>
                    this.sequelize.query(INSERT, {
                        replacements: row,
                        type: QueryTypes.INSERT,
                        transaction: null,
                    }),
                )
                .then(
                    () => {
                        this.counts.recorded++;
                    },
                    (error) => {
                        if (!settled) {
                            settled = true;
                            this.note('failed', error);
                        }
                    },
                )
                .finally(() => {
                    settled = true;
                    clearTimeout(timer);
                    this.inFlight.delete(task);
                });
            this.inFlight.add(task);
        } catch {
            // Recording is best effort and must never affect a login.
        }
    }

    row({ event, accountId, gameAccountId, realmUid, address, build }) {
        if (!EVENTS.has(event)) {
            throw new Error('Invalid event');
        }
        const join = event === 'join';
        if (join && !REALM_UID.test(String(realmUid))) {
            throw new Error('Invalid realm');
        }
        const number = Number(build);
        return [
            event,
            id(accountId),
            join ? id(gameAccountId) : null,
            join ? String(realmUid) : null,
            canonicalIP(address),
            Number.isInteger(number) && number > 0 && number <= 0xffffffff
                ? number
                : null,
            sqlTime(this.now()),
        ];
    }

    // One summary line a minute at most: counters only, no account or address.
    note(reason, error) {
        this.counts[reason]++;
        const time = this.now();
        if (time - this.lastLog < LOG_INTERVAL_MS) {
            return;
        }
        this.lastLog = time;
        this.logger?.info?.('Login history row not recorded', {
            reason,
            ...failureDetail(error),
            ...this.counts,
        });
    }

    // Deletes rows older than the limit, a batch at a time, until a short batch.
    // Several instances may run it at once: each deletes by primary key, a row
    // another instance removed first is simply not counted, and a deadlock with
    // another instance ends this run quietly. A statement aborted at its
    // deadline also ends the run, logged at most once a day.
    prune() {
        if (!this.enabled || this.stopped) {
            return Promise.resolve(0);
        }
        this.pruning ??= this.pruneBatches().finally(() => {
            this.pruning = null;
        });
        return this.pruning;
    }

    async pruneBatches() {
        const progress = { deleted: 0 };
        try {
            await this.pruneLoop(progress);
        } catch (error) {
            // Another instance deleting the same ids won (InnoDB victim, or a
            // Galera certification failure); it carries on, so this run ends.
            if (deadlock(error)) {
                return progress.deleted;
            }
            if (!deadlineExceeded(error)) {
                throw error;
            }
            this.counts.pruneDeadlines++;
            const time = this.now();
            if (time - this.lastPruneLog >= PRUNE_LOG_INTERVAL_MS) {
                this.lastPruneLog = time;
                this.logger?.info?.('Login history pruning stopped at a statement deadline', {
                    ...failureDetail(error),
                    deleted: progress.deleted,
                    pruneDeadlines: this.counts.pruneDeadlines,
                });
            }
        }
        return progress.deleted;
    }

    async pruneLoop(progress) {
        while (!this.stopped && !poolBusy(this.sequelize)) {
            const rows = await this.sequelize.query(SELECT_EXPIRED, {
                replacements: [sqlTime(this.now() - this.days * DAY_MS), this.batch],
                type: QueryTypes.SELECT,
                transaction: null,
            });
            if (!rows.length) {
                break;
            }
            progress.deleted += Number(
                await this.sequelize.query(DELETE_IDS, {
                    replacements: [rows.map((row) => id(row.id))],
                    type: QueryTypes.BULKDELETE,
                    transaction: null,
                }),
            ) || 0;
            if (rows.length < this.batch || this.stopped) {
                break;
            }
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, this.pause);
                timer.unref?.();
                this.wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            this.wake = null;
        }
    }

    // Hourly; the first run waits one to sixty-one minutes so pods spread out.
    startPruning() {
        if (!this.enabled || this.stopped || this.timer) {
            return;
        }
        const schedule = (delay) => {
            this.timer = setTimeout(run, delay);
            this.timer.unref?.();
        };
        const run = () => {
            this.prune()
                .then(
                    (deleted) =>
                        deleted &&
                        this.logger?.info?.('Login history pruned', { deleted }),
                    (error) =>
                        this.logger?.error?.(
                            'Login history pruning failed',
                            failureDetail(error),
                        ),
                )
                .finally(() => {
                    if (!this.stopped) {
                        schedule(this.interval);
                    }
                });
        };
        schedule(this.minDelay + Math.floor(this.random() * this.interval));
    }

    stopPruning() {
        this.stopped = true;
        clearTimeout(this.timer);
        this.timer = null;
        this.wake?.();
    }

    // Shutdown: no new rows; wait a bounded time for inserts and the current prune.
    async close() {
        this.stopPruning();
        this.closed = true;
        const pending = [...this.inFlight, this.pruning].filter(Boolean);
        if (!pending.length) {
            return;
        }
        let timer;
        await Promise.race([
            Promise.allSettled(pending),
            new Promise((resolve) => {
                timer = setTimeout(resolve, this.insertTimeout);
                timer.unref?.();
            }),
        ]);
        clearTimeout(timer);
    }
}

// Call sites use this: whatever the history does, the login result is unchanged.
function recordLogin(history, entry) {
    try {
        const result = history?.record(entry);
        if (typeof result?.then === 'function') {
            result.then(undefined, () => {});
        }
    } catch {
        // Never affects authentication.
    }
}

module.exports = {
    LoginHistory,
    recordLogin,
    retentionDays,
    daySetting,
    sqlTime,
    poolBusy,
    deadlock,
    deadlineExceeded,
    DEFAULT_DAYS,
    MAX_IN_FLIGHT,
    INSERT_TIMEOUT_MS,
    PRUNE_BATCH,
    INSERT_DEADLINE_S,
    SELECT_DEADLINE_S,
    DELETE_DEADLINE_S,
};
