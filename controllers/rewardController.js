const mongoose = require('mongoose');
const User = require('../models/User');
const Book = require('../models/Book');
const Chapter = require('../models/Chapter');
const WalletLedger = require('../models/WalletLedger');
const UserNovelProgress = require('../models/UserNovelProgress');
const RewardAuditLog = require('../models/RewardAuditLog');
const {
	creditBonusCoins,
	creditPurchasedCoins,
	getActiveBonusWalletSummary,
} = require('../services/wallet.service');
const {
	getNYDateParts,
	getNYDateString,
	getRewardConfig,
	getNYMonthString
} = require('../utils/rewardHelpers');
const Referral = require('../models/Referral');
const { ensureUserReferralCode } = require('../services/referral.service');
const { awardLeaderboardPoints, getMonthlyLeaderboardData } = require('../services/leaderboard.service');
const Transaction = require('../models/Transaction');
const LeaderboardEntry = require('../models/LeaderboardEntry');

// Helper: compute yesterday's YYYY-MM-DD in America/New_York
const getYesterdayNYDateString = (now = new Date()) => {
	// Subtract 24 hours and extract NY calendar date (safe across DST boundaries via noon anchor)
	const todayStr = getNYDateString(now);
	const [y, m, d] = todayStr.split('-').map(Number);
	const noonUTC = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
	noonUTC.setUTCDate(noonUTC.getUTCDate() - 1);
	return getNYDateString(noonUTC);
};

// Helper: compute UTC start/end bounds for a "YYYY-MM" string
const getMonthDateBounds = (monthStr) => {
	const [year, month] = monthStr.split('-').map(Number);
	const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
	const end = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
	return { start, end };
};

