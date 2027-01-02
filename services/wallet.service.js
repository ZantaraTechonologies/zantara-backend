const mongoose = require('mongoose');
const { assertFinancialOperationsAllowed } = require('../config/stagingFinance');
const Wallet = require('../models/Wallet');
const WalletLedger = require('../models/WalletLedger');
const { parseInvestmentMoney } = require('../utils/investmentValidation');

// Preserve the stored naira schema, but perform each mutation in integer kobo.
function changeBalance(balance, delta) {
    const before = parseInvestmentMoney(balance, { allowZero: true, label: 'Wallet balance' }).kobo;
    const change = parseInvestmentMoney(Math.abs(delta)).kobo;
    const after = before + Math.sign(delta) * change;
    if (!Number.isSafeInteger(after) || after < 0 || Math.round((after / 100) * 100) !== after) {
        throw new Error('Invalid wallet balance after mutation');
    }
    return after / 100;
}

class WalletService {
    /**
     * Credit a user's wallet and record a ledger entry.
     */
    static async credit(userId, amount, reference, source, transactionId = null, existingSession = null, options = {}) {
        assertFinancialOperationsAllowed();
        if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
            throw new Error('Amount must be a finite number greater than zero');
        }

        const session = existingSession || await mongoose.startSession();
        if (!existingSession) session.startTransaction();

        try {
            const wallet = await Wallet.findOne({ userId }).session(session);
            if (!wallet) throw new Error('Wallet not found');

            const balanceBefore = wallet.balance;
            wallet.balance = changeBalance(wallet.balance, amount);
            await wallet.save({ session });

            const balanceAfter = wallet.balance;

            // Create ledger entry
            await WalletLedger.create([{
                walletId: wallet._id,
                userId,
                transactionId,
                reference,
                entryType: 'credit',
                source,
                amount,
                balanceBefore,
                balanceAfter,
                ...(options.settlementKey ? { settlementKey: options.settlementKey } : {})
            }], { session });

            if (!existingSession) await session.commitTransaction();
            return { balance: balanceAfter };
        } catch (error) {
            if (!existingSession) await session.abortTransaction();
            throw error;
        } finally {
            if (!existingSession) session.endSession();
        }
    }

    /**
     * Debit a user's wallet and record a ledger entry.
     */
    static async debit(userId, amount, reference, source, transactionId = null, existingSession = null) {
        assertFinancialOperationsAllowed();
        if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
            throw new Error('Amount must be a finite number greater than zero');
        }

        const session = existingSession || await mongoose.startSession();
        if (!existingSession) session.startTransaction();

        try {
            const wallet = await Wallet.findOne({ userId }).session(session);
            if (!wallet || wallet.balance < amount) {
                throw new Error('Insufficient wallet balance');
            }

            const balanceBefore = wallet.balance;
            wallet.balance = changeBalance(wallet.balance, -amount);
            await wallet.save({ session });

            const balanceAfter = wallet.balance;

            // Create ledger entry
            await WalletLedger.create([{
                walletId: wallet._id,
                userId,
                transactionId,
                reference,
                entryType: 'debit',
                source,
                amount,
                balanceBefore,
                balanceAfter
            }], { session });

            if (!existingSession) await session.commitTransaction();
            return { balance: balanceAfter };
        } catch (error) {
            if (!existingSession) await session.abortTransaction();
            throw error;
        } finally {
            if (!existingSession) session.endSession();
        }
    }

    /**
     * Freeze an amount in user's wallet.
     */
    static async freeze(userId, amount, reference, source, existingSession = null) {
        assertFinancialOperationsAllowed();
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Amount must be greater than zero');

        const session = existingSession || await mongoose.startSession();
        if (!existingSession) session.startTransaction();

        try {
            const wallet = await Wallet.findOne({ userId }).session(session);
            if (!wallet || wallet.balance < amount) throw new Error('Insufficient balance to freeze');

            const balanceBefore = wallet.balance;
            wallet.balance = changeBalance(wallet.balance, -amount);
            wallet.frozen = changeBalance(wallet.frozen, amount);
            await wallet.save({ session });

            const balanceAfter = wallet.balance;

            await WalletLedger.create([{
                walletId: wallet._id,
                userId,
                reference,
                entryType: 'debit',
                source: `${source}_freeze`,
                amount,
                balanceBefore,
                balanceAfter,
                metadata: { action: 'freeze', frozenAmount: amount }
            }], { session });

            if (!existingSession) await session.commitTransaction();
            return { balance: balanceAfter, frozen: wallet.frozen };
        } catch (error) {
            if (!existingSession) await session.abortTransaction();
            throw error;
        } finally {
            if (!existingSession) session.endSession();
        }
    }

    /**
     * Unfreeze an amount and return to balance.
     */
    static async unfreeze(userId, amount, reference, source, existingSession = null) {
        assertFinancialOperationsAllowed();
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Amount must be greater than zero');

        const session = existingSession || await mongoose.startSession();
        if (!existingSession) session.startTransaction();

        try {
            const wallet = await Wallet.findOne({ userId }).session(session);
            if (!wallet || wallet.frozen < amount) throw new Error('Insufficient frozen funds');

            const balanceBefore = wallet.balance;
            wallet.frozen = changeBalance(wallet.frozen, -amount);
            wallet.balance = changeBalance(wallet.balance, amount);
            await wallet.save({ session });

            const balanceAfter = wallet.balance;

            await WalletLedger.create([{
                walletId: wallet._id,
                userId,
                reference,
                entryType: 'credit',
                source: `${source}_unfreeze`,
                amount,
                balanceBefore,
                balanceAfter,
                metadata: { action: 'unfreeze', unfrozenAmount: amount }
            }], { session });

            if (!existingSession) await session.commitTransaction();
            return { balance: balanceAfter, frozen: wallet.frozen };
        } catch (error) {
            if (!existingSession) await session.abortTransaction();
            throw error;
        } finally {
            if (!existingSession) session.endSession();
        }
    }
}

module.exports = WalletService;
