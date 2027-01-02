'use strict';

const assert = require('node:assert');
const test = require('node:test');
const express = require('express');
const securityHeaders = require('../middlewares/securityHeaders');
const publicRoutes = require('../routes');
const { validateRuntimeConfiguration } = require('../config/runtime');
const { assertProductionConfiguration } = require('../config/production');

test('production rejects non-live or unpinned Atlas targets, TLS downgrade, wildcard origins and reused secrets', () => {
    const env = { NODE_ENV: 'production', ENABLE_DIVIDEND_CRON: 'false', ENABLE_TRANSACTION_RETRY_CRON: 'false',
        CLIENT_BASE_URL: 'https://zantara.com.ng', CORS_ORIGIN: 'https://zantara.com.ng', PAYMENT_GATEWAY_REQUIRE_LIVE: 'true',
        PRODUCTION_ATLAS_HOST: 'live.example.mongodb.net', MONGO_URI: 'mongodb+srv://live.example.mongodb.net/zantara_live?w=majority',
        MAIL_USER: 'noreply@example.test', MAIL_PASS: 'fixture', JWT_SECRET: 'a'.repeat(32), RESET_OTP_SECRET: 'b'.repeat(32),
        PHONE_OTP_SECRET: 'c'.repeat(32), EMAIL_OTP_SECRET: 'd'.repeat(32), PROVIDER_CREDENTIAL_ENCRYPTION_KEY: 'e'.repeat(64) };
    const check = (patch, db = 'zantara_live') => {
        const config = { ...env, ...patch };
        assertProductionConfiguration(validateRuntimeConfiguration(config), db, config);
    };
    assert.doesNotThrow(() => check({}));
    for (const db of ['test', 'testing', 'zantara_test', 'zantara-staging', 'dev']) assert.throws(() => check({}, db));
    for (const patch of [{ PRODUCTION_ATLAS_HOST: '' }, { PRODUCTION_ATLAS_HOST: 'other.example.mongodb.net' },
        { MONGO_URI: `${env.MONGO_URI}&tls=false` }, { MONGO_URI: `${env.MONGO_URI}&tlsAllowInvalidCertificates=true` },
        { JWT_SECRET: 'short' }, { RESET_OTP_SECRET: env.JWT_SECRET }, { CORS_ORIGIN: 'https://*.zantara.com.ng' }]) {
        assert.throws(() => check(patch));
    }
});

test('binding defaults preserve hosting behavior and reject invalid ports and addresses', () => {
    const defaults = validateRuntimeConfiguration({});
    assert.equal(defaults.host, undefined);
    assert.equal(defaults.port, 7000);
    for (const HOST of ['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::']) {
        const config = validateRuntimeConfiguration({ HOST, PORT: '65535' });
        assert.equal(config.host, HOST);
        assert.equal(config.port, 65535);
    }
    for (const HOST of ['', ' ', '127.0.0.1:8000', 'https://example.org', '256.1.1.1', '/tmp/socket']) {
        assert.throws(() => validateRuntimeConfiguration({ HOST }), /HOST/);
    }
    for (const PORT of ['', ' ', '0', '-1', '65536', '1.5', '8e3', '8000abc']) {
        assert.throws(() => validateRuntimeConfiguration({ PORT }), /PORT/);
    }
});

test('scheduler choices default off locally and are independently required on deployments', () => {
    for (const NODE_ENV of ['development', 'test', 'staging', 'production']) {
        const local = ['development', 'test'].includes(NODE_ENV);
        const env = {
            NODE_ENV, CLIENT_BASE_URL: 'https://app.example', CORS_ORIGIN: 'https://app.example',
            PAYMENT_GATEWAY_REQUIRE_LIVE: String(NODE_ENV === 'production'),
            ENABLE_DIVIDEND_CRON: 'false', ENABLE_TRANSACTION_RETRY_CRON: 'false'
        };
        for (const name of ['ENABLE_DIVIDEND_CRON', 'ENABLE_TRANSACTION_RETRY_CRON']) {
            const missing = { ...env };
            delete missing[name];
            if (local) {
                const config = validateRuntimeConfiguration(missing);
                assert.equal(config.enableDividendCron, false);
                assert.equal(config.enableTransactionRetryCron, false);
            } else assert.throws(() => validateRuntimeConfiguration(missing), new RegExp(name));
            for (const value of ['', '1', 'yes', 'off']) {
                assert.throws(() => validateRuntimeConfiguration({ ...env, [name]: value }), new RegExp(name));
            }
        }
    }
});

async function withServer(run) {
    const app = express();
    app.use(securityHeaders);
    app.use('/api', publicRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
        const { port } = server.address();
        await run(`http://127.0.0.1:${port}`);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

test('public diagnostics are absent while the minimal API health route remains available', async () => {
    await withServer(async baseUrl => {
        const health = await fetch(`${baseUrl}/api`);
        assert.strictEqual(health.status, 200);
        assert.deepStrictEqual(await health.json(), { message: 'VTU API Ready' });

        for (const path of ['/api/cloudinary-debug', '/api/health-debug']) {
            const response = await fetch(`${baseUrl}${path}`, {
                headers: { Authorization: 'Bearer unauthorized' }
            });
            const body = (await response.text()).toLowerCase();
            assert.strictEqual(response.status, 404);
            for (const forbidden of ['cloudnamevalue', 'secretlength', 'nodenv', 'mongoset', 'apikey', 'apisecret']) {
                assert.ok(!body.includes(forbidden), `${path} disclosed ${forbidden}`);
            }
        }
    });
});

test('API responses receive narrow security headers without transport or CSP policy', async () => {
    await withServer(async baseUrl => {
        const response = await fetch(`${baseUrl}/api`);
        assert.strictEqual(response.headers.get('x-content-type-options'), 'nosniff');
        assert.strictEqual(response.headers.get('x-frame-options'), 'DENY');
        assert.strictEqual(response.headers.get('referrer-policy'), 'no-referrer');
        assert.strictEqual(response.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
        assert.strictEqual(response.headers.get('x-powered-by'), null);
        assert.strictEqual(response.headers.get('content-security-policy'), null);
        assert.strictEqual(response.headers.get('strict-transport-security'), null);
    });
});

test('staging requires explicit HTTPS client, CORS, and payment-mode configuration', () => {
    const config = validateRuntimeConfiguration({
        NODE_ENV: 'staging',
        CLIENT_BASE_URL: 'https://testing.example',
        CORS_ORIGIN: 'https://testing.example, https://admin-testing.example',
        ENABLE_DIVIDEND_CRON: 'false',
        ENABLE_TRANSACTION_RETRY_CRON: 'false',
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'false'
    });
    assert.strictEqual(config.nodeEnv, 'staging');
    assert.deepStrictEqual(config.corsOrigins, ['https://testing.example', 'https://admin-testing.example']);
    assert.strictEqual(config.paymentGatewayRequireLive, false);
    assert.strictEqual(config.paymentGatewayEnvironment, 'test');

    assert.throws(() => validateRuntimeConfiguration({ NODE_ENV: 'staging' }), /CLIENT_BASE_URL/);
    assert.throws(() => validateRuntimeConfiguration({
        NODE_ENV: 'staging',
        CLIENT_BASE_URL: 'http://testing.example',
        CORS_ORIGIN: 'https://testing.example',
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'false'
    }), /HTTPS/);
    assert.throws(() => validateRuntimeConfiguration({
        NODE_ENV: 'staging',
        CLIENT_BASE_URL: 'https://testing.example',
        CORS_ORIGIN: 'https://testing.example',
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'false',
        PAYMENT_GATEWAY_ENVIRONMENT: 'live'
    }), /conflicts/);
});

test('production fails closed unless live gateway enforcement is enabled', () => {
    const base = {
        NODE_ENV: 'production',
        ENABLE_DIVIDEND_CRON: 'true',
        ENABLE_TRANSACTION_RETRY_CRON: 'true',
        CLIENT_BASE_URL: 'https://app.example',
        CORS_ORIGIN: 'https://app.example'
    };
    assert.throws(() => validateRuntimeConfiguration({
        ...base,
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'false'
    }), /must be true in production/);
    assert.strictEqual(validateRuntimeConfiguration({
        ...base,
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'true'
    }).paymentGatewayRequireLive, true);
    assert.throws(() => validateRuntimeConfiguration({
        ...base,
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'true',
        PAYMENT_GATEWAY_ENVIRONMENT: 'test'
    }), /must be live/);
});

test('explicit payment gateway environment accepts only test or live', () => {
    assert.throws(() => validateRuntimeConfiguration({
        NODE_ENV: 'test',
        PAYMENT_GATEWAY_ENVIRONMENT: 'sandbox'
    }), /must be test or live/);
    assert.strictEqual(validateRuntimeConfiguration({
        NODE_ENV: 'test',
        PAYMENT_GATEWAY_ENVIRONMENT: 'test'
    }).paymentGatewayEnvironment, 'test');
    assert.throws(() => validateRuntimeConfiguration({
        NODE_ENV: 'test',
        PAYMENT_GATEWAY_REQUIRE_LIVE: 'true',
        PAYMENT_GATEWAY_ENVIRONMENT: 'test'
    }), /conflicts/);
});