// @description: Get user's rewards dashboard, balances, expiring notice, check-in state & ledger history
// @route GET /api/v1/rewards/dashboard
// @access private
const getRewardsDashboard = async (req, res) => {
	try {
		const userId = req.user._id;
		const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
		const limit = Math.min(parseInt(req.query.limit, 10) || 15, 50);
		const skip = (page - 1) * limit;

		const progressPage = Math.max(parseInt(req.query.progressPage, 10) || 1, 1);
		const progressLimit = Math.min(parseInt(req.query.progressLimit, 10) || 6, 30);
		const progressSkip = (progressPage - 1) * progressLimit;

		const progressFilter = {
			user: userId,
			'qualifiedPremiumChapters.0': { $exists: true }, // Only books with >= 1 premium chapter read
		};

		const [user, config, bonusSummary, novelProgress, totalProgress, ledgerEntries, totalLedger] =
			await Promise.all([
				User.findById(userId).select('coinBalance bonusCoinBalance checkIn referralCode'),
				getRewardConfig(),
				getActiveBonusWalletSummary(userId),
				UserNovelProgress.find(progressFilter)
					.populate('book', 'title slug bookImage status chapters')
					.sort({ lastReadAt: -1 })
					.skip(progressSkip)
					.limit(progressLimit),
				UserNovelProgress.countDocuments(progressFilter),
				WalletLedger.find({ user: userId })
					.sort({ createdAt: -1 })
					.skip(skip)
					.limit(limit),
				WalletLedger.countDocuments({ user: userId }),
			]);

		if (!user) {
			return res.status(404).json({ status: 'fail', message: 'User not found' });
		}

		// Keep User.bonusCoinBalance synced if expired batches haven't been swept yet
		if (user.bonusCoinBalance !== bonusSummary.trueBonusBalance) {
			await User.updateOne(
				{ _id: userId },
				{ $set: { bonusCoinBalance: bonusSummary.trueBonusBalance } }
			);
		}

		const todayNY = getNYDateString();
		const yesterdayNY = getYesterdayNYDateString();
		const checkedInToday = user.checkIn?.lastCheckInDate === todayNY;

		// Determine effective current streak (if user missed yesterday, streak will reset on next claim)
		let effectiveStreak = user.checkIn?.currentStreak || 0;
		if (!checkedInToday && user.checkIn?.lastCheckInDate !== yesterdayNY) {
			effectiveStreak = 0;
		}

		const nextDayIndex = checkedInToday
			? effectiveStreak % 7
			: effectiveStreak % 7;

		// Format novel milestone progress for UI
		const formattedNovelProgress = novelProgress
			.filter((p) => p.book) // Guard against deleted books
			.map((p) => {
				const uniqueReadCount = p.qualifiedPremiumChapters.length;
				const nextMilestone =
					config.readingMilestones.find((m) => m.chaptersRequired > uniqueReadCount) || null;

				return {
					bookId: p.book._id,
					title: p.book.title,
					slug: p.book.slug,
					bookImage: p.book.bookImage,
					status: p.book.status,
					totalPublishedChapters: p.book.chapters?.length || 0,
					uniquePremiumChaptersRead: uniqueReadCount,
					claimedMilestones: p.claimedMilestones,
					nextMilestone,
					completionRewardClaimed: p.completionRewardClaimed,
				};
			});

		res.status(200).json({
			status: 'success',
			data: {
				balances: {
					purchasedCoins: user.coinBalance,
					bonusCoins: bonusSummary.trueBonusBalance,
					bonusChapterMaxCost: config.bonusChapterMaxCost,
				},
				expiryNotice: {
					expiringAmount: bonusSummary.expiringAmount,
					expiresAt: bonusSummary.expiresAt,
				},
				checkIn: {
					checkedInToday,
					currentStreak: effectiveStreak,
					highestStreak: user.checkIn?.highestStreak || 0,
					schedule: config.checkInSchedule, // [2, 3, 10, 3, 5, 5, 20]
					nextReward: config.checkInSchedule[nextDayIndex],
					nextDayNumber: nextDayIndex + 1,
				},
				novelProgress: formattedNovelProgress,
				novelProgressPagination: {
					total: totalProgress,
					currentPage: progressPage,
					totalPages: Math.ceil(totalProgress / progressLimit),
				},
				rules: {
					readingMilestones: config.readingMilestones,
					novelCompletionTiers: config.novelCompletionTiers,
				},
				ledger: {
					entries: ledgerEntries,
					pagination: {
						total: totalLedger,
						currentPage: page,
						totalPages: Math.ceil(totalLedger / limit),
					},
				},
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Claim daily check-in reward (7-day cycle)
// @route POST /api/v1/rewards/check-in
// @access private
const claimDailyCheckIn = async (req, res) => {
	try {
		const userId = req.user._id;
		const todayNY = getNYDateString();
		const yesterdayNY = getYesterdayNYDateString();

		const [user, config] = await Promise.all([
			User.findById(userId).select('checkIn bonusCoinBalance coinBalance role'),
			getRewardConfig(),
		]);

		if (!user) {
			return res.status(404).json({ status: 'fail', message: 'User not found' });
		}

		if (user.checkIn?.lastCheckInDate === todayNY) {
			return res.status(400).json({
				status: 'fail',
				message: 'Daily check-in already claimed today',
			});
		}

		// Calculate new streak day (1..7)
		const prevStreak = user.checkIn?.currentStreak || 0;
		const isConsecutive = user.checkIn?.lastCheckInDate === yesterdayNY;

		// After Day 7, next consecutive day starts a fresh 7-day cycle at Day 1
		const newStreak = isConsecutive ? (prevStreak % 7) + 1 : 1;
		const rewardCoins = config.checkInSchedule[newStreak - 1] ?? config.checkInSchedule[0];

		// Atomic conditional update prevents concurrent double-claims on the same day
		const updatedUser = await User.findOneAndUpdate(
			{
				_id: userId,
				'checkIn.lastCheckInDate': { $ne: todayNY },
			},
			{
				$set: {
					'checkIn.currentStreak': newStreak,
					'checkIn.lastCheckInDate': todayNY,
					'checkIn.highestStreak': Math.max(user.checkIn?.highestStreak || 0, newStreak),
				},
			},
			{ new: true }
		);

		if (!updatedUser) {
			return res.status(400).json({
				status: 'fail',
				message: 'Daily check-in already claimed today',
			});
		}

		const creditResult = await creditBonusCoins({
			userId,
			amount: rewardCoins,
			source: 'DAILY_CHECKIN',
			idempotencyKey: `checkin:${userId}:${todayNY}`,
			description: `Daily check-in reward (Day ${newStreak} of 7)`,
		});

		if (newStreak === 7) {
			await awardLeaderboardPoints({
				userId,
				activityType: 'SEVEN_DAY_STREAK',
				points: config.leaderboardPoints.sevenDayStreak ?? 10,
				idempotencyKey: `lb:streak7:${userId}:${todayNY}`,
			});
		}

		res.status(200).json({
			status: 'success',
			message: `Checked in! Earned ${rewardCoins} bonus coins (Day ${newStreak}/7).`,
			data: {
				dayClaimed: newStreak,
				coinsEarned: rewardCoins,
				currentStreak: updatedUser.checkIn.currentStreak,
				highestStreak: updatedUser.checkIn.highestStreak,
				bonusCoinBalance: creditResult.bonusBalance,
				purchasedCoinBalance: creditResult.purchasedBalance,
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Record qualified chapter read (>= 80% scroll & >= 30s active dwell time)
//               Evaluates premium chapter milestones & novel completion rewards
// @route POST /api/v1/rewards/chapters/:chapterId/mark-read
// @access private
const markChapterRead = async (req, res) => {
	try {
		const { chapterId } = req.params;
		const { scrollPercentage, activeSeconds } = req.body;
		const userId = req.user._id;

		// 1. Validate reading progress threshold (80% scroll + 30 seconds dwell time)
		if (Number(scrollPercentage) < 80 || Number(activeSeconds) < 30) {
			return res.status(400).json({
				status: 'fail',
				message: 'Minimum reading threshold not met (requires >= 80% scroll and >= 30s active reading).',
			});
		}

		const [chapter, user, config] = await Promise.all([
			Chapter.findById(chapterId),
			User.findById(userId).select('unlockedChapters role bonusCoinBalance coinBalance'),
			getRewardConfig(),
		]);

		if (!chapter) {
			return res.status(404).json({ status: 'fail', message: 'Chapter not found' });
		}
		if (!user) {
			return res.status(404).json({ status: 'fail', message: 'User not found' });
		}

		const book = await Book.findById(chapter.book).select('title chapters status freeChapters');
		if (!book) {
			return res.status(404).json({ status: 'fail', message: 'Book not found' });
		}

		// 2. Verify access & determine if this is a qualifying premium chapter
		const hasUnlocked = user.unlockedChapters.some((id) => id.equals(chapter._id));
		if (chapter.isLocked && !hasUnlocked && user.role !== 'admin') {
			return res.status(403).json({
				status: 'fail',
				message: 'Chapter must be unlocked before recording reading progress.',
			});
		}

		// Qualifying premium chapter: was paid/unlocked by user (or chapterNo > book.freeChapters / coinCost > 0)
		const isPremiumChapter = Boolean(chapter.isLocked && hasUnlocked);

		// Capture existing progress so a repeated read cannot earn leaderboard points again.
		const progressBeforeUpdate = await UserNovelProgress.findOne(
			{ user: userId, book: book._id }
		).select('qualifiedPremiumChapters');

		const wasAlreadyRead = progressBeforeUpdate?.qualifiedPremiumChapters.some(
			(id) => id.equals(chapter._id)
		) ?? false;

		// Upsert UserNovelProgress and add chapterId atomically if it's a premium chapter
		const updateOps = {
			$set: { lastReadAt: new Date() },
		};
		if (isPremiumChapter) {
			updateOps.$addToSet = { qualifiedPremiumChapters: chapter._id };
		}

		const progress = await UserNovelProgress.findOneAndUpdate(
			{ user: userId, book: book._id },
			updateOps,
			{ upsert: true, new: true }
		);

		if (isPremiumChapter && !wasAlreadyRead) {
			await awardLeaderboardPoints({
				userId,
				activityType: 'READ_PREMIUM_CHAPTER',
				points: config.leaderboardPoints.readPremiumChapter ?? 2,
				idempotencyKey: `lb:read:${userId}:${chapter._id}`,
				referenceId: chapter._id.toString(),
				incrementChaptersRead: true, // Tracks tie-breaker count for this month
			});
		}

		const rewardsGranted = [];
		let latestBonusBalance = user.bonusCoinBalance;

		// 3. Evaluate Incremental Reading Milestones (10, 25, 50, 100, 200 unique premium chapters)
		if (isPremiumChapter) {
			const uniqueCount = progress.qualifiedPremiumChapters.length;

			for (const milestone of config.readingMilestones) {
				if (
					uniqueCount >= milestone.chaptersRequired &&
					!progress.claimedMilestones.includes(milestone.chaptersRequired)
				) {
					// Atomically claim milestone on progress doc to prevent race conditions
					const claimedProgress = await UserNovelProgress.findOneAndUpdate(
						{
							_id: progress._id,
							claimedMilestones: { $ne: milestone.chaptersRequired },
						},
						{
							$addToSet: { claimedMilestones: milestone.chaptersRequired },
						},
						{ new: true }
					);

					if (claimedProgress) {
						const credit = await creditBonusCoins({
							userId,
							amount: milestone.rewardCoins,
							source: 'READING_MILESTONE',
							idempotencyKey: `milestone:${userId}:${book._id}:${milestone.chaptersRequired}`,
							referenceId: book._id.toString(),
							description: `Reading milestone: ${milestone.chaptersRequired} premium chapters in "${book.title}"`,
						});

						if (!credit.duplicate) {
							latestBonusBalance = credit.bonusBalance;
							rewardsGranted.push({
								type: 'READING_MILESTONE',
								milestone: milestone.chaptersRequired,
								coinsEarned: milestone.rewardCoins,
							});
						}
					}
				}
			}
		}

		// 4. Evaluate Novel Completion Reward (both 'completed' and 'ongoing' novels)
		// Triggered when reader finishes the final published chapter of the novel
		const totalPublishedChapters = book.chapters?.length || 0;
		const isFinalChapter =
			totalPublishedChapters > 0 &&
			(chapter.chapterNo === totalPublishedChapters ||
				book.chapters[totalPublishedChapters - 1]?.equals(chapter._id));

		if (isFinalChapter && !progress.completionRewardClaimed) {
			// Determine reward tier based on novel's total chapter count
			let completionCoins = config.novelCompletionTiers.upTo50;
			if (totalPublishedChapters > 200) {
				completionCoins = config.novelCompletionTiers.above200;
			} else if (totalPublishedChapters >= 101) {
				completionCoins = config.novelCompletionTiers.from101To200;
			} else if (totalPublishedChapters >= 51) {
				completionCoins = config.novelCompletionTiers.from51To100;
			}

			const claimedCompletion = await UserNovelProgress.findOneAndUpdate(
				{
					_id: progress._id,
					completionRewardClaimed: false,
				},
				{
					$set: { completionRewardClaimed: true },
				},
				{ new: true }
			);

			if (claimedCompletion) {
				const credit = await creditBonusCoins({
					userId,
					amount: completionCoins,
					source: 'NOVEL_COMPLETION',
					idempotencyKey: `completion:${userId}:${book._id}`,
					referenceId: book._id.toString(),
					description: `Completed "${book.title}" (${totalPublishedChapters} chapters)`,
				});

				await awardLeaderboardPoints({
					userId,
					activityType: 'COMPLETE_NOVEL',
					points: config.leaderboardPoints.completeNovel ?? 25,
					idempotencyKey: `lb:complete:${userId}:${book._id}`,
					referenceId: book._id.toString(),
				});

				if (!credit.duplicate) {
					latestBonusBalance = credit.bonusBalance;
					rewardsGranted.push({
						type: 'NOVEL_COMPLETION',
						totalChapters: totalPublishedChapters,
						coinsEarned: completionCoins,
					});
				}
			}
		}

		res.status(200).json({
			status: 'success',
			data: {
				isPremiumChapter,
				uniquePremiumChaptersRead: progress.qualifiedPremiumChapters.length,
				rewardsGranted,
				bonusCoinBalance: latestBonusBalance,
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Get current reward system configuration
// @route GET /api/v1/rewards/admin/config
// @access private (Admin only)
const getAdminRewardConfig = async (req, res) => {
	try {
		const config = await getRewardConfig();
		res.status(200).json({ status: 'success', data: config });
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Update reward configuration & log audit trail
// @route PATCH /api/v1/rewards/admin/config
// @access private (Admin only)
const updateAdminRewardConfig = async (req, res) => {
	try {
		const config = await getRewardConfig();
		const beforeSnapshot = config.toObject();

		const allowedFields = [
			'bonusChapterMaxCost',
			'checkInSchedule',
			'readingMilestones',
			'novelCompletionTiers',
			'referralRewards',
			'socialRewards',
			'leaderboardPoints',
			'leaderboardPrizes',
		];

		for (const field of allowedFields) {
			if (req.body[field] !== undefined) {
				config[field] = req.body[field];
			}
		}
		config.updatedBy = req.user._id;
		await config.save();

		await RewardAuditLog.create({
			admin: req.user._id,
			action: 'UPDATE_CONFIG',
			before: beforeSnapshot,
			after: config.toObject(),
			reason: req.body.reason || 'Admin updated reward configuration',
		});

		res.status(200).json({
			status: 'success',
			message: 'Reward configuration updated',
			data: config,
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Admin manual credit/adjustment to a user's bonus or purchased wallet
// @route POST /api/v1/rewards/admin/adjust-balance
// @access private (Admin only)
const adminAdjustUserBalance = async (req, res) => {
	try {
		const { userId, walletType, amount, reason } = req.body;
		const numericAmount = Number(amount);

		if (!userId || !['bonus', 'purchased'].includes(walletType) || !numericAmount || numericAmount <= 0) {
			return res.status(400).json({
				status: 'fail',
				message: 'Provide valid userId, walletType ("bonus" or "purchased"), and positive amount.',
			});
		}

		const targetUser = await User.findById(userId).select('coinBalance bonusCoinBalance username');
		if (!targetUser) {
			return res.status(404).json({ status: 'fail', message: 'Target user not found' });
		}

		const beforeBalances = {
			purchasedCoins: targetUser.coinBalance,
			bonusCoins: targetUser.bonusCoinBalance,
		};

		const creditPayload = {
			userId,
			amount: numericAmount,
			source: 'ADMIN_MANUAL',
			idempotencyKey: `admin:${req.user._id}:${userId}:${Date.now()}`,
			description: reason || `Admin credit (${numericAmount} ${walletType} coins)`,
		};

		const result =
			walletType === 'bonus'
				? await creditBonusCoins(creditPayload)
				: await creditPurchasedCoins(creditPayload);

		await RewardAuditLog.create({
			admin: req.user._id,
			action: 'MANUAL_BALANCE_ADJUSTMENT',
			targetUser: userId,
			before: beforeBalances,
			after: {
				purchasedCoins: result.purchasedBalance,
				bonusCoins: result.bonusBalance,
			},
			reason: reason || 'Manual admin adjustment',
		});

		res.status(200).json({
			status: 'success',
			message: `Credited ${numericAmount} ${walletType} coins to ${targetUser.username}.`,
			data: {
				purchasedCoins: result.purchasedBalance,
				bonusCoins: result.bonusBalance,
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Get user's referral link, monthly cap status, and referral list
// @route GET /api/v1/rewards/referrals
// @access private
const getReferralSummary = async (req, res) => {
	try {
		const userId = req.user._id;
		const [referralCode, config, referrals, totalEarnedAgg] = await Promise.all([
			ensureUserReferralCode(userId),
			getRewardConfig(),
			Referral.find({ referrer: userId })
				.populate('referee', 'username avatar createdAt')
				.sort({ createdAt: -1 })
				.limit(50),
			WalletLedger.aggregate([
				{
					$match: {
						user: new mongoose.Types.ObjectId(userId),
						walletType: 'bonus',
						source: { $in: ['REFERRAL_REGISTER', 'REFERRAL_PURCHASE'] },
					},
				},
				{ $group: { _id: null, totalCoins: { $sum: '$amount' } } },
			]),
		]);

		const currentMonth = getNYMonthString();
		const monthlyVerifiedCount = referrals.filter(
			(r) => r.registrationMonth === currentMonth && r.status === 'verified'
		).length;

		res.status(200).json({
			status: 'success',
			data: {
				referralCode,
				referralLink: `${process.env.FRONTEND_USER_URL}/signup?ref=${referralCode}`,
				rewardsConfig: config.referralRewards,
				monthlyCap: {
					used: monthlyVerifiedCount,
					limit: config.referralRewards.monthlyRegistrationCap,
				},
				totalReferralCoinsEarned: totalEarnedAgg[0]?.totalCoins || 0,
				referrals: referrals.map((r) => ({
					id: r._id,
					username: r.referee?.username || 'Deleted User',
					avatar: r.referee?.avatar || null,
					status: r.status,
					joinedAt: r.createdAt,
					registrationRewarded: Boolean(r.registrationRewardedAt),
					firstPurchaseRewarded: Boolean(r.firstPurchaseRewardedAt),
				})),
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};


// @description: Get monthly leaderboard rankings, prizes, and current user's standing
// @route GET /api/v1/rewards/leaderboard
// @access public (uses optionalAuthMiddleware so guests can view Top 5 on homepage)
const getLeaderboard = async (req, res) => {
	try {
		const userId = req.user ? req.user._id : null;
		const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
		const month = typeof req.query.month === 'string' ? req.query.month : undefined;

		const data = await getMonthlyLeaderboardData({ userId, month, limit });
		res.status(200).json({ status: 'success', data });
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Get Section 8.1 Rewards & Economy Performance Metrics for a given month
// @route GET /api/v1/rewards/admin/metrics?month=YYYY-MM
// @access private (Admin only)
const getAdminRewardMetrics = async (req, res) => {
	try {
		const targetMonth =
			typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month)
				? req.query.month
				: getNYMonthString();

		const { start: monthStart, end: monthEnd } = getMonthDateBounds(targetMonth);
		const now = new Date();

		const [
			bonusLedgerSummary,
			routineAvgPerUser,
			outstandingBonusAgg,
			chaptersUnlockedWithBonus,
			rewardRecipientIds,
			payingUsersInMonth,
			revenueAgg,
			activeReadersCount,
			referralStats,
			streakStats,
			novelCompletionCount,
			leaderboardStats,
		] = await Promise.all([
			// 1. Bonus coins issued, redeemed, and expired during targetMonth
			WalletLedger.aggregate([
				{
					$match: {
						walletType: 'bonus',
						createdAt: { $gte: monthStart, $lte: monthEnd },
					},
				},
				{
					$group: {
						_id: '$entryType',
						totalCoins: { $sum: { $abs: '$amount' } },
						count: { $sum: 1 },
					},
				},
			]),

			// 2. Routine monthly engagement bonus coins per active earner (excludes referrals & leaderboard prizes)
			WalletLedger.aggregate([
				{
					$match: {
						walletType: 'bonus',
						entryType: 'CREDIT',
						source: { $in: ['DAILY_CHECKIN', 'READING_MILESTONE', 'NOVEL_COMPLETION'] },
						createdAt: { $gte: monthStart, $lte: monthEnd },
					},
				},
				{
					$group: {
						_id: '$user',
						userRoutineCoins: { $sum: '$amount' },
					},
				},
				{
					$group: {
						_id: null,
						avgRoutineCoinsPerUser: { $avg: '$userRoutineCoins' },
						maxRoutineCoinsBySingleUser: { $max: '$userRoutineCoins' },
						routineEarnersCount: { $sum: 1 },
					},
				},
			]),

			// 3. Current live outstanding unexpired bonus coin liability across all users
			WalletLedger.aggregate([
				{
					$match: {
						walletType: 'bonus',
						entryType: 'CREDIT',
						remainingAmount: { $gt: 0 },
						expiresAt: { $gt: now },
					},
				},
				{
					$group: {
						_id: null,
						totalOutstandingBonusCoins: { $sum: '$remainingAmount' },
					},
				},
			]),

			// 4. Number of premium chapters unlocked using bonus coins in targetMonth
			WalletLedger.countDocuments({
				walletType: 'bonus',
				entryType: 'SPEND',
				source: 'CHAPTER_UNLOCK',
				createdAt: { $gte: monthStart, $lte: monthEnd },
			}),

			// 5. Distinct users who received any reward bonus coins in targetMonth
			WalletLedger.distinct('user', {
				walletType: 'bonus',
				entryType: 'CREDIT',
				source: { $ne: 'WELCOME_GIFT' },
				createdAt: { $gte: monthStart, $lte: monthEnd },
			}),

			// 6. Distinct users who completed a successful coin purchase in targetMonth
			Transaction.distinct('user', {
				status: 'successful',
				createdAt: { $gte: monthStart, $lte: monthEnd },
			}),

			// 7. Total purchased coins & USD revenue in targetMonth
			Transaction.aggregate([
				{
					$match: {
						status: 'successful',
						createdAt: { $gte: monthStart, $lte: monthEnd },
					},
				},
				{
					$group: {
						_id: null,
						totalRevenueUSD: { $sum: '$amount' },
						totalPurchasedCoinsSold: { $sum: '$coins' },
						transactionCount: { $sum: 1 },
					},
				},
			]),

			// 8. Monthly active readers (users with reading activity in targetMonth)
			UserNovelProgress.countDocuments({
				lastReadAt: { $gte: monthStart, $lte: monthEnd },
			}),

			// 9. Referral registrations, first purchases, and referred-user retention
			Referral.aggregate([
				{ $match: { registrationMonth: targetMonth } },
				{
					$group: {
						_id: null,
						totalReferrals: { $sum: 1 },
						verifiedRegistrations: {
							$sum: { $cond: [{ $in: ['$status', ['verified', 'cap_exceeded']] }, 1, 0] },
						},
						firstPurchases: {
							$sum: { $cond: [{ $ne: ['$firstPurchaseRewardedAt', null] }, 1, 0] },
						},
					},
				},
			]),

			// 10. Reading streak retention (users with active streak >= 3 and full 7-day completions)
			User.aggregate([
				{ $match: { role: 'user' } },
				{
					$group: {
						_id: null,
						usersWithActiveStreak3Plus: {
							$sum: { $cond: [{ $gte: ['$checkIn.currentStreak', 3] }, 1, 0] },
						},
						usersReached7DayStreak: {
							$sum: { $cond: [{ $gte: ['$checkIn.highestStreak', 7] }, 1, 0] },
						},
					},
				},
			]),

			// 11. Novel completions rewarded in targetMonth
			WalletLedger.countDocuments({
				walletType: 'bonus',
				entryType: 'CREDIT',
				source: 'NOVEL_COMPLETION',
				createdAt: { $gte: monthStart, $lte: monthEnd },
			}),

			// 12. Leaderboard participation & top-5 activity share
			LeaderboardEntry.find({ month: targetMonth, points: { $gt: 0 } })
				.sort({ points: -1, uniquePremiumChaptersRead: -1 })
				.select('points uniquePremiumChaptersRead'),
		]);

		// Format bonus ledger totals
		const ledgerByType = bonusLedgerSummary.reduce((acc, row) => {
			acc[row._id] = row.totalCoins;
			return acc;
		}, {});

		const bonusCoinsIssued = ledgerByType.CREDIT || 0;
		const bonusCoinsRedeemed = ledgerByType.SPEND || 0;
		const bonusCoinsExpired = ledgerByType.EXPIRY || 0;

		// Conversion rate: % of reward recipients in targetMonth who subsequently purchased coins
		const recipientSet = new Set(rewardRecipientIds.map((id) => id.toString()));
		const convertingRecipients = payingUsersInMonth.filter((id) =>
			recipientSet.has(id.toString())
		).length;
		const rewardToPaidConversionRate =
			recipientSet.size > 0
				? Number(((convertingRecipients / recipientSet.size) * 100).toFixed(2))
				: 0;

		// Revenue & purchased coins per active reader
		const rev = revenueAgg[0] || { totalRevenueUSD: 0, totalPurchasedCoinsSold: 0 };
		const safeActiveReaders = Math.max(activeReadersCount, 1);
		const purchasedCoinsPerActiveReader =
			activeReadersCount > 0
				? Number((rev.totalPurchasedCoinsSold / safeActiveReaders).toFixed(2))
				: 0;
		const revenuePerActiveReaderUSD =
			activeReadersCount > 0
				? Number((rev.totalRevenueUSD / safeActiveReaders).toFixed(2))
				: 0;

		// Leaderboard top-5 share of total monthly points
		const totalLeaderboardParticipants = leaderboardStats.length;
		const totalLeaderboardPoints = leaderboardStats.reduce((sum, e) => sum + e.points, 0);
		const top5Points = leaderboardStats.slice(0, 5).reduce((sum, e) => sum + e.points, 0);
		const top5ActivitySharePercent =
			totalLeaderboardPoints > 0
				? Number(((top5Points / totalLeaderboardPoints) * 100).toFixed(2))
				: 0;

		const ref = referralStats[0] || {
			totalReferrals: 0,
			verifiedRegistrations: 0,
			firstPurchases: 0,
		};
		const routine = routineAvgPerUser[0] || {
			avgRoutineCoinsPerUser: 0,
			maxRoutineCoinsBySingleUser: 0,
			routineEarnersCount: 0,
		};

		res.status(200).json({
			status: 'success',
			data: {
				month: targetMonth,
				bonusEconomy: {
					bonusCoinsIssued,
					bonusCoinsRedeemed,
					bonusCoinsExpired,
					outstandingBonusCoinBalance: outstandingBonusAgg[0]?.totalOutstandingBonusCoins || 0,
					premiumChaptersUnlockedWithBonus: chaptersUnlockedWithBonus,
					routineEngagementBudgetCheck: {
						avgRoutineCoinsPerEarner: Number((routine.avgRoutineCoinsPerUser || 0).toFixed(2)),
						maxRoutineCoinsBySingleUser: routine.maxRoutineCoinsBySingleUser || 0,
						routineEarnersCount: routine.routineEarnersCount || 0,
					},
				},
				monetizationAndConversion: {
					rewardRecipientsCount: recipientSet.size,
					convertingRecipientsCount: convertingRecipients,
					rewardToPaidConversionRatePercent: rewardToPaidConversionRate,
					totalRevenueUSD: Number(rev.totalRevenueUSD.toFixed(2)),
					totalPurchasedCoinsSold: rev.totalPurchasedCoinsSold,
					purchasedCoinsPerActiveReader,
					revenuePerActiveReaderUSD,
				},
				referrals: {
					totalReferralsInitiated: ref.totalReferrals,
					verifiedRegistrations: ref.verifiedRegistrations,
					firstPurchases: ref.firstPurchases,
					referralToPurchaseRatePercent:
						ref.verifiedRegistrations > 0
							? Number(((ref.firstPurchases / ref.verifiedRegistrations) * 100).toFixed(2))
							: 0,
				},
				engagementAndRetention: {
					monthlyActiveReaders: activeReadersCount,
					novelCompletionsRewarded: novelCompletionCount,
					usersWithActiveStreak3Plus: streakStats[0]?.usersWithActiveStreak3Plus || 0,
					usersReached7DayStreak: streakStats[0]?.usersReached7DayStreak || 0,
				},
				leaderboard: {
					participantsCount: totalLeaderboardParticipants,
					totalPointsGenerated: totalLeaderboardPoints,
					top5PointsSharePercent: top5ActivitySharePercent,
				},
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Get a specific user's monthly breakdown of leaderboard points & bonus coins earned
// @route GET /api/v1/rewards/users/:userId/breakdown?month=YYYY-MM
// @access private (Admin only)
const getAdminUserBreakdown = async (req, res) => {
	try {
		const { userId } = req.params;
		const targetMonth =
			typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month)
				? req.query.month
				: getNYMonthString();

		if (!mongoose.Types.ObjectId.isValid(userId)) {
			return res.status(400).json({ status: 'fail', message: 'Invalid user ID' });
		}

		const { start: monthStart, end: monthEnd } = getMonthDateBounds(targetMonth);
		const userObjectId = new mongoose.Types.ObjectId(userId);

		const [user, leaderboardEntry, bonusBySource, bonusHistory, novelProgress] = await Promise.all([
			User.findById(userId).select('username email avatar coinBalance bonusCoinBalance checkIn'),
			LeaderboardEntry.findOne({ user: userObjectId, month: targetMonth }),
			WalletLedger.aggregate([
				{
					$match: {
						user: userObjectId,
						walletType: 'bonus',
						entryType: 'CREDIT',
						createdAt: { $gte: monthStart, $lte: monthEnd },
					},
				},
				{
					$group: {
						_id: '$source',
						totalCoins: { $sum: '$amount' },
						count: { $sum: 1 },
					},
				},
				{ $sort: { totalCoins: -1 } },
			]),
			WalletLedger.find({
				user: userObjectId,
				walletType: 'bonus',
				entryType: 'CREDIT',
				createdAt: { $gte: monthStart, $lte: monthEnd },
			})
				.sort({ createdAt: -1 })
				.limit(30)
				.select('source amount description createdAt expiresAt'),
			// Populate each book and the exact chapters recorded as read
			UserNovelProgress.find({
				user: userObjectId,
				'qualifiedPremiumChapters.0': { $exists: true },
			})
				.populate('book', 'title slug bookImage')
				.populate('qualifiedPremiumChapters', 'chapterNo title isLocked coinCost')
				.sort({ lastReadAt: -1 })
				.limit(20),
		]);

		if (!user) {
			return res.status(404).json({ status: 'fail', message: 'User not found' });
		}

		// Estimate points breakdown from LeaderboardEntry + config if no separate event log is stored
		const config = await getRewardConfig();
		const ptsCfg = config.leaderboardPoints || {};

		// Build a source -> count map from this user's monthly WalletLedger credits
		const sourceCounts = bonusBySource.reduce((acc, s) => {
			acc[s._id] = s.count;
			return acc;
		}, {});

		// Derive exact points breakdown per activity using current RewardConfig rates
		const chaptersReadCount = leaderboardEntry?.uniquePremiumChaptersRead || 0;
		const novelCompletionsCount = sourceCounts.NOVEL_COMPLETION || 0;
		const referralSignupsCount = sourceCounts.REFERRAL_REGISTER || 0;
		const referralPurchasesCount = sourceCounts.REFERRAL_PURCHASE || 0;
		const totalPoints = leaderboardEntry?.points || 0;

		const rawBreakdown = [
			{
				activity: 'READ_PREMIUM_CHAPTER',
				label: 'Read Qualified Premium Chapters',
				count: chaptersReadCount,
				pointsPerEvent: ptsCfg.readPremiumChapter ?? 2,
				totalPoints: chaptersReadCount * (ptsCfg.readPremiumChapter ?? 2),
			},
			{
				activity: 'COMPLETE_NOVEL',
				label: 'Completed Novels',
				count: novelCompletionsCount,
				pointsPerEvent: ptsCfg.completeNovel ?? 25,
				totalPoints: novelCompletionsCount * (ptsCfg.completeNovel ?? 25),
			},
			{
				activity: 'REFERRAL_REGISTER',
				label: 'Verified Referral Signups',
				count: referralSignupsCount,
				pointsPerEvent: ptsCfg.referralRegister ?? 5,
				totalPoints: referralSignupsCount * (ptsCfg.referralRegister ?? 5),
			},
			{
				activity: 'REFERRAL_FIRST_PURCHASE',
				label: 'Referral First Purchases',
				count: referralPurchasesCount,
				pointsPerEvent: ptsCfg.referralFirstPurchase ?? 20,
				totalPoints: referralPurchasesCount * (ptsCfg.referralFirstPurchase ?? 20),
			},
		];

		// Any remaining points (e.g., 7-day check-in streaks, since check-ins don't have a separate streak-7 source in WalletLedger)
		const accountedPoints = rawBreakdown.reduce((sum, item) => sum + item.totalPoints, 0);
		const remainingPoints = totalPoints - accountedPoints;
		if (remainingPoints > 0) {
			const streakPts = ptsCfg.sevenDayStreak ?? 10;
			rawBreakdown.push({
				activity: 'SEVEN_DAY_STREAK',
				label: '7-Day Check-In Streaks / Other',
				count: remainingPoints % streakPts === 0 ? remainingPoints / streakPts : null,
				pointsPerEvent: streakPts,
				totalPoints: remainingPoints,
			});
		}

		// Only return rows that actually contributed points
		const pointsByActivity = rawBreakdown.filter((item) => item.totalPoints > 0);

		const readingDetails = novelProgress
			.filter((p) => p.book) // Guard against deleted books
			.map((p) => ({
				bookId: p.book._id,
				title: p.book.title,
				slug: p.book.slug,
				bookImage: p.book.bookImage,
				lastReadAt: p.lastReadAt,
				chaptersCount: p.qualifiedPremiumChapters.length,
				chapters: p.qualifiedPremiumChapters
					.filter(Boolean)
					.sort((a, b) => a.chapterNo - b.chapterNo)
					.map((ch) => ({
						_id: ch._id,
						chapterNo: ch.chapterNo,
						title: ch.title,
						isLocked: ch.isLocked,
						coinCost: ch.coinCost,
					})),
			}));

		res.status(200).json({
			status: 'success',
			data: {
				month: targetMonth,
				user: {
					_id: user._id,
					username: user.username,
					email: user.email,
					avatar: user.avatar,
					purchasedCoins: user.coinBalance,
					bonusCoins: user.bonusCoinBalance,
					currentStreak: user.checkIn?.currentStreak || 0,
					highestStreak: user.checkIn?.highestStreak || 0,
				},
				leaderboard: {
					points: totalPoints,
					uniquePremiumChaptersRead: chaptersReadCount,
					pointsByActivity,
				},
				readingDetails,
				bonusCoins: {
					totalEarnedInMonth: bonusBySource.reduce((sum, s) => sum + s.totalCoins, 0),
					bySource: bonusBySource.map((s) => ({
						source: s._id,
						totalCoins: s.totalCoins,
						count: s.count,
					})),
					recentEntries: bonusHistory,
				},
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

module.exports = {
	getRewardsDashboard,
	claimDailyCheckIn,
	markChapterRead,
	getAdminRewardConfig,
	updateAdminRewardConfig,
	adminAdjustUserBalance,
	getReferralSummary,
	getLeaderboard,
	getAdminRewardMetrics,
	getAdminUserBreakdown,
};