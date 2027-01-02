const Wallet = require('../models/Wallet')
const User = require('../models/User')
const Transaction = require('../models/Transaction')
const mongoose = require('mongoose')
const { randomUUID } = require('node:crypto')
const { parseInvestmentMoney } = require('../utils/investmentValidation')
const { generateTransactionId } = require('../utils/generateID')
const { phoneIdentityCandidates } = require('../utils/customerProfile')

const walletService = require('../services/wallet.service')

const recipientLookup = identifier => {
    const value = String(identifier || '').trim()
    let phoneCandidates = [value]
    try { phoneCandidates = phoneIdentityCandidates(value) } catch (_) {}
    return {
        $or: [
            { phone: { $in: phoneCandidates } },
            { email: value.toLowerCase() }
        ]
    }
}

const getWallet = async (req, res) => {
    const wallet = await Wallet.findOne({ userId: req.user.id })
    res.json(wallet)
}

const pinService = require('../services/pin.service')

const notifyAfterCommit = async (userId, details) => {
    try { await require('../services/notification.service').sendInApp(userId, details); }
    catch { console.error('[Wallet] Post-commit notification unavailable'); }
};

const redeemEarnings = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
        const userId = req.user.id;
        const { amount, pin } = req.body;
        const amountNum = parseInvestmentMoney(amount).naira;

        if (!amountNum || amountNum <= 0) {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ message: 'Invalid amount' });
        }

        // Verify PIN
        await pinService.verifyPin(userId, pin, { enforceLockout: true });
        const user = await User.findById(userId).session(session);
        if (!user || !user.isPinSet) {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ message: 'Transaction PIN not set' });
        }

        if ((user.referralBalance || 0) < amountNum) {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ message: 'Insufficient referral balance' });
        }

        const refId = 'RED-' + randomUUID();

        // Reserve the globally unique transaction identity before any wallet
        // mutation. The enclosing MongoDB transaction keeps the write atomic.
        await Transaction.create([{
            userId,
            transactionId: generateTransactionId(),
            refId,
            type: 'referral_redeem',
            service: 'Referral',
            amount: amountNum,
            status: 'success',
            details: { message: 'Referral commission transfer to main wallet' }
        }], { session });

        // 1. Debit Referral Balance
        user.referralBalance -= amountNum;
        await user.save({ session });

        // 2. Credit Main Wallet
        await walletService.credit(userId, amountNum, refId, 'referral_redemption', null, session);

        await session.commitTransaction();
        session.endSession();

        await notifyAfterCommit(userId, {
            title: 'Referral Commission Transfer Successful',
            message: `₦${amount.toLocaleString()} from your Referral Commission Balance has been added to your main wallet.`,
            type: 'transaction'
        });

        res.json({ 
            success: true, 
            message: 'Referral commissions transferred successfully',
            newBalance: user.referralBalance 
        });
    } catch (err) {
        await session.abortTransaction();
        session.endSession();
        if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
        if (/^Amount must/.test(err.message)) return res.status(400).json({ message: 'Invalid amount' });
        res.status(500).json({ message: 'Internal server error' });
    }
}

const verifyTransferRecipient = async (req, res) => {
    try {
        const { identifier } = req.query; // phone or email
        if (!identifier) return res.status(400).json({ message: 'Recipient identifier is required' });

        const recipient = await User.findOne(recipientLookup(identifier)).select('name phone email');

        if (!recipient) return res.status(404).json({ message: 'User not found' });
        if (recipient._id.toString() === req.user.id) return res.status(400).json({ message: 'You cannot transfer to yourself' });

        res.json({ name: recipient.name, identifier: recipient.phone });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
}

const transferMoney = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
        const { identifier, amount, pin, remarks } = req.body;
        const senderId = req.user.id;
        const amountNum = parseInvestmentMoney(amount).naira;
        if (amountNum < 100) throw new Error('Minimum transfer is ₦100');

        // 1. PIN Validation
        await pinService.verifyPin(senderId, pin, { enforceLockout: true });
        const sender = await User.findById(senderId).select('name phone isPinSet').session(session);

        // 2. Resolve Recipient
        const receiver = await User.findOne(recipientLookup(identifier)).session(session);
        if (!receiver?.status) throw new Error('Recipient not found');
        if (receiver._id.toString() === senderId) throw new Error('Cannot transfer to yourself');

        // 3. Fee Calculation
        const settingsService = require('../services/settings.service');
        const feeConfig = await settingsService.getSetting('TRANSFER_FEE_CONFIG', {
            type: 'tiered',
            increment: 500,
            feePerIncrement: 20
        });

        let fee = 0;
        if (feeConfig.type === 'tiered') {
            fee = Math.ceil(amountNum / (feeConfig.increment || 500)) * (feeConfig.feePerIncrement || 20);
        } else if (feeConfig.type === 'flat') {
            fee = Number(feeConfig.value ?? 0);
        } else if (feeConfig.type === 'percentage') {
            fee = (amountNum * (feeConfig.value || 0)) / 100;
        } else throw new Error('Unknown transfer fee configuration');

        fee = parseInvestmentMoney(fee, { allowZero: true, label: 'Transfer fee' }).naira;
        const totalDebit = parseInvestmentMoney(amountNum + fee).naira;
        const reference = 'TRF-' + randomUUID();

        // Reserve both customer transaction identities before wallet entries.
        // A duplicate-key failure therefore aborts before financial writes run.
        await Transaction.create([{
            userId: senderId,
            transactionId: generateTransactionId(),
            refId: reference + '-S',
            type: 'transfer_out',
            service: 'Local Transfer',
            amount: amountNum,
            fee: fee,
            status: 'success',
            details: { recipientName: receiver.name, recipientPhone: receiver.phone, remarks, fee }
        }, {
            userId: receiver._id,
            transactionId: generateTransactionId(),
            refId: reference + '-R',
            type: 'transfer_in',
            service: 'Local Transfer',
            amount: amountNum,
            status: 'success',
            details: { senderName: sender.name, senderPhone: sender.phone, remarks }
        }], { session, ordered: true });

        // 4. Atomic Debit & Credit
        await walletService.debit(senderId, totalDebit, reference, 'wallet_transfer_out', null, session);
        await walletService.credit(receiver._id, amountNum, reference, 'wallet_transfer_in', null, session);

        await session.commitTransaction();
        session.endSession();

        // 6. Notifications
        await notifyAfterCommit(senderId, {
            title: 'Transfer Successful',
            message: `You sent ₦${amountNum.toLocaleString()} to ${receiver.name}. Fee: ₦${fee}`,
            type: 'transaction'
        });

        await notifyAfterCommit(receiver._id, {
            title: 'Money Received',
            message: `You received ₦${amountNum.toLocaleString()} from ${sender.name}.`,
            type: 'transaction'
        });

        res.json({ success: true, message: 'Transfer successful', fee });

    } catch (err) {
        await session.abortTransaction();
        session.endSession();
        const expected = /^(Minimum transfer|Invalid transaction PIN|Transaction PIN|Recipient not found|Cannot transfer|Insufficient wallet|Amount must)/.test(err.message);
        res.status(err.statusCode || 400).json({ error: expected ? err.message : 'Transfer unavailable. Check your history before retrying.' });
    }
}

module.exports = {
    getWallet,
    redeemEarnings,
    verifyTransferRecipient,
    transferMoney
}
