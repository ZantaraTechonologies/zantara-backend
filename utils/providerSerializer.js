const { decryptSecretStrict } = require('./crypto');
const { deployed, destination } = require('./outbound');
const { safeBaseUrl, safeLiteral, containsCredential } = require('./credentialDisplay');

/**
 * List of metadata key patterns that must never contain raw secrets.
 */
const FORBIDDEN_METADATA_KEY_PATTERNS = [
    /password/i,
    /secret/i,
    /secretkey/i,
    /apikey/i,
    /token/i,
    /bearertoken/i,
    /accesstoken/i
];

const REQUEST_BODY_KEYS = new Set(['balanceBody', 'variationsBody', 'queryBody', 'verifyBody']);

/**
 * Explicit allowlist of supported metadata keys for Universal Provider configuration.
 */
const ALLOWED_METADATA_KEYS = new Set([
    ...REQUEST_BODY_KEYS,
    // Generic endpoints
    'purchaseUrl',
    'queryUrl',
    'balanceUrl',
    'variationsUrl',
    'verifyUrl',

    // Category-specific purchase endpoint overrides
    'airtimePurchaseUrl',
    'dataPurchaseUrl',
    'electricityPurchaseUrl',
    'cablePurchaseUrl',
    'examPurchaseUrl',
    'broadbandPurchaseUrl',
    'broadbandVerifyUrl',

    // HTTP methods
    'method',
    'airtimeMethod',
    'dataMethod',
    'electricityMethod',
    'cableMethod',
    'examMethod',
    'queryMethod',
    'balanceMethod',
    'variationsMethod',
    'verifyMethod',
    'broadbandMethod',
    'broadbandVerifyMethod',

    // Authentication configuration
    'authHeaderName',
    'authHeaderValue',

    // Request field mappings
    'fieldMap',
    'airtimeFieldMap',
    'dataFieldMap',
    'electricityFieldMap',
    'cableFieldMap',
    'examFieldMap',
    'broadbandFieldMap',
    'broadbandVerifyFieldMap',
    'queryFieldMap',

    // Response normalization
    'successPath',
    'successValue',
    'statusPath',
    'pendingPath',
    'pendingValue',
    'failurePath',
    'failureValue',
    'transactionIdPath',
    'messagePath',
    'balancePath',
    'variationsPath',
    'variationFieldMap',

    // Broadband purchase response normalization
    'broadbandSuccessPath',
    'broadbandSuccessValue',
    'broadbandStatusPath',
    'broadbandPendingPath',
    'broadbandPendingValue',
    'broadbandFailurePath',
    'broadbandFailureValue',
    'broadbandTransactionIdPath',
    'broadbandMessagePath',

    // Broadband verification response normalization
    'broadbandVerifySuccessPath',
    'broadbandVerifySuccessValue',
    'broadbandVerifyPendingPath',
    'broadbandVerifyPendingValue',
    'broadbandVerifyFailurePath',
    'broadbandVerifyFailureValue',
    'broadbandVerifyMessagePath',
    'broadbandVerifyCustomerNamePath',
    'broadbandVerifyCustomerIdPath',
    'broadbandVerifyReferencePath',

    // Requery response normalization
    'querySuccessPath',
    'querySuccessValue',
    'queryStatusPath',
    'queryPendingPath',
    'queryPendingValue',
    'queryFailurePath',
    'queryFailureValue',
    'queryTransactionIdPath',
    'queryMessagePath'
]);

const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const APPROVED_AUTH_PLACEHOLDERS = new Set(['{{apiKey}}', '{{secretKey}}', '{{publicKey}}']);
const SAFE_AUTH_TEMPLATE_REGEX = /^(?:(?:Bearer|Basic) )?\{\{(?:apiKey|secretKey|publicKey)\}\}$/;
const SAFE_DOT_PATH_REGEX = /^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)*$/;

const isSafeAuthTemplate = value => typeof value === 'string'
    && (value === 'Token {{apiKey}}' || SAFE_AUTH_TEMPLATE_REGEX.test(value));
const isSafeAuthHeader = name => typeof name === 'string'
    && /^(?:authorization|(?:x-)?[a-z0-9-]{0,40}(?:api[-_]?key|auth|token|access-key))$/i.test(name)
    && !/^(?:proxy-|x-forwarded-|x-http-)/i.test(name);

