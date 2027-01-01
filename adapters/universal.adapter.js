const axios = require('axios');
const BaseAdapter = require('./base.adapter');
const { assertFinancialOperationsAllowed } = require('../config/stagingFinance');
const { PROVIDER_OUTCOMES } = require('../utils/providerOutcome');
const { normalizeFulfillment } = require('../utils/fulfillment');
const { isSafeAuthTemplate, isSafeAuthHeader, validateRequestBody } = require('../utils/providerSerializer');
const { isEncrypted } = require('../utils/crypto');
const { connectionFailure, parseBalance, rejectedResponse } = require('../utils/providerConnection');
const { transportOptions, deployed } = require('../utils/outbound');
const { supportsProviderOperation } = require('./providerAdapterRegistry');

/**
 * Safely extracts a value from an object using a dot-separated path (e.g. 'data.user.balance').
 * Avoids any eval or arbitrary code execution.
 */
function getByDotPath(obj, path) {
    if (!obj || !path || typeof path !== 'string') return undefined;
    const parts = path.split('.').map(p => p.trim()).filter(Boolean);
    let curr = obj;
    for (const part of parts) {
        if (curr === null || curr === undefined || typeof curr !== 'object') {
            return undefined;
        }
        if (!Object.hasOwn(curr, part)) return undefined;
        curr = curr[part];
    }
    return curr;
}

/**
 * Universal Adapter
 * A "One-size-fits-most" adapter that uses database metadata for field mapping and endpoints.
 */
class UniversalAdapter extends BaseAdapter {
    constructor(config) {
        super(config);
        if (this.metadata instanceof Map) this.metadata = Object.fromEntries(this.metadata);
    }

