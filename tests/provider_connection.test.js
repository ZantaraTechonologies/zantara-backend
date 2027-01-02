const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const Provider = require('../models/Provider');
const UniversalAdapter = require('../adapters/universal.adapter');
const { testProviderConnection } = require('../controllers/providerController');
const { encryptSecret } = require('../utils/crypto');
const { validateMetadata, sanitizeMetadata, serializeProvider } = require('../utils/providerSerializer');

const apiKey = 'test-wallet-key+/=';
const secretKey = 'test-private-credential';
const publicKey = 'test-public-credential';
const baseUrl = 'https://simhosting.ogdams.ng/api/v1';
const balanceUrl = `${baseUrl}/get/balances`;
const bearer = { authHeaderName: 'Authorization', authHeaderValue: 'Bearer {{apiKey}}' };
const ogdams = { ...bearer, balanceUrl: '/get/balances', balancePath: 'data.msg.mainBalance' };
const autopilot = {
    name: 'Autopilot', baseUrl: 'https://autopilotng.com/api/live/',
    metadata: {
        ...bearer, balanceUrl: '/v1/load/wallet-balance', balanceMethod: 'POST',
        balanceBody: { email: 'wallet@example.com' }, balancePath: 'data.product.wallet'
    }
};

// Intercept at Axios's transport boundary, after header resolution and request transforms.
function intercept(t, respond) {
    const original = axios.defaults.adapter;
    t.after(() => { axios.defaults.adapter = original; });
    const requests = [];
    axios.defaults.adapter = async config => {
        requests.push(config);
        return respond(config);
    };
    return requests;
}

function setup(t, overrides = {}) {
    const provider = {
        name: 'Ogdams', adapterType: 'universal', status: 'active', baseUrl: `${baseUrl}/`,
        apiKey: encryptSecret(apiKey), secretKey: encryptSecret(secretKey), publicKey,
        metadata: ogdams, ...overrides
    };
    provider.metadata = new Map(Object.entries(sanitizeMetadata(validateMetadata(provider.metadata))));
    t.mock.method(Provider, 'findById', async () => provider);
    t.mock.method(Provider, 'updateOne', async () => ({ matchedCount: 1 }));
    return provider;
}

async function probe() {
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; }
    };
    await testProviderConnection({ params: { id: 'provider-id' } }, res);
    assert.equal(res.statusCode, 200);
    for (const credential of [apiKey, encodeURIComponent(apiKey), secretKey, publicKey, 'enc:v1:']) {
        assert.ok(!JSON.stringify(res.body).includes(credential));
    }
    return res.body;
}

test('Autopilot connection probe posts only the registered email and reads data.product.wallet', async t => {
    const provider = setup(t, autopilot);
    const requests = intercept(t, () => ({
        status: 200, data: { status: true, code: 200, data: { product: { wallet: '82318.60' } } }
    }));
    const result = await probe();
    assert.equal(result.success, true);
    assert.equal(result.mode, 'balance');
    assert.ok(result.message.includes(`₦${(82318.60).toLocaleString()}`));
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.url, 'https://autopilotng.com/api/live/v1/load/wallet-balance');
    assert.equal(request.method, 'post');
    assert.equal(request.headers.get('Authorization'), `Bearer ${apiKey}`);
    assert.equal(request.headers.get('Accept'), 'application/json');
    assert.equal(request.headers.get('Content-Type'), 'application/json');
    assert.equal(request.params, undefined);
    assert.deepEqual(JSON.parse(request.data), { email: 'wallet@example.com' });
    assert.deepEqual(serializeProvider(provider).metadata.balanceBody, { email: 'wallet@example.com' });
});

test('Autopilot error feedback removes echoed email and credentials', async t => {
    setup(t, autopilot);
    intercept(t, () => {
        throw new axios.AxiosError('request rejected', 'ERR_BAD_REQUEST', null, null, {
            status: 424, data: { data: { message: `Unknown account wallet@example.com ${apiKey}` } }
        });
    });
    const result = await probe();
    assert.equal(result.success, false);
    assert.match(result.message, /HTTP 424: Unknown account/);
    assert.doesNotMatch(JSON.stringify(result), /wallet@example\.com/);
});

