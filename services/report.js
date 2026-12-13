'use strict';

const Service = require('./service');
const wire = require('../social/wire');
const friends = require('../social/friends-wire');
const { registerSocialHandlers, socialStatus } = require('../social/errors');
const { control } = require('../realm/support');
const { failureDetail } = require('../utils/failure-detail');

const TYPES = Object.freeze({
    spamReport: 'spam',
    harassmentReport: 'harassment',
    realLifeThreatReport: 'real_life_threat',
    inappropriateBattleTagReport: 'inappropriate_battle_tag',
    hackingReport: 'hacking',
    bottingReport: 'botting',
});
// SpamReport.SpamSource, as the case's details name it.
const SPAM_SOURCES = Object.freeze({
    1: 'other',
    2: 'friend_invite',
    3: 'whisper',
    4: 'chat',
});

// A failed report is answered as before (a social failure by its status, anything else 0x1, and
// logged), but a SQL error is logged by its class and code only: Sequelize keeps the failed
// statement's bound parameters on the error, and they can hold the note or the quoted text.
function withoutText(error) {
    if (socialStatus(error, 'report') !== undefined) {
        return error;
    }
    return Object.assign(new Error('Report not stored'), failureDetail(error));
}

class ReportService extends Service {
    constructor({ logger, models, runtime }) {
        super('ReportService', 'proto/bgs/low/pb/client/report_service.proto', {
            logger,
        });
        this.models = models;
        this.runtime = runtime;
        this.graph = runtime.graph;
        registerSocialHandlers(this, ['SendReport', 'SubmitReport'], 'report');
    }

    async SendReport(context) {
        const session = await this.runtime.session(context);
        const report = context.request.report;
        if (!report) {
            throw 0xbc5;
        }
        if (
            report.reportingAccount &&
      wire.accountId(report.reportingAccount) !== session.accountId
        ) {
            throw 0xa;
        }
        if (report.reportingGameAccount) {
            await friends.gameEntity(
                this.models,
                report.reportingGameAccount,
                session,
            );
        }
        if (
            Buffer.byteLength(report.reportType || '') > 64 ||
      (report.attribute || []).length > 16
        ) {
            throw 0xafc9;
        }
        // This older method has only generic attributes. Their target field names/encodings must be
        // recovered before use; do not invent a report schema or trust a client-supplied reporter.
        throw 0xbc7;
    }

    async SubmitReport(context) {
        const session = await this.runtime.session(context);
        if (context.request.agentId) {
            await friends.gameHandle(this.models, context.request.agentId, session);
        }
        const report = context.request.reportType;
        if (!report) {
            throw 0xafca;
        }
        const selected = [...Object.keys(TYPES), 'customReport'].filter((key) =>
            Object.hasOwn(report, key),
        );
        if (selected.length !== 1 || selected[0] === 'customReport') {
            throw 0xafca;
        }
        const key = selected[0];
        const value = report[key];
        if (!value?.target) {
            throw 0xafcb;
        }
        const target = await friends.gameHandle(this.models, value.target);
        const details = {
            note: report.note || '',
            gameAccountId: friends.storedId(target.id),
        };
        for (const name of ['text', 'battleTag']) {
            if (Object.hasOwn(value, name)) {
                details[name] = value[name];
            }
        }
        if (key === 'spamReport') {
            if (
                Object.hasOwn(value, 'source') &&
        ![1, 2, 3, 4].includes(value.source)
            ) {
                throw 0xafcb;
            }
            details.source = value.source || 1;
        }
        // The note and the quoted text become a support case's content (bgs#31): like a realm's
        // submission text, they hold no control character other than tab and line breaks.
        for (const text of [details.note, details.text, details.battleTag].filter(
            (value) => value !== undefined,
        )) {
            if (
                typeof text !== 'string' ||
        !text.isWellFormed() ||
        control(text)
            ) {
                throw 0xafcb;
            }
            if (Buffer.byteLength(text) > 4096) {
                throw 0xafc9;
            }
        }
        const serialized = JSON.stringify(details);
        if (Buffer.byteLength(serialized) > 4096) {
            throw 0xafc9;
        }
        let result;
        try {
            result = await this.graph.report({
                actorId: session.accountId,
                targetId: friends.storedId(target.accountId),
                operationId: session.operationId(),
                reason: TYPES[key],
                details: serialized,
                gameAccountId: details.gameAccountId,
                note: details.note,
                quoted: details.text ?? null,
                spamSource:
                    key === 'spamReport' ? SPAM_SOURCES[details.source] : null,
            });
        } catch (error) {
            throw withoutText(error);
        }
        friends.reconcile(this.runtime, result, context);
        return 0;
    }
}

module.exports = ReportService;
