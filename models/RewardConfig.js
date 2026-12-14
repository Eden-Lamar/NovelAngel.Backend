const mongoose = require('mongoose');
const { Schema } = mongoose;

const rewardConfigSchema = new Schema({
	singletonKey: { type: String, default: 'GLOBAL_CONFIG', unique: true },
	bonusChapterMaxCost: { type: Number, default: 20 }, // Chapters <= 20 coins eligible for bonus coins
	checkInSchedule: {
		type: [Number],
		default: [2, 3, 10, 3, 5, 5, 20], // Days 1 to 7
	},
	readingMilestones: {
		type: [{
			chaptersRequired: Number,
			rewardCoins: Number,
		}],
		default: [
			{ chaptersRequired: 10, rewardCoins: 5 },
			{ chaptersRequired: 25, rewardCoins: 10 },
			{ chaptersRequired: 50, rewardCoins: 25 },
			{ chaptersRequired: 100, rewardCoins: 60 },
			{ chaptersRequired: 200, rewardCoins: 120 },
		],
	},
	novelCompletionTiers: {
		upTo50: { type: Number, default: 15 },
		from51To100: { type: Number, default: 30 },
		from101To200: { type: Number, default: 50 },
		above200: { type: Number, default: 75 },
	},
	referralRewards: {
		referrerOnRegister: { type: Number, default: 20 },
		refereeOnRegister: { type: Number, default: 20 },
		referrerOnFirstPurchase: { type: Number, default: 50 },
		refereeOnFirstPurchase: { type: Number, default: 30 },
		monthlyRegistrationCap: { type: Number, default: 10 }, // Max referrals per month for referrer rewards
	},
	socialRewards: {
		discordJoin: { type: Number, default: 20 },
		facebookFollow: { type: Number, default: 10 },
		instagramFollow: { type: Number, default: 10 },
		tiktokFollow: { type: Number, default: 10 },
	},
	leaderboardPoints: {
		readPremiumChapter: { type: Number, default: 2 },
		completeNovel: { type: Number, default: 25 },
		sevenDayStreak: { type: Number, default: 10 },
		referralRegister: { type: Number, default: 5 },
		referralFirstPurchase: { type: Number, default: 20 },
	},
	leaderboardPrizes: {
		type: [Number],
		default: [1000, 600, 400, 250, 150], // Ranks 1 to 5
	},
	updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

module.exports = mongoose.model('RewardConfig', rewardConfigSchema);