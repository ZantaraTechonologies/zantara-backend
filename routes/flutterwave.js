const express = require('express');
const router = express.Router();
const { payment } = require('../controllers/flutterwaveController');
const { verifyJWT } = require('../middlewares/auth');
const requireLegalCompliance = require('../middlewares/requireLegalCompliance');
const requireOnboardingComplete = require('../middlewares/requireOnboardingComplete');

// POST /api/flutterwave/initialize — initiates customer wallet-funding payment
// (guarded financial action: legal acceptance required before funding initiation).
const { requireFinancialOperations } = require('../config/stagingFinance');
router.post('/initialize', verifyJWT, requireOnboardingComplete, requireFinancialOperations, requireLegalCompliance, payment);

module.exports = router;
