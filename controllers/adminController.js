const User = require('../models/User');
const { operationalView } = require('../utils/credentialDisplay');
const { parseInvestmentMoney } = require('../utils/investmentValidation');
const { randomUUID } = require('node:crypto');
const Transaction = require('../models/Transaction')
const Log = require('../models/Logs')
const mongoose = require('mongoose')
const { EVENTS } = require('../utils/pricingLogger')
const notificationService = require('../services/notification.service');
const settingsService = require('../services/settings.service');
const { serializeAdminUser, serializeAdminUsers } = require('../utils/virtualAccountSerializer');

const CACHED_PUBLIC_SETTING_KEYS = new Set([
    'SITE_NAME',
    'SITE_URL',
    'SITE_LOGO',
    'SUPPORT_EMAIL',
    'SUPPORT_PHONE',
    'BUSINESS_ADDRESS'
]);

const getFilteredTransactions = async (req, res) => {
    try {
        const { type, userId, startDate, endDate, status } = req.query

        let filter = {}

        if (type) filter.type = type
        if (status) filter.status = status
        if (userId && mongoose.Types.ObjectId.isValid(userId)) filter.userId = userId

        if (startDate || endDate) {
            filter.createdAt = {}
            if (startDate) filter.createdAt.$gte = new Date(startDate)
            if (endDate) filter.createdAt.$lte = new Date(endDate)
        }

        const transactions = await Transaction.find(filter)
            .sort({ createdAt: -1 })
            .populate('userId', 'name email phone') // optional
            .limit(100) // limit for safety

        res.status(200).json({ success: true, data: operationalView(transactions) })
    } catch (error) {
        console.error('Admin transaction fetch error:', error)
        res.status(500).json({ success: false, message: 'Server error' })
    }
}

const getAllUsers = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const skip = (page - 1) * limit;
        const search = req.query.search || '';

        const matchQuery = {};
        if (search) {
            matchQuery.$or = [
                { name: { $regex: search, $options: 'i' } },
                { email: { $regex: search, $options: 'i' } },
                { phone: { $regex: search, $options: 'i' } }
            ];
        }

        const users = await User.aggregate([
            { $match: matchQuery },
            { $sort: { createdAt: -1 } },
            { $skip: skip },
            { $limit: limit },
            {
                $lookup: {
                    from: 'wallets',
                    localField: '_id',
                    foreignField: 'userId',
                    as: 'wallet'
                }
            },
            {
                $addFields: {
                    balance: { $ifNull: [{ $arrayElemAt: ['$wallet.balance', 0] }, 0] }
                }
            },
            { $project: { password: 0, wallet: 0 } }
        ]);

        const totalUsers = await User.countDocuments(matchQuery);

        res.json({ 
            success: true, 
            data: {
                users: serializeAdminUsers(users),
                pagination: {
                    totalUsers,
                    totalPages: Math.ceil(totalUsers / limit),
                    currentPage: page
                }
            } 
        });
    } catch (e) {
        console.error('GetAllUsers error:', e);
        res.status(500).json({ message: e.message });
    }
};

const updateUserRole = async (req, res) => {
    try {
        const { id } = req.params;
        const { role, status } = req.body; // status for block/unblock

        if (status !== undefined && typeof status !== 'boolean') {
            return res.status(400).json({ message: 'Status must be a boolean' });
        }

        const update = { $set: {} };
        if (role) {
            const ALLOWED_ROLES = User.ALLOWED_ROLES;
            if (!ALLOWED_ROLES.includes(role)) {
                return res.status(400).json({ message: 'Invalid role' });
            }
            update.$set.role = role;
            update.$set.roles = [role];
        }
        if (status !== undefined) update.$set.status = status;

        const oldUser = await User.findById(id);
        if (!oldUser) return res.status(404).json({ message: 'User not found' });

        const roleChanged = role !== undefined && (
            oldUser.role !== role ||
            !Array.isArray(oldUser.roles) ||
            oldUser.roles.length !== 1 ||
            oldUser.roles[0] !== role
        );
        const statusChanged = status !== undefined && oldUser.status !== status;
        if (roleChanged || statusChanged) {
            update.$inc = { authVersion: 1 };
            update.$unset = { ...require('../services/passwordReset.service').clearReset };
        }

        const user = Object.keys(update.$set).length > 0
            ? await User.findByIdAndUpdate(id, update, { new: true, runValidators: true })
            : oldUser;

        // Logging & Notification
        const { logAction } = require('./auditController');
        const { notifySuperAdmins } = require('../services/notificationService');

        if (status === false && oldUser.status !== false) {
            // User was blocked
            await logAction(req.user.id, req.user.name, 'USER_BLOCK', `User: ${user.name} (${user.phone})`, { userId: id }, 'success', req);
            await notifySuperAdmins(
                `🚨 User Blocked: ${user.name}`,
                `<p>Admin <b>${req.user.name}</b> blocked user <b>${user.name}</b> (${user.phone}) at ${new Date().toLocaleString()}.</p>`
            );
        } else if (status === true && oldUser.status === false) {
             await logAction(req.user.id, req.user.name, 'USER_UNBLOCK', `User: ${user.name} (${user.phone})`, { userId: id }, 'success', req);
        }

        if (role && role !== oldUser.role) {
            await logAction(req.user.id, req.user.name, 'ROLE_CHANGE', `User: ${user.name} (${user.phone})`, { oldRole: oldUser.role, newRole: role }, 'success', req);
        }

        res.json({ success: true, data: serializeAdminUser(user) });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
};

const getSettings = async (req, res) => {
    try {
        const settings = await require('../models/Setting').find();
        
        // Define all known setting keys with their default values
        const defaults = {
            maintenanceMode: false,
            minWithdrawal: 1000,
            referralRate: 5,
            primaryGateway: 'vtpass',
            gatewayTimeout: 30000,
            // Investment Defaults
            investmentEnabled: true,
            sharePrice: 10000,
            maxSharesPerUser: 20,
            totalSharesAvailable: 200,
            investorAllocationPercent: 20,
            minSharesPerPurchase: 1,
            dividendWithdrawalFee: 1.5,
            dividendReinvestFee: 0,
            dividendRedeemFee: 0,
            shareLockPeriodMonths: 6,
            shareExitFee: 5,
            maxMonthlyExitPercent: 10
        };

        const settingsMap = { ...defaults };
        settings.forEach(s => settingsMap[s.key] = s.value);
        
        res.json({ success: true, data: settingsMap });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
};

const updateSetting = async (req, res) => {
    try {
        const { key } = req.body;
        let { value } = req.body;
        if (key === 'ONBOARDING_ENFORCEMENT_MODE') {
            return res.status(400).json({
                message: 'Use the dedicated onboarding enforcement endpoint for this setting'
            });
        }
        const investmentService = require('../services/investment.service');
        if (investmentService.INVESTMENT_SETTING_KEYS.includes(key)) {
            value = investmentService.validateInvestmentSetting(key, value);
        }
        if (CACHED_PUBLIC_SETTING_KEYS.has(key)) {
            await settingsService.updateSetting(key, value);
        } else {
            await require('../models/Setting').findOneAndUpdate(
                { key },
                { key, value },
                { upsert: true, new: true }
            );
        }
        const { logAction } = require('./auditController');
        await logAction(req.user.id, req.user.name, 'SETTING_UPDATE', `Key: ${key}`, { value }, 'success', req);

        res.json({ success: true, message: 'Setting updated' });
    } catch (e) {
        res.status(400).json({ message: e.message });
    }
};

// --- Commission Settings (Step 2) ---

const getCommissionSettings = async (req, res) => {
    try {
        const Setting = require('../models/Setting');
        const setting = await Setting.findOne({ key: 'defaultCommissionRate' });
        res.json({ success: true, defaultCommissionRate: setting ? setting.value : 0.01 });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
};

const updateCommissionSettings = async (req, res) => {
    try {
        const { defaultCommissionRate } = req.body;
        const rate = Number(defaultCommissionRate);

        if (isNaN(rate) || rate < 0 || rate > 0.1) {
            return res.status(400).json({ message: 'Invalid rate. Must be between 0 and 0.1 (0% - 10%)' });
        }

        const Setting = require('../models/Setting');
        await Setting.findOneAndUpdate(
            { key: 'defaultCommissionRate' },
            { key: 'defaultCommissionRate', value: rate },
            { upsert: true, new: true }
        );
        const { logAction } = require('./auditController');
        await logAction(req.user.id, req.user.name, 'COMMISSION_SETTING_UPDATE', 'Global Rate', { defaultCommissionRate: rate }, 'success', req);

        res.json({ success: true, message: 'Global commission rate updated successfully', defaultCommissionRate: rate });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
};

const updateUserCommissionRate = async (req, res) => {
    try {
        const { id } = req.params;
        const { commissionRate } = req.body;

        // Validation
        if (commissionRate !== null && commissionRate !== undefined) {
            const rate = Number(commissionRate);
            if (isNaN(rate) || rate < 0 || rate > 0.1) {
                return res.status(400).json({ message: 'Invalid rate. Must be between 0 and 0.1 (0% - 10%)' });
            }
        }

        const User = require('../models/User');
        const user = await User.findByIdAndUpdate(id, { commissionRate }, { new: true });
        
        if (!user) return res.status(404).json({ message: 'User not found' });

        const { logAction } = require('./auditController');
        await logAction(req.user.id, req.user.name, 'USER_COMMISSION_OVERRIDE', `User: ${user.name}`, { commissionRate: user.commissionRate }, 'success', req);

        res.json({ success: true, message: 'User commission override updated successfully', commissionRate: user.commissionRate });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
};

// --- Agent Settings (Step 3) ---

// --- Agent Settings (Step 3) - DEPRECATED in favor of Pricing Rules ---

// --- Commission Profit-Share Caps (Step 5) ---
const getCommissionCaps = async (req, res) => {
    try {
        const Setting = require('../models/Setting');
        const [standardCap, agentCap] = await Promise.all([
            Setting.findOne({ key: 'maxReferralProfitShare' }),
            Setting.findOne({ key: 'maxAgentReferralShare' })
        ]);

        res.json({
            success: true,
            maxReferralProfitShare: standardCap ? Number(standardCap.value) : 0.9,
            maxAgentReferralShare: agentCap ? Number(agentCap.value) : 0.5
        });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
};

const updateCommissionCaps = async (req, res) => {
    try {
        // Support both Frontend styles for robustness
        const maxReferralProfitShare = req.body.maxReferralProfitShare ?? req.body.referralCommissionProfitCap;
        const maxAgentReferralShare = req.body.maxAgentReferralShare ?? req.body.agentDiscountProfitCap;

        const sCap = Number(maxReferralProfitShare);
        const aCap = Number(maxAgentReferralShare);

        // Validation for Standard User Cap
        if (maxReferralProfitShare !== undefined) {
            if (isNaN(sCap) || sCap < 0 || sCap > 1) {
                return res.status(400).json({ message: 'Invalid maxReferralProfitShare. Must be between 0 and 1.' });
            }
        }

        // Validation for Agent Cap
        if (maxAgentReferralShare !== undefined) {
            if (isNaN(aCap) || aCap < 0 || aCap > 1) {
                return res.status(400).json({ message: 'Invalid maxAgentReferralShare. Must be between 0 and 1.' });
            }
        }

        const Setting = require('../models/Setting');
        const updatePromises = [];
        if (maxReferralProfitShare !== undefined) {
            updatePromises.push(Setting.findOneAndUpdate(
                { key: 'maxReferralProfitShare' },
                { key: 'maxReferralProfitShare', value: sCap },
                { upsert: true, new: true }
            ));
        }
        if (maxAgentReferralShare !== undefined) {
            updatePromises.push(Setting.findOneAndUpdate(
                { key: 'maxAgentReferralShare' },
                { key: 'maxAgentReferralShare', value: aCap },
                { upsert: true, new: true }
            ));
        }

        await Promise.all(updatePromises);

        const { logAction } = require('./auditController');
        await logAction(req.user.id, req.user.name, 'COMMISSION_CAPS_UPDATE', 'System Caps', { maxReferralProfitShare, maxAgentReferralShare }, 'success', req);

        res.json({ success: true, message: 'Commission profit-share caps updated successfully' });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
};

const getUserById = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Invalid User ID' });
        }

        const user = await User.findById(id).select('-password');
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        const Wallet = require('../models/Wallet');
        const Transaction = require('../models/Transaction');
        
        const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

        const [wallet, transactions, monthlyStats] = await Promise.all([
            Wallet.findOne({ userId: id }),
            Transaction.find({ userId: id }).sort({ createdAt: -1 }).limit(10),
            Transaction.aggregate([
                { 
                    $match: { 
                        userId: new mongoose.Types.ObjectId(id), 
                        status: 'success',
                        type: { $in: ['airtime', 'data', 'tv', 'cable', 'electricity', 'pin', 'broadband', 'withdrawal', 'expense'] },
                        createdAt: { $gte: startOfMonth }
                    } 
                },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ])
        ]);

        const userData = user.toObject();
        userData.balance = wallet ? wallet.balance : 0;
        userData.transactions = operationalView(transactions);
        userData.stats = {
            monthlyVolume: monthlyStats[0]?.total || 0
        };

        res.json({ success: true, data: serializeAdminUser(userData) });
    } catch (e) {
        console.error('GetUserById error:', e);
        res.status(500).json({ message: e.message });
    }
};

// --- Admin Manual Wallet Adjustments ---

const adminCreditWallet = async (req, res) => {
    try {
        const { userId } = req.params;
        const { amount, reason } = req.body;

        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ message: 'Invalid User ID' });
        }
        let amountNum;
        try { amountNum = parseInvestmentMoney(amount).naira; } catch {
            return res.status(400).json({ message: 'Amount must be a positive number' });
        }
        if (!reason || !reason.trim()) {
            return res.status(400).json({ message: 'Reason is required for audit purposes' });
        }

        const targetUser = await User.findById(userId);
        if (!targetUser) return res.status(404).json({ message: 'User not found' });

        const walletService = require('../services/wallet.service');
        const { logAction } = require('./auditController');

        const refId = 'ADM-CR-' + randomUUID();
        const result = await walletService.credit(userId, amountNum, refId, 'admin_manual_credit');

        await logAction(
            req.user.id,
            req.user.name || 'Admin',
            'ADMIN_WALLET_CREDIT',
            `User: ${targetUser.name} (${targetUser.phone})`,
            { amount: amountNum, reason, refId, newBalance: result.balance }
        );

        await notificationService.sendInApp(userId, {
            title: 'Wallet Credited',
            message: `Your wallet has been credited with ₦${amountNum.toLocaleString()} by the administrator. Reason: ${reason}`,
            type: 'system',
            metadata: { transactionId: refId }
        }).catch(() => console.error('[Wallet] Credit notification failed'));

        res.json({
            success: true,
            message: `₦${amountNum.toLocaleString()} credited to ${targetUser.name}'s wallet`,
            newBalance: result.balance,
            refId
        });
    } catch (e) {
        console.error('Admin credit wallet error:', e);
        res.status(500).json({ message: e.message });
    }
};

const adminDebitWallet = async (req, res) => {
    try {
        const { userId } = req.params;
        const { amount, reason } = req.body;

        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ message: 'Invalid User ID' });
        }
        let amountNum;
        try { amountNum = parseInvestmentMoney(amount).naira; } catch {
            return res.status(400).json({ message: 'Amount must be a positive number' });
        }
        if (!reason || !reason.trim()) {
            return res.status(400).json({ message: 'Reason is required for audit purposes' });
        }

        const targetUser = await User.findById(userId);
        if (!targetUser) return res.status(404).json({ message: 'User not found' });

        const walletService = require('../services/wallet.service');
        const { logAction } = require('./auditController');

        const refId = 'ADM-DB-' + randomUUID();
        const result = await walletService.debit(userId, amountNum, refId, 'admin_manual_debit');

        await logAction(
            req.user.id,
            req.user.name || 'Admin',
            'ADMIN_WALLET_DEBIT',
            `User: ${targetUser.name} (${targetUser.phone})`,
            { amount: amountNum, reason, refId, newBalance: result.balance }
        );

        await notificationService.sendInApp(userId, {
            title: 'Wallet Debited',
            message: `Your wallet was debited with ₦${amountNum.toLocaleString()} by the administrator. Reason: ${reason}`,
            type: 'system',
            metadata: { transactionId: refId }
        }).catch(() => console.error('[Wallet] Debit notification failed'));

        res.json({
            success: true,
            message: `₦${amountNum.toLocaleString()} debited from ${targetUser.name}'s wallet`,
            newBalance: result.balance,
            refId
        });
    } catch (e) {
        console.error('Admin debit wallet error:', e);
        res.status(500).json({ message: e.message });
    }
};

const exportUsersCSV = async (req, res) => {
    try {
        const users = await User.find().lean();
        const wallets = await Wallet.find().lean();
        
        // Map wallet balance to user for the export
        const walletMap = wallets.reduce((acc, w) => {
            acc[w.userId.toString()] = w.balance;
            return acc;
        }, {});

        let csv = 'ID,Name,Email,Phone,Role,Balance,Status,Joined\n';
        
        users.forEach(u => {
            const balance = walletMap[u._id.toString()] || 0;
            const row = [
                u._id,
                `"${u.name}"`,
                u.email || 'N/A',
                u.phone || 'N/A',
                u.role,
                balance,
                u.status ? 'Active' : 'Inactive',
                new Date(u.createdAt).toLocaleDateString()
            ].join(',');
            csv += row + '\n';
        });

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=users_export.csv');
        res.status(200).send(csv);
    } catch (e) {
        console.error('Export CSV error:', e);
        res.status(500).send('Error generating export');
    }
};

/**
 * GET /api/admin/pricing-integrity/report
 * Query params:
 *   - event:  PRICE_MISMATCH | PREVIEW_FAILURE | MISSING_EXPECTED_PRICE | LEGACY_PRICING_FALLBACK
 *   - limit:  max records (default 50, max 200)
 *   - since:  ISO date string
 * Requires admin or superAdmin role (enforced by route middleware).
 */
const getPricingIntegrityReport = async (req, res) => {
    try {
        const { event, limit: rawLimit, since } = req.query;
        const ALLOWED_EVENTS = ['PRICE_MISMATCH', 'PREVIEW_FAILURE', 'MISSING_EXPECTED_PRICE', 'LEGACY_PRICING_FALLBACK'];
        const limit = Math.min(parseInt(rawLimit) || 50, 200);

        if (event && !ALLOWED_EVENTS.includes(event)) {
            return res.status(400).json({
                success: false,
                message: `Invalid event type. Allowed: ${ALLOWED_EVENTS.join(', ')}`
            });
        }

        const filter = { 'context.event': { $in: event ? [event] : ALLOWED_EVENTS } };

        if (since) {
            const sinceDate = new Date(since);
            if (isNaN(sinceDate.getTime())) {
                return res.status(400).json({ success: false, message: 'Invalid `since` date. Use ISO 8601.' });
            }
            filter.timestamp = { $gte: sinceDate };
        }

        const logs = await Log.find(filter).sort({ timestamp: -1 }).limit(limit).lean();

        const summary = {};
        for (const ev of ALLOWED_EVENTS) {
            summary[ev] = await Log.countDocuments({ 'context.event': ev });
        }

        return res.status(200).json({
            success: true,
            summary,
            count: logs.length,
            limit,
            data: logs.map(log => ({
                id:        log._id,
                event:     log.context?.event,
                level:     log.level,
                timestamp: log.timestamp,
                details:   log.context,
            }))
        });
    } catch (err) {
        console.error('[Admin] getPricingIntegrityReport error:', err);
        res.status(500).json({ success: false, message: 'Failed to fetch pricing integrity report' });
    }
};

module.exports = {
    getFilteredTransactions,
    getAllUsers,
    getUserById,
    updateUserRole,
    getSettings,
    updateSetting,
    getCommissionSettings,
    updateCommissionSettings,
    updateUserCommissionRate,
    getCommissionCaps,
    updateCommissionCaps,
    adminCreditWallet,
    adminDebitWallet,
    exportUsersCSV,
    getPricingIntegrityReport
}
