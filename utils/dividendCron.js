const cron = require('node-cron');
const { assertFinancialOperationsAllowed, financialOperationsRestricted } = require('../config/stagingFinance');
const mongoose = require('mongoose');
const { DateTime } = require('luxon');
const BUSINESS_ZONE = 'Africa/Lagos';
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const notificationService = require('../services/notification.service');
const investmentService = require('../services/investment.service');
const { parseInvestmentMoney, parseShareQuantity, parsePercentage } = require('./investmentValidation');

/**
 * Fetches all investment settings from the DB with safe defaults
 */
const getInvestmentSettings = async () => {
    return investmentService.getInvestmentSettings();
};

const allocateDividendPool = (shareholders, poolKobo) => {
    if (!Number.isSafeInteger(poolKobo) || poolKobo <= 0) return [];
    const validated = shareholders.map(shareholder => ({
        shareholder,
        shares: parseShareQuantity(shareholder.sharesOwned, 'Persisted shareholder quantity')
    }));
    const totalShares = validated.reduce((sum, item) => sum + BigInt(item.shares), 0n);
    if (totalShares <= 0n) return [];

    const allocations = validated.map(item => {
        const numerator = BigInt(poolKobo) * BigInt(item.shares);
        return {
            ...item,
            amountKobo: Number(numerator / totalShares),
            remainder: numerator % totalShares
        };
    });
    let remainingKobo = poolKobo - allocations.reduce((sum, item) => sum + item.amountKobo, 0);
    allocations.sort((left, right) => {
        if (left.remainder === right.remainder) {
            return String(left.shareholder._id).localeCompare(String(right.shareholder._id));
        }
        return left.remainder > right.remainder ? -1 : 1;
    });
    for (let index = 0; index < remainingKobo; index++) allocations[index].amountKobo++;
    return allocations;
};

/**
 * The core dividend distribution logic.
 * Can be called by the cron OR triggered manually by a superAdmin.
 */
