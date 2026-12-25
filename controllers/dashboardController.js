const User = require('../models/User');
const Book = require('../models/Book');
const Transaction = require('../models/Transaction');
const WalletLedger = require('../models/WalletLedger');
const UserNovelProgress = require('../models/UserNovelProgress');

// "Per day" means a calendar day in this timezone. Lagos is UTC+1 all year (no daylight saving),
// so a fixed offset is safe. Change both if you want another timezone.
const DASH_TZ = 'Africa/Lagos';
const DASH_TZ_OFFSET_MS = 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ALLOWED_RANGES = [7, 30, 90];

const parseRange = (value) => {
	const n = parseInt(value, 10);
	return ALLOWED_RANGES.includes(n) ? n : 30;
};

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// 'YYYY-MM-DD' of a moment, in the dashboard timezone (en-CA formats dates this way)
const dayKey = (date) =>
	new Intl.DateTimeFormat('en-CA', {
		timeZone: DASH_TZ,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).format(date);

// The instant (as a Date) at which the dashboard-timezone day `daysAgo` days before today began
const startOfDay = (daysAgo) => {
	const [y, m, d] = dayKey(new Date()).split('-').map(Number);
	return new Date(Date.UTC(y, m - 1, d - daysAgo) - DASH_TZ_OFFSET_MS);
};

// Oldest -> newest list of day keys covering the last `count` days (today included)
const buildDayKeys = (count) => {
	const keys = [];
	for (let daysAgo = count - 1; daysAgo >= 0; daysAgo -= 1) {
		// +12h keeps us safely inside the day when formatting
		keys.push(dayKey(new Date(startOfDay(daysAgo).getTime() + 12 * HOUR_MS)));
	}
	return keys;
};

const toMap = (rows) => Object.fromEntries(rows.map((row) => [row._id, row]));

const sumBy = (rows, field) => rows.reduce((total, row) => total + (row[field] || 0), 0);

const dayBucket = (field) => ({
	$dateToString: { format: '%Y-%m-%d', date: `$${field}`, timezone: DASH_TZ },
});

// Is this ledger row a chapter unlock?
const UNLOCK_MATCH = { source: 'CHAPTER_UNLOCK', entryType: 'SPEND' };

// @description: Signups, revenue and chapter unlocks per day, plus totals vs the previous period
// @route GET /api/v1/admin/dashboard/analytics?range=7|30|90
// @access private (Admin)
const getDashboardAnalytics = async (req, res) => {
	try {
		const range = parseRange(req.query.range);

		// Fetch twice the range so the previous period can be compared in one go
		const keys = buildDayKeys(range * 2);
		const since = startOfDay(range * 2 - 1);

		const [signupRows, revenueRows, unlockRows] = await Promise.all([
			User.aggregate([
				{ $match: { role: 'user', createdAt: { $gte: since } } },
				{ $group: { _id: dayBucket('createdAt'), signups: { $sum: 1 } } },
			]),

			// Money in. updatedAt is when the payment was confirmed (createdAt is when checkout started).
			Transaction.aggregate([
				{ $match: { status: 'successful', updatedAt: { $gte: since } } },
				{
					$group: {
						_id: dayBucket('updatedAt'),
						revenue: { $sum: '$amount' },
						purchases: { $sum: 1 },
					},
				},
			]),

			// Coins spent on chapters. An unlock paid with bonus + purchased coins writes two
			// ledger rows, so collapse to one row per (user, chapter) before counting.
			WalletLedger.aggregate([
				{ $match: { ...UNLOCK_MATCH, createdAt: { $gte: since } } },
				{
					$group: {
						_id: {
							user: '$user',
							chapter: '$referenceId',
							day: dayBucket('createdAt'),
						},
						coins: { $sum: { $multiply: ['$amount', -1] } },
						paidCoins: {
							$sum: {
								$cond: [{ $eq: ['$walletType', 'purchased'] }, { $multiply: ['$amount', -1] }, 0],
							},
						},
					},
				},
				{
					$group: {
						_id: '$_id.day',
						unlocks: { $sum: 1 },
						coins: { $sum: '$coins' },
						paidCoins: { $sum: '$paidCoins' },
					},
				},
			]),
		]);

		const signupsByDay = toMap(signupRows);
		const revenueByDay = toMap(revenueRows);
		const unlocksByDay = toMap(unlockRows);

		// One row per day, zero-filled so the chart has no gaps
		const days = keys.map((date) => ({
			date,
			signups: signupsByDay[date]?.signups || 0,
			revenue: round2(revenueByDay[date]?.revenue || 0),
			purchases: revenueByDay[date]?.purchases || 0,
			unlocks: unlocksByDay[date]?.unlocks || 0,
			coins: unlocksByDay[date]?.coins || 0,
			paidCoins: unlocksByDay[date]?.paidCoins || 0,
		}));

		const previous = days.slice(0, range);
		const current = days.slice(range);

		const totalsOf = (rows) => ({
			signups: sumBy(rows, 'signups'),
			revenue: round2(sumBy(rows, 'revenue')),
			purchases: sumBy(rows, 'purchases'),
			unlocks: sumBy(rows, 'unlocks'),
			coins: sumBy(rows, 'coins'),
			paidCoins: sumBy(rows, 'paidCoins'),
		});

		res.status(200).json({
			status: 'success',
			data: {
				range,
				timezone: DASH_TZ,
				series: current,
				totals: totalsOf(current),
				previousTotals: totalsOf(previous),
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', error: error.message });
	}
};

// A lookup that only pulls the few fields we need (chapters hold the full text, so never join them whole)
const lookupOne = (from, localField, fields, as) => ({
	$lookup: {
		from,
		let: { id: localField },
		pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$id'] } } }, { $project: fields }],
		as,
	},
});

// @description: Top books and chapters by coins earned in a period, plus most liked / most viewed overall
// @route GET /api/v1/admin/dashboard/top-books?range=7|30|90
// @access private (Admin)
const getDashboardTopBooks = async (req, res) => {
	try {
		const range = parseRange(req.query.range);
		const since = startOfDay(range - 1);

		const [earnings, byLikes, byViews] = await Promise.all([
			WalletLedger.aggregate([
				{ $match: { ...UNLOCK_MATCH, createdAt: { $gte: since } } },
				// one row per (user, chapter) unlock
				{ $group: { _id: { user: '$user', chapter: '$referenceId' }, coins: { $sum: { $multiply: ['$amount', -1] } } } },
				// then one row per chapter
				{ $group: { _id: '$_id.chapter', unlocks: { $sum: 1 }, coins: { $sum: '$coins' } } },
				// referenceId is stored as a string
				{ $addFields: { chapterId: { $convert: { input: '$_id', to: 'objectId', onError: null, onNull: null } } } },
				lookupOne('chapters', '$chapterId', { book: 1, chapterNo: 1, title: 1 }, 'chapter'),
				{ $unwind: '$chapter' }, // drops chapters that were deleted since
				{
					$facet: {
						chapters: [
							{ $sort: { coins: -1, unlocks: -1 } },
							{ $limit: 5 },
							lookupOne('books', '$chapter.book', { title: 1, slug: 1 }, 'book'),
							{ $unwind: { path: '$book', preserveNullAndEmptyArrays: true } },
							{
								$project: {
									_id: 0,
									chapterId: '$chapterId',
									chapterNo: '$chapter.chapterNo',
									title: '$chapter.title',
									bookTitle: '$book.title',
									bookSlug: '$book.slug',
									unlocks: 1,
									coins: 1,
								},
							},
						],
						books: [
							{ $group: { _id: '$chapter.book', unlocks: { $sum: '$unlocks' }, coins: { $sum: '$coins' } } },
							{ $sort: { coins: -1, unlocks: -1 } },
							{ $limit: 5 },
							lookupOne('books', '$_id', { title: 1, slug: 1, bookImage: 1 }, 'book'),
							{ $unwind: '$book' },
							{
								$project: {
									_id: 0,
									bookId: '$_id',
									title: '$book.title',
									slug: '$book.slug',
									bookImage: '$book.bookImage',
									unlocks: 1,
									coins: 1,
								},
							},
						],
					},
				},
			]),
			Book.find({ likeCount: { $gt: 0 } }).sort({ likeCount: -1 }).limit(5).select('title slug bookImage likeCount').lean(),
			Book.find({ views: { $gt: 0 } }).sort({ views: -1 }).limit(5).select('title slug bookImage views').lean(),
		]);

		const facets = earnings[0] || { books: [], chapters: [] };

		res.status(200).json({
			status: 'success',
			data: {
				range,
				byCoins: facets.books,
				topChapters: facets.chapters,
				byLikes: byLikes.map((b) => ({ bookId: b._id, title: b.title, slug: b.slug, bookImage: b.bookImage, likes: b.likeCount })),
				byViews: byViews.map((b) => ({ bookId: b._id, title: b.title, slug: b.slug, bookImage: b.bookImage, views: b.views })),
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', error: error.message });
	}
};

// @description: Active readers (24h / 7d / 30d) and the latest signups, purchases and unlocks
// @route GET /api/v1/admin/dashboard/activity
// @access private (Admin)
const getDashboardActivity = async (req, res) => {
	try {
		const now = Date.now();
		const dayAgo = new Date(now - DAY_MS);
		const weekAgo = new Date(now - 7 * DAY_MS);
		const monthAgo = new Date(now - 30 * DAY_MS);

		const [readerRows, signups, purchases, unlockRows] = await Promise.all([
			// lastReadAt only keeps each reader's latest read per book, so a per-day history would undercount.
			// A "readers active in the last N hours/days" count is exact though.
			UserNovelProgress.aggregate([
				{ $match: { lastReadAt: { $gte: monthAgo } } },
				{ $group: { _id: '$user', last: { $max: '$lastReadAt' } } },
				{
					$group: {
						_id: null,
						month: { $sum: 1 },
						week: { $sum: { $cond: [{ $gte: ['$last', weekAgo] }, 1, 0] } },
						day: { $sum: { $cond: [{ $gte: ['$last', dayAgo] }, 1, 0] } },
					},
				},
			]),
			User.find({ role: 'user' }).sort({ createdAt: -1 }).limit(10).select('username avatar createdAt').lean(),
			Transaction.find({ status: 'successful' })
				.sort({ updatedAt: -1 })
				.limit(10)
				.populate('user', 'username avatar')
				.select('user amount coins updatedAt')
				.lean(),
			WalletLedger.find(UNLOCK_MATCH)
				.sort({ createdAt: -1 })
				.limit(40)
				.populate('user', 'username avatar')
				.select('user amount description referenceId createdAt')
				.lean(),
		]);

		const readers = readerRows[0] || { day: 0, week: 0, month: 0 };

		const userInfo = (u) => (u ? { _id: u._id, username: u.username, avatar: u.avatar || null } : null);

		// Mixed-wallet unlocks have two ledger rows: merge them into one event
		const unlockEvents = [];
		const seen = new Map();
		for (const row of unlockRows) {
			const key = `${row.user?._id || 'x'}:${row.referenceId}`;
			const coins = Math.abs(row.amount);
			if (seen.has(key)) {
				seen.get(key).coins += coins;
				continue;
			}
			const event = {
				type: 'unlock',
				at: row.createdAt,
				user: userInfo(row.user),
				coins,
				description: row.description,
			};
			seen.set(key, event);
			unlockEvents.push(event);
		}

		const feed = [
			...signups.map((u) => ({ type: 'signup', at: u.createdAt, user: userInfo(u) })),
			...purchases.map((t) => ({ type: 'purchase', at: t.updatedAt, user: userInfo(t.user), amount: t.amount, coins: t.coins })),
			...unlockEvents,
		]
			.sort((a, b) => new Date(b.at) - new Date(a.at))
			.slice(0, 15);

		res.status(200).json({
			status: 'success',
			data: {
				activeReaders: { day: readers.day, week: readers.week, month: readers.month },
				feed,
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', error: error.message });
	}
};

module.exports = { getDashboardAnalytics, getDashboardTopBooks, getDashboardActivity };