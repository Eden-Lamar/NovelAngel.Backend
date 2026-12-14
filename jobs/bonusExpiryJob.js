const cron = require('node-cron');
const mongoose = require('mongoose');
const User = require('../models/User');
const WalletLedger = require('../models/WalletLedger');
const { sendEmail } = require('../utils/emailService');
const { getNYDateParts } = require('../utils/rewardHelpers');

/**
 * Helper: Returns true if today (in NY time) is exactly 7 days before the last day of the current month.
 * Works for 28, 29, 30, and 31-day months.
 */
const isSevenDaysBeforeMonthEndNY = (now = new Date()) => {
	const { year, month, day } = getNYDateParts(now);
	// Last day of current month in NY
	const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return day === lastDayOfMonth - 7;
};

/**
 * Task 1: Send 7-day pre-expiry email notifications
 */
const runPreExpiryWarnings = async () => {
	const now = new Date();
	if (!isSevenDaysBeforeMonthEndNY(now)) return;

	console.log('🔔 Running 7-day bonus coin pre-expiry notification check...');

	const { year, month } = getNYDateParts(now);
	const endOfThisMonth = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
	const formattedExpiryDate = endOfThisMonth.toLocaleDateString('en-US', {
		month: 'long',
		day: 'numeric',
		year: 'numeric',
		timeZone: 'UTC',
	});

	// Aggregate unnotified active batches expiring at the end of this month
	const expiringUsers = await WalletLedger.aggregate([
		{
			$match: {
				walletType: 'bonus',
				entryType: 'CREDIT',
				remainingAmount: { $gt: 0 },
				expiresAt: { $gt: now, $lte: endOfThisMonth },
				preExpiryNotified: { $ne: true },
			},
		},
		{
			$group: {
				_id: '$user',
				totalExpiring: { $sum: '$remainingAmount' },
				batchIds: { $push: '$_id' },
			},
		},
	]);

	for (const entry of expiringUsers) {
		try {
			const user = await User.findById(entry._id).select('email username');
			if (!user) continue;

			await sendEmail({
				to: user.email,
				subject: `Reminder: ${entry.totalExpiring} NovelAngel bonus coins expire on ${formattedExpiryDate}`,
				title: 'Your Bonus Coins Are Expiring Soon!',
				body: `<p>Hi ${user.username},</p>
               <p>You have <b>${entry.totalExpiring} bonus coins</b> scheduled to expire on <b>${formattedExpiryDate}</b>.</p>
               <p>Use them to unlock eligible chapters (20 coins or less) before they expire!</p>`,
				ctaText: 'Browse Novels',
				ctaUrl: `${process.env.FRONTEND_USER_URL}/explore`,
			});

			await WalletLedger.updateMany(
				{ _id: { $in: entry.batchIds } },
				{ $set: { preExpiryNotified: true } }
			);
		} catch (err) {
			console.error(`❌ Failed pre-expiry email for user ${entry._id}:`, err.message);
		}
	}

	console.log(`✅ Pre-expiry warnings processed for ${expiringUsers.length} user(s).`);
};

/**
 * Task 2: Sweep and deduct all expired bonus coin batches
 */
const runMonthlyExpirySweep = async () => {
	const now = new Date();
	console.log('🧹 Running bonus coin expiry sweep...');

	// Find distinct users with expired, unspent bonus batches
	const expiredAgg = await WalletLedger.aggregate([
		{
			$match: {
				walletType: 'bonus',
				entryType: 'CREDIT',
				remainingAmount: { $gt: 0 },
				expiresAt: { $lte: now },
			},
		},
		{
			$group: {
				_id: '$user',
				totalExpired: { $sum: '$remainingAmount' },
				batchIds: { $push: '$_id' },
			},
		},
	]);

	if (expiredAgg.length === 0) {
		console.log('✅ No expired bonus coin batches found.');
		return;
	}

	let processedCount = 0;

	for (const item of expiredAgg) {
		const session = await mongoose.startSession();
		try {
			await session.withTransaction(async () => {
				// Re-verify batches inside transaction to prevent double-sweeps
				const batches = await WalletLedger.find({
					_id: { $in: item.batchIds },
					walletType: 'bonus',
					entryType: 'CREDIT',
					remainingAmount: { $gt: 0 },
					expiresAt: { $lte: now },
				}).session(session);

				const actualExpiredAmount = batches.reduce((sum, b) => sum + b.remainingAmount, 0);
				if (actualExpiredAmount <= 0) return;

				await WalletLedger.updateMany(
					{ _id: { $in: batches.map((b) => b._id) } },
					{ $set: { remainingAmount: 0 } },
					{ session }
				);

				await WalletLedger.create(
					[{
						user: item._id,
						walletType: 'bonus',
						entryType: 'EXPIRY',
						source: 'MONTHLY_EXPIRY',
						amount: -actualExpiredAmount,
						description: `Expired ${actualExpiredAmount} unused bonus coins`,
					}],
					{ session }
				);

				// Reconcile user.bonusCoinBalance inside the transaction session
				const activeBatches = await WalletLedger.find({
					user: item._id,
					walletType: 'bonus',
					entryType: 'CREDIT',
					remainingAmount: { $gt: 0 },
					expiresAt: { $gt: now },
				})
					.select('remainingAmount')
					.session(session);

				const trueRemainingBonus = activeBatches.reduce((sum, b) => sum + b.remainingAmount, 0);

				await User.findByIdAndUpdate(
					item._id,
					{ $set: { bonusCoinBalance: trueRemainingBonus } },
					{ session }
				);

				processedCount += 1;
			});
		} catch (err) {
			console.error(`❌ Failed expiry sweep for user ${item._id}:`, err.message);
		} finally {
			await session.endSession();
		}
	}

	console.log(`✅ Expiry sweep completed for ${processedCount} user(s).`);
};

// Schedule 1: Daily at 00:05 America/New_York (catches month-end rollover immediately)
cron.schedule('5 0 * * *', runMonthlyExpirySweep, { timezone: 'America/New_York' });

// Schedule 2: Daily at 09:00 America/New_York (sends 7-day pre-expiry emails when applicable)
cron.schedule('0 9 * * *', runPreExpiryWarnings, { timezone: 'America/New_York' });

console.log('⏰ Bonus expiry & 7-day warning cron jobs scheduled (America/New_York).');

module.exports = { runMonthlyExpirySweep, runPreExpiryWarnings };