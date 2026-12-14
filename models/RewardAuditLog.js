const mongoose = require('mongoose');
const { Schema } = mongoose;

const rewardAuditLogSchema = new Schema({
	admin: { type: Schema.Types.ObjectId, ref: 'User', required: true },
	action: {
		type: String,
		enum: ['UPDATE_CONFIG', 'MANUAL_BALANCE_ADJUSTMENT'],
		required: true,
	},
	targetUser: { type: Schema.Types.ObjectId, ref: 'User', default: null },
	before: { type: Schema.Types.Mixed, default: null },
	after: { type: Schema.Types.Mixed, default: null },
	reason: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.model('RewardAuditLog', rewardAuditLogSchema);