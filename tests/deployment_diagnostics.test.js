'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const axios = require('axios');
const mongoose = require('mongoose');
const Provider = require('../models/Provider');
const PaymentGateway = require('../models/PaymentGateway');
const Universal = require('../adapters/universal.adapter');
const { transportOptions, providerBase } = require('../utils/outbound');
const { serializeProvider, validateMetadata } = require('../utils/providerSerializer');
const { sanitizePaymentGateway } = require('../utils/paymentGatewaySerializer');
const { hasExactMonnifyEligibility } = require('../utils/paymentGatewayEligibility');
const { encryptSecret } = require('../utils/crypto');
const service = require('../services/provider.service');

function staging(t) {
    const previous = process.env;
    process.env = { ...previous, NODE_ENV: 'staging', PROVIDER_CREDENTIAL_ENCRYPTION_KEY: 'cd'.repeat(32),
        PAYMENT_GATEWAY_ENVIRONMENT: 'test', PAYMENT_GATEWAY_REQUIRE_LIVE: 'false' };
    t.mock.method(require('dotenv'), 'config', () => ({}));
    t.after(() => { process.env = previous; });
}

function response() {
    return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
}

test('deployed transports reject non-public literals, redirects, cross-origin credentials and mixed DNS', async t => {
    staging(t);
    for (const env of ['staging', 'production']) {
        process.env.NODE_ENV = env;
        for (const host of ['localhost', '10.1.1.2', '127.1', '0x7f000001', '192.168.2.1', '169.254.169.254',
            'metadata.google.internal', '100.100.100.200', '172.31.10.1', '[::1]', '[::ffff:127.0.0.1]', '[fc00::1]', '[fe80::1]']) {
            assert.throws(() => providerBase(`https://${host}/api`), { code: 'UNSAFE_PROVIDER_DESTINATION' }, host);
        }
        assert.throws(() => providerBase('http://api.example.com/'));
        assert.throws(() => providerBase('https://api.example.com/?action=pay'));
        assert.throws(() => transportOptions('https://elsewhere.example', 'https://vendor.example'));
    }
    const config = transportOptions('https://vendor.example/balance');
    assert.equal(config.maxRedirects, 0);
    assert.equal(config.proxy, false);
    const records = [{ address: '8.8.8.8', family: 4 }];
    t.mock.method(dns, 'lookup', (host, options, cb) => cb(null, records));
    const lookup = () => new Promise((resolve, reject) => config.lookup('vendor.example', { all: true },
        (err, addresses) => err ? reject(err) : resolve(addresses)));
    assert.deepEqual(await lookup(), records);
    records.push({ address: '10.0.0.1', family: 4 });
    await assert.rejects(lookup(), { code: 'UNSAFE_PROVIDER_DESTINATION' });
});

test('Universal diagnostic dispatch cannot alias purchase operations or forward credentials', async t => {
    staging(t);
    const previous = axios.defaults.adapter;
    t.after(() => { axios.defaults.adapter = previous; });
    const requests = [];
    axios.defaults.adapter = async config => { requests.push(config); return { status: 302, headers: { location: 'https://127.0.0.1/' } }; };
    const adapter = new Universal({ baseUrl: 'https://vendor.example/api', apiKey: 'fixture', metadata: {
        authHeaderName: 'Authorization', authHeaderValue: 'Bearer {{apiKey}}', purchaseUrl: '/wallet'
    } });
    for (const url of ['/wallet', '/pay', '/withdraw', '/purchase/balance', '/balances?action=pay',
        'https://elsewhere.example/balance', 'https://169.254.169.254/balance', '/{{apiKey}}/balance']) {
        adapter.metadata.balanceUrl = url;
        assert.equal((await adapter.checkBalance()).success, false, url);
    }
    adapter.metadata.balanceUrl = '/balance';
    adapter.metadata.balanceMethod = 'DELETE';
    await adapter.checkBalance();
    adapter.metadata.balanceMethod = 'POST';
    adapter.metadata.balanceBody = { action: 'transfer' };
    await adapter.checkBalance();
    assert.equal(requests.length, 0);
    adapter.metadata.balanceBody = { email: 'fixture@example.com' };
    assert.equal((await adapter.checkBalance()).success, false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].maxRedirects, 0);
    assert.equal(typeof requests[0].lookup, 'function');
    assert.throws(() => validateMetadata({ authHeaderName: 'Host' }));
});

test('strict credential indicators, safe metadata and historical health omit upstream secrets', async t => {
    staging(t);
    const credential = encryptSecret('fixture-secret');
    const doc = { adapterType: 'monnify', publicKey: 'MK_TEST_private', apiKey: 'enc:v1:invalid',
        secretKey: credential, webhookSecret: 'legacy-plaintext', baseUrl: 'https://vendor.example/?key=private',
        metadata: { password: 'private', balanceUrl: '/balance?key=private', balanceBody: { key: 'private' },
            successValue: 'fixture-secret', fieldMap: { phone: 'enc:v1:invalid' }, contractCode: '12345',
            checkoutValidation: { status: 'verified', leaseToken: 'private', headers: { Authorization: 'private' } } },
        lastHealthCheck: { status: 'online', checkedAt: new Date(), message: 'private' } };
    const provider = serializeProvider(doc);
    const gateway = sanitizePaymentGateway(doc);
    assert.equal(provider.apiKeyConfigured, true);
    assert.equal(provider.apiKeyValid, false);
    assert.equal(gateway.secretKeyValid, true);
    assert.equal(gateway.webhookSecretConfigured, true);
    assert.equal(gateway.webhookSecretValid, false);
    assert.equal(gateway.lastHealthCheck.freshness, 'stale');
    assert.equal(gateway.metadata.checkoutValidation.status, 'verified');
    assert.doesNotMatch(JSON.stringify(gateway), /private|enc:v1:|fixture-secret|legacy-plaintext/);
    assert.doesNotMatch(JSON.stringify(provider.metadata), /private|enc:v1:|fixture-secret|legacy-plaintext/);
    process.env.PROVIDER_CREDENTIAL_ENCRYPTION_KEY = 'ee'.repeat(32);
    assert.equal(sanitizePaymentGateway(doc).secretKeyValid, false);
    t.mock.method(Provider, 'findOne', async () => ({ ...doc, status: 'active', adapterType: 'universal', apiKey: credential }));
    await assert.rejects(service.getAdapterInstance('fixture'), /credential unavailable/);
});

test('balance cache distinguishes no measurement, stale, valid zero and malformed results', async t => {
    staging(t);
    const provider = { _id: 'fixture', name: 'test', balance: 0 };
    let result = { success: false, balance: 0 };
    t.mock.method(service, 'getAdapterInstance', async () => ({ checkBalance: async () => result }));
    const writes = t.mock.method(Provider, 'updateOne', async () => ({ matchedCount: 1 }));
    assert.equal((await service.refreshBalance(provider)).balance, null);
    provider.balance = 42;
    provider.lastBalanceCheck = new Date(0);
    result = { success: true, balance: NaN };
    assert.equal((await service.refreshBalance(provider)).balanceStatus, 'stale');
    assert.equal(provider.balance, 42);
    assert.equal(writes.mock.callCount(), 0);
    result = { success: true, balance: 0 };
    assert.equal((await service.refreshBalance(provider)).balanceStatus, 'fresh');
    assert.equal(provider.balance, 0);
    assert.equal(writes.mock.callCount(), 1);
});

test('HTTP access denial is reachable but never authenticated or functional', async t => {
    staging(t);
    const provider = { name: 'fixture', baseUrl: 'https://vendor.example', adapterType: 'universal',
        status: 'active', apiKey: encryptSecret('fixture'), metadata: {} };
    t.mock.method(Provider, 'findById', async () => provider);
    t.mock.method(Provider, 'updateOne', async () => ({ matchedCount: 1 }));
    for (const status of [401, 403]) {
        const head = t.mock.method(axios, 'head', async () => ({ status }));
        const res = response();
        await require('../controllers/providerController').testProviderConnection({ params: { id: 'fixture' } }, res);
        assert.equal(res.body.reachable, true);
        assert.equal(res.body.authenticated, false);
        assert.equal(res.body.functional, false);
        assert.equal(res.body.success, false);
        head.mock.restore();
    }
});

test('gateway probes reject live staging configuration and never grant merchant eligibility', async t => {
    staging(t);
    const doc = { code: 'monnify', adapterType: 'monnify', environment: 'live', status: 'inactive',
        baseUrl: 'https://api.monnify.com', publicKey: 'MK_LIVE_fixture', secretKey: encryptSecret('fixture') };
    t.mock.method(PaymentGateway, 'findById', async () => doc);
    const http = t.mock.method(axios, 'post', async () => assert.fail('unexpected request'));
    const res = response();
    await require('../controllers/adminPaymentGatewayController').testGatewayConnection({ params: { id: 'fixture' } }, res);
    assert.equal(res.statusCode, 403);
    assert.equal(http.mock.callCount(), 0);
    assert.equal(hasExactMonnifyEligibility(doc), false);
    const evidence = { gatewayId: 'fixture', reference: 'ref', providerTransactionId: 'ref1', provider: 'monnify',
        amountKobo: 100, configurationVersion: 0, currency: 'NGN', environment: 'live', verifiedAt: new Date() };
    doc._id = 'fixture';
    doc.metadata = { checkoutValidation: { ...evidence, status: 'verified', expiresAt: new Date(0) },
        customerFundingEligibility: { ...evidence, status: 'eligible' } };
    assert.equal(hasExactMonnifyEligibility(doc), false);
});

test('monitoring is passive and never treats cached checks as fresh', async t => {
    staging(t);
    const original = mongoose.connection.readyState;
    mongoose.connection.readyState = 1;
    t.after(() => { mongoose.connection.readyState = original; });
    const vendor = { status: 'active', baseUrl: 'https://sandbox.vtpass.com/api', apiKey: encryptSecret('fixture') };
    t.mock.method(Provider, 'findOne', async () => vendor);
    t.mock.method(PaymentGateway, 'findOne', async () => null);
    const { getSystemStatus } = require('../controllers/systemController');
    const res = response();
    await getSystemStatus({}, res);
    assert.equal(res.body.status.vtpass, 'unverified');
    assert.equal(res.body.status.paystack, 'unconfigured');
    vendor.lastBalanceCheck = new Date();
    await getSystemStatus({}, res);
    assert.equal(res.body.status.vtpass, 'stale');
    assert.equal(res.body.details.liveProbePerformed, false);
    assert.equal(res.body.status.financialOperations, 'restricted_in_staging');
    vendor.status = 'inactive';
    await getSystemStatus({}, res);
    assert.equal(res.body.status.vtpass, 'inactive');
    vendor.status = 'maintenance';
    await getSystemStatus({}, res);
    assert.equal(res.body.status.vtpass, 'unavailable');
    vendor.status = 'active';
    vendor.apiKey = 'enc:v1:invalid';
    await getSystemStatus({}, res);
    assert.equal(res.body.status.vtpass, 'unhealthy');
});

test('public restriction indication uses the server policy and exposes no credentials', async t => {
    staging(t);
    t.mock.method(require('../services/settings.service'), 'getSetting', async (key, fallback) => fallback);
    const handler = require('../routes/settings').stack.find(layer => layer.route?.path === '/public').route.stack[0].handle;
    const res = response();
    await handler({}, res);
    assert.equal(res.body.data.FINANCIAL_OPERATIONS_RESTRICTED, true);
    assert.doesNotMatch(JSON.stringify(res.body), /MONGO_URI|PAYMENT_GATEWAY|SECRET|ENCRYPTION_KEY/);
    process.env.NODE_ENV = 'production';
    await handler({}, res);
    assert.equal(res.body.data.FINANCIAL_OPERATIONS_RESTRICTED, false);
});

test('editing one supported provider field retains private historical metadata without exposing it', async t => {
    const doc = { _id: 'fixture', adapterType: 'universal', metadata: { legacyPrivate: 'omitted',
        balanceBody: { email: 'fixture@example.test' }, queryBody: { channel: 'web' } },
        markModified() {}, async save() {} };
    t.mock.method(Provider, 'findById', async () => doc);
    t.mock.method(require('../models/Transaction'), 'countDocuments', async () => 0);
    t.mock.method(require('../services/broadbandReadiness.service'), 'assertProviderMutationSafe', async () => {});
    t.mock.method(require('../models/AuditLog'), 'create', async () => {});
    const res = response();
    await require('../controllers/providerController').updateProvider({ params: { id: 'fixture' }, headers: {},
        user: { id: 'fixture' }, body: { metadata: { balancePath: 'account.balance' } } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(doc.metadata.legacyPrivate, 'omitted');
    assert.equal(res.body.data.metadata.legacyPrivate, undefined);
    assert.equal(doc.metadata.balancePath, 'account.balance');
    assert.equal(doc.metadata.queryBody.channel, 'web');
});
