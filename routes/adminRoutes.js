const express = require('express');
const router = express.Router();
const {
  getUsers,
  approveUser,
  rejectUser,
  revokeUser,
  deleteUser,
  updateUserRole,
  getUserStats,
  getDashboardStats,
  getRecentActivities
} = require('../controllers/adminController');
const { protect, adminOnly } = require('../middlewares/authMiddleware');
const { getQuickAccess, updateQuickAccess } = require('../controllers/quickAccessController');

// Tất cả routes đều yêu cầu đăng nhập và status = active
router.use(protect, adminOnly);

router.get('/users/stats', getUserStats);
router.get('/users', getUsers);
router.get('/dashboard', getDashboardStats);
router.get('/activities', getRecentActivities);
router.get('/quick-access', getQuickAccess);
router.put('/quick-access', updateQuickAccess);
router.put('/users/:id/approve', approveUser);
router.put('/users/:id/reject', rejectUser);
router.put('/users/:id/revoke', revokeUser);
router.put('/users/:id/role', updateUserRole);
router.delete('/users/:id', deleteUser);

module.exports = router;
