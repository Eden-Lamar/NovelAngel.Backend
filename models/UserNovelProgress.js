const mongoose = require('mongoose');
const { Schema } = mongoose;

const userNovelProgressSchema = new Schema({
	user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
	book: { type: Schema.Types.ObjectId, ref: 'Book', required: true },
	readChapters: [{ type: Schema.Types.ObjectId, ref: 'Chapter' }],  // New
	qualifiedPremiumChapters: [{ type: Schema.Types.ObjectId, ref: 'Chapter' }],
	claimedMilestones: [{ type: Number }], // e.g. [10, 25]
	completionRewardClaimed: { type: Boolean, default: false },
	isSubscribedToUpdates: { type: Boolean, default: false }, // New
	muteUpdateEmails: { type: Boolean, default: false }, // New
	lastNotifiedChapterNo: { type: Number, default: 0 },  // New
	lastReadAt: { type: Date, default: Date.now },
}, { timestamps: true });

userNovelProgressSchema.index({ user: 1, book: 1 }, { unique: true });
userNovelProgressSchema.index({ book: 1, isSubscribedToUpdates: 1, muteUpdateEmails: 1 });

module.exports = mongoose.model('UserNovelProgress', userNovelProgressSchema);