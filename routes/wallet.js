const express = require('express')
const walletController = require('../controllers/walletController')
const { verifyJWT } = require('../middlewares/auth')
const requireLegalCompliance = require('../middlewares/requireLegalCompliance')
const { fundWallet, verifyFunding } = require('../controllers/walletFundingController')
const { getFundingMethods } = require('../controllers/adminPaymentGatewayController')
const { provisionVirtualAccount, getVirtualAccounts, requestBankAccounts } = require('../controllers/virtualAccountController')
const requireOnboardingComplete = require('../middlewares/requireOnboardingComplete')

const router = express.Router()
const { requireFinancialOperations } = require('../config/stagingFinance')

router.get('/', verifyJWT, requireOnboardingComplete, walletController.getWallet)
router.post('/redeem-earnings', verifyJWT, requireOnboardingComplete, requireFinancialOperations, requireLegalCompliance, walletController.redeemEarnings)
router.get('/verify-recipient', verifyJWT, requireOnboardingComplete, walletController.verifyTransferRecipient)
router.post('/transfer', verifyJWT, requireOnboardingComplete, requireFinancialOperations, requireLegalCompliance, walletController.transferMoney)

router.get('/funding-methods', verifyJWT, requireOnboardingComplete, getFundingMethods)
router.post('/fund', verifyJWT, requireOnboardingComplete, requireFinancialOperations, requireLegalCompliance, fundWallet)
router.get('/verify', verifyJWT, requireFinancialOperations, verifyFunding)
router.get('/virtual-accounts', verifyJWT, requireOnboardingComplete, getVirtualAccounts)
router.post('/virtual-accounts/request', verifyJWT, requireOnboardingComplete, requireFinancialOperations, requireLegalCompliance, requestBankAccounts)
router.post('/virtual-accounts/:provider', verifyJWT, requireOnboardingComplete, requireFinancialOperations, requireLegalCompliance, provisionVirtualAccount)

module.exports = router
