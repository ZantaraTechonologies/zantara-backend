const express = require('express')
const router = express.Router()
const {
    getDailyTransactions,
    revenuePerDay,
    topUsedServices,
    dailyUserRegistrations,
    getAdminEarningsAnalytics,
    getDashboardStats
} = require('../controllers/analyticsController')

const { verifyJWT, checkRoles } = require('../middlewares/auth')

const staff = [verifyJWT, checkRoles('admin', 'superAdmin')]
router.get('/transactions/daily', staff, getDailyTransactions)
router.get('/transactions/daily-revenue', staff, revenuePerDay)
router.get('/services/top-used', staff, topUsedServices)
router.get('/users/registrations/daily', staff, dailyUserRegistrations)
router.get('/dashboard', staff, getDashboardStats)

// Admin Earnings (Step 11)
router.get('/admin/earnings', verifyJWT, checkRoles('superAdmin'), getAdminEarningsAnalytics)

module.exports = router
