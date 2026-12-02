const express = require('express');
const router = express.Router();
const fundController = require('../controllers/fundController');
const pancakeReconciliationController = require('../controllers/pancakeReconciliationController');
const { protect, adminOnly } = require('../middlewares/authMiddleware');

router.use(protect, adminOnly);

router.get('/summary', fundController.getSummary);
router.get('/reconciliation/shopee', pancakeReconciliationController.getStatus);
router.post('/reconciliation/shopee', pancakeReconciliationController.run);
router.get('/pancake-config', pancakeReconciliationController.getConfig);
router.put('/pancake-config', pancakeReconciliationController.updateConfig);
router.post('/pancake-config/test', pancakeReconciliationController.testConfig);
router.delete('/pancake-config', pancakeReconciliationController.deleteConfig);
router.get('/transactions', fundController.getTransactions);
router.post('/deposit', fundController.deposit);
router.post('/withdraw-revenue', fundController.withdrawRevenue);
router.post('/withdraw-capital', fundController.withdrawCapital);
router.post('/sync', fundController.syncFund);
router.delete('/transactions/all', fundController.deleteAllTransactions);

module.exports = router;
