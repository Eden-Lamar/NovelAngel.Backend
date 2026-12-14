const mongoose = require('mongoose');
const { Schema } = mongoose;

const leaderboardEntrySchema = new Schema({
	month: {
		type: String, // e.g. "2026-11" in America/New_York
		required: true,
	},
	user: {
		type: Schema.Types.ObjectId,
		ref: 'User',
		required: true,
	},
	points: {
		type: Number,
		default: 0,
		min: 0,
	},
	uniquePremiumChaptersRead: {
		type: Number,
		default: 0,
		min: 0,
	},
	finalRank: {
		type: Number,
		default: null, // Populated at month-end for top 5
	},
	prizeCoinsAwarded: {
		type: Number,
		default: 0,
	},
	prizeAwardedAt: {
		type: Date,
		default: null,
	},
}, { timestamps: true });

// Unique entry per user per month
leaderboardEntrySchema.index({ month: 1, user: 1 }, { unique: true });

// Compound index for fast leaderboard sorting & rank calculation (points desc, chapters read desc)
leaderboardEntrySchema.index({ month: 1, points: -1, uniquePremiumChaptersRead: -1, updatedAt: 1 });

module.exports = mongoose.model('LeaderboardEntry', leaderboardEntrySchema);