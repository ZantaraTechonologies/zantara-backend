'use strict';

const { getAdapterSpec } = require('../adapters/payment/paymentAdapterRegistry');
const { decryptSecretStrict } = require('./crypto');
const { safeBaseUrl, safeLiteral, containsCredential } = require('./credentialDisplay');

function safeDate(value) {
    if (!value || !(value instanceof Date || typeof value === 'string')) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function safeGatewayMetadata(doc, credentials) {
    const metadata = doc.metadata instanceof Map ? Object.fromEntries(doc.metadata) : doc.metadata || {};
    const clean = {};
    if (typeof metadata.administrativeSandboxOnly === 'boolean') clean.administrativeSandboxOnly = metadata.administrativeSandboxOnly;
    if (doc.adapterType !== 'monnify') return clean;
    if (typeof metadata.contractCode === 'string' && /^\d{1,32}$/.test(metadata.contractCode)
        && !containsCredential(metadata.contractCode, credentials)) clean.contractCode = metadata.contractCode;
    for (const key of ['checkoutValidation', 'customerFundingEligibility']) {
        const evidence = metadata[key];
        if (!evidence || typeof evidence !== 'object') continue;
        const fields = {};
        for (const name of ['initializedAt', 'verifiedAt', 'expiresAt']) {
            const date = safeDate(evidence[name]);
            if (date) fields[name] = date;
        }
        for (const name of ['configurationVersion', 'amountKobo']) {
            if (Number.isSafeInteger(evidence[name])) fields[name] = evidence[name];
        }
        for (const [name, values] of Object.entries({
            status: ['initializing', 'initialized', 'ambiguous', 'verified', 'eligible', 'failed', 'expired'],
            provider: ['monnify'], environment: ['test', 'live'], currency: ['NGN']
        })) {
            if (values.includes(evidence[name])) fields[name] = evidence[name];
        }
        for (const name of ['reference', 'gatewayId', 'providerTransactionId']) {
            const value = evidence[name];
            if (safeLiteral(value) && /^[\w.|:-]{1,160}$/.test(value) && !containsCredential(value, credentials)) fields[name] = value;
        }
        clean[key] = fields;
    }
    return clean;
}

const virtualAccountCapability = (adapterType, gatewayCode) => {
    const normalizedAdapter = String(adapterType || '').toLowerCase();
    const normalizedCode = String(gatewayCode || '').toLowerCase();
    const capability = getAdapterSpec(normalizedAdapter)?.virtualAccounts;
    const canonicalWebhookRoute = normalizedCode === normalizedAdapter;
    return {
        supported: !!capability?.supported && canonicalWebhookRoute,
        type: capability?.type || null,
        providerSlugs: [...(capability?.providerSlugs || [])]
    };
};

/**
 * Payment Gateway Serializer
 *
 * Sanitizes PaymentGateway documents before any API or UI exposure.
 * SECURITY POLICY:
 *   - secretKey and webhookSecret MUST NEVER appear in any API response,
 *     log message, or error output — not even as masked prefix/suffix fragments.
 *   - publicKey may be returned only where genuinely required by a payment form.
 *   - Credential presence is communicated via boolean indicators only:
 *       secretKeyConfigured: true | false
 *       webhookSecretConfigured: true | false
 */

/**
 * Sanitizes a PaymentGateway document for Admin API responses.
 * Exposes configuration metadata, health, and boolean credential indicators.
 * NEVER exposes raw, decrypted, or masked values of secretKey / webhookSecret.
 *
 * @param {object} gateway - Mongoose document or plain object
 * @returns {object} Safe admin representation
 */
function sanitizePaymentGateway(gateway) {
    if (!gateway) return null;
    const doc = gateway.toObject ? gateway.toObject() : { ...gateway };
    const secret = decryptSecretStrict(doc.secretKey);
    const webhook = decryptSecretStrict(doc.webhookSecret);
    const credentials = [secret, webhook, doc.secretKey, doc.webhookSecret, doc.adapterType === 'monnify' && doc.publicKey];
    const checkedAt = safeDate(doc.lastHealthCheck?.checkedAt);
    const publicKey = safeLiteral(doc.publicKey) && !containsCredential(doc.publicKey, credentials)
        && /^(?:pk_(?:test|live)_|FLWPUBK[_-])[\w-]+$/.test(doc.publicKey) ? doc.publicKey : '';

    return {
        _id: doc._id,
        name: doc.name,
        code: doc.code,
        adapterType: doc.adapterType,
        status: doc.status,
        environment: doc.environment,
        isDefault: !!doc.isDefault,
        priority: doc.priority || 1,
        // Monnify stores a merchant API credential in the publicKey slot.
        publicKey: doc.adapterType === 'monnify' ? '' : publicKey,
        publicKeyConfigured: Boolean(doc.publicKey),
        baseUrl: safeBaseUrl(doc.baseUrl, credentials),
        supportedChannels: doc.supportedChannels || [],
        virtualAccounts: virtualAccountCapability(doc.adapterType || doc.code, doc.code),
        metadata: safeGatewayMetadata(doc, credentials),
        lastHealthCheck: {
            status: checkedAt && ['online', 'offline'].includes(doc.lastHealthCheck.status) ? doc.lastHealthCheck.status : 'unknown',
            checkedAt, freshness: checkedAt ? 'stale' : 'unverified'
        },
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        // Boolean credential indicators — no prefix, suffix, or fragment of the actual secret
        secretKeyConfigured: !!(doc.secretKey && doc.secretKey.length > 0),
        secretKeyValid: Boolean(secret?.trim()),
        webhookSecretValid: Boolean(webhook?.trim()),
        webhookSecretConfigured: !!(doc.webhookSecret && doc.webhookSecret.length > 0)
    };
}

/**
 * Sanitizes a PaymentGateway for public client consumption (Web / Mobile).
 * Only returns the minimum fields needed to render a payment option selector.
 * Strips ALL credential indicators, health details, and internal metadata.
 *
 * @param {object} gateway - Mongoose document or plain object
 * @returns {object} Safe client representation
 */
function sanitizePaymentGatewayForClient(gateway) {
    if (!gateway) return null;
    const doc = gateway.toObject ? gateway.toObject() : { ...gateway };

    return {
        code: doc.code,
        name: doc.name,
        supportedChannels: doc.supportedChannels || [],
        virtualAccounts: virtualAccountCapability(doc.adapterType || doc.code, doc.code),
        isDefault: !!doc.isDefault,
        environment: doc.environment
    };
}

module.exports = {
    sanitizePaymentGateway,
    sanitizePaymentGatewayForClient
};