/**
 * Checks whether a metadata key is forbidden from storing raw sensitive data directly.
 */
function isForbiddenMetadataKey(key) {
    if (!key || typeof key !== 'string') return false;
    return FORBIDDEN_METADATA_KEY_PATTERNS.some(pattern => pattern.test(key));
}

// These values are visible to administrators. Allow only bounded, literal JSON
// parameters, never credentials, template expansion or transport configuration.
function validateRequestBody(key, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(body))) {
        throw new Error(`${key} must be a JSON object`);
    }
    const entries = Object.entries(body);
    if (entries.length > 32) throw new Error(`${key} supports at most 32 fields`);
    const clean = {};
    for (const [name, value] of entries) {
        const normalized = name.replace(/[-_]/g, '').toLowerCase();
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) || Object.hasOwn(Object.prototype, name)
            || isForbiddenMetadataKey(normalized)
            || /^(?:prototype|headers?|key|pin|otp|auth|cookie|signature)$|authorization|credential|privatekey|publickey|accesskey|passphrase/i.test(normalized)) {
            throw new Error(`${key} contains an unsafe or credential-related field`);
        }
        if (typeof value === 'string') {
            if (value.length > 512 || !safeLiteral(value) || /[{}]/.test(value)) {
                throw new Error(`${key} requires short, non-secret literal values`);
            }
        } else if (typeof value !== 'boolean' && !Number.isFinite(value)) {
            throw new Error(`${key} supports only strings, numbers and booleans`);
        }
        if (normalized === 'email' && (typeof value !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) {
            throw new Error(`${key} requires a valid email address`);
        }
        clean[name] = value;
    }
    return clean;
}

/**
 * Validates metadata object against security rules and supported schema.
 * Throws an Error if invalid.
 */
