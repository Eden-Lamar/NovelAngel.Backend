require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const LeaderboardEntry = require('../models/LeaderboardEntry');
const { getNYMonthString } = require('../utils/rewardHelpers');

const MOCK_EMAIL_SUFFIX = '@mock.novelangel.local';

const MOCK_READERS = [
	{ username: 'ShadowWeaver', points: 420, uniquePremiumChaptersRead: 165 },
	{ username: 'CelestialDao', points: 315, uniquePremiumChaptersRead: 120 },
	{ username: 'JadeEmperor99', points: 240, uniquePremiumChaptersRead: 95 },
	{ username: 'MoonlitScrolls', points: 185, uniquePremiumChaptersRead: 74 },
	{ username: 'CrimsonSword', points: 140, uniquePremiumChaptersRead: 58 },
	{ username: 'StarlightReader', points: 96, uniquePremiumChaptersRead: 42 },
	{ username: 'VoidWalker', points: 64, uniquePremiumChaptersRead: 29 },
	{ username: 'AzurePhoenix', points: 38, uniquePremiumChaptersRead: 17 },
	{ username: 'NightOwlInk', points: 18, uniquePremiumChaptersRead: 9 },
];

async function seedMockLeaderboard() {
	const month = getNYMonthString(); // e.g., "2026-11"

	// Clean any previous mock run first so it is idempotent
	await cleanMockLeaderboard(false);

	for (let i = 0; i < MOCK_READERS.length; i++) {
		const reader = MOCK_READERS[i];
		const email = `${reader.username.toLowerCase()}${MOCK_EMAIL_SUFFIX}`;

		const mockUser = await User.create({
			username: reader.username,
			email,
			password: 'MockPassword123!',
			role: 'user',
			isEmailVerified: true,
			referralCode: `MOCK${String(i + 1).padStart(4, '0')}`,
			avatar: `https://api.dicebear.com/9.x/bottts/svg?seed=${reader.username}`,
		});

		await LeaderboardEntry.create({
			user: mockUser._id,
			month,
			points: reader.points,
			uniquePremiumChaptersRead: reader.uniquePremiumChaptersRead,
		});
	}

	console.log(`Seeded ${MOCK_READERS.length} mock readers on the ${month} leaderboard.`);
}

async function cleanMockLeaderboard(logEmpty = true) {
	const mockUsers = await User.find({
		email: { $regex: `${MOCK_EMAIL_SUFFIX.replace('.', '\\.')}$` },
	}).select('_id');

	const mockUserIds = mockUsers.map((u) => u._id);

	if (mockUserIds.length === 0) {
		if (logEmpty) console.log('No mock leaderboard data found to remove.');
		return;
	}

	const entryRes = await LeaderboardEntry.deleteMany({ user: { $in: mockUserIds } });
	const userRes = await User.deleteMany({ _id: { $in: mockUserIds } });

	console.log(
		`Removed ${userRes.deletedCount} mock users and ${entryRes.deletedCount} leaderboard entries.`
	);
}

async function run() {
	const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;
	if (!mongoUri) {
		throw new Error('Missing MongoDB connection string in .env (MONGO_URI / MONGODB_URI).');
	}

	await mongoose.connect(mongoUri);
	const isCleanMode = process.argv.includes('--clean');

	if (isCleanMode) {
		await cleanMockLeaderboard(true);
	} else {
		await seedMockLeaderboard();
	}

	await mongoose.disconnect();
}

run().catch(async (err) => {
	console.error('Leaderboard seed error:', err.message);
	await mongoose.disconnect();
	process.exit(1);
});