const cron = require('node-cron');
const LeaderboardEntry = require('../models/LeaderboardEntry');
const User = require('../models/User');
const { creditBonusCoins } = require('../services/wallet.service');
const { sendEmail } = require('../utils/emailService');
const { getNYDateParts, getNYMonthString, getRewardConfig } = require('../utils/rewardHelpers');

const distributePreviousMonthLeaderboardPrizes = async () => {
	const now = new Date();
	const { year, month } = getNYDateParts(now);

	// Compute previous calendar month string ("YYYY-MM")
	const prevMonthDate = new Date(Date.UTC(year, month - 2, 15, 12, 0, 0));
	const previousMonth = getNYMonthString(prevMonthDate);

	// Check if prizes were already distributed for previousMonth
	const alreadyAwarded = await LeaderboardEntry.exists({
		month: previousMonth,
		prizeAwardedAt: { $ne: null },
	});

	if (alreadyAwarded) return;

	const config = await getRewardConfig();
	const prizes = config.leaderboardPrizes || [1000, 600, 400, 250, 150];

	// Fetch top 5 entries for previousMonth (ties resolved by uniquePremiumChaptersRead)
	const winners = await LeaderboardEntry.find({
		month: previousMonth,
		points: { $gt: 0 },
	})
		.sort({ points: -1, uniquePremiumChaptersRead: -1, updatedAt: 1 })
		.limit(prizes.length);

	if (winners.length === 0) return;

	console.log(`🏆 Distributing monthly leaderboard prizes for ${previousMonth}...`);

	for (let i = 0; i < winners.length; i++) {
		const entry = winners[i];
		const rank = i + 1;
		const prizeCoins = prizes[i];
		if (!prizeCoins || prizeCoins <= 0) continue;

		// Atomically mark prizeAwardedAt so retries never double-pay
		const claimed = await LeaderboardEntry.findOneAndUpdate(
			{ _id: entry._id, prizeAwardedAt: null },
			{
				$set: {
					finalRank: rank,
					prizeCoinsAwarded: prizeCoins,
					prizeAwardedAt: new Date(),
				},
			},
			{ new: true }
		);

		if (!claimed) continue;

		await creditBonusCoins({
			userId: entry.user,
			amount: prizeCoins,
			source: 'LEADERBOARD_PRIZE',
			idempotencyKey: `lb:prize:${previousMonth}:rank:${rank}:${entry.user}`,
			referenceId: previousMonth,
			description: `Monthly Leaderboard Prize (#${rank} in ${previousMonth})`,
		});

		const user = await User.findById(entry.user).select('email username');
		if (user) {
			await sendEmail({
				to: user.email,
				subject: `🏆 You placed #${rank} on the NovelAngel Monthly Leaderboard!`,
				title: `Congratulations, #${rank} Reader!`,
				body: `<p>Hi ${user.username},</p>
								<p>You finished <b>#${rank}</b> on the NovelAngel leaderboard for <b>${previousMonth}</b> with <b>${entry.points} points</b>!</p>
								<p>We've credited your wallet with <b>${prizeCoins} bonus coins</b> as your monthly prize.</p>`,
				ctaText: 'View Rewards Wallet',
				ctaUrl: `${process.env.FRONTEND_USER_URL}/rewards`,
			});
		}
	}

	console.log(`Distributed leaderboard prizes for ${previousMonth} to ${winners.length} winner(s).`);
};

// Runs daily at 00:10 America/New_York
cron.schedule('10 0 * * *', distributePreviousMonthLeaderboardPrizes, {
	timezone: 'America/New_York',
});

console.log('⏰ Monthly leaderboard prize distribution job scheduled (America/New_York).');

module.exports = { distributePreviousMonthLeaderboardPrizes };