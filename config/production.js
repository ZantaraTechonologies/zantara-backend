'use strict';

const { isDeepStrictEqual } = require('node:util');

// Validate the operator's independent Atlas pin before any DNS or database I/O.
function assertProductionConfiguration(runtime, database, env = process.env) {
    if (runtime.nodeEnv !== 'production') return;
    const pin = String(env.PRODUCTION_ATLAS_HOST || '').trim().toLowerCase();
    const nonLive = /(?:^|[._-])(?:test(?:ing)?|staging|stage|sandbox|dev(?:elopment)?|qa|demo)\d*(?:$|[._-])/i;
    let uri;
    try { uri = new URL(env.MONGO_URI); } catch { throw new Error('Invalid production Atlas URI'); }
    if (!/^[a-z\d-]+(?:\.[a-z\d-]+)+\.mongodb\.net$/.test(pin) || uri.protocol !== 'mongodb+srv:' ||
        uri.hostname.toLowerCase() !== pin || uri.port || uri.hash || nonLive.test(pin) || nonLive.test(database)) {
        throw new Error('Production requires the approved PRODUCTION_ATLAS_HOST and a dedicated live database');
    }
    for (const [option, value] of uri.searchParams) {
        if (/^(?:tls|ssl)$/i.test(option) && value !== 'true' ||
            /^(?:tlsInsecure|tlsAllowInvalidCertificates|tlsAllowInvalidHostnames|proxyHost)$/i.test(option) ||
            (/^w$/i.test(option) && value !== 'majority')) throw new Error('Unsafe production Atlas connection options');
    }
    const secrets = ['JWT_SECRET', 'RESET_OTP_SECRET', 'EMAIL_OTP_SECRET', 'PHONE_OTP_SECRET'];
    for (const name of secrets) {
        const value = env[name]?.trim();
        if (!value || value.length < 32 || /^<.*>$/.test(value)) throw new Error(`${name} must contain a production secret of at least 32 characters`);
    }
    if (new Set([...secrets.map(name => env[name].trim()), env.PROVIDER_CREDENTIAL_ENCRYPTION_KEY]).size !== secrets.length + 1) {
        throw new Error('Production signing, OTP and encryption secrets must be independent');
    }
    if (!env.MAIL_USER?.trim() || !env.MAIL_PASS?.trim()) throw new Error('Production account recovery requires MAIL_USER and MAIL_PASS');
    if (!runtime.corsOrigins.includes(runtime.clientBaseUrl) || runtime.corsOrigins.some(origin => origin.includes('*'))) {
        throw new Error('CORS_ORIGIN must include the exact CLIENT_BASE_URL and no wildcard');
    }
}

// Runtime must not silently serve payments on an unindexed, newly restored DB.
// Inspect only; a separate approved provisioning step owns index creation.
async function assertFinancialIndexes() {
    const models = ['User', 'Wallet', 'WalletLedger', 'Transaction', 'TransactionStatus', 'WebhookEvent',
        'PaymentGateway', 'Withdrawal', 'ShareExitRequest', 'InvestmentWithdrawal', 'Kyc', 'SmsDelivery', 'Notification'];
    for (const name of models) {
        const model = require(`../models/${name}`);
        const actual = await model.collection.indexes();
        for (const [key, options] of model.schema.indexes()) {
            if (!options.unique) continue;
            const match = actual.some(candidate => candidate.unique === true && !candidate.collation &&
                isDeepStrictEqual(Object.entries(candidate.key), Object.entries(key)) &&
                Boolean(candidate.sparse) === Boolean(options.sparse) &&
                isDeepStrictEqual(candidate.partialFilterExpression, options.partialFilterExpression));
            if (!match) throw new Error(`Required unique index missing: ${name} (${Object.keys(key).join(', ')})`);
        }
    }
    await require('../services/transactionIdempotencyIndex.service').assertInstalled();
}

module.exports = { assertProductionConfiguration, assertFinancialIndexes };