test('Configured fields are endpoint-specific; runtime mappings take priority and GET never leaks body fields', async t => {
    const metadata = validateMetadata({
        ...autopilot.metadata, balanceMethod: 'GET',
        variationsUrl: '/plans', variationsMethod: 'POST', variationsBody: { networkId: 1, enabled: true },
        queryUrl: '/status', queryBody: { channel: 'web', ref: 'static' }, queryFieldMap: { request_id: 'ref' },
        verifyUrl: '/verify', verifyBody: { region: 'NG', customer: 'static' }, fieldMap: { phone: 'customer' }
    });
    const adapter = new UniversalAdapter({ baseUrl, apiKey, metadata });
    const requests = intercept(t, () => ({ status: 200, data: { status: 'success', data: { product: { wallet: 0 } } } }));
    await adapter.checkBalance();
    await adapter.fetchVariations('mtn');
    await adapter.queryTransaction('dynamic-ref');
    await adapter.verifyMerchant({ phone: '08000000000' });
    adapter.metadata.queryMethod = 'GET';
    await adapter.queryTransaction('query-ref');
    assert.equal(requests.length, 5);
    assert.equal(requests[0].data, undefined);
    assert.equal(requests[0].params, undefined);
    assert.deepEqual(JSON.parse(requests[1].data), { networkId: 1, enabled: true });
    assert.deepEqual(JSON.parse(requests[2].data), { channel: 'web', ref: 'dynamic-ref' });
    assert.deepEqual(JSON.parse(requests[3].data), { region: 'NG', customer: '08000000000' });
    assert.equal(requests[4].data, undefined);
    assert.deepEqual(requests[4].params, { ref: 'query-ref' });
});

test('Unsafe bodies fail validation, are omitted on read and cannot be dispatched from legacy records', async t => {
    const requests = intercept(t, () => ({ status: 200, data: { balance: 1 } }));
    for (const balanceBody of [
        'not an object', [], { nested: { token: 'secret' } }, { items: ['a'] }, { email: 'invalid' },
        { api_key: 'hidden' }, { 'X-API-Key': 'hidden' }, { authorization: 'hidden' }, { password: 'hidden' },
        { param: 'Bearer hidden' }, { param: '{{apiKey}}' }, { param: '{{config}}' }, { param: 'x\r\ny' },
        JSON.parse('{"__proto__":"unsafe"}'), { constructor: 'unsafe' }, { $set: 'unsafe' },
        { 'some.field': true }, { long: 'a'.repeat(513) }, { amount: Infinity }
    ]) {
        const metadata = { balanceMethod: 'POST', balanceBody };
        assert.throws(() => validateMetadata(metadata), /balanceBody/);
        assert.equal(sanitizeMetadata(metadata).balanceBody, undefined);
        const adapter = new UniversalAdapter({ baseUrl, apiKey, metadata });
        assert.equal((await adapter.checkBalance()).success, false);
    }
    assert.equal(requests.length, 0);
    assert.throws(() => validateMetadata({ arbitraryBody: {} }), /Unsupported metadata key/);
});

test('QuicklySIM keeps the exact Token template in metadata and substitutes only on the server', async t => {
    const provider = setup(t, {
        name: 'QuicklySIM', baseUrl: 'https://quicklysim.example',
        metadata: { authHeaderName: 'Authorization', authHeaderValue: 'Token {{apiKey}}', balanceUrl: '/wallet' }
    });
    const requests = intercept(t, () => ({ status: 200, data: { balance: 42 } }));
    assert.equal((await probe()).success, true);
    assert.equal(requests[0].headers.get('Authorization'), `Token ${apiKey}`);
    assert.equal(serializeProvider(provider).metadata.authHeaderValue, 'Token {{apiKey}}');
    assert.ok(!JSON.stringify(serializeProvider(provider)).includes(apiKey));
});

for (const endpoint of ['/get/balances', '/api/v1/get/balances', balanceUrl]) {
    test(`Ogdams sends one authenticated GET for ${endpoint} and reads the main wallet`, async t => {
        setup(t, { metadata: { ...ogdams, method: 'POST', balanceUrl: endpoint } });
        const requests = intercept(t, () => ({
            status: 200,
            data: { status: true, code: 200, data: { msg: { mainBalance: '25000.50', vtuMtn: '0.00' }, ref: null } }
        }));
        const result = await probe();
        assert.equal(requests.length, 1);
        const [request] = requests;
        assert.equal(request.url, balanceUrl);
        assert.equal(request.method, 'get');
        assert.equal(request.headers.get('Authorization'), `Bearer ${apiKey}`);
        assert.equal(request.data, undefined);
        assert.equal(request.params, undefined);
        assert.equal(result.success, true);
        assert.equal(result.mode, 'balance');
        assert.ok(result.message.includes(`₦${(25000.5).toLocaleString()}`));
    });
}

