'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/User');
const reset = require('../services/passwordReset.service');

test('forgot password responds identically for unknown, throttled, inactive and eligible customers; email only', async t => {
    t.mock.method(require('dotenv'), 'config', () => ({}));
    const mail = t.mock.method(require('../utils/mailer'), 'sendEmail', async () => ({ success: true }));
    const sms = t.mock.method(require('../utils/sms'), 'sendSMS', async () => assert.fail('Unexpected SMS'));
    t.mock.method(require('../models/ActivityLog'), 'create', async () => ({}));
    const { forgotPassword } = require('../controllers/authController');
    const email = 'customer@example.test';
    const fake = { user: { _id: 'fixture', email, isEmailVerified: true, name: '<img>' }, otp: '012345' };
    const results = [null, null, null, fake];
    t.mock.method(reset, 'issueResetChallenge', async () => results.shift());
    const bodies = [];
    for (let i = 0; i < 4; i++) await forgotPassword({ body: { email }, headers: {} }, { json: body => bodies.push(body) });
    assert.equal(bodies.length, 4);
    assert.ok(bodies.every(body => body.success && JSON.stringify(body) === JSON.stringify(bodies[0])));
    assert.doesNotMatch(JSON.stringify(bodies), /012345|customer@/);
    assert.equal(sms.mock.callCount(), 0);
    assert.equal(mail.mock.callCount(), 1);
    const [to, , html, activity] = mail.mock.calls[0].arguments;
    assert.equal(to, email);
    assert.equal(activity, 'password_reset');
    assert.match(html, /012345/);
    assert.doesNotMatch(html, /<img>/);
});

test('malformed identifiers and non-string codes never reach an account query', async t => {
    const write = t.mock.method(User, 'findOneAndUpdate', () => assert.fail('Unexpected account lookup'));
    for (const value of [{ $ne: null }, ['user@example.test'], 'one@example.test,two@example.test', 'a@b.test\nCc:x@y.test']) {
        assert.equal(await reset.issueResetChallenge(value), null);
    }
    await assert.rejects(reset.verifyResetChallenge('customer@example.test', ['123456']), /Invalid or expired/);
    assert.equal(write.mock.callCount(), 0);
});

test('web completion takes authorization exclusively from the JSON body and does not sign in', async t => {
    const controller = require('../controllers/authController');
    t.mock.method(require('../models/ActivityLog'), 'create', async () => ({}));
    t.mock.method(require('../services/notification.service'), 'sendInApp', async () => {});
    const complete = t.mock.method(reset, 'completePasswordReset', async () => ({ _id: 'customer' }));
    const res = { json(body) { this.body = body; } };
    await controller.resetPassword({ params: {}, headers: {}, body: { token: 'fixture', password: 'new fixture pass' } }, res);
    assert.deepEqual(complete.mock.calls[0].arguments, ['fixture', 'new fixture pass']);
    assert.equal(res.body.reauthenticationRequired, true);
    assert.equal(res.body.token, undefined);
});
