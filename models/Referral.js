const mongoose = require('mongoose');
const { Schema } = mongoose;

const referralSchema = new Schema({
	referrer: {
		type: Schema.Types.ObjectId,
		ref: 'User',
		required: true,
		index: true,
	},
	referee: {
		type: Schema.Types.ObjectId,
		ref: 'User',
		required: true,
		unique: true, // A user can only be referred once
	},
	referralCodeUsed: {
		type: String,
		required: true,
	},
	registrationMonth: {
		type: String, // "YYYY-MM" in America/New_York for monthly cap queries
		required: true,
		index: true,
	},
	status: {
		type: String,
		enum: ['pending_verification', 'verified', 'cap_exceeded', 'revoked'],
		default: 'pending_verification',
	},
	registrationRewardedAt: {
		type: Date,
		default: null,
	},
	firstPurchaseRewardedAt: {
		type: Date,
		default: null,
	},
	firstPurchaseTxRef: {
		type: String,
		default: null,
	},
	signupIp: {
		type: String,
		default: null,
	},
}, { timestamps: true });

referralSchema.index({ referrer: 1, registrationMonth: 1, status: 1 });

module.exports = mongoose.model('Referral', referralSchema);