test('Universal balance accepts numeric amounts and real zero, rejects missing or malformed amounts', async t => {
    let mainBalance;
    intercept(t, () => ({ status: 200, data: { data: { msg: { mainBalance } } } }));
    const adapter = new UniversalAdapter({ baseUrl, apiKey, metadata: ogdams });
    for (const [value, expected] of [[0, 0], ['0.00', 0], [13.75, 13.75], [' 25,000.50 ', 25000.5]]) {
        mainBalance = value;
        const result = await adapter.checkBalance();
        assert.equal(result.success, true);
        assert.equal(result.balance, expected);
    }
    for (mainBalance of [undefined, null, '', ' ', false, [], {}, '25,00', '10 NGN', Infinity, '9'.repeat(400)]) {
        const result = await adapter.checkBalance();
        assert.equal(result.success, false);
        assert.match(result.message, /missing or invalid balance/i);
    }
});

test('Ogdams HTTP 424 preserves the nested reason and strips reflected credentials, headers and config', async t => {
    setup(t);
    intercept(t, config => {
        const msg = `Wallet unavailable\r\nAuthorization: Bearer ${apiKey} ${secretKey} ${publicKey} ${encodeURIComponent(apiKey)} Token reflected-value`;
        throw new axios.AxiosError('unsafe transport details', 'ERR_BAD_REQUEST', config, null, {
            status: 424, headers: { 'X-Private': 'sensitive-header' }, config,
            data: { status: false, code: 424, data: { msg, ref: 'private-reference' } }
        });
    });
    const result = await probe();
    assert.equal(result.success, false);
    assert.equal(result.mode, 'balance');
    assert.equal(result.upstreamStatus, 424);
    assert.match(result.message, /HTTP 424: Wallet unavailable/);
    assert.doesNotMatch(result.message, /[\r\n]|Authorization|Bearer|Token|reflected-value/i);
    assert.doesNotMatch(JSON.stringify(result), /sensitive-header|private-reference|unsafe transport details|config/);
});

test('A provider rejection on HTTP 200 overrides any balance and retains the actual HTTP status', async t => {
    setup(t);
    intercept(t, () => ({
        status: 200, data: { status: false, code: 424, message: 'Access denied', data: { msg: { mainBalance: 0 } } }
    }));
    const result = await probe();
    assert.equal(result.success, false);
    assert.equal(result.upstreamStatus, 200);
    assert.match(result.message, /HTTP 200: Access denied/);
});

test('Transport errors cannot leak request details or fabricate an upstream status', async t => {
    setup(t);
    intercept(t, () => { throw new Error(`debug request: ${apiKey}`); });
    const result = await probe();
    assert.equal(result.success, false);
    assert.equal(result.upstreamStatus, undefined);
    assert.doesNotMatch(result.message, /debug request/);
});

test('VTPass still uses only api-key and public-key for its native GET balance request', async t => {
    setup(t, { name: 'VTPass', adapterType: 'vtpass', baseUrl: 'https://sandbox.vtpass.com/api/', metadata: {} });
    const requests = intercept(t, () => ({ status: 200, data: { code: '000', contents: { balance: '123.50' } } }));
    const result = await probe();
    assert.equal(result.success, true);
    assert.ok(result.message.includes((123.5).toLocaleString()));
    const [request] = requests;
    assert.equal(request.url, 'https://sandbox.vtpass.com/api/balance');
    assert.equal(request.method, 'get');
    assert.equal(request.headers.get('api-key'), apiKey);
    assert.equal(request.headers.get('public-key'), publicKey);
    assert.equal(request.headers.has('secret-key'), false);
    assert.equal(request.headers.has('Authorization'), false);
});

test('SMEPlug still uses Bearer authentication and a top-level numeric balance', async t => {
    setup(t, {
        name: 'SMEPlug', baseUrl: 'https://smeplug.ng/api/v1',
        metadata: { ...bearer, balanceUrl: '/account/balance', balanceMethod: 'GET' }
    });
    const requests = intercept(t, () => ({ status: 200, data: { balance: 3229.12 } }));
    const result = await probe();
    assert.equal(result.success, true);
    assert.ok(result.message.includes((3229.12).toLocaleString()));
    const [request] = requests;
    assert.equal(request.method, 'get');
    assert.equal(request.url, 'https://smeplug.ng/api/v1/account/balance');
    assert.equal(request.headers.get('Authorization'), `Bearer ${apiKey}`);
});
