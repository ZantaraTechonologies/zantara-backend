'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const cron = require('node-cron');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const investments = require('../services/investment.service');
const notifications = require('../services/notification.service');
const { runDividendPayout, startDividendCron } = require('../utils/dividendCron');

// Midnight January 1 in Lagos, still December in UTC.
const midnight = new Date('2026-12-31T23:00:00Z');

function fixture(t) {
    const periods = new Set();
    const credits = [];
    const notices = [];
    const ranges = [];
    const settings = { investmentEnabled: true, dividendPayoutDay: 1, investorAllocationPercent: 10 };
    t.mock.method(investments, 'getInvestmentSettings', async () => settings);
    // Both callers see an empty historical ledger, as in a cross-process race.
    t.mock.method(Transaction, 'findOne', async () => null);
    t.mock.method(Transaction, 'aggregate', async pipeline => {
        ranges.push(pipeline[0].$match.createdAt);
        return [{ totalNetProfit: 100 }];
    });
    t.mock.method(User, 'find', () => ({ select: async () => [{ _id: 'customer', sharesOwned: 1 }] }));
    t.mock.method(mongoose, 'startSession', async () => ({
        startTransaction() { this.active = true; },
        inTransaction() { return this.active; },
        async commitTransaction() {
            assert.equal(this.increment, this.tx.amount);
            credits.push(this.tx);
            this.active = false;
        },
        async abortTransaction() { periods.delete(this.period); this.active = false; },
        async endSession() { assert.equal(this.active, false); }
    }));
    t.mock.method(mongoose.connection, 'collection', name => ({
        async insertOne({ _id }, { session }) {
            assert.equal(name, 'dividendPayouts');
            assert.ok(session.inTransaction());
            if (periods.has(_id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
            periods.add(_id);
            session.period = _id;
        }
    }));
    t.mock.method(User, 'bulkWrite', async ([op], { session }) => {
        assert.ok(periods.has(session.period));
        session.increment = op.updateOne.update.$inc.dividendBalance;
        return { matchedCount: 1 };
    });
    t.mock.method(Transaction, 'insertMany', async ([tx], { session }) => { session.tx = tx; });
    t.mock.method(notifications, 'sendInApp', async id => notices.push(id));
    return { periods, credits, notices, ranges };
}

test('scheduled and manual payouts racing across Lagos midnight commit once for December', async t => {
    const { periods, credits, notices, ranges } = fixture(t);
    t.mock.method(cron, 'schedule', (expression, tick, options) => ({ expression, tick, options }));
    const job = startDividendCron();
    assert.equal(job.expression, '0 0 * * *');
    assert.equal(job.options.timezone, 'Africa/Lagos');
    await job.tick({ date: new Date(midnight.getTime() - 1) });
    assert.equal(ranges.length, 0);
    await Promise.all([job.tick({ date: midnight }), runDividendPayout(midnight)]);
    assert.equal(ranges.length, 2);
    assert.deepEqual(ranges[0], { $gte: new Date('2026-11-30T23:00:00Z'), $lt: midnight });
    assert.deepEqual([...periods], ['2026-12']);
    assert.equal(credits.length, 1);
    assert.equal(credits[0].amount, 10);
    assert.equal(credits[0].details.month, 'December 2026');
    assert.deepEqual(notices, ['customer']);
    assert.match((await runDividendPayout(midnight)).reason, /already finalized/);
});

test('failed ledger insert rolls back the period and permits a manual retry', async t => {
    const { periods, credits, notices } = fixture(t);
    Transaction.insertMany.mock.mockImplementationOnce(async () => { throw new Error('ledger unavailable'); });
    assert.equal((await runDividendPayout(midnight)).success, false);
    assert.equal(periods.size, 0);
    assert.equal(notices.length, 0);
    assert.equal((await runDividendPayout(midnight)).success, true);
    assert.equal(credits.length, 1);
});

test('legacy monthly credits still prevent a second payout without a marker', async t => {
    const { periods } = fixture(t);
    Transaction.findOne.mock.mockImplementation(async filter =>
        filter.type === 'dividend_credit' && filter['details.month'].$in.includes('December 2026'));
    assert.match((await runDividendPayout(midnight)).reason, /already finalized/);
    assert.equal(periods.size, 0);
});
