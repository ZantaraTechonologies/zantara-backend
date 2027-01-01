const { nativeClient, providerBase } = require('../utils/outbound');
const { parseBalance, rejectedResponse, connectionFailure } = require('../utils/providerConnection');
const axios = nativeClient('vtpass');
const BaseAdapter = require('./base.adapter');
const { assertFinancialOperationsAllowed } = require('../config/stagingFinance');
const { PROVIDER_OUTCOMES } = require('../utils/providerOutcome');
const { normalizeFulfillment } = require('../utils/fulfillment');

/**
 * VTPass Adapter
 * Docs: https://www.vtpass.com/documentation
 * Auth: Basic Auth (API Key : Secret Key)
 */
class VTPassAdapter extends BaseAdapter {
    constructor(config) {
        super(config);
    }

    /** Build VTPass-required request headers from injected config */
    _authHeaders() {
        const headers = {
            'Content-Type': 'application/json',
        };
        
        if (this.apiKey) headers['api-key'] = this.apiKey;
        if (this.secretKey) headers['secret-key'] = this.secretKey;
        if (this.publicKey) headers['public-key'] = this.publicKey;
        
        return headers;
    }

    /** POST to /pay */
    async _pay(payload) {
        assertFinancialOperationsAllowed();
        const startedAt = Date.now();
        const res = await axios.post(`${this.baseUrl}/pay`, payload, {
            headers: this._authHeaders(),
            timeout: 30000,
        });
        console.log(`[VTPASS] Pay completed ref=${payload.request_id || 'n/a'} status=${String(res.data?.code || 'unknown')} durationMs=${Date.now() - startedAt}`);
        return res.data;
    }

    /** GET all top-level categories */
    async fetchCategories() {
        const res = await axios.get(`${this.baseUrl}/service-categories`, {
            headers: this._authHeaders(),
            timeout: 15000,
        });
        return res.data;
    }

    /** GET all services (providers) within a category identifier */
    async fetchServicesInCategory(identifier) {
        const res = await axios.get(`${this.baseUrl}/services?identifier=${encodeURIComponent(identifier)}`, {
            headers: this._authHeaders(),
            timeout: 15000,
        });
        return res.data;
    }

    /** GET service variations (plan list) */
    async fetchVariations(serviceID) {
        try {
            const res = await axios.get(`${this.baseUrl}/service-variations?serviceID=${encodeURIComponent(serviceID)}`, {
                headers: this._authHeaders(),
                timeout: 15000,
            });
            
            // VTPass sometimes uses 'code' and sometimes 'response_description' 
            const code = String(res.data?.code || res.data?.response_description || '');
            const isSuccess = code === '000' || code === '1';

            if (isSuccess) {
                // VTPass has a famous typo in some responses: "varations" instead of "variations"
                const vars = res.data?.content?.variations || res.data?.content?.varations || [];
                
                return {
                    success: true,
                    variations: vars.map(v => ({
                        variationCode: v.variation_code,
                        name: v.name,
                        amount: Number(v.variation_amount)
                    })),
                    raw: res.data
                };
            }
            return { success: false, message: res.data?.response_description || 'Failed to fetch variations' };
        } catch (err) {
            return this._errorResponse(err);
        }
    }

    /** POST merchant-verify (meter / smartcard / account number) */
    async verifyMerchant({ billersCode, serviceID, type }) {
        const startedAt = Date.now();
        const res = await axios.post(`${this.baseUrl}/merchant-verify`, {
            billersCode,
            serviceID,
            type,
        }, {
            headers: this._authHeaders(),
            timeout: 15000,
        });
        console.log(`[VTPASS] Verification completed service=${serviceID || 'unknown'} status=${String(res.data?.code || 'unknown')} durationMs=${Date.now() - startedAt}`);
        return res.data;
    }

    // ─────────────────────────────────────────────
    // PURCHASES
    // ─────────────────────────────────────────────

    async purchaseAirtime({ request_id, serviceID, phone, amount }) {
        assertFinancialOperationsAllowed();
        try {
            const finalServiceID = (serviceID || '').toLowerCase();
            const raw = await this._pay({ request_id, serviceID: finalServiceID, amount, phone });
            return this.mapResponse(raw);
        } catch (err) {
            return this._errorResponse(err);
        }
    }

    async purchaseData({ request_id, serviceID, billersCode, variation_code, phone, amount }) {
        assertFinancialOperationsAllowed();
        try {
            const finalServiceID = (serviceID || '').toLowerCase();
            const finalVarCode = (variation_code || '');
            const raw = await this._pay({ request_id, serviceID: finalServiceID, billersCode, variation_code: finalVarCode, phone, amount });
            return this.mapResponse(raw);
        } catch (err) {
            return this._errorResponse(err);
        }
    }

    async purchaseElectricity({ request_id, serviceID, billersCode, variation_code, amount, phone }) {
        assertFinancialOperationsAllowed();
        try {
            const finalServiceID = (serviceID || '').toLowerCase();
            const finalVarCode = (variation_code || '');
            const raw = await this._pay({ request_id, serviceID: finalServiceID, billersCode, variation_code: finalVarCode, amount, phone });
            return this.mapResponse(raw);
        } catch (err) {
            return this._errorResponse(err);
        }
    }

    async purchaseCable({ request_id, serviceID, billersCode, variation_code, amount, phone, quantity }) {
        assertFinancialOperationsAllowed();
        try {
            const finalServiceID = (serviceID || '').toLowerCase();
            const finalVarCode = (variation_code || '');
            const raw = await this._pay({ request_id, serviceID: finalServiceID, billersCode, variation_code: finalVarCode, amount, phone, quantity });
            return this.mapResponse(raw);
        } catch (err) {
            return this._errorResponse(err);
        }
    }

