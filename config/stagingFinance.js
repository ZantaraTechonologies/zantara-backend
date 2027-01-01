'use strict';

const restriction = Object.freeze({
    success: false,
    code: 'STAGING_FINANCIAL_OPERATIONS_DISABLED',
    message: 'Financial operations are disabled in staging.'
});

// Also used by service entry points that run without the Express bootstrap.
function financialOperationsRestricted(env = process.env) {
    return String(env.NODE_ENV).trim().toLowerCase() === 'staging'
        && String(env.STAGING_FINANCIAL_OPERATIONS_ENABLED).trim().toLowerCase() !== 'true';
}

function assertFinancialOperationsAllowed() {
    if (financialOperationsRestricted()) {
        throw Object.assign(new Error(restriction.message), { code: restriction.code, statusCode: 403 });
    }
}

function requireFinancialOperations(req, res, next) {
    if (financialOperationsRestricted()) return res.status(403).json(restriction);
    return next();
}

module.exports = { financialOperationsRestricted, assertFinancialOperationsAllowed, requireFinancialOperations, restriction };