    // URL templates must never interpolate adapter credentials or object properties.
    _resolveTemplate(template, context = {}) {
        if (!template || typeof template !== 'string') return template;
        return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
            if (!Object.hasOwn(context, key) || !['string', 'number'].includes(typeof context[key]) ||
                /key|secret|token|password/i.test(key) || /^\.{1,2}$/.test(context[key])) throw new Error('Invalid endpoint parameter');
            return encodeURIComponent(context[key]);
        });
    }

    _buildHeaders() {
        const headers = { 'Content-Type': 'application/json' };
        const { authHeaderName, authHeaderValue } = this.metadata;
        if (authHeaderName || authHeaderValue) {
            if (!isSafeAuthHeader(authHeaderName) || !isSafeAuthTemplate(authHeaderValue)) {
                throw new Error('Invalid provider authentication configuration');
            }
            headers[authHeaderName] = authHeaderValue.replace(/\{\{(\w+)\}\}/, (_, key) => {
                const credential = this[key];
                if (typeof credential !== 'string' || !credential.trim() || /[\r\n]/.test(credential) || isEncrypted(credential)) {
                    throw new Error('Provider credential unavailable');
                }
                return credential;
            });
        }
        return headers;
    }

    /** 
     * Resolves an endpoint URL with fallback priority.
     * key: specific metadata key (e.g. 'dataPurchaseUrl')
     * fallbackKey: secondary metadata key (e.g. 'purchaseUrl')
     * defaultPath: default path if neither key exists (e.g. '')
     */
    _resolveUrlWithFallback(key, fallbackKey, defaultPath, context = {}) {
        let path = (key && this.metadata[key]) || (fallbackKey && this.metadata[fallbackKey]) || defaultPath;
        if (!path) path = '';

        // Resolve any {{placeholders}} in the path
        path = this._resolveTemplate(path, context);

        // If it's already a full URL, return it
        if (path.startsWith('http://') || path.startsWith('https://')) {
            return path;
        }

        // Otherwise, join with baseUrl
        const base = this.baseUrl.replace(/\/+$/, '');
        const relative = path.startsWith('/') ? path : `/${path}`;
        // A balance endpoint may already include the base path (e.g. /api/v1/get/balances).
        if (key === 'balanceUrl' && base) {
            const { origin, pathname } = new URL(base);
            if (pathname !== '/' && (relative === pathname || relative.startsWith(`${pathname}/`))) {
                return `${origin}${relative}`;
            }
        }
        return `${base}${relative}`;
    }

    _resolveUrl(key, defaultPath, context = {}) {
        return this._resolveUrlWithFallback(key, null, defaultPath, context);
    }

    /**
     * Resolves HTTP method with fallback.
     * key: e.g. 'dataMethod'
     * fallbackKey: e.g. 'method'
     * defaultMethod: e.g. 'POST'
     */
    _resolveMethod(key, fallbackKey, defaultMethod = 'POST') {
        const method = (key && this.metadata[key]) || (fallbackKey && this.metadata[fallbackKey]) || defaultMethod;
        return String(method).toUpperCase();
    }

    _send(options, operation) {
        if (operation === 'purchase' || operation === 'query') assertFinancialOperationsAllowed();
        if (!['purchase', 'balance', 'variations', 'query', 'verify'].includes(operation)) throw new Error('Unknown provider operation');
        if (!this.baseUrl) throw new Error('Missing provider origin');
        const security = transportOptions(options.url, this.baseUrl);
        if (operation !== 'purchase') {
            const target = new URL(options.url);
            const path = target.pathname.replace(/\/+$/, '').toLowerCase();
            const diagnostic = operation === 'balance' || operation === 'variations';
            const methods = diagnostic ? ['GET', 'POST'] : ['GET', 'POST', 'PUT', 'PATCH'];
            if (!methods.includes(options.method) || /%|;|\/\//.test(path) ||
                /(?:^|\/)(?:pay|buy|vend|purchase|withdraw|transfer|fund|payment|charge|payout|disburse|recharge|topup|debit|credit|order|send|subscribe)/.test(path)) {
                throw new Error('Unsafe non-purchase endpoint');
            }
            if (operation === 'balance' && (!/\/(?:balances?|wallet|wallet[-_]balance|account[-_]balance|user|profile)$/.test(path) || target.search
                || (options.method === 'POST' && /\/(?:wallet|user|profile)$/.test(path)))) {
                throw new Error('Unsupported balance endpoint');
            }
            if (operation === 'variations' && !/\/(?:plans|services|(?:service-)?variations|data-plans|products|packages)$/.test(path)) {
                throw new Error('Unsupported variations endpoint');
            }
            if (deployed() && operation === 'verify' && !/(?:^|[\/_-])(?:verify|validate|validation|verification|lookup)(?:[\/_-]|$)/.test(path)) {
                throw new Error('Unsupported verification endpoint');
            }
            for (const [key, value] of target.searchParams) {
                if (!/^(?:serviceID|identifier|network|category|type|request_id|reference)$/i.test(key) || !/^[\w.-]+$/.test(value)) throw new Error('Unsafe query parameter');
            }
            for (const [key, value] of Object.entries(this.metadata)) {
                if (!/purchaseUrl$/i.test(key) || !value) continue;
                const context = Object.fromEntries(Array.from(String(value).matchAll(/\{\{(\w+)\}\}/g), match => [match[1], 'placeholder']));
                const purchase = this._resolveUrl(key, '', context);
                if (new URL(purchase).pathname.replace(/\/+$/, '').toLowerCase() === path) throw new Error('Endpoint overlaps purchase');
            }
            if (diagnostic && Object.keys(options.data || {}).some(key => !/^(email|networkId|network|enabled|serviceID|currency|country|category|page|limit|userId|username)$/i.test(key))) {
                throw new Error('Unsafe diagnostic parameters');
            }
        }
        return axios({ ...options, ...security });
    }

    _applyEndpointBody(options, key, payload) {
        if (!['POST', 'PUT', 'PATCH'].includes(options.method)) {
            // Only existing runtime parameters may go into the query string.
            if (payload) options.params = payload;
            return;
        }
        const configured = this.metadata[key];
        if (configured != null) {
            // Mapped transaction references and customer inputs always win.
            options.data = { ...validateRequestBody(key, configured), ...payload };
            options.headers.Accept ??= 'application/json';
        } else if (payload) {
            options.data = payload;
        }
    }

    _operationValue(operation, key, fallback) {
        if (operation) {
            const operationKey = `${operation}${key.charAt(0).toUpperCase()}${key.slice(1)}`;
            if (this.metadata[operationKey] !== undefined) return this.metadata[operationKey];
        }
        return this.metadata[key] !== undefined ? this.metadata[key] : fallback;
    }

    /**
     * Generic request processor supporting category endpoint & method resolution.
     */
    async _processRequest(data, category = null) {
        assertFinancialOperationsAllowed();
        try {
            const endpointKey = category ? `${category}PurchaseUrl` : 'purchaseUrl';
            const methodKey = category ? `${category}Method` : 'method';
            const fieldMapKey = category ? `${category}FieldMap` : 'fieldMap';

            const url = this._resolveUrlWithFallback(endpointKey, 'purchaseUrl', '', data);
            const method = this._resolveMethod(methodKey, 'method', 'POST');
            
            // Build payload based on category-specific field map or global fieldMap
            const activeFieldMap = (category && this.metadata[fieldMapKey]) || this.metadata.fieldMap;
            const payload = {};
            if (activeFieldMap && typeof activeFieldMap === 'object') {
                Object.entries(activeFieldMap).forEach(([internalKey, externalKey]) => {
                    if (data[internalKey] !== undefined) {
                        payload[externalKey] = data[internalKey];
                    }
                });
            } else {
                Object.assign(payload, data);
            }

            const options = {
                method,
                url,
                headers: this._buildHeaders(),
                timeout: 30000
            };

            if (['POST', 'PUT', 'PATCH'].includes(method)) {
                options.data = payload;
            } else {
                options.params = payload;
            }

            const res = await this._send(options, 'purchase');
            return this.mapResponse(res.data, category);
        } catch (err) {
            return { 
                success: false, 
                status: 'unknown',
                outcome: PROVIDER_OUTCOMES.UNKNOWN,
                message: err.response?.data?.message || err.message,
                raw: err.response?.data 
            };
        }
    }

    async purchaseAirtime(data) { return this._processRequest(data, 'airtime'); }
    async purchaseData(data) { return this._processRequest(data, 'data'); }
    async purchaseElectricity(data) { return this._processRequest(data, 'electricity'); }
    async purchaseCable(data) { return this._processRequest(data, 'cable'); }
    async purchaseExamPin(data) { return this._processRequest(data, 'exam'); }
    async purchaseBroadband(data) {
        const fieldMap = this.metadata.broadbandFieldMap || this.metadata.fieldMap;
        const payload = { ...data };
        if (!fieldMap?.verification_reference) delete payload.verification_reference;
        return this._processRequest(payload, 'broadband');
    }

    supportsOperation(operation) {
        return supportsProviderOperation({ adapterType: 'universal', metadata: this.metadata }, operation);
    }

    async checkBalance() {
        try {
            const url = this._resolveUrl('balanceUrl', '/balance');
            const method = this._resolveMethod('balanceMethod', null, 'GET');
            
            const options = {
                method,
                url,
                headers: this._buildHeaders(),
                timeout: 10000
            };
            this._applyEndpointBody(options, 'balanceBody');

            const res = await this._send(options, 'balance');
            const data = res.data;
            if (rejectedResponse(res)) {
                return connectionFailure(this, res, 'Balance request rejected by provider');
            }

            const balancePath = this.metadata.balancePath || 'balance';
            const extractedBalance = getByDotPath(data, balancePath);
            const balance = parseBalance(extractedBalance !== undefined ? extractedBalance : data?.[balancePath]);
            if (!Number.isFinite(balance)) {
                return connectionFailure(this, res, 'Provider returned a missing or invalid balance');
            }
            
            return {
                success: true, 
                balance,
                authenticated: this.metadata.authHeaderName ? true : null
            };
        } catch (err) {
            return connectionFailure(this, err.response, 'Balance request failed');
        }
    }

    async queryTransaction(request_id) {
        assertFinancialOperationsAllowed();
        if (!this.metadata.queryUrl) {
            return {
                success: false,
                status: 'unknown',
                outcome: PROVIDER_OUTCOMES.UNKNOWN,
                message: 'Provider requery is not configured',
            };
        }
        try {
            const url = this._resolveUrl('queryUrl', '/requery', { request_id });
            const method = this._resolveMethod('queryMethod', null, 'POST');
            
            const options = {
                method,
                url,
                headers: this._buildHeaders(),
                timeout: 15000
            };

            const reqKey = this.metadata.queryFieldMap?.request_id || this.metadata.fieldMap?.request_id || 'request_id';
            const payload = { [reqKey]: request_id };
            this._applyEndpointBody(options, 'queryBody', payload);

            const res = await this._send(options, 'query');
            return this.mapResponse(res.data, 'query');
        } catch (err) {
            return {
                success: false,
                status: 'unknown',
                outcome: PROVIDER_OUTCOMES.UNKNOWN,
                message: err.response?.data?.message || err.message,
                raw: err.response?.data,
            };
        }
    }

    /**
     * Standardized Variations Discovery for Universal Providers
     */
    async fetchVariations(serviceID) {
        try {
            const url = this._resolveUrl('variationsUrl', '/service-variations?serviceID={{serviceID}}', { serviceID });
            const method = this._resolveMethod('variationsMethod', null, 'GET');

            const options = {
                method,
                url,
                headers: this._buildHeaders(),
                timeout: 15000
            };
            this._applyEndpointBody(options, 'variationsBody');

            const res = await this._send(options, 'variations');
            const data = res.data;

            // Extract the list using safe dot-path
            const path = this.metadata.variationsPath || 'content.variations';
            const rawList = getByDotPath(data, path);

            if (rejectedResponse(res) || !Array.isArray(rawList)) {
                return connectionFailure(this, res, 'Invalid variation list format from provider');
            }

            // Map fields
            const fieldMap = this.metadata.variationFieldMap || { 
                variationCode: 'variation_code', 
                name: 'name', 
                amount: 'variation_amount' 
            };

            const variations = rawList.map(v => ({
                variationCode: v[fieldMap.variationCode] || v.variation_code,
                name: v[fieldMap.name] || v.name,
                amount: Number(v[fieldMap.amount] || v.variation_amount || 0)
            }));

            return { success: true, variations, raw: data };
        } catch (err) {
            return connectionFailure(this, err.response, 'Variations request failed');
        }
    }

    /**
     * Customer / Merchant verification for bills, meters, smartcards
     */
    async verifyMerchant(data) {
        if (!this.metadata.verifyUrl) {
            return { success: false, message: 'Customer verification not configured for this provider' };
        }

        try {
            const url = this._resolveUrl('verifyUrl', '', data);
            const method = this._resolveMethod('verifyMethod', null, 'POST');

            const payload = {};
            if (this.metadata.fieldMap && typeof this.metadata.fieldMap === 'object') {
                Object.entries(this.metadata.fieldMap).forEach(([internalKey, externalKey]) => {
                    if (data[internalKey] !== undefined) {
                        payload[externalKey] = data[internalKey];
                    }
                });
            } else {
                Object.assign(payload, data);
            }

            const options = {
                method,
                url,
                headers: this._buildHeaders(),
                timeout: 15000
            };

            this._applyEndpointBody(options, 'verifyBody', payload);

            const res = await this._send(options, 'verify');
            return this.mapResponse(res.data);
        } catch (err) {
            return {
                success: false,
                status: 'unknown',
                outcome: PROVIDER_OUTCOMES.UNKNOWN,
                message: err.response?.data?.message || err.message,
                raw: err.response?.data
            };
        }
    }

    async verifyBroadband(data) {
        if (!this.metadata.broadbandVerifyUrl) {
            return {
                success: false,
                status: 'unknown',
                outcome: PROVIDER_OUTCOMES.UNKNOWN,
                message: 'Broadband verification is not configured for this provider'
            };
        }

        try {
            const url = this._resolveUrl('broadbandVerifyUrl', '', data);
            const method = this._resolveMethod('broadbandVerifyMethod', null, 'POST');
            const payload = this._buildBroadbandVerificationPayload(data);

            const options = {
                method,
                url,
                headers: this._buildHeaders(),
                timeout: 15000
            };
            if (['POST', 'PUT', 'PATCH'].includes(method)) options.data = payload;
            else options.params = payload;

            const res = await this._send(options, 'verify');
            return this.mapVerificationResponse(res.data);
        } catch (err) {
            return {
                success: false,
                status: 'unknown',
                outcome: PROVIDER_OUTCOMES.UNKNOWN,
                message: err.response?.data?.message || err.message,
                raw: err.response?.data
            };
        }
    }

    _buildBroadbandVerificationPayload(data) {
        const fieldMap = this.metadata.broadbandVerifyFieldMap;
        const payload = {};
        if (fieldMap && typeof fieldMap === 'object') {
            Object.entries(fieldMap).forEach(([internalKey, externalKey]) => {
                if (data[internalKey] !== undefined) payload[externalKey] = data[internalKey];
            });
            return payload;
        }
        for (const key of ['serviceID', 'variation_code', 'identifier']) {
            if (data[key] !== undefined) payload[key] = data[key];
        }
        return payload;
    }

    mapVerificationResponse(data) {
        if (!data || typeof data !== 'object') {
            return {
                success: false,
                status: 'unknown',
                outcome: PROVIDER_OUTCOMES.UNKNOWN,
                message: 'Invalid response from provider',
                raw: data
            };
        }

        const read = key => {
            const path = this.metadata[key];
            return path ? getByDotPath(data, path) : undefined;
        };
        const successActual = read('broadbandVerifySuccessPath');
        const pendingActual = read('broadbandVerifyPendingPath');
        const failureActual = read('broadbandVerifyFailurePath');
        const isSuccess = successActual !== undefined
            && String(successActual).toLowerCase() === String(this.metadata.broadbandVerifySuccessValue).toLowerCase();
        const isPending = this.metadata.broadbandVerifyPendingValue !== undefined
            && String(pendingActual).toLowerCase() === String(this.metadata.broadbandVerifyPendingValue).toLowerCase();
        const normalizedFailure = String(failureActual).toLowerCase();
        const isFailure = this.metadata.broadbandVerifyFailureValue !== undefined
            ? normalizedFailure === String(this.metadata.broadbandVerifyFailureValue).toLowerCase()
            : ['failed', 'failure', 'declined', 'rejected', 'error'].includes(normalizedFailure);
        const matchingOutcomes = [isSuccess, isPending, isFailure].filter(Boolean).length;
        const outcome = matchingOutcomes !== 1
            ? PROVIDER_OUTCOMES.UNKNOWN
            : isSuccess
                ? PROVIDER_OUTCOMES.SUCCESS
                : isPending
                    ? PROVIDER_OUTCOMES.PENDING
                    : PROVIDER_OUTCOMES.DEFINITIVE_FAILURE;
        const messageValue = read('broadbandVerifyMessagePath');

        return {
            success: outcome === PROVIDER_OUTCOMES.SUCCESS,
            status: outcome === PROVIDER_OUTCOMES.SUCCESS ? 'verified' : outcome,
            outcome,
            message: typeof messageValue === 'string'
                ? messageValue
                : (outcome === PROVIDER_OUTCOMES.SUCCESS ? 'Customer verified' : 'Customer verification failed'),
            customer: {
                name: read('broadbandVerifyCustomerNamePath'),
                id: read('broadbandVerifyCustomerIdPath')
            },
            verificationReference: read('broadbandVerifyReferencePath'),
            raw: data
        };
    }

    /**
     * Normalized response mapping following Zantara provider response structure
     */
    mapResponse(data, operation = null) {
        if (!data || typeof data !== 'object') {
            return {
                success: false,
                status: 'unknown',
                outcome: PROVIDER_OUTCOMES.UNKNOWN,
                message: 'Invalid response from provider',
                raw: data
            };
        }

        const successPath = this._operationValue(operation, 'successPath', 'status');
        const configuredSuccessValue = this._operationValue(operation, 'successValue', 'success');
        const expectedSuccessValue = configuredSuccessValue !== undefined && configuredSuccessValue !== ''
            ? String(configuredSuccessValue).toLowerCase()
            : 'success';

        // Safe dot-path extraction for success
        const extractedSuccess = getByDotPath(data, successPath);
        const actualSuccess = extractedSuccess !== undefined ? extractedSuccess : data[successPath];

        let isSuccess = false;
        if (actualSuccess !== undefined && actualSuccess !== null) {
            isSuccess = String(actualSuccess).toLowerCase() === expectedSuccessValue;
        }

        // Status and explicit non-success mappings.
        let status = isSuccess ? 'success' : 'unknown';
        const statusPath = this._operationValue(operation, 'statusPath');
        if (statusPath) {
            const extractedStatus = getByDotPath(data, statusPath);
            if (extractedStatus !== undefined && extractedStatus !== null) {
                status = String(extractedStatus);
            }
        }

        const normalizedStatus = String(status).toLowerCase();
        const pendingPath = this._operationValue(operation, 'pendingPath') || statusPath;
        const pendingValue = this._operationValue(operation, 'pendingValue');
        const failurePath = this._operationValue(operation, 'failurePath') || statusPath;
        const failureValue = this._operationValue(operation, 'failureValue');
        const pendingActual = pendingPath ? getByDotPath(data, pendingPath) : undefined;
        const failureActual = failurePath ? getByDotPath(data, failurePath) : undefined;
        const isPending = pendingValue !== undefined
            ? String(pendingActual).toLowerCase() === String(pendingValue).toLowerCase()
            : ['pending', 'processing', 'queued', 'in_progress'].includes(normalizedStatus);
        const isDefinitiveFailure = failureValue !== undefined
            && String(failureActual).toLowerCase() === String(failureValue).toLowerCase();

        const matchingOutcomes = [isSuccess, isPending, isDefinitiveFailure].filter(Boolean).length;
        const outcome = matchingOutcomes !== 1
            ? PROVIDER_OUTCOMES.UNKNOWN
            : isSuccess
                ? PROVIDER_OUTCOMES.SUCCESS
                : isPending
                    ? PROVIDER_OUTCOMES.PENDING
                    : PROVIDER_OUTCOMES.DEFINITIVE_FAILURE;

        // Message
        let message;
        const messagePath = this._operationValue(operation, 'messagePath');
        if (messagePath) {
            const extractedMsg = getByDotPath(data, messagePath);
            if (extractedMsg !== undefined && extractedMsg !== null) {
                message = typeof extractedMsg === 'object' ? JSON.stringify(extractedMsg) : String(extractedMsg);
            }
        }
        if (!message) {
            message = data.message || data.response_description || data.msg || (isSuccess ? 'Processed' : 'Failed');
        }

        // Transaction ID
        let transactionId;
        const transactionIdPath = this._operationValue(operation, 'transactionIdPath');
        if (transactionIdPath) {
            const extractedTx = getByDotPath(data, transactionIdPath);
            if (extractedTx !== undefined && extractedTx !== null) {
                transactionId = String(extractedTx);
            }
        }
        if (!transactionId) {
            transactionId = data.reference || data.transactionId || data.id || data.order_id || data.request_id;
        }

        // Fulfillment (electricity tokens / exam PINs)
        const fulfillment = normalizeFulfillment(data);
        const token = fulfillment.items[0]?.code;

        return {
            success: outcome === PROVIDER_OUTCOMES.SUCCESS,
            status: outcome === PROVIDER_OUTCOMES.UNKNOWN ? 'unknown' : status,
            outcome,
            message: String(message),
            transactionId: transactionId ? String(transactionId) : undefined,
            token: token ? String(token) : undefined,
            fulfillment,
            raw: data
        };
    }
}

module.exports = UniversalAdapter;
