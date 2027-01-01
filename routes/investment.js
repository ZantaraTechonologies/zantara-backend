const express = require('express');
const router = express.Router();
const { verifyJWT, checkRoles } = require('../middlewares/auth');
const { requireFinancialOperations } = require('../config/stagingFinance');
const requireLegalCompliance = require('../middlewares/requireLegalCompliance');
const requirePublicShareholdingAccess = require('../middlewares/requirePublicShareholdingAccess');
const requireTransactionPin = require('../middlewares/requireTransactionPin');
const { pinLimiter } = require('../middlewares/limiter');
const requireOnboardingComplete = require('../middlewares/requireOnboardingComplete');
const {
    getInvestmentSummary,
    buyShares,
    requestShareExit,
    reinvestDividends,
    redeemToMainWallet,
    requestDividendWithdrawal,
    getDividendHistory,
    getShareholderOverview,
    getAllShareholders,
    getPendingShareExits,
    processShareExit,
    getPendingDividendWithdrawals,
    processDividendWithdrawal,
    getInvestmentSettings,
    updateInvestmentSettings,
    triggerManualDividendPayout
} = require('../controllers/investmentController');

// ─── User Routes (any logged-in user) ───────────────────────
router.get('/summary',  verifyJWT, requireOnboardingComplete, requirePublicShareholdingAccess, getInvestmentSummary);
router.get('/history',  verifyJWT, requireOnboardingComplete, requirePublicShareholdingAccess, getDividendHistory);
const trade = [verifyJWT, requireOnboardingComplete, requireFinancialOperations, requirePublicShareholdingAccess, requireLegalCompliance, pinLimiter, requireTransactionPin];
router.post('/buy', trade, buyShares);
router.post('/exit', trade, requestShareExit);
router.post('/reinvest', trade, reinvestDividends);
router.post('/redeem', trade, redeemToMainWallet);
router.post('/withdraw', trade, requestDividendWithdrawal);

// ─── Admin Routes (superAdmin only) ─────────────────────────
router.get('/admin/overview',     verifyJWT, checkRoles('superAdmin'), getShareholderOverview);
router.get('/admin/shareholders', verifyJWT, checkRoles('superAdmin'), getAllShareholders);
router.get('/admin/exits',        verifyJWT, checkRoles('superAdmin'), getPendingShareExits);
router.put('/admin/exits/:id',    verifyJWT, checkRoles('superAdmin'), requireFinancialOperations, processShareExit);
router.get('/admin/withdrawals',  verifyJWT, checkRoles('superAdmin'), getPendingDividendWithdrawals);
router.put('/admin/withdrawals/:id', verifyJWT, checkRoles('superAdmin'), requireFinancialOperations, processDividendWithdrawal);
router.get('/admin/settings',     verifyJWT, checkRoles('superAdmin'), getInvestmentSettings);
router.put('/admin/settings',     verifyJWT, checkRoles('superAdmin'), updateInvestmentSettings);
router.post('/admin/payout/trigger', verifyJWT, checkRoles('superAdmin'), requireFinancialOperations, triggerManualDividendPayout);

module.exports = router;
