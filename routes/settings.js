const express = require('express');
const router = express.Router();
const settingsService = require('../services/settings.service');
const { financialOperationsRestricted } = require('../config/stagingFinance');

/**
 * GET /api/settings/public
 * Returns non-sensitive business settings for the frontend branding
 */
router.get('/public', async (req, res) => {
    try {
        const siteName = await settingsService.getSetting('SITE_NAME', 'Zantara');
        const supportEmail = await settingsService.getSetting('SUPPORT_EMAIL', '');
        const supportPhone = await settingsService.getSetting('SUPPORT_PHONE', '');
        const siteUrl = await settingsService.getSetting('SITE_URL', '');
        const siteLogo = await settingsService.getSetting('SITE_LOGO', '');
        const businessAddress = await settingsService.getSetting('BUSINESS_ADDRESS', '');
        const appLockTimeout = await settingsService.getSetting('APP_LOCK_TIMEOUT_MINUTES', 3);
        const transferFeeConfig = await settingsService.getSetting('TRANSFER_FEE_CONFIG', {
            type: 'tiered',
            increment: 500,
            feePerIncrement: 20
        });
        const withdrawalFeeConfig = await settingsService.getSetting('WITHDRAWAL_FEE_CONFIG', {
            type: 'percentage',
            value: 10
        });
        
        res.json({
            success: true,
            data: {
                FINANCIAL_OPERATIONS_RESTRICTED: financialOperationsRestricted(),
                SITE_NAME: siteName,
                SUPPORT_EMAIL: supportEmail || undefined,
                SUPPORT_PHONE: supportPhone || undefined,
                SITE_URL: siteUrl || undefined,
                SITE_LOGO: siteLogo || undefined,
                BUSINESS_ADDRESS: businessAddress || undefined,
                APP_LOCK_TIMEOUT_MINUTES: Number(appLockTimeout),
                TRANSFER_FEE_CONFIG: transferFeeConfig,
                WITHDRAWAL_FEE_CONFIG: withdrawalFeeConfig
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Public settings unavailable' });
    }
});

module.exports = router;
