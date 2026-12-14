const RewardConfig = require('../models/RewardConfig');

// Extract YYYY, MM, DD in America/New_York
const getNYDateParts = (date = new Date()) => {
	const opts = { timeZone: 'America/New_York' };
	const year = Number(new Intl.DateTimeFormat('en-US', { ...opts, year: 'numeric' }).format(date));
	const month = Number(new Intl.DateTimeFormat('en-US', { ...opts, month: '2-digit' }).format(date));
	const day = Number(new Intl.DateTimeFormat('en-US', { ...opts, day: '2-digit' }).format(date));
	return { year, month, day };
};

// Returns "2026-11-17" in NY time
const getNYDateString = (date = new Date()) => {
	const { year, month, day } = getNYDateParts(date);
	return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

// Returns "2026-11" in NY time
const getNYMonthString = (date = new Date()) => {
	const { year, month } = getNYDateParts(date);
	return `${year}-${String(month).padStart(2, '0')}`;
};

// Any bonus coins earned in month M expire at the very end of month M + 1
// Example: Nov 2026 -> Dec 31, 2026 23:59:59.999 UTC
const calculateBonusExpiry = (date = new Date()) => {
	const { year, month } = getNYDateParts(date);
	// In JS Date.UTC, day 0 of (month + 1) gives the last day of `month`.
	// Since `month` is 1-indexed (11 = Nov), `month + 1` (12) is Dec, so `month + 2` (13 = Jan next year) with day 0 gives Dec 31!
	return new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));
};

// Fetch or auto-initialize the singleton RewardConfig
const getRewardConfig = async () => {
	let config = await RewardConfig.findOne({ singletonKey: 'GLOBAL_CONFIG' });
	if (!config) {
		config = await RewardConfig.create({ singletonKey: 'GLOBAL_CONFIG' });
	}
	return config;
};

module.exports = {
	getNYDateParts,
	getNYDateString,
	getNYMonthString,
	calculateBonusExpiry,
	getRewardConfig,
};