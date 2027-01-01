'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { validateRuntimeConfiguration } = require('../config/runtime');
const { restriction, assertFinancialOperationsAllowed } = require('../config/stagingFinance');

function staging(t) {
    const previous = process.env;
    process.env = { ...previous, NODE_ENV: 'staging', JWT_SECRET: 'offline-test-only',
        MONGO_URI: 'mongodb://127.0.0.1/offline', MONGO_DB_NAME: 'offline', EXPECTED_DB_NAME: 'offline',
        ONBOARDING_ENFORCEMENT_MODE: 'off', PROVIDER_CREDENTIAL_ENCRYPTION_KEY: 'ac'.repeat(32),
        CLIENT_BASE_URL: 'https://app.example', CORS_ORIGIN: 'https://app.example',
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'false', PAYMENT_GATEWAY_ENVIRONMENT: 'test',
        ENABLE_DIVIDEND_CRON: 'true', ENABLE_TRANSACTION_RETRY_CRON: 'true', MAINTENANCE_MODE: 'false' };
    delete process.env.STAGING_FINANCIAL_OPERATIONS_ENABLED;
    t.mock.method(require('dotenv'), 'config', () => ({}));
    t.after(() => { process.env = previous; });
}

test('staging defaults closed; flags still validate; production retains independent controls', t => {
    staging(t);
    const config = validateRuntimeConfiguration();
    assert.equal(config.stagingFinancialOperationsEnabled, false);
    assert.equal(config.enableTransactionRetryCron || config.enableDividendCron, false);
    for (const value of ['', 'yes', '1', 'treu']) {
        process.env.STAGING_FINANCIAL_OPERATIONS_ENABLED = value;
        assert.throws(() => validateRuntimeConfiguration(), /STAGING_FINANCIAL_OPERATIONS_ENABLED/);
        assert.throws(assertFinancialOperationsAllowed, { code: restriction.code });
    }
    process.env.STAGING_FINANCIAL_OPERATIONS_ENABLED = 'true';
    assert.doesNotThrow(assertFinancialOperationsAllowed);
    process.env.STAGING_FINANCIAL_OPERATIONS_ENABLED = 'false';
    process.env.NODE_ENV = 'production';
    assert.throws(() => validateRuntimeConfiguration(), /must be true in production/);
    process.env.PAYMENT_GATEWAY_REQUIRE_LIVE = 'true';
    process.env.PAYMENT_GATEWAY_ENVIRONMENT = 'live';
    assert.equal(validateRuntimeConfiguration().enableDividendCron, true);
    assert.doesNotThrow(assertFinancialOperationsAllowed);
});

test('direct financial services, legacy calls, provisioning and adapters fail before I/O', async t => {
    staging(t);
    const wallet = require('../services/wallet.service');
    const payment = require('../services/paymentGateway.service');
    const purchases = require('../services/purchase.service');
    const accounts = require('../services/virtualAccount.service');
    const cron = t.mock.method(require('node-cron'), 'schedule', () => {});
    require('../utils/dividendCron').startDividendCron();
    require('../cron/transactionRetryCron').startTransactionRetryCron();
    assert.equal(cron.mock.callCount(), 0);
    assert.equal(accounts.scheduleEligibleProvisioning({ userId: 'test' }), false);
    const calls = [
        ...['credit', 'debit', 'freeze', 'unfreeze'].map(method => () => wallet[method]('user', 100)),
        () => payment.initializeFunding({}), () => payment.finalizeFundingCredit({}),
        () => payment.adminSettleProcessing({}), () => payment.verifyFunding('ref'),
        () => payment.recoverGatewayTestReconciliation({}), () => payment.recoverStrandedSettlements(),
        () => payment.routeWebhook('paystack', {}), () => purchases.processPurchase('user', {}),
        () => purchases.resumeUndispatchedPurchase({}), () => purchases.resolveExistingTransaction('ref'),
        () => require('../services/refund.service').processRefund('ref'),
        () => require('../services/broadband.service').purchase({}, {}),
        () => require('../services/investment.service').fulfillSharePurchase('user', 1, 'ref'),
        () => require('../utils/dividendCron').runDividendPayout(),
        () => require('../utils/paystack').initiateTransfer(100, 'recipient'),
        () => require('../utils/monnify').createReservedAccount({}),
        () => require('../utils/flutterwave').initializePayment('fixture@example.test', 100),
        () => require('../utils/vtuService').sendDataPurchase({}, 'fixture'),
        () => accounts.provision({}), () => accounts.provisionEligible(), () => accounts.recoverProvisioning(),
        () => require('../services/notification.service').recoverStaleCredentialSmsDeliveries(),
        ...['vtpass', 'vas2nets', 'universal'].map(name => () => new (require(`../adapters/${name}.adapter`))({}).purchaseData({})),
        ...['paystack', 'monnify', 'flutterwave'].map(name => () => new (require(`../adapters/payment/${name}.adapter`))({}).initializePayment({}))
    ];
    for (const invoke of calls) await assert.rejects(invoke(), { code: restriction.code, statusCode: 403 }, String(invoke));
});

