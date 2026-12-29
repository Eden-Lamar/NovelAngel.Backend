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
			try {
				await sendEmail({
					to: user.email,
					subject: `🏆 You placed #${rank} on the Novel Angel Monthly Leaderboard!`,
					preheader: `You finished #${rank} in ${previousMonth} and earned ${prizeCoins.toLocaleString()} bonus coins.`,
					topLabel: 'Monthly reward',
					eyebrow: `${previousMonth} Leaderboard`,
					title: `You placed #${rank}!`,
					body: `<p style="margin:0 0 16px 0;">Hi ${user.username},</p>
							<p style="margin:0;">Congratulations on finishing at the top of the Novel Angel leaderboard for <strong>${previousMonth}</strong>. Your bonus coins have been credited to your rewards wallet and are ready to use on premium chapters.</p>`,
					details: [
						{ label: 'Final rank', value: `#${rank}` },
						{ label: 'Points earned', value: `${entry.points.toLocaleString()} pts` },
						{ label: 'Bonus prize', value: `+${prizeCoins.toLocaleString()} coins` },
					],
					ctaText: 'View Rewards Wallet',
					ctaUrl: `${process.env.FRONTEND_USER_URL}/rewards`,
					footnote: 'Bonus coins expire at the end of the next calendar month.',
				});
			} catch (emailErr) {
				console.error(`Failed to send leaderboard prize email to ${user.email}:`, emailErr.message);
			}
		}
	}

	console.log(`Distributed leaderboard prizes for ${previousMonth} to ${winners.length} winner(s).`);
};

// Run once on startup (catches up if server was asleep/restarted at 00:10 NY time)
distributePreviousMonthLeaderboardPrizes().catch((err) => {
	console.error('Startup leaderboard prize check failed:', err);
});

// Runs daily at 00:10 America/New_York
cron.schedule(
	'10 0 * * *',
	() => {
		distributePreviousMonthLeaderboardPrizes().catch((err) => {
			console.error('Leaderboard prize job failed:', err);
		});
	},
	{ timezone: 'America/New_York' }
);

console.log('⏰ Monthly leaderboard prize distribution job scheduled (America/New_York).');

module.exports = { distributePreviousMonthLeaderboardPrizes };