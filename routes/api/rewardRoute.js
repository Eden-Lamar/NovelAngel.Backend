const express = require('express');
const router = express.Router();
const { protect, admin, optionalAuthMiddleware } = require('../../middlewares/authMiddleware');
const {
	getRewardsDashboard,
	claimDailyCheckIn,
	markChapterRead,
	getAdminRewardConfig,
	updateAdminRewardConfig,
	adminAdjustUserBalance,
	getReferralSummary,
	getLeaderboard,
	getAdminRewardMetrics,
	getAdminUserBreakdown
} = require('../../controllers/rewardController');


// Reader routes
router.get('/dashboard', protect, getRewardsDashboard);
router.post('/check-in', protect, claimDailyCheckIn);
router.post('/chapters/:chapterId/mark-read', protect, markChapterRead);
router.get('/referrals', protect, getReferralSummary);

// Leaderboard route (optional auth)
router.get('/leaderboard', optionalAuthMiddleware, getLeaderboard);

// Admin routes
router.get('/config', protect, admin, getAdminRewardConfig);
router.patch('/config', protect, admin, updateAdminRewardConfig);
router.post('/adjust-balance', protect, admin, adminAdjustUserBalance);
router.get('/metrics', protect, admin, getAdminRewardMetrics);
router.get('/users/:userId/breakdown', protect, admin, getAdminUserBreakdown);

module.exports = router;