test('real Express wiring: alternate HTTP routes fail closed and staff reads remain available', async t => {
    staging(t);
    const previousName = mongoose.connection.name;
    t.after(() => { mongoose.connection.name = previousName; });
    t.mock.method(mongoose, 'connect', async () => { mongoose.connection.name = 'offline'; });
    t.mock.method(require('../utils/gracefulShutdown'), 'registerShutdownSignals', () => {});
    t.mock.method(require('../services/onboardingConfig.service'), 'initialize', async () => {});
    t.mock.method(require('../services/onboardingConfig.service'), 'getConfig', async () => ({ mode: 'off' }));
    t.mock.method(require('../services/paymentGateway.service'), 'assertDatabaseManagedPaystackReady', async () => true);
    t.mock.method(require('../models/User'), 'findById', role => ({ select: async () => ({ status: true, role }) }));
    t.mock.method(require('../models/Transaction'), 'aggregate', async () => []);
    t.mock.method(require('../models/User'), 'aggregate', async () => []);
    t.mock.method(require('../models/Provider'), 'find', () => ({ sort: async () => [] }));
    const listener = t.mock.method(express.application, 'listen', () => {});
    require('../server');
    await new Promise(resolve => setImmediate(resolve));
    const server = http.createServer(listener.mock.calls[0].this);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const request = (path, role, method = 'GET') => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method, headers: role ? { Authorization: `Bearer ${jwt.sign({ id: role }, process.env.JWT_SECRET, { expiresIn: '7d' })}` } : {}
    });
    for (const path of ['transactions/daily', 'transactions/daily-revenue', 'users/registrations/daily', 'services/top-used']) {
        const url = `/api/admin/stats/${path}`;
        assert.equal((await request(url)).status, 401);
        assert.equal((await request(url, 'user')).status, 403);
        assert.equal((await request(url, 'admin')).status, 200, url);
    }
    assert.equal((await request('/api/admin/providers', 'admin')).status, 200);
    for (const path of ['services', 'settings/business', 'settings/notifications', 'hierarchy/brands', 'hierarchy/pricing-rules',
        'hierarchy/provider-offers', 'hierarchy/purge-noisy-data', 'providers', 'payment-gateways', 'withdrawals/id/process']) {
        const response = await request(`/api/admin/${path}`, 'admin', 'POST');
        assert.equal(response.status, 403, path);
        assert.deepEqual((await response.json()).requiredRoles, ['superAdmin'], path);
    }
    const blocked = async (path, role, method = 'POST') => {
        const response = await request(path, role, method);
        assert.equal(response.status, 403, path);
        assert.deepEqual(await response.json(), restriction, path);
    };
    for (const path of ['/webhooks/paystack', '/api/wallet/paystack/webhook', '/api/paystack/webhook', '/webhooks/monnify',
        '/webhooks/flutterwave', '/api/webhooks/payment/paystack', '/api/webhooks/payment/monnify', '/api/webhooks/payment/flutterwave']) {
        await blocked(path);
    }
    for (const path of ['services/data', 'services/broadband', 'services/transaction/status', 'wallet/fund', 'wallet/transfer',
        'withdrawal', 'monnify/generate-virtual-accounts', 'monnify/initialize', 'paystack/initialize', 'flutterwave/initialize',
        'wallet/virtual-accounts/request', 'wallet/virtual-accounts/paystack', 'investment/buy']) await blocked(`/api/${path}`, 'user');
    await blocked('/api/wallet/verify?reference=offline', 'user', 'GET');
    await blocked('/api/paystack/verify/offline', 'user', 'GET');
    for (const path of ['investment/admin/payout/trigger', 'withdrawal/id/process', 'admin/withdrawals/id/process',
        'admin/users/id/credit', 'admin/users/id/debit', 'admin/business/settlements', 'admin/payment-gateways/reconciliation/resolve',
        'admin/payment-gateways/id/test-monnify-checkout', 'admin/payment-gateways/id/replace-monnify-merchant',
        'admin/payment-gateways/id/recover-monnify-gateway-test']) await blocked(`/api/${path}`, 'superAdmin');
});