const runDividendPayout = async (at = new Date()) => {
    assertFinancialOperationsAllowed();
    console.log('[DividendCron] Starting monthly dividend distribution...');

    const settings = await getInvestmentSettings();

    if (!settings.investmentEnabled) {
        console.log('[DividendCron] Skipped: Zantara share purchases are disabled.');
        return { success: false, reason: 'Zantara share purchases are disabled' };
    }

    // 1. Get last month's date range (Production Rule: March in April, April in May)
    const current = DateTime.fromJSDate(at, { zone: BUSINESS_ZONE, locale: 'en' }).startOf('month');
    if (!current.isValid) throw new Error('Invalid dividend accounting date');
    const previous = current.minus({ months: 1 });
    const period = previous.toFormat('yyyy-MM');
    const monthStart = previous.toJSDate();
    const monthEnd = current.toJSDate();
    const month = previous.toFormat('MMMM yyyy');
    const finalized = { success: false, reason: `Payout for ${month} is already finalized` };

    // Retain the historical check for payouts predating the transactional marker.
    const legacyMonth = monthStart.toLocaleString('default', {
        timeZone: BUSINESS_ZONE, month: 'long', year: 'numeric'
    });
    const existingPayout = await Transaction.findOne({
        type: 'dividend_credit',
        'details.month': { $in: [month, legacyMonth] }
    });

    if (existingPayout) {
        console.log(`[DividendCron] Skipped: Payout for ${month} has already been finalized.`);
        return finalized;
    }

    // 3. Sum last month's net profit
    const profitResult = await Transaction.aggregate([
        {
            $match: {
                status: 'success',
                type: { $in: ['airtime', 'data', 'tv', 'cable', 'electricity', 'pin', 'broadband'] },
                createdAt: { $gte: monthStart, $lt: monthEnd }
            }
        },
        { $group: { _id: null, totalNetProfit: { $sum: '$netProfitAfterCommission' } } }
    ]);

    const totalNetProfit = profitResult[0]?.totalNetProfit || 0;

    if (totalNetProfit <= 0) {
        console.log(`[DividendCron] Skipped: Net profit for ${month} was ₦0 or negative.`);
        return { success: false, reason: `Zero profit detected for ${month}` };
    }

    // 3. Calculate the pool in integer kobo, rounding down so allocation can
    // never exceed the configured percentage of realized profit.
    const profit = parseInvestmentMoney(totalNetProfit, { label: 'Net profit' });
    const allocationPercent = parsePercentage(settings.investorAllocationPercent, {
        label: 'Shareholder allocation percent',
        allowHundred: true
    });
    const allocationBasisPoints = Math.round(allocationPercent * 100);
    const dividendPoolKobo = Number(BigInt(profit.kobo) * BigInt(allocationBasisPoints) / 10000n);
    if (dividendPoolKobo <= 0) {
        return { success: false, reason: `Dividend pool for ${month} is below one kobo` };
    }
    const dividendPool = dividendPoolKobo / 100;
    console.log(`[DividendCron] Net Profit: ₦${totalNetProfit.toLocaleString()} | Pool (${settings.investorAllocationPercent}%): ₦${dividendPool.toLocaleString()}`);

    // 4. Get all shareholders and total shares
    const shareholders = await User.find({ isShareholder: true, sharesOwned: { $gt: 0 } })
        .select('_id sharesOwned dividendBalance totalDividendsEarned');

    if (shareholders.length === 0) {
        console.log('[DividendCron] No shareholders found. Skipping payout.');
        return { success: false, reason: 'No shareholders' };
    }

    const allocations = allocateDividendPool(shareholders, dividendPoolKobo);
    const totalSharesIssued = allocations.reduce((sum, item) => sum + item.shares, 0);
    if (!Number.isSafeInteger(totalSharesIssued) || totalSharesIssued <= 0) {
        throw new Error('Total issued share supply requires manual reconciliation');
    }
    console.log(`[DividendCron] Distributing to ${shareholders.length} shareholders (${totalSharesIssued} total shares)`);

    // 5. Distribute proportionally to each shareholder
    const session = await mongoose.startSession();
    try {
        const txDocs = [];
        const updateOps = [];

        for (const allocation of allocations) {
            const shareholder = allocation.shareholder;
            const userDividend = allocation.amountKobo / 100;
            if (userDividend <= 0) continue;

            updateOps.push({
                updateOne: {
                    filter: { _id: shareholder._id },
                    update: {
                        $inc: {
                            dividendBalance: userDividend,
                            totalDividendsEarned: userDividend
                        }
                    }
                }
            });

            txDocs.push({
                userId: shareholder._id,
                transactionId: `DIV-${month.replace(' ', '-').toUpperCase()}-${shareholder._id.toString().slice(-6).toUpperCase()}`,
                type: 'dividend_credit',
                amount: userDividend,
                status: 'success',
                details: {
                    month,
                    sharesOwned: shareholder.sharesOwned,
                    totalSharesIssued,
                    dividendPool,
                    netProfit: totalNetProfit,
                    allocationPercent: settings.investorAllocationPercent
                }
            });
        }

        // The built-in unique _id serializes manual and scheduled payouts, even
        // when the two callers observed different shareholder lists. A rollback
        // releases the period; a committed marker never expires.
        session.startTransaction({ writeConcern: { w: 'majority' } });
        try {
            await mongoose.connection.collection('dividendPayouts').insertOne(
                { _id: period, monthStart, monthEnd, createdAt: new Date() }, { session }
            );
        } catch (error) {
            if (error.code !== 11000) throw error;
            await session.abortTransaction();
            return finalized;
        }
        const result = await User.bulkWrite(updateOps, { session });
        if (result.matchedCount !== updateOps.length) throw new Error('Shareholder missing during payout');
        await Transaction.insertMany(txDocs, { session });

        await session.commitTransaction();

        const totalPaid = txDocs.reduce((sum, t) => sum + t.amount, 0);
        console.log(`[DividendCron] ✅ SUCCESS: Paid ₦${totalPaid.toLocaleString()} to ${txDocs.length} shareholders for ${month}`);

        // Notify all shareholders (Fire-and-forget push)
        for (const tx of txDocs) {
            notificationService.sendInApp(tx.userId, {
                title: 'Shareholder Dividend Credited',
                message: `Your shareholder dividend of ₦${tx.amount.toLocaleString()} for ${month} has been credited to your Dividend Balance.`,
                type: 'investment',
                metadata: { transactionId: tx.transactionId }
            }).catch(err => console.error(`[DividendCron] Notification failed for ${tx.userId}:`, err.message));
        }

        return { success: true, month, totalPaid, shareholders: txDocs.length };
    } catch (err) {
        if (session.inTransaction()) await session.abortTransaction();
        console.error('[DividendCron] ❌ FAILED:', err.message);
        return { success: false, reason: err.message };
    } finally {
        await session.endSession();
    }
};

/**
 * Starts the cron job — reads the payoutDay setting dynamically on every tick
 * Runs daily at midnight and checks if today is the configured payout day
 */
const startDividendCron = () => {
    if (financialOperationsRestricted()) return;
    // Run at midnight every day — check inside if it's the right day
    const job = cron.schedule('0 0 * * *', async ({ date } = {}) => {
        if (financialOperationsRestricted()) return;
        try {
            const at = date || new Date();
            const settings = await getInvestmentSettings();
            const today = DateTime.fromJSDate(at, { zone: BUSINESS_ZONE }).day;

            if (today === Number(settings.dividendPayoutDay)) {
                console.log(`[DividendCron] Today is payout day (${today}). Running distribution...`);
                await runDividendPayout(at);
            }
        } catch (err) {
            console.error('[DividendCron] Scheduler error:', err.message);
        }
    }, { timezone: BUSINESS_ZONE, noOverlap: true });

    console.log('[DividendCron] Monthly dividend scheduler registered ✅');
    return job;
};

module.exports = { startDividendCron, runDividendPayout, allocateDividendPool };
