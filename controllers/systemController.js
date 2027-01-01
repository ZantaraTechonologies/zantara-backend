'use strict';

const mongoose = require('mongoose');
const Provider = require('../models/Provider');
const PaymentGateway = require('../models/PaymentGateway');
const { financialOperationsRestricted } = require('../config/stagingFinance');
const { decryptSecretStrict } = require('../utils/crypto');
const { assertGatewayCredentials } = require('../utils/paymentGatewayEligibility');

// Monitoring is passive. Only the explicit adapter tests perform outbound I/O.
function integrationStatus(record, gateway = false) {
    if (!record) return 'unconfigured';
    if (gateway && String(process.env.NODE_ENV).trim().toLowerCase() === 'staging' && record.environment !== 'test') {
        return 'restricted_in_staging';
    }
    const credential = gateway ? record.secretKey : record.apiKey;
    if (!credential || (!gateway && !record.baseUrl)) return 'unconfigured';
    const key = decryptSecretStrict(credential);
    if (!key?.trim() || record.status !== 'active') return 'unhealthy';
    if (gateway) {
        try {
            assertGatewayCredentials({ adapterType: 'paystack', environment: record.environment,
                baseUrl: record.baseUrl, publicKey: record.publicKey, secretKey: key });
        } catch { return 'unhealthy'; }
    }
    return (gateway ? record.lastHealthCheck?.checkedAt : record.lastBalanceCheck) ? 'stale' : 'unverified';
}

exports.getSystemStatus = async (req, res) => {
    const connected = mongoose.connection.readyState === 1;
    try {
        const [provider, gateway] = connected ? await Promise.all([
            Provider.findOne({ adapterType: 'vtpass', status: 'active' }),
            PaymentGateway.findOne({ code: 'paystack' })
        ]) : [];
        const vtpass = connected ? integrationStatus(provider) : 'unverified';
        const paystack = connected ? integrationStatus(gateway, true) : 'unverified';
        res.json({
            success: true,
            status: {
                database: connected ? 'online' : 'offline', server: 'online', vtpass, paystack,
                financialOperations: financialOperationsRestricted() ? 'restricted_in_staging' : 'unverified',
                timestamp: new Date()
            },
            details: {
                database: connected ? 'healthy' : 'unhealthy', server: 'healthy',
                vtpassMessage: `Provider ${vtpass}; use a balance enquiry for a fresh result.`,
                vtpassCheckedAt: provider?.lastBalanceCheck || null,
                paystackCheckedAt: gateway?.lastHealthCheck?.checkedAt || null,
                liveProbePerformed: false
            }
        });
    } catch {
        res.status(503).json({ success: false, message: 'Unable to read integration health. Check database availability.' });
    }
};
