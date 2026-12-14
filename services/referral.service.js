const crypto = require('crypto');
const User = require('../models/User');
const Referral = require('../models/Referral');
const { creditBonusCoins } = require('./wallet.service');
const { getNYMonthString, getRewardConfig } = require('../utils/rewardHelpers');
const { awardLeaderboardPoints } = require('./leaderboard.service');

/**
 * Generate a unique referral code like "NA-A7B92X"
 */
const generateUniqueReferralCode = async () => {
	for (let i = 0; i < 5; i++) {
		const code = `NA-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
		const exists = await User.exists({ referralCode: code });
		if (!exists) return code;
	}
	return `NA-${Date.now().toString(36).toUpperCase()}`;
};

/**
 * Ensure a user has a referralCode (lazy-generates for pre-MMP users)
 */
const ensureUserReferralCode = async (userId) => {
	const user = await User.findById(userId).select('referralCode');
	if (!user) throw new Error('User not found');
	if (user.referralCode) return user.referralCode;

	const code = await generateUniqueReferralCode();
	user.referralCode = code;
	await user.save();
	return code;
};

/**
 * Attach referral attribution when a new user registers with a referralCode
 */
const attributeReferralOnSignup = async ({ newUser, referralCode, signupIp = null }) => {
	if (!referralCode || typeof referralCode !== 'string') return null;

	const normalizedCode = referralCode.trim().toUpperCase();
	const referrer = await User.findOne({ referralCode: normalizedCode }).select('_id email');

	// Block invalid codes or self-referrals
	if (!referrer || referrer._id.equals(newUser._id)) {
		return null;
	}

	newUser.referredBy = referrer._id;
	await newUser.save();

	const referral = await Referral.create({
		referrer: referrer._id,
		referee: newUser._id,
		referralCodeUsed: normalizedCode,
		registrationMonth: getNYMonthString(),
		status: 'pending_verification',
		signupIp,
	});

	return referral;
};

/**
 * Triggered once the referred user verifies their email (or immediately on Google OAuth signup)
 * Credits 20 bonus coins to referrer (up to monthly cap) & 20 bonus coins to new user
 */
const processReferralEmailVerified = async (refereeUserId) => {
	const referral = await Referral.findOne({
		referee: refereeUserId,
		status: 'pending_verification',
	});

	if (!referral) return null;

	const config = await getRewardConfig();
	const {
		referrerOnRegister = 20,
		refereeOnRegister = 20,
		monthlyRegistrationCap = 10,
	} = config.referralRewards;

	// Check referrer's monthly cap for verified registration bonuses
	const rewardedThisMonth = await Referral.countDocuments({
		referrer: referral.referrer,
		registrationMonth: referral.registrationMonth,
		status: 'verified',
	});

	const withinCap = rewardedThisMonth < monthlyRegistrationCap;

	// Atomically claim the referral transition so concurrent calls cannot double-credit
	const updatedReferral = await Referral.findOneAndUpdate(
		{ _id: referral._id, status: 'pending_verification' },
		{
			$set: {
				status: withinCap ? 'verified' : 'cap_exceeded',
				registrationRewardedAt: new Date(),
			},
		},
		{ new: true }
	);

	if (!updatedReferral) return null;

	const refereeUser = await User.findById(refereeUserId).select('username');

	// 1. Credit new user (referee) 20 bonus coins
	if (refereeOnRegister > 0) {
		await creditBonusCoins({
			userId: refereeUserId,
			amount: refereeOnRegister,
			source: 'REFERRAL_REGISTER',
			idempotencyKey: `ref:reg:referee:${refereeUserId}`,
			referenceId: updatedReferral._id.toString(),
			description: 'Referral signup bonus (email verified)',
		});
	}

	// 2. Credit referrer 20 bonus coins + 5 leaderboard points if within monthly cap
	if (withinCap) {
		if (referrerOnRegister > 0) {
			await creditBonusCoins({
				userId: referral.referrer,
				amount: referrerOnRegister,
				source: 'REFERRAL_REGISTER',
				idempotencyKey: `ref:reg:referrer:${refereeUserId}`,
				referenceId: updatedReferral._id.toString(),
				description: `Referral bonus: ${refereeUser?.username || 'A friend'} joined and verified email`,
			});
		}

		await awardLeaderboardPoints({
			userId: referral.referrer,
			activityType: 'REFERRAL_REGISTER',
			points: config.leaderboardPoints.referralRegister ?? 5,
			idempotencyKey: `lb:ref:reg:${refereeUserId}`,
			referenceId: updatedReferral._id.toString(),
		});
	}

	return updatedReferral;
};

/**
 * Triggered inside Flutterwave & BMAC webhooks upon a confirmed successful coin purchase.
 * Only fires on the referee's VERY FIRST purchase and only if email is verified.
 */
const processReferralFirstPurchase = async ({ buyerUserId, txRef }) => {
	const buyer = await User.findById(buyerUserId).select('referredBy isEmailVerified username');
	if (!buyer || !buyer.referredBy || !buyer.isEmailVerified) {
		return null;
	}

	// Atomically claim firstPurchaseRewardedAt (ensures only 1st purchase ever triggers this)
	const referral = await Referral.findOneAndUpdate(
		{
			referee: buyerUserId,
			status: { $in: ['verified', 'cap_exceeded'] },
			firstPurchaseRewardedAt: null,
		},
		{
			$set: {
				firstPurchaseRewardedAt: new Date(),
				firstPurchaseTxRef: txRef,
			},
		},
		{ new: true }
	);

	if (!referral) return null;

	const config = await getRewardConfig();
	const {
		referrerOnFirstPurchase = 50,
		refereeOnFirstPurchase = 30,
	} = config.referralRewards;

	// 1. Credit Referrer (50 bonus coins + 20 leaderboard points)
	if (referrerOnFirstPurchase > 0) {
		await creditBonusCoins({
			userId: referral.referrer,
			amount: referrerOnFirstPurchase,
			source: 'REFERRAL_PURCHASE',
			idempotencyKey: `ref:purchase:referrer:${buyerUserId}`,
			referenceId: txRef,
			description: `Referral purchase bonus: ${buyer.username} made their first coin purchase`,
		});
	}
	// 1.1. Award leaderboard points for referrer (20 points)
	await awardLeaderboardPoints({
		userId: referral.referrer,
		activityType: 'REFERRAL_PURCHASE',
		points: config.leaderboardPoints.referralFirstPurchase ?? 20,
		idempotencyKey: `lb:ref:purchase:${buyerUserId}`,
		referenceId: txRef,
	});

	// 1.2. Credit Referee / New User (30 bonus coins)
	if (refereeOnFirstPurchase > 0) {
		await creditBonusCoins({
			userId: buyerUserId,
			amount: refereeOnFirstPurchase,
			source: 'REFERRAL_PURCHASE',
			idempotencyKey: `ref:purchase:referee:${buyerUserId}`,
			referenceId: txRef,
			description: 'First coin purchase referral bonus',
		});
	}

	return referral;
};

module.exports = {
	generateUniqueReferralCode,
	ensureUserReferralCode,
	attributeReferralOnSignup,
	processReferralEmailVerified,
	processReferralFirstPurchase,
};