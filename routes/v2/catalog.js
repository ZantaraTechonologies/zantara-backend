const express = require('express');
const router = express.Router();
const catalogController = require('../../controllers/v2/catalogController');

/**
 * Public storefront: active catalog data only. Staff configuration is under /admin.
 */

// Full catalog hierarchy
router.get('/', catalogController.getCatalog);

// Specific lists
router.get('/categories', catalogController.getCategories);
router.get('/types/:categoryId', catalogController.getTypesByCategory);

module.exports = router;
