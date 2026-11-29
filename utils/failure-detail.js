'use strict';

// Dependency errors can contain connection URLs and credentials, so logs carry only the
// error class and a protocol/system code (an AMQP 403, ECONNREFUSED, ER_LOCK_WAIT_TIMEOUT),
// never the message. Sequelize wraps the driver error in `original`.
const NAME = /^[A-Za-z][\w.]{0,63}$/;
const SYMBOL = /^[A-Z][A-Z0-9_]{0,63}$/;

function safeCode(code) {
    return (Number.isInteger(code) && code >= 0 && code < 100000) ||
        (typeof code === 'string' && SYMBOL.test(code))
        ? code
        : undefined;
}

function failureDetail(error) {
    const detail = {};
    if (!(error instanceof Error)) {
        return detail;
    }
    if (typeof error.name === 'string' && NAME.test(error.name)) {
        detail.errorName = error.name;
    }
    const code = safeCode(error.code) ?? safeCode(error.original?.code);
    if (code !== undefined) {
        detail.code = code;
    }
    const errno = safeCode(error.original?.errno);
    if (errno !== undefined && errno !== code) {
        detail.errno = errno;
    }
    return detail;
}

module.exports = { failureDetail };
