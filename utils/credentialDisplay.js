'use strict';

const { Types } = require('mongoose');

function safeLiteral(value) {
    return typeof value === 'string' && !/[\x00-\x1f\x7f]|enc:v\d+:|\b(?:bearer|basic|token)\s+|\b(?:sk_(?:test|live)_|flwseck|eyJ[\w-]+\.)|(?:authorization|cookie|password|api[-_]?key|secret|token)\s*[:=]|[?&][\w-]+=/i.test(value);
}

function containsCredential(value, credentials) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return credentials.some(key => typeof key === 'string' && key && (text.includes(key) || text.includes(encodeURIComponent(key))));
}

function safeBaseUrl(value, credentials) {
    try {
        const parsed = new URL(value);
        if (!['https:', 'http:'].includes(parsed.protocol)) return '';
        const clean = `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '');
        return safeLiteral(decodeURIComponent(clean)) && !containsCredential(clean, credentials) ? clean : '';
    } catch { return ''; }
}

// Reconciliation and audit views retain financial identifiers and amounts,
// but never expose transport objects, stored credentials or fulfillment PINs.
function operationalView(input, depth = 0) {
    if (typeof input === 'string') return safeLiteral(input) ? input : '[redacted]';
    if (!input || typeof input !== 'object' || input instanceof Date || input instanceof Types.ObjectId) return input;
    if (depth > 8 || Buffer.isBuffer(input)) return null;
    if (Array.isArray(input)) return input.map(item => operationalView(item, depth + 1));
    const doc = typeof input.toObject === 'function' ? input.toObject() : input;
    const output = {};
    for (const [name, value] of Object.entries(doc)) {
        const field = name.replace(/[-_]/g, '').toLowerCase();
        if (/credential|secret|token|password|apikey|publickey|auth|cookie|header|signature|configsnapshot|recoverypayload|fulfillment|privatekey/.test(field)
            || /^(?:raw|request|config|stack|error|cause|pin|otp|prototype|constructor|proto)$/.test(field)) continue;
        if (field === 'response' || field === 'providerevidence') {
            output[name] = {};
            for (const key of ['code', 'status', 'success', 'reference', 'transactionId', 'outcome']) {
                if (['string', 'boolean', 'number'].includes(typeof value?.[key])) output[name][key] = operationalView(value[key]);
            }
        } else output[name] = operationalView(value, depth + 1);
    }
    return output;
}

module.exports = { safeLiteral, containsCredential, safeBaseUrl, operationalView };
