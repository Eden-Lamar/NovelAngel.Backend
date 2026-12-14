require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Book = require('../models/Book');
const Chapter = require('../models/Chapter');
const UserNovelProgress = require('../models/UserNovelProgress');

const isDryRun = process.argv.includes('--dry-run');

const backfillReadChapters = async () => {
	try {
		const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URI;
		if (!mongoUri) {
			throw new Error('MongoDB URI is missing in .env');
		}

		await mongoose.connect(mongoUri);
		console.log(`Connected to MongoDB... ${isDryRun ? '[DRY-RUN MODE — NO WRITES]' : '[LIVE MODE]'}`);

		// 1. Load books, chapters, and existing progress into memory
		const [allBooks, allChapters, existingProgress] = await Promise.all([
			Book.find({}).select('_id title status chapters').lean(),
			Chapter.find({}).select('_id book chapterNo').lean(),
			UserNovelProgress.find({}).select('user book readChapters muteUpdateEmails').lean(),
		]);

		const bookById = new Map();
		for (const b of allBooks) {
			bookById.set(b._id.toString(), b);
		}

		const chapterById = new Map();
		const chaptersByBook = new Map();

		for (const ch of allChapters) {
			const chIdStr = ch._id.toString();
			const bookIdStr = ch.book.toString();

			chapterById.set(chIdStr, ch);

			if (!chaptersByBook.has(bookIdStr)) {
				chaptersByBook.set(bookIdStr, []);
			}
			chaptersByBook.get(bookIdStr).push(ch);
		}

		for (const [, list] of chaptersByBook.entries()) {
			list.sort((a, b) => a.chapterNo - b.chapterNo);
		}

		const existingProgressMap = new Map();
		for (const p of existingProgress) {
			existingProgressMap.set(`${p.user.toString()}:${p.book.toString()}`, p);
		}

		// 2. Fetch regular readers ('user' role only) with reading or unlock history
		const users = await User.find({
			role: 'user',
			$or: [
				{ unlockedChapters: { $exists: true, $ne: [] } },
				{ readingHistory: { $exists: true, $ne: [] } },
			],
		})
			.select('_id username email unlockedChapters readingHistory')
			.lean();

		console.log(`Found ${users.length} users with reading/unlock history.\n`);

		const bulkOps = [];
		const qualifyingByBook = new Map();
		const belowThreshold = [];
		let pairsUpdated = 0;

		for (const user of users) {
			const readMap = new Map();

			const addChapterForBook = (bookIdStr, chapterObjectId) => {
				if (!readMap.has(bookIdStr)) {
					readMap.set(bookIdStr, new Map());
				}
				readMap.get(bookIdStr).set(chapterObjectId.toString(), chapterObjectId);
			};

			// A. Credit all explicitly unlocked chapters
			for (const unlockedId of user.unlockedChapters || []) {
				const ch = chapterById.get(unlockedId.toString());
				if (ch) {
					addChapterForBook(ch.book.toString(), ch._id);
				}
			}

			// B. Credit chapters up to lastChapterRead in readingHistory
			for (const entry of user.readingHistory || []) {
				if (!entry.book || !entry.lastChapterRead) continue;

				const bookIdStr = entry.book.toString();
				const lastCh = chapterById.get(entry.lastChapterRead.toString());
				const bookChapters = chaptersByBook.get(bookIdStr);

				if (lastCh && bookChapters) {
					for (const ch of bookChapters) {
						if (ch.chapterNo <= lastCh.chapterNo) {
							addChapterForBook(bookIdStr, ch._id);
						}
					}
				}
			}

			// C. Build bulk ops & evaluate 80% threshold per book
			for (const [bookIdStr, chapterObjMap] of readMap.entries()) {
				const chapterIds = Array.from(chapterObjMap.values());
				if (chapterIds.length === 0) continue;

				const book = bookById.get(bookIdStr);
				if (!book) continue;

				const existing = existingProgressMap.get(`${user._id.toString()}:${bookIdStr}`);
				const mergedSet = new Set(chapterIds.map((id) => id.toString()));
				for (const existingChId of existing?.readChapters || []) {
					mergedSet.add(existingChId.toString());
				}

				const totalChapters = book.chapters?.length || 0;
				const minRequired = Math.ceil(totalChapters * 0.8);
				const mergedCount = mergedSet.size;

				if (totalChapters > 0 && mergedCount >= minRequired) {
					if (!qualifyingByBook.has(bookIdStr)) {
						qualifyingByBook.set(bookIdStr, []);
					}
					qualifyingByBook.get(bookIdStr).push({
						username: user.username,
						email: user.email,
						readCount: mergedCount,
						totalChapters,
						percentage: Math.round((mergedCount / totalChapters) * 100),
						muted: Boolean(existing?.muteUpdateEmails),
						status: book.status,
					});
				} else if (totalChapters > 0) {
					belowThreshold.push({
						bookTitle: book.title,
						username: user.username,
						readCount: mergedCount,
						totalChapters,
						percentage: Math.round((mergedCount / totalChapters) * 100),
					});
				}

				const qualifies = totalChapters >= 3 && mergedCount >= minRequired;

				bulkOps.push({
					updateOne: {
						filter: {
							user: user._id,
							book: new mongoose.Types.ObjectId(bookIdStr),
						},
						update: {
							$addToSet: {
								readChapters: { $each: chapterIds },
							},
							...(qualifies && {
								$set: { isSubscribedToUpdates: true },
							}),
							$setOnInsert: {
								lastReadAt: new Date(),
							},
						},
						upsert: true,
					},
				});
				pairsUpdated += 1;
			}
		}

		// 3. Print dry-run report or execute writes
		if (isDryRun) {
			console.log('=== DRY-RUN REPORT: READERS REACHING >= 80% THRESHOLD ===\n');

			if (qualifyingByBook.size === 0) {
				console.log('No users currently meet the 80% threshold on any book.\n');
			} else {
				for (const [bookIdStr, readers] of qualifyingByBook.entries()) {
					const book = bookById.get(bookIdStr);
					const totalCh = book.chapters?.length || 0;
					const minReq = Math.ceil(totalCh * 0.8);

					console.log(
						`📖 "${book.title}" [${book.status.toUpperCase()}] — ${totalCh} chapters (80% = ${minReq} ch)`
					);
					for (const r of readers) {
						const muteTag = r.muted ? ' [MUTED]' : '';
						const ongoingTag = r.status !== 'ongoing' ? ' (skipped on release: book not ongoing)' : '';
						console.log(
							`   • ${r.username} <${r.email}> — ${r.readCount}/${r.totalChapters} (${r.percentage}%)${muteTag}${ongoingTag}`
						);
					}
					console.log('');
				}
			}

			if (belowThreshold.length > 0) {
				console.log('=== BELOW 80% THRESHOLD (STILL BACKFILLED FOR PROGRESS) ===\n');
				for (const item of belowThreshold) {
					console.log(
						`   • "${item.bookTitle}" — ${item.username}: ${item.readCount}/${item.totalChapters} (${item.percentage}%)`
					);
				}
				console.log('');
			}

			console.log(`Summary: ${bulkOps.length} user-book progress records would be upserted.`);
			console.log('Run without --dry-run to apply changes to MongoDB.');
		} else if (bulkOps.length > 0) {
			const result = await UserNovelProgress.bulkWrite(bulkOps, { ordered: false });
			console.log('Backfill complete!');
			console.log(`- User-Book progress records processed: ${pairsUpdated}`);
			console.log(`- New progress docs created: ${result.upsertedCount}`);
			console.log(`- Existing progress docs updated: ${result.modifiedCount}`);
		} else {
			console.log('No historical chapters found to backfill.');
		}
	} catch (error) {
		console.error('Backfill failed:', error);
	} finally {
		await mongoose.disconnect();
		console.log('Disconnected from MongoDB.');
		process.exit(0);
	}
};

backfillReadChapters();