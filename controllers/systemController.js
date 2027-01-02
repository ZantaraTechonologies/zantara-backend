'use strict';

const mongoose = require('mongoose');
const Provider = require('../models/Provider');
const PaymentGateway = require('../models/PaymentGateway');
const { financialOperationsRestricted } = require('../config/stagingFinance');
const { decryptSecretStrict } = require('../utils/crypto');
const { assertGatewayCredentials } = require('../utils/paymentGatewayEligibility');
const { diagnosticView } = require('../utils/integrationDiagnostic');

// Monitoring is passive. Only the explicit adapter tests perform outbound I/O.
function integrationStatus(record, gateway = false) {
    if (record === undefined) return 'unavailable';
    if (!record) return 'unconfigured';
    if (record.status === 'inactive') return 'inactive';
    if (record.status === 'maintenance') return 'unavailable';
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
    return diagnosticView(record) || record.lastBalanceCheck ? 'stale' : 'unverified';
}

async function findIntegration(model, filter, fields) {
    try {
        let query = model.findOne(filter);
        if (fields && query.select) query = query.select(fields);
        return await query;
    } catch { return undefined; }
}

exports.getSystemStatus = async (req, res) => {
    const connected = mongoose.connection.readyState === 1;
    try {
        const [provider, gateway] = connected ? await Promise.all([
            findIntegration(Provider, { adapterType: 'vtpass', status: 'active' }).then(active =>
                active === null ? findIntegration(Provider, { adapterType: 'vtpass' }) : active),
            findIntegration(PaymentGateway, { code: 'paystack' }, '+virtualAccountMutationVersion')
        ]) : [];
        const vtpass = integrationStatus(provider);
        const paystack = integrationStatus(gateway, true);
        const vendorTest = provider && diagnosticView(provider);
        const gatewayTest = gateway && diagnosticView(gateway);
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
                vtpassCheckedAt: vendorTest?.checkedAt || null,
                vtpassLastSuccessAt: vendorTest?.lastSuccessAt || null,
                paystackCheckedAt: gatewayTest?.checkedAt || null,
                paystackLastSuccessAt: gatewayTest?.lastSuccessAt || null,
                liveProbePerformed: false
            }
        });
    } catch {
        res.status(503).json({ success: false, message: 'Unable to read integration health. Check database availability.' });
    }
};
