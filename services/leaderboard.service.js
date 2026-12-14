const User = require('../models/User');
const LeaderboardEntry = require('../models/LeaderboardEntry');
const LeaderboardPointLog = require('../models/LeaderboardPointLog');
const { creditBonusCoins } = require('./wallet.service');
const { getNYMonthString, getRewardConfig } = require('../utils/rewardHelpers');

/**
 * Award leaderboard points idempotently for the current NY calendar month.
 * Admins are excluded from competing on the reader leaderboard.
 */
const awardLeaderboardPoints = async ({
	userId,
	activityType,
	points,
	idempotencyKey,
	referenceId = null,
	incrementChaptersRead = false,
	earnedAt = new Date(),
}) => {
	if (!points || points <= 0) return null;

	// Exclude admins from leaderboard rankings
	const user = await User.findById(userId).select('role');
	if (!user || user.role === 'admin') return null;

	const month = getNYMonthString(earnedAt);

	try {
		// 1. Insert idempotency log first; duplicate key error (11000) safely aborts duplicate awards
		await LeaderboardPointLog.create({
			month,
			user: userId,
			activityType,
			points,
			idempotencyKey,
			referenceId,
		});
	} catch (err) {
		if (err.code === 11000) {
			return { duplicate: true };
		}
		throw err;
	}

	// 2. Atomically increment monthly points (and uniquePremiumChaptersRead if applicable)
	const incFields = { points };
	if (incrementChaptersRead) {
		incFields.uniquePremiumChaptersRead = 1;
	}

	const entry = await LeaderboardEntry.findOneAndUpdate(
		{ month, user: userId },
		{ $inc: incFields },
		{ upsert: true, new: true }
	);

	return { duplicate: false, entry };
};

/**
 * Fetch top leaderboard standings + authenticated user's exact rank & gap to next position
 */
const getMonthlyLeaderboardData = async ({ userId, month = getNYMonthString(), limit = 20 }) => {
	const config = await getRewardConfig();
	const prizes = config.leaderboardPrizes || [1000, 600, 400, 250, 150];

	// Fetch top N entries sorted by points DESC, then uniquePremiumChaptersRead DESC
	const topEntries = await LeaderboardEntry.find({ month, points: { $gt: 0 } })
		.sort({ points: -1, uniquePremiumChaptersRead: -1, updatedAt: 1 })
		.limit(limit)
		.populate('user', 'username avatar');

	const rankings = topEntries
		.filter((e) => e.user) // Guard against deleted accounts
		.map((entry, idx) => ({
			rank: idx + 1,
			userId: entry.user._id,
			username: entry.user.username,
			avatar: entry.user.avatar,
			points: entry.points,
			uniquePremiumChaptersRead: entry.uniquePremiumChaptersRead,
			prizeCoins: prizes[idx] || 0,
		}));

	// Compute authenticated user's rank and points gap to next position
	let myStanding = {
		rank: null,
		points: 0,
		uniquePremiumChaptersRead: 0,
		pointsToNextRank: null,
		nextRankTarget: null,
	};

	if (userId) {
		const myEntry = await LeaderboardEntry.findOne({ month, user: userId });

		if (myEntry && myEntry.points > 0) {
			// Count how many users rank strictly ahead of this user
			const aheadCount = await LeaderboardEntry.countDocuments({
				month,
				$or: [
					{ points: { $gt: myEntry.points } },
					{
						points: myEntry.points,
						uniquePremiumChaptersRead: { $gt: myEntry.uniquePremiumChaptersRead },
					},
					{
						points: myEntry.points,
						uniquePremiumChaptersRead: myEntry.uniquePremiumChaptersRead,
						updatedAt: { $lt: myEntry.updatedAt },
					},
				],
			});

			const myRank = aheadCount + 1;
			let pointsToNextRank = 0;

			if (myRank > 1) {
				// Fetch the user directly ahead (at index aheadCount - 1)
				const [personAhead] = await LeaderboardEntry.find({ month, points: { $gt: 0 } })
					.sort({ points: -1, uniquePremiumChaptersRead: -1, updatedAt: 1 })
					.skip(aheadCount - 1)
					.limit(1)
					.select('points');

				if (personAhead) {
					pointsToNextRank = Math.max(personAhead.points - myEntry.points, 0);
				}
			}

			myStanding = {
				rank: myRank,
				points: myEntry.points,
				uniquePremiumChaptersRead: myEntry.uniquePremiumChaptersRead,
				pointsToNextRank: myRank === 1 ? 0 : pointsToNextRank,
				nextRankTarget: myRank === 1 ? null : myRank - 1,
			};
		} else {
			// User has 0 points so far: gap to enter the board is lowest ranked entry's points (or 1 pt)
			const lowestTop = rankings[rankings.length - 1];
			myStanding.pointsToNextRank = lowestTop ? lowestTop.points + 1 : 1;
		}
	}

	return {
		month,
		prizePool: prizes.map((coins, i) => ({ rank: i + 1, bonusCoins: coins })),
		pointsSchedule: config.leaderboardPoints,
		rankings,
		myStanding,
	};
};

module.exports = {
	awardLeaderboardPoints,
	getMonthlyLeaderboardData,
};