function validateMetadata(metadataObj) {
    if (!metadataObj) return {};

    const plain = metadataObj instanceof Map ? Object.fromEntries(metadataObj) : { ...metadataObj };
    const validated = {};

    for (const [key, val] of Object.entries(plain)) {
        // Reject unsupported metadata keys
        if (!ALLOWED_METADATA_KEYS.has(key)) {
            throw new Error(`Unsupported metadata key: '${key}'`);
        }

        if (val === undefined || val === null || val === '') {
            continue;
        }

        if (REQUEST_BODY_KEYS.has(key)) {
            validated[key] = validateRequestBody(key, val);
            continue;
        }

        // 1. HTTP Methods validation
        if (key.endsWith('Method') || key === 'method') {
            if (typeof val !== 'string') {
                throw new Error(`Invalid HTTP method for '${key}': must be a string`);
            }
            const upperMethod = val.trim().toUpperCase();
            if (!ALLOWED_HTTP_METHODS.has(upperMethod)) {
                throw new Error(`Invalid HTTP method '${val}' for '${key}'. Allowed: ${Array.from(ALLOWED_HTTP_METHODS).join(', ')}`);
            }
            validated[key] = upperMethod;
            continue;
        }

        // 2. URLs / Endpoints validation
        if (key.endsWith('Url')) {
            if (typeof val !== 'string') {
                throw new Error(`Endpoint URL for '${key}' must be a string`);
            }
            const trimmed = val.trim();
            if (/^\/\/|[\\#\s]|\{\{(?:apiKey|secretKey|publicKey|config)\}\}/i.test(trimmed)) throw new Error('Unsafe endpoint URL');
            const isRelative = trimmed.startsWith('/');
            if (!isRelative) {
                let parsed;
                try {
                    parsed = new URL(trimmed);
                } catch (_) {
                    throw new Error(`Endpoint '${key}' must be a relative path or a valid URL`);
                }
                if (parsed.username || parsed.password) {
                    throw new Error(`Endpoint '${key}' must not contain embedded credentials`);
                }
                if (!['http:', 'https:'].includes(parsed.protocol)
                    || (deployed() && parsed.protocol !== 'https:')) {
                    throw new Error(`Endpoint '${key}' must be a relative path or an HTTPS URL in production or staging`);
                }
                destination(trimmed);
            }
            const endpoint = new URL(trimmed, 'https://provider.example');
            for (const [name, value] of endpoint.searchParams) {
                if (!/^(?:serviceID|identifier|request_id|reference|network|type|category)$/i.test(name)
                    || !/^\{\{\w+\}\}$/.test(value)) throw new Error('Only runtime endpoint parameters are supported');
            }
            validated[key] = trimmed;
            continue;
        }

        if (key === 'authHeaderName' && !isSafeAuthHeader(val)) throw new Error('Unsupported authentication header');
        // 3. Auth Header Value Template validation
        if (key === 'authHeaderValue') {
            if (typeof val !== 'string') {
                throw new Error('authHeaderValue must be a string template');
            }
            if (!val) throw new Error('authHeaderValue must not be empty');

            // Reject raw bearer tokens or hardcoded secrets without template placeholders
            if (val.toLowerCase().startsWith('bearer ') && !val.includes('{{')) {
                throw new Error("Raw bearer token rejected in authHeaderValue. Use template placeholder like 'Bearer {{apiKey}}'.");
            }

            // Check placeholders
            const matches = val.match(/\{\{[^}]+\}\}/g) || [];
            if (matches.length === 0) {
                throw new Error('authHeaderValue must use an approved credential placeholder');
            }
            for (const placeholder of matches) {
                if (!APPROVED_AUTH_PLACEHOLDERS.has(placeholder)) {
                    throw new Error(`Unsupported placeholder '${placeholder}' in authHeaderValue. Approved placeholders: ${Array.from(APPROVED_AUTH_PLACEHOLDERS).join(', ')}`);
                }
            }
            if (!isSafeAuthTemplate(val)) {
                throw new Error('authHeaderValue must exactly match an approved credential template');
            }
            validated[key] = val;
            continue;
        }

        // 4. Field Maps validation
        if (key.endsWith('FieldMap') || key === 'fieldMap') {
            if (typeof val !== 'object' || Array.isArray(val) || val === null) {
                throw new Error(`Field mapping for '${key}' must be an object`);
            }
            const cleanMap = {};
            const destinations = new Set();
            for (const [k, v] of Object.entries(val)) {
                if (typeof v !== 'string' || ![k, v].every(field => /^[\w.-]{1,80}$/.test(field.trim())
                    && !Object.hasOwn(Object.prototype, field.trim()) && !isForbiddenMetadataKey(field.replace(/[-_]/g, '')) && safeLiteral(field))) {
                    throw new Error(`Invalid mapping in '${key}': both key and value must be non-empty strings`);
                }
                const destination = v.trim();
                if (destinations.has(destination)) {
                    throw new Error(`Invalid mapping in '${key}': destination fields must be unique`);
                }
                destinations.add(destination);
                cleanMap[k.trim()] = destination;
            }
            validated[key] = cleanMap;
            continue;
        }

        // 5. Response Path validation
        if (key.endsWith('Path')) {
            if (typeof val !== 'string') {
                throw new Error(`Response path for '${key}' must be a string`);
            }
            const trimmed = val.trim();
            if (!SAFE_DOT_PATH_REGEX.test(trimmed)) {
                throw new Error(`Invalid dot-path '${val}' for '${key}'. Must be a safe identifier path (e.g. 'data.status' or 'response_code')`);
            }
            validated[key] = trimmed;
            continue;
        }

        // 6. Success Value
        if (key.endsWith('Value')) {
            if (!['string', 'number', 'boolean'].includes(typeof val) || !safeLiteral(String(val))) throw new Error('Invalid mapping value');
            validated[key] = typeof val === 'string' ? val.trim() : String(val);
            continue;
        }

        // 7. General strings (e.g. authHeaderName)
        if (typeof val === 'string') {
            validated[key] = val.trim();
            continue;
        }

        validated[key] = val;
    }

    const requireMappings = (key, fields) => {
        if (validated[key] === undefined) return;
        const missing = fields.filter(field => !validated[key][field]);
        if (missing.length > 0) {
            throw new Error(`Field mapping '${key}' is missing required keys: ${missing.join(', ')}`);
        }
    };
    requireMappings('broadbandFieldMap', ['request_id', 'serviceID', 'variation_code', 'identifier', 'amount']);
    requireMappings('broadbandVerifyFieldMap', ['serviceID', 'variation_code', 'identifier']);
    requireMappings('queryFieldMap', ['request_id']);
    if (validated.broadbandPurchaseUrl && !validated.broadbandFieldMap && validated.fieldMap) {
        requireMappings('fieldMap', ['request_id', 'serviceID', 'variation_code', 'identifier', 'amount']);
    }

    return validated;
}

/**
 * Public projection only. Never persist a display-filtered copy over the config.
 */
function sanitizeMetadata(metadataObj, credentials = []) {
    if (!metadataObj) return {};

    const plain = metadataObj instanceof Map ? Object.fromEntries(metadataObj) : { ...metadataObj };
    const cleaned = {};

    for (const [key, val] of Object.entries(plain)) {
        if (!ALLOWED_METADATA_KEYS.has(key)) continue;
        try {
            const field = validateMetadata({ [key]: val })[key];
            if (field === undefined || containsCredential(field, credentials)) continue;
            if (key !== 'authHeaderValue' && !key.endsWith('Url') && !safeLiteral(JSON.stringify(field))) continue;
            if (key.endsWith('Url') && !safeLiteral(decodeURIComponent(field.split('?')[0]))) continue;
            if (key !== 'authHeaderValue' && key.endsWith('Value') && !/^[\w .:-]{1,64}$/.test(field)) continue;
            if (REQUEST_BODY_KEYS.has(key) && Object.keys(field).some(name =>
                !/^(email|networkId|network|enabled|serviceID|currency|country|category|page|limit|userId|username|ref|channel|region|customer|type|identifier|request_id)$/i.test(name))) continue;
            cleaned[key] = field;
        } catch { /* Omit malformed legacy fields without exposing the invalid value. */ }
    }

    return cleaned;
}

/**
 * Sanitizes a Provider Mongoose document or plain object for client response.
 * Never returns plaintext or encrypted secretKey/apiKey blobs.
 */
function serializeProvider(provider) {
    if (!provider) return null;

    const doc = typeof provider.toObject === 'function' ? provider.toObject() : { ...provider };

    // Decrypt apiKey temporarily strictly to generate the safe masked string
    const rawApiKey = decryptSecretStrict(doc.apiKey);
    const rawSecret = decryptSecretStrict(doc.secretKey);
    let apiKeyMasked = doc.apiKey ? 'Unavailable' : 'Not Configured';

    if (rawApiKey) {
        if (rawApiKey.length > 4) {
            apiKeyMasked = `••••${rawApiKey.slice(-4)}`;
        } else {
            apiKeyMasked = '••••';
        }
    }

    const metadata = doc.metadata instanceof Map ? Object.fromEntries(doc.metadata) : doc.metadata;
    const credentials = [doc.apiKey, rawApiKey, doc.secretKey, rawSecret, metadata?.password,
        typeof metadata?.authHeaderValue === 'string' && metadata.authHeaderValue.includes('{{publicKey}}') && doc.publicKey];
    const sanitizedMeta = sanitizeMetadata(doc.metadata, credentials);
    const measured = doc.lastBalanceCheck && Number.isFinite(doc.balance);

    return {
        _id: doc._id,
        name: doc.name,
        adapterType: doc.adapterType || 'vtpass',
        baseUrl: safeBaseUrl(doc.baseUrl, credentials),
        publicKey: safeLiteral(doc.publicKey) && !containsCredential(doc.publicKey, credentials) ? doc.publicKey : '',
        status: doc.status || 'active',
        balance: measured ? doc.balance : null,
        balanceStatus: measured ? 'stale' : 'unavailable',
        lastDiagnostic: require('./integrationDiagnostic').diagnosticView(doc),
        lastBalanceCheck: doc.lastBalanceCheck || null,
        apiKeyConfigured: Boolean(doc.apiKey),
        publicKeyConfigured: Boolean(doc.publicKey),
        apiKeyValid: Boolean(rawApiKey?.trim()),
        apiKeyMasked,
        secretKeyConfigured: Boolean(doc.secretKey),
        secretKeyValid: Boolean(rawSecret?.trim()),
        metadata: sanitizedMeta,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt
    };
}

module.exports = {
    serializeProvider,
    sanitizeMetadata,
    validateMetadata,
    validateRequestBody,
    isForbiddenMetadataKey,
    ALLOWED_METADATA_KEYS,
    ALLOWED_HTTP_METHODS,
    APPROVED_AUTH_PLACEHOLDERS,
    isSafeAuthTemplate,
    isSafeAuthHeader
};