    async purchaseExamPin({ request_id, serviceID, variation_code, amount, quantity, phone, billersCode }) {
        assertFinancialOperationsAllowed();
        try {
            let finalServiceID = (serviceID || '').toLowerCase();
            
            // Map common slugs to VTPass serviceIDs
            if (finalServiceID.includes('waec') && finalServiceID.includes('registration')) {
                finalServiceID = 'waec-registration';
            } else if (finalServiceID.includes('waec')) {
                finalServiceID = 'waec';
            } else if (finalServiceID.includes('jamb')) {
                finalServiceID = 'jamb';
            } else if (finalServiceID.includes('neco')) {
                finalServiceID = 'neco';
            } else if (finalServiceID.includes('nabteb')) {
                finalServiceID = 'nabteb';
            }
            
            // Fallback to variation code prefix if still empty
            if (!finalServiceID && variation_code) {
                finalServiceID = variation_code.split('-')[0].toLowerCase();
            }
            
            const finalVarCode = (variation_code || '');
            
            const payload = { 
                request_id, 
                serviceID: finalServiceID, 
                variation_code: finalVarCode, 
                amount, 
                phone 
            };
            
            if (billersCode) payload.billersCode = billersCode;
            if (quantity && finalServiceID !== 'jamb') payload.quantity = quantity;

            const raw = await this._pay(payload);
            return this.mapResponse(raw);
        } catch (err) {
            return this._errorResponse(err);
        }
    }

    /** Requery a transaction by request_id */
    async queryTransaction(request_id) {
        assertFinancialOperationsAllowed();
        try {
            const res = await axios.post(`${this.baseUrl}/requery`, { request_id }, {
                headers: this._authHeaders(),
                timeout: 15000,
            });
            return this.mapResponse(res.data);
        } catch (err) {
            return this._errorResponse(err);
        }
    }

    /** GET vendor API balance */
    async checkBalance() {
        try {
            providerBase(this.baseUrl);
            const url = `${this.baseUrl}/balance`;
            
            // VTPass Balance check strictly requires ONLY api-key and public-key.
            // Sending the secret-key here often causes a 401 on Sandbox.
            const headers = {
                'Content-Type': 'application/json',
                'api-key': this.apiKey,
                'public-key': this.publicKey || this.apiKey // Fallback to apiKey if publicKey is missing
            };

            if (!this.apiKey) {
                return { success: false, message: 'VTPass API Key is missing in configuration' };
            }

            const res = await axios.get(url, {
                headers,
                timeout: 10000,
            });
            
            // In Sandbox, success code is often 1. In Live, it is 000.
            const code = String(res.data?.code || '');
            const balance = parseBalance(res.data?.contents?.balance);
            if (rejectedResponse(res) || !['000', '1'].includes(code) || !Number.isFinite(balance)) {
                return connectionFailure(this, res, 'Provider returned a missing or invalid balance');
            }
            return { success: true, balance };
        } catch (err) {
            return connectionFailure(this, err.response);
        }
    }

    // ─────────────────────────────────────────────
    // RESPONSE NORMALIZER
    // ─────────────────────────────────────────────

    mapResponse(data) {
        const code = String(data?.code || '');
        const isSuccess = code === '000';
        const isPending = code === '099';
        const outcome = isSuccess
            ? PROVIDER_OUTCOMES.SUCCESS
            : isPending
                ? PROVIDER_OUTCOMES.PENDING
                : PROVIDER_OUTCOMES.UNKNOWN;
        const status = isSuccess ? 'success' : isPending ? 'pending' : 'unknown';

        const fulfillment = normalizeFulfillment(data);
        const cleanToken = fulfillment.items[0]?.code;

        // --- Hybrid Accounting Extraction ---
        const transaction = data?.content?.transactions;
        let vendorCost = null;
        let vendorCommission = null;
        let providerUnitPrice = null;
        let convenienceFee = null;

        if (transaction) {
            vendorCommission = Number(transaction.commission) || 0;
            providerUnitPrice = Number(transaction.unit_price) || 0;
            convenienceFee = Number(transaction.convinience_fee) || 0;
            
            // Primary Actual Cost Source: total_amount
            if (transaction.total_amount !== undefined && transaction.total_amount !== null) {
                vendorCost = Number(transaction.total_amount);
            } 
            // Fallback: unit_price - commission
            else if (providerUnitPrice > 0) {
                vendorCost = providerUnitPrice - vendorCommission;
            }
        }

        return {
            success: isSuccess,
            status,
            outcome,
            message: data?.response_description || data?.content?.errors?.error || 'Transaction processed',
            transactionId: data?.content?.transactions?.transactionId || data?.requestId,
            token: cleanToken,
            fulfillment,
            // Financials for Hybrid Accounting
            financials: vendorCost !== null ? {
                vendorCost,
                vendorCommission,
                providerUnitPrice,
                convenienceFee,
                source: 'actual'
            } : null,
            raw: data,
        };
    }

    _errorResponse(err) {
        const body = err?.response?.data;
        const message = body?.response_description || body?.content?.errors?.error || body?.message || err?.message || 'VTPass request failed';
        return {
            success: false,
            status: 'unknown',
            outcome: PROVIDER_OUTCOMES.UNKNOWN,
            message,
            raw: body || {},
        };
    }
}

module.exports = VTPassAdapter;
