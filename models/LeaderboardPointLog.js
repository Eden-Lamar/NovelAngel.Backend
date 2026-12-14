const mongoose = require('mongoose');
const { Schema } = mongoose;

const leaderboardPointLogSchema = new Schema({
	month: { type: String, required: true, index: true },
	user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
	activityType: {
		type: String,
		enum: [
			'READ_PREMIUM_CHAPTER',
			'COMPLETE_NOVEL',
			'SEVEN_DAY_STREAK',
			'REFERRAL_REGISTER',
			'REFERRAL_PURCHASE',
		],
		required: true,
	},
	points: { type: Number, required: true },
	idempotencyKey: { type: String, unique: true, required: true },
	referenceId: { type: String, default: null },
}, { timestamps: true });

module.exports = mongoose.model('LeaderboardPointLog', leaderboardPointLogSchema);