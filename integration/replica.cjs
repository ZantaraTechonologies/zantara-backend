'use strict';

// Opt-in real MongoDB test. No URI input, no reuse of an existing database,
// no dotenv loading, no external providers. Only delete our own temporary dbpath.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

if (process.env.NODE_ENV !== 'test' || process.env.MONGO_URI !== '') throw new Error('Use npm run test:replica');
require('dotenv').config = () => ({});
for (const key of ['JWT_SECRET', 'RESET_OTP_SECRET', 'PROVIDER_CREDENTIAL_ENCRYPTION_KEY']) {
    process.env[key] = crypto.randomBytes(32).toString('hex');
}
process.env.PUBLIC_SHAREHOLDING_KYC_HOLD = 'false';
process.env.PAYMENT_GATEWAY_ENVIRONMENT = 'test';
process.env.PAYMENT_GATEWAY_REQUIRE_LIVE = 'false';
const User = require('../models/User');
const Wallet = require('../models/Wallet');
const Ledger = require('../models/WalletLedger');
const Transaction = require('../models/Transaction');
const Payment = require('../models/TransactionStatus');
const Gateway = require('../models/PaymentGateway');
const Event = require('../models/WebhookEvent');
const Withdrawal = require('../models/Withdrawal');
const Provider = require('../models/Provider');
require('../models/Kyc');
require('../models/ShareExitRequest');
require('../models/InvestmentWithdrawal');
const wallet = require('../services/wallet.service');
const payments = require('../services/paymentGateway.service');
const refunds = require('../services/refund.service');
const purchases = require('../services/purchase.service');
const notifications = require('../services/notification.service');
const reset = require('../services/passwordReset.service');
const { recordDiagnostic } = require('../utils/integrationDiagnostic');
const { generateAccessToken } = require('../utils/authTokens');
const { verifyJWT } = require('../middlewares/auth');
const { runDividendPayout } = require('../utils/dividendCron');
const { processWithdrawal } = require('../controllers/withdrawalController');
const { encryptSecret } = require('../utils/crypto');
const key = `sk_test_${crypto.randomBytes(16).toString('hex')}`;
const mockGateway = { code: 'paystack', adapterType: 'paystack', environment: 'test', name: 'Paystack',
    publicKey: 'pk_test_fixture', secretKey: encryptSecret(key), status: 'active', baseUrl: 'https://api.paystack.co' };
const id = () => new mongoose.Types.ObjectId();
let directory, child, exited;
let sequence = 0;
async function customer(fields = {}) {
    const user = await User.create({ name: 'Fixture', status: true, phone: `234805${String(++sequence).padStart(7, '0')}`, ...fields });
    await Wallet.create({ userId: user._id });
    return user;
}
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } });

before(async () => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const host = `127.0.0.1:${server.address().port}`;
    const port = String(server.address().port);
    await new Promise(resolve => server.close(resolve));
    const name = `isolated_${crypto.randomBytes(6).toString('hex')}`;
    directory = await mkdtemp(path.join(tmpdir(), 'zantara-replica-'));
    const binary = process.env.MONGOD_BINARY || 'mongod';
    child = spawn(binary, ['--bind_ip', '127.0.0.1', '--port', port, '--dbpath', directory,
        '--replSet', name, '--oplogSize', '64', '--wiredTigerCacheSizeGB', '0.25'],
    { stdio: 'ignore', windowsHide: true });
    exited = new Promise(resolve => child.once('close', resolve));
    await once(child, 'spawn');
    const local = `mongodb://${host}/${name}`;
    const bootstrap = new mongoose.mongo.MongoClient(`${local}?directConnection=true`, { serverSelectionTimeoutMS: 30000 });
    try {
        const admin = bootstrap.db('admin');
        const status = await admin.command({ serverStatus: 1 });
        assert.equal(Number(status.pid), child.pid, 'Refusing to initialize a different MongoDB process');
        await admin.command({ replSetInitiate: { _id: name, members: [{ _id: 0, host }] } });
        console.log(`Local mongod ${status.version}: owned process verified`);
    } finally { await bootstrap.close(); }
    await mongoose.connect(`${local}?replicaSet=${name}&w=majority`, { autoIndex: false, autoCreate: false });
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    assert.equal(hello.setName, name);
    assert.deepEqual(hello.hosts, [host]);
    assert.equal(hello.isWritablePrimary, true);
    for (const model of Object.values(mongoose.models)) {
        await model.createCollection();
        await model.createIndexes();
    }
    await mongoose.connection.db.createCollection('dividendPayouts');
    for (const method of ['notify', 'sendInApp', 'sendFundingSuccess', 'notifyPurchaseSuccess', 'notifyPurchaseFailure', 'notifyReferralEarned']) {
        notifications[method] = async () => {};
    }
    require('../controllers/auditController').logAction = async () => {};
    await Gateway.create(mockGateway);
}, { timeout: 90000 });

after(async () => {
    await mongoose.disconnect();
    if (child) {
        if (child.pid && child.exitCode === null) child.kill();
        await exited;
    }
    if (directory) await rm(directory, { recursive: true, maxRetries: 5, retryDelay: 250 });
});

test('real unique wallet, idempotency, payment ownership, event and settlement indexes', async () => {
    await require('../config/production').assertFinancialIndexes();
    for (const [model, indexes] of [[Wallet, ['userId_1_unique']], [Ledger, ['settlementKey_1_unique_partial']],
        [Transaction, ['transactionId_1', 'refId_1_unique_partial', 'providerRequestId_1_unique_partial', 'userId_1_idempotencyKey_1_unique_partial']],
        [Payment, ['refId_1', 'confirmedProvider_1_confirmedProviderRef_1_unique_partial']], [Event, ['provider_1_eventId_1']]]) {
        const actual = await model.collection.indexes();
        for (const name of indexes) assert.ok(actual.some(index => index.name === name && index.unique), name);
    }
    const user = await customer();
    await assert.rejects(Wallet.create({ userId: user._id }), { code: 11000 });
});

test('recovery: customer-only, verified address, cooldown, parallel attempt cap, expiry, one consumer and session revocation', async () => {
    for (const fields of [{ role: 'admin' }, { roles: ['user', 'superAdmin'] }, { isEmailVerified: false }, { status: false }]) {
        const user = await customer({ email: `${id()}@example.test`, isEmailVerified: true, ...fields });
        assert.equal(await reset.issueResetChallenge(user.email), null);
    }
    const user = await customer({ email: 'customer@example.test', isEmailVerified: true });
    const oldSession = generateAccessToken(user);
    const attempt = await reset.issueResetChallenge(user.email);
    assert.equal(await reset.issueResetChallenge(user.email), null);
    const wrong = attempt.otp === '999999' ? '000000' : '999999';
    await Promise.allSettled(Array.from({ length: 10 }, () => reset.verifyResetChallenge(user.email, wrong)));
    const record = await User.collection.findOne({ _id: user._id });
    assert.equal(record.passwordResetAttempts, 5);
    assert.notEqual(record.passwordResetOtpDigest, attempt.otp);
    await assert.rejects(reset.verifyResetChallenge(user.email, attempt.otp));
    const reissue = async () => {
        await User.updateOne({ _id: user._id }, { $unset: { passwordResetRequestedAt: 1 } });
        return reset.issueResetChallenge(user.email);
    };
    const expired = await reissue();
    await User.updateOne({ _id: user._id }, { passwordResetExpiresAt: new Date(0) });
    await assert.rejects(reset.verifyResetChallenge(user.email, expired.otp));
    const challenge = await reissue();
    const verified = await Promise.allSettled([1, 2].map(() => reset.verifyResetChallenge(user.email, challenge.otp)));
    assert.equal(verified.filter(item => item.status === 'fulfilled').length, 1);
    const token = verified.find(item => item.status === 'fulfilled').value.resetToken;
    const consume = () => reset.completePasswordReset(token, 'offline fixture password');
    const results = await Promise.allSettled([consume(), consume()]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    await assert.rejects(consume());
    const saved = await User.collection.findOne({ _id: user._id });
    assert.equal(saved.authVersion, 1);
    assert.equal(saved.passwordResetTokenDigest, undefined);
    assert.ok(await require('bcryptjs').compare('offline fixture password', saved.password));
    const res = response();
    await verifyJWT({ headers: { authorization: `Bearer ${oldSession}` } }, res, () => assert.fail('old access allowed'));
    assert.equal(res.statusCode, 401);
});

test('wallet concurrency, insufficient funds, duplicate credit rollback and ledger consistency', async () => {
    const userId = (await customer())._id;
    const credit = () => wallet.credit(userId, 100, 'credit', 'funding', null, null, { settlementKey: 'unique' });
    await credit();
    await assert.rejects(credit(), { code: 11000 });
    for (const value of [-1, Infinity, NaN, 0, 0.001]) await assert.rejects(wallet.credit(userId, value, 'bad', 'test'));
    const debits = await Promise.allSettled([1, 2].map(n => wallet.debit(userId, 70, `d${n}`, 'purchase')));
    assert.equal(debits.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal((await Wallet.findOne({ userId })).balance, 30);
    assert.equal(await Ledger.countDocuments({ userId }), 2);
});

test('a transfer debits amount plus fee, credits the recipient, and survives notification failure', async t => {
    const sender = await customer({ isPinSet: true, transactionPin: await require('bcryptjs').hash('1234', 4) });
    const recipient = await customer();
    await wallet.credit(sender._id, 200, 'transfer-seed', 'fixture');
    t.mock.method(require('../services/settings.service'), 'getSetting', async () => ({ type: 'flat', value: 5 }));
    t.mock.method(notifications, 'sendInApp', async () => { throw new Error('offline'); });
    const transfer = async identifier => {
        const res = response();
        await require('../controllers/walletController').transferMoney({ user: { id: String(sender._id) },
            body: { pin: '1234', identifier, amount: '100.25' } }, res);
        return res;
    };
    assert.equal((await transfer(sender.phone)).statusCode, 400);
    assert.equal((await transfer(recipient.phone)).body.success, true);
    assert.equal((await Wallet.findOne({ userId: sender._id })).balance, 94.75);
    assert.equal((await Wallet.findOne({ userId: recipient._id })).balance, 100.25);
    assert.equal(await Transaction.countDocuments({ type: { $in: ['transfer_in', 'transfer_out'] } }), 2);
    assert.equal(await Ledger.countDocuments({ source: /wallet_transfer/ }), 2);
});

test('refund requires matching owner, reference and original amount, with one winner in a race', async () => {
    const userId = (await customer())._id;
    const tx = await Transaction.create({ transactionId: 'refund-race', userId, refId: 'refund-ref', type: 'data',
        amount: 40, status: 'pending', providerOutcome: 'definitive_failure', dispatchState: 'dispatched' });
    const refund = () => refunds.processRefund(tx._id, 'fixture', { mode: 'provider_failure' });
    await wallet.credit(userId, 100, 'refund-seed', 'fixture');
    await wallet.debit(userId, 30, tx.refId, 'data_purchase', tx._id);
    assert.equal((await refund()).skipped, true);
    await Transaction.updateOne({ _id: tx._id }, { amount: 30, userId: id() });
    assert.equal((await refund()).skipped, true);
    await Transaction.updateOne({ _id: tx._id }, { userId });
    // Transaction references are immutable. Simulate mismatched historical ledger evidence instead.
    await Ledger.updateOne({ transactionId: tx._id }, { reference: 'unrelated' });
    assert.equal((await refund()).skipped, true);
    await Ledger.updateOne({ transactionId: tx._id }, { reference: tx.refId });
    const raced = await Promise.allSettled([refund(), refund()]);
    assert.equal(raced.filter(r => r.value?.success && !r.value.alreadyRefunded).length, 1);
    assert.equal(await Ledger.countDocuments({ userId, source: 'refund' }), 1);
    assert.equal((await Wallet.findOne({ userId })).balance, 100);
});

test('signed payment, forgery, duplicate webhook, cross-owner verification and mismatched amount', async t => {
    const userId = (await customer())._id;
    const refId = 'PAYSTACK-TEST-LOCAL';
    const row = { userId, refId, type: 'funding', provider: 'paystack', expectedCurrency: 'NGN', amountKobo: 50000,
        gatewayConfigSnapshot: mockGateway };
    await Payment.create(row);
    const verification = t.mock.method(require('../adapters/payment/paystack.adapter').prototype, 'verifyPayment', async reference => ({
        status: 'success', success: true, reference, currency: 'NGN', amount: 500, providerTransactionId: '73456', raw: {}
    }));
    const res = response();
    await require('../controllers/walletFundingController').verifyFunding({ user: { id: id() }, query: { reference: refId } }, res);
    assert.equal(res.statusCode, 404);
    const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { id: 73456, status: 'success',
        currency: 'NGN', amount: 50000, reference: refId } }));
    const deliver = signature => payments.routeWebhook('paystack', { headers: { 'x-paystack-signature': signature }, body });
    assert.ok((await deliver('invalid')).status >= 400);
    assert.equal(verification.mock.callCount(), 0);
    const signature = crypto.createHmac('sha512', key).update(body).digest('hex');
    await Promise.all([deliver(signature), deliver(signature)]);
    assert.equal((await deliver(signature)).status, 200);
    assert.equal((await payments.verifyFunding(refId)).status, 'success');
    assert.equal(await Event.countDocuments({ provider: 'paystack', status: 'processed' }), 1);
    await Payment.create({ ...row, refId: 'bad-amount', amountKobo: 90000 });
    await assert.rejects(payments.verifyFunding('bad-amount'), { code: 'PAYMENT_AMOUNT_MISMATCH' });
    assert.equal((await Payment.findOne({ refId: 'bad-amount' })).status, 'reconciliation_required');
    await Payment.create({ ...row, refId: 'reused-id' });
    await assert.rejects(payments.verifyFunding('reused-id'), { code: 'PAYMENT_PROVIDER_TRANSACTION_REUSED' });
    assert.equal((await Payment.findOne({ refId: 'reused-id' })).status, 'reconciliation_required');
    assert.equal((await Wallet.findOne({ userId })).balance, 500);
    assert.equal(await Ledger.countDocuments({ userId }), 1);
});

test('two settlement sweepers claim a stranded payment once', async () => {
    const userId = (await customer())._id;
    const refId = 'PAYSTACK-RECOVER';
    await Payment.create({ userId, refId, type: 'funding', status: 'settlement_pending', provider: 'paystack',
        expectedCurrency: 'NGN', amountKobo: 20000, confirmedCurrency: 'NGN', confirmedAmountKobo: 20000,
        confirmedProvider: 'paystack', confirmedReference: refId, confirmedProviderRef: 'local-recovery',
        settlementLeaseExpiresAt: new Date(0), gatewayConfigSnapshot: mockGateway });
    const results = await Promise.all([payments.recoverStrandedSettlements(), payments.recoverStrandedSettlements()]);
    assert.equal(results[0].settled + results[1].settled, 1);
    assert.equal((await Wallet.findOne({ userId })).balance, 200);
    assert.equal(await Ledger.countDocuments({ userId }), 1);
});

test('real VTU debit, fulfillment, definitive failure refund and uncertain outcome requery without resubmission', async t => {
    const userId = (await customer())._id;
    await wallet.credit(userId, 1000, 'seed', 'fixture');
    const procurement = require('../services/procurement.service');
    t.mock.method(require('../services/pin.service'), 'verifyPin', async () => true);
    t.mock.method(procurement, 'selectBestOffer', async serviceId => ({ _id: id(), serviceId, providerCode: 'local',
        providerId: { _id: id(), adapterType: 'universal', name: 'fixture', status: 'active' } }));
    t.mock.method(procurement, 'resolveProviderServiceCode', () => 'local');
    t.mock.method(require('../services/pricing.service'), 'resolvePricing', async () => ({ salePrice: 100, baseCostPrice: 95 }));
    let calls = 0;
    const buy = (type, outcome) => purchases.processPurchase(userId, { type, amount: 100, expectedPrice: 100,
        serviceId: 'fixture', canonicalService: { _id: id(), code: 'fixture', name: 'Fixture' }, details: {},
        providerCall: async () => { calls++; return outcome; } });
    const success = { success: true, status: 'success', raw: {} };
    for (const type of ['airtime', 'data', 'cable', 'electricity']) {
        const result = await buy(type, { ...success, token: type === 'electricity' ? '12345678901234567890' : undefined });
        assert.equal(result.status, 'success', type);
    }
    const failed = await buy('data', { success: false, outcome: 'definitive_failure', status: 'failed' });
    assert.equal(failed.refunded, true);
    assert.equal((await refunds.processRefund(failed.transactionId, 'retry', { mode: 'provider_failure' })).alreadyRefunded, true);
    const ambiguous = await buy('airtime', { success: false, outcome: 'unknown' });
    assert.equal(ambiguous.status, 'pending');
    await assert.rejects(refunds.processRefund(ambiguous.transactionId, 'unknown', { mode: 'provider_failure' }));
    await purchases.resolveExistingTransaction(ambiguous.transactionId, success, { isRequery: true });
    assert.equal((await Transaction.findById(ambiguous.transactionId)).status, 'success');
    assert.equal(calls, 6);
    assert.equal(await Ledger.countDocuments({ userId, source: 'refund' }), 1);
    assert.equal((await Wallet.findOne({ userId })).balance, 500);
});

test('duplicate withdrawal approval consumes frozen funds only once', async () => {
    const userId = (await customer())._id;
    await wallet.credit(userId, 500, 'start', 'fixture');
    await wallet.freeze(userId, 110, 'withdraw', 'withdrawal_request');
    const row = await Withdrawal.create({ userId, amount: 100, fee: 10, totalDebit: 110,
        bankName: 'fixture', accountName: 'fixture', accountNumber: '0000000000', reference: 'withdraw' });
    const approve = async () => {
        const res = response();
        await processWithdrawal({ params: { id: row._id }, body: { action: 'approve' }, user: { id: id(), name: 'fixture' } }, res);
        return res.statusCode;
    };
    assert.deepEqual((await Promise.all([approve(), approve()])).sort(), [200, 409]);
    const saved = await Wallet.findOne({ userId });
    assert.equal(saved.frozen, 0);
    assert.equal(saved.balance, 390);
    assert.equal(await Ledger.countDocuments({ userId, source: 'withdrawal_payout' }), 1);
});

test('share purchase replay and concurrent Lagos dividend payout commit one monthly credit', async () => {
    const userId = (await customer())._id;
    const invest = () => require('../services/investment.service').fulfillSharePurchase(userId, 1, 'SHARE-FIXTURE');
    assert.equal((await invest()).qtyPurchased, 1);
    assert.equal((await invest()).message, 'Already processed');
    await Transaction.create({ transactionId: 'fixture-profit', type: 'data', userId, status: 'success',
        netProfitAfterCommission: 1000, createdAt: new Date('2020-02-12T09:00:00Z') });
    const run = () => runDividendPayout(new Date('2020-03-01T00:00:00Z'));
    const results = await Promise.all([run(), run()]);
    assert.equal(results.filter(r => r.success).length, 1);
    assert.equal((await User.findById(userId)).dividendBalance, 200);
    assert.equal(await Transaction.countDocuments({ userId, type: 'dividend_credit' }), 1);
});

test('diagnostic timestamps survive failure and reject obsolete probes', async () => {
    const provider = await Provider.create({ name: 'test', baseUrl: 'https://fixture.example', apiKey: encryptSecret('fixture') });
    const ok = await recordDiagnostic(Provider, provider, { success: true });
    const reloaded = await Provider.findById(provider._id);
    const failure = await recordDiagnostic(Provider, reloaded, { success: false });
    assert.deepEqual(failure.lastSuccessAt, ok.checkedAt);
    assert.equal(failure.status, 'offline');
    await Provider.updateOne({ _id: provider._id }, { $inc: { routingVersion: 1 } });
    assert.equal(await recordDiagnostic(Provider, provider, { success: true }), null);
    const gateway = await Gateway.findOne({ code: 'paystack' }).select('+virtualAccountMutationVersion');
    const previous = await recordDiagnostic(Gateway, gateway, { success: true });
    const current = await Gateway.findById(gateway._id).select('+virtualAccountMutationVersion');
    const failed = await recordDiagnostic(Gateway, current, { success: false });
    assert.equal(failed.status, 'offline');
    assert.deepEqual(failed.lastSuccessAt, previous.checkedAt);
    await Gateway.updateOne({ _id: gateway._id }, { $inc: { virtualAccountMutationVersion: 1 } });
    const rotated = await Gateway.findById(gateway._id).select('+virtualAccountMutationVersion');
    assert.equal(require('../utils/integrationDiagnostic').diagnosticView(rotated), null);
});
