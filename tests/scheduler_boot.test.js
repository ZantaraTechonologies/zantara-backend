'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const cron = require('node-cron');

test('boot binds the configured address and starts only the selected jobs after readiness', async t => {
    const original = process.env;
    const name = mongoose.connection.name;
    process.env = {
        ...original, NODE_ENV: 'staging', MONGO_URI: 'mongodb://127.0.0.1/offline',
        MONGO_DB_NAME: 'offline', EXPECTED_DB_NAME: 'offline', HOST: '127.0.0.1', PORT: '8123',
        CLIENT_BASE_URL: 'https://app.example', CORS_ORIGIN: 'https://app.example',
        ONBOARDING_ENFORCEMENT_MODE: 'observe', PROVIDER_CREDENTIAL_ENCRYPTION_KEY: 'ab'.repeat(32),
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'false', PAYMENT_GATEWAY_ENVIRONMENT: 'test'
    };
    t.after(() => {
        process.env = original;
        mongoose.connection.name = name;
        delete require.cache[require.resolve('../server')];
    });
    t.mock.method(require('dotenv'), 'config', () => ({}));
    t.mock.method(require('../utils/gracefulShutdown'), 'registerShutdownSignals', () => {});
    t.mock.method(mongoose, 'connect', async () => { mongoose.connection.name = 'offline'; });
    t.mock.method(require('../services/onboardingConfig.service'), 'initialize', async () => {});
    const payments = require('../services/paymentGateway.service');
    const notifications = require('../services/notification.service');
    const accounts = require('../services/virtualAccount.service');
    const checks = t.mock.method(payments, 'assertDatabaseManagedPaystackReady', async () => true);
    const calls = [];
    t.mock.method(payments, 'recoverStrandedSettlements', async () => calls.push('settlements'));
    t.mock.method(notifications, 'recoverStaleCredentialSmsDeliveries', async () => calls.push('sms'));
    t.mock.method(accounts, 'recoverProvisioning', async () => { calls.push('accounts'); return { skipped: true }; });
    const jobs = [];
    t.mock.method(cron, 'schedule', (expression, tick, options) => jobs.push({ expression, tick, options }));
    require('../cron/transactionRetryCron');
    require('../utils/dividendCron');
    assert.equal(jobs.length, 0);
    let listener;
    t.mock.method(express.application, 'listen', (options, ready) => { listener = { options, ready }; });
    for (const [dividends, recovery, restricted = false] of [[false, false, true], [false, false], [true, false], [false, true], [true, true]]) {
        process.env.STAGING_FINANCIAL_OPERATIONS_ENABLED = String(!restricted);
        process.env.ENABLE_DIVIDEND_CRON = String(dividends || restricted);
        process.env.ENABLE_TRANSACTION_RETRY_CRON = String(recovery || restricted);
        calls.length = jobs.length = 0;
        listener = null;
        delete require.cache[require.resolve('../server')];
        require('../server');
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(listener.options, { host: '127.0.0.1', port: 8123 });
        assert.equal(jobs.length, 0);
        listener.ready();
        assert.equal(jobs.length, Number(dividends) + Number(recovery));
        assert.equal(Boolean(notifications.credentialSmsRetriesEnabled), recovery);
        assert.equal(jobs.some(job => job.expression === '0 0 * * *'), dividends);
        assert.deepEqual(calls, []);
        const retry = jobs.find(job => job.expression === '*/5 * * * *');
        if (retry) {
            assert.equal(retry.options.noOverlap, true);
            await retry.tick();
        }
        assert.deepEqual(calls, recovery ? ['settlements', 'sms', 'accounts'] : []);
    }
    assert.equal(checks.mock.callCount(), 5);
});
