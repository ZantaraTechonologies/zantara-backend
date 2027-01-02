const axios = require('../../utils/outbound').nativeClient('flutterwave');
const BasePaymentAdapter = require('./base-payment.adapter');
const { assertFinancialOperationsAllowed } = require('../../config/stagingFinance');

class FlutterwaveAdapter extends BasePaymentAdapter {
    constructor(gatewayConfig = {}) {
        super(gatewayConfig);
        this.baseUrl = this.baseUrl || 'https://api.flutterwave.com/v3';
    }

    async initializePayment({ user, amount, channel, channels, reference, callbackUrl, metadata = {} }) {
        assertFinancialOperationsAllowed();
        if (!user || !user.email) {
            throw this._definitiveInitializationError('FlutterwaveAdapter: customer email is required');
        }
        if (!amount || Number(amount) < 1) {
            throw this._definitiveInitializationError('FlutterwaveAdapter: invalid amount');
        }

        const config = {
            headers: {
                Authorization: `Bearer ${this.secretKey}`,
                'Content-Type': 'application/json'
            },
            timeout: 20000
        };

        const body = {
            tx_ref: reference,
            amount: Number(amount),
            currency: 'NGN',
            redirect_url: callbackUrl || `${process.env.CLIENT_BASE_URL || 'http://localhost:5173'}/flutterwave/return`,
            customer: {
                email: user.email,
                name: user.name || 'Customer'
            },
            meta: {
                userId: user._id || user.id,
                ...metadata,
                refId: reference
            },
            customizations: {
                title: 'Wallet Funding',
                description: 'Payment for wallet funding'
            }
        };

        if (channel === 'card') body.payment_options = 'card';
        else if (channel === 'bank_transfer') body.payment_options = 'account,banktransfer';
        else if (channel === 'ussd') body.payment_options = 'ussd';
        else if (Array.isArray(channels) && channels.length > 0) {
            const mapped = { card: 'card', bank_transfer: 'account,banktransfer', ussd: 'ussd' };
            body.payment_options = channels.map(item => mapped[item]).filter(Boolean).join(',');
        }

        const response = await axios.post(`${this.baseUrl}/payments`, body, config);
        const resData = response.data;

        if (resData && resData.status === 'success' && resData.data) {
            return {
                success: true,
                authorizationUrl: resData.data.link,
                reference,
                raw: resData.data
            };
        }

        throw this._definitiveInitializationError(resData?.message || 'Flutterwave payment initialization failed');
    }

    async verifyPayment(reference) {
        assertFinancialOperationsAllowed();
        if (!reference) throw new Error('FlutterwaveAdapter: reference is required for verification');

        const config = {
            headers: {
                Authorization: `Bearer ${this.secretKey}`,
                'Content-Type': 'application/json'
            },
            timeout: 20000
        };

        try {
            // Flutterwave verify by reference endpoint
            const response = await axios.get(
                `${this.baseUrl}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
                config
            );

            const resData = response.data;
            if (!resData || resData.status !== 'success' || !resData.data) {
                return {
                    success: false,
                    status: 'pending',
                    reference,
                    amount: 0,
                    currency: 'NGN',
                    message: resData?.message || 'Flutterwave verification returned no data'
                };
            }

            const data = resData.data;
            const isSuccess = String(data.status || '').toLowerCase() === 'successful';
            const isFailed = ['failed', 'cancelled'].includes(String(data.status || '').toLowerCase());

            return {
                success: isSuccess,
                status: isSuccess ? 'success' : (isFailed ? 'failed' : 'pending'),
                reference: typeof data.tx_ref === 'string' ? data.tx_ref : '',
                providerTransactionId: String(data.id || ''),
                amount: Number(data.amount || 0),
                currency: typeof data.currency === 'string' ? data.currency.toUpperCase() : '',
                message: data.processor_response || resData.message || '',
                metadata: data.meta,
                raw: data
            };
        } catch (err) {
            return {
                success: false,
                status: 'pending',
                reference,
                amount: 0,
                currency: 'NGN',
                message: 'Flutterwave verification unavailable; confirmation pending'
            };
        }
    }

    verifyWebhookSignature(headers, rawBody) {
        const signature = headers['verif-hash'];
        if (!signature || !this.webhookSecret) return false;
        return signature === this.webhookSecret;
    }

    normalizeWebhook(payload) {
        const data = payload?.data || {};
        const isSuccess = (payload.status === 'successful' || payload.event === 'charge.completed')
            && String(data.status || '').toLowerCase() === 'successful';

        return {
            eventId: String(data.id || `FLW_${data.tx_ref}_${Date.now()}`),
            eventType: payload.event || 'charge.completed',
            status: isSuccess ? 'success' : 'pending',
            reference: data.tx_ref,
            providerTransactionId: String(data.id || ''),
            amount: Number(data.amount || 0),
            currency: (data.currency || 'NGN').toUpperCase(),
            userId: data.meta?.userId,
            metadata: data.meta || {},
            raw: data
        };
    }

    async testConnection() {
        try {
            this._assertDiagnosticContext('flutterwave');
            const response = await axios.get(`${this.baseUrl}/balances`, {
                headers: { Authorization: `Bearer ${this.secretKey}` },
                timeout: 10000
            });
            if ((!response.status || response.status === 200) && response.data?.status === 'success' && Array.isArray(response.data.data)) {
                return {
                    success: true,
                    message: 'Connected to Flutterwave successfully'
                };
            }
            return { success: false, message: 'Flutterwave test connection failed', upstreamStatus: response.status };
        } catch (err) {
            return { success: false, message: 'Flutterwave test connection failed', upstreamStatus: err.response?.status };
        }
    }
}

module.exports = FlutterwaveAdapter;
