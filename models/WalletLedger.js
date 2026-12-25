const mongoose = require('mongoose');
const { Schema } = mongoose;

const walletLedgerSchema = new Schema({
	user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
	walletType: { type: String, enum: ['purchased', 'bonus'], required: true },
	entryType: {
		type: String,
		enum: ['CREDIT', 'SPEND', 'EXPIRY', 'ADMIN_ADJUSTMENT', 'CLAWBACK'],
		required: true,
	},
	source: {
		type: String,
		enum: [
			'PURCHASE_FLW', 'PURCHASE_BMAC', 'WELCOME_GIFT',
			'DAILY_CHECKIN', 'READING_MILESTONE', 'NOVEL_COMPLETION',
			'REFERRAL_REGISTER', 'REFERRAL_PURCHASE',
			'SOCIAL_CAMPAIGN', 'LEADERBOARD_PRIZE',
			'CHAPTER_UNLOCK', 'MONTHLY_EXPIRY', 'ADMIN_MANUAL'
		],
		required: true,
	},
	amount: { type: Number, required: true }, // Positive for credits, negative for spends/expiries
	// Expiry tracking (only populated for bonus CREDIT entries)
	creditMonth: { type: String, default: null }, // e.g. "2026-11"
	expiresAt: { type: Date, default: null, index: true }, // Last instant of following month
	remainingAmount: { type: Number, default: 0 }, // Decremented FIFO when spending bonus coins
	// Idempotency & metadata
	idempotencyKey: { type: String, unique: true, sparse: true },
	referenceId: { type: String, default: null }, // e.g. chapterId, bookId, tx_ref
	description: { type: String, required: true },
	preExpiryNotified: { type: Boolean, default: false }
}, { timestamps: true });

walletLedgerSchema.index({ user: 1, walletType: 1, expiresAt: 1 });
walletLedgerSchema.index({ source: 1, entryType: 1, createdAt: -1 });

module.exports = mongoose.model('WalletLedger', walletLedgerSchema);