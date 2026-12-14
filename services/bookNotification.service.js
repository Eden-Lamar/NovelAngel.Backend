const crypto = require('crypto');
const Book = require('../models/Book');
const UserNovelProgress = require('../models/UserNovelProgress');
const { sendEmail } = require('../utils/emailService');

const DEBOUNCE_DELAY_MS = Number(process.env.BOOK_NOTIFY_DEBOUNCE_MS) || 5 * 60 * 1000; // 5 minutes
const MIN_CHAPTERS_FOR_ALERTS = 3; // Require at least 3 existing chapters before sending alerts
const EMAIL_BATCH_SIZE = 15; // Prevent Brevo SMTP concurrent connection throttling
const MAX_LISTED_CHAPTERS = 5; // Max chapter rows shown in the email before collapsing into "+ N more"

// Email palette (matches emailService.js)
const GOLD = '#E4883E';
const HEADLINE = '#F5F2EA';

// Map<bookIdStr, { timer: NodeJS.Timeout, chapters: Map<chapterIdStr, Object> }>
const pendingChapterBatches = new Map();

/**
 * Escape user/admin-supplied text before injecting it into email HTML.
 */
const escapeHtml = (str = '') =>
	String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');

/**
 * Build the email "details" rows: one row per new chapter (capped), plus a
 * final "+ N more" row when a large batch was released at once.
 */
const buildChapterDetails = (sortedChapters) => {
	const listed = sortedChapters.slice(0, MAX_LISTED_CHAPTERS).map((ch) => ({
		label: `Chapter ${ch.chapterNo}`,
		value: ch.title ? escapeHtml(ch.title) : 'New',
	}));

	const remaining = sortedChapters.length - listed.length;
	if (remaining > 0) {
		listed.push({
			label: `+ ${remaining} more`,
			value: `Up to Chapter ${sortedChapters[sortedChapters.length - 1].chapterNo}`,
		});
	}

	return listed;
};

/**
 * Generate a secure HMAC signature so users can unsubscribe from a book's emails
 * via a single link click without needing to log in.
 */
const generateBookUnsubscribeToken = (userId, bookId) => {
	return crypto
		.createHmac('sha256', process.env.JWT_SECRET)
		.update(`${userId}:${bookId}`)
		.digest('hex');
};

/**
 * Internal worker that processes the accumulated batch of chapters for a single book.
 */
const processChapterNotificationBatch = async (bookIdStr, chaptersArray) => {
	try {
		console.log(`[BookNotification] Timer fired for book ${bookIdStr} with ${chaptersArray?.length || 0} chapter(s).`);

		if (!chaptersArray || chaptersArray.length === 0) return;

		const book = await Book.findById(bookIdStr).select('title slug status chapters isPublished');

		if (!book) {
			console.log(`[BookNotification] Skipped: Book ${bookIdStr} not found.`);
			return;
		}

		if (book.isPublished === false) {
			console.log(`[BookNotification] Skipped: Book "${book.title}" is hidden (isPublished: false).`);
			return;
		}

		if (book.status !== 'ongoing') {
			console.log(`[BookNotification] Skipped: Book "${book.title}" status is "${book.status}" (must be "ongoing").`);
			return;
		}

		const activeChapterIds = new Set(book.chapters.map((id) => id.toString()));
		const validNewChapters = chaptersArray.filter((ch) =>
			activeChapterIds.has(ch._id.toString())
		);

		if (validNewChapters.length === 0) {
			console.log(`[BookNotification] Skipped: No valid active chapters in batch.`);
			return;
		}

		const totalChaptersNow = book.chapters.length;
		const previousChapterCount = totalChaptersNow - validNewChapters.length;

		if (previousChapterCount < MIN_CHAPTERS_FOR_ALERTS) {
			console.log(
				`[BookNotification] Skipped: previousChapterCount (${previousChapterCount}) < MIN_CHAPTERS_FOR_ALERTS (${MIN_CHAPTERS_FOR_ALERTS}).`
			);
			return;
		}

		const minChaptersRequired = Math.ceil(previousChapterCount * 0.8);
		const sortedNew = [...validNewChapters].sort((a, b) => a.chapterNo - b.chapterNo);
		const firstNewChapter = sortedNew[0];
		const highestNewChapterNo = sortedNew[sortedNew.length - 1].chapterNo;

		const progressList = await UserNovelProgress.find({
			book: book._id,
			muteUpdateEmails: { $ne: true },
			lastNotifiedChapterNo: { $lt: highestNewChapterNo },
		}).populate({
			path: 'user',
			match: { role: 'user' },
			select: 'username email isEmailVerified role',
		});

		console.log(
			`[BookNotification] Found ${progressList.length} progress record(s). Required chapters: ${minChaptersRequired}/${previousChapterCount}.`
		);

		const eligibleReaders = progressList.filter((progress) => {
			if (!progress.user || !progress.user.email) return false;
			const readCount = progress.readChapters?.length || 0;
			return progress.isSubscribedToUpdates || readCount >= minChaptersRequired;
		});

		if (eligibleReaders.length === 0) {
			console.log(`[BookNotification] Skipped: 0 eligible readers met the 80% threshold.`);
			return;
		}

		const frontendUrl = process.env.FRONTEND_USER_URL || 'https://novelangel.com';
		const apiUrl = process.env.API_URL || 'http://localhost:3000';
		const chapterUrl = `${frontendUrl}/book/${book.slug}/chapter/${firstNewChapter.chapterNo}`;

		const isSingle = sortedNew.length === 1;
		const subject = isSingle
			? `New Chapter Alert: ${book.title} (Ch. ${firstNewChapter.chapterNo}) 📖`
			: `${sortedNew.length} New Chapters Live: ${book.title} 📖`;

		const chapterLabel = isSingle
			? `Chapter ${firstNewChapter.chapterNo}${firstNewChapter.title ? `: ${firstNewChapter.title}` : ''}`
			: `Chapters ${firstNewChapter.chapterNo} – ${highestNewChapterNo} (${sortedNew.length} new chapters)`;

		const ctaLabel = isSingle
			? `READ CHAPTER ${firstNewChapter.chapterNo}`
			: `START AT CHAPTER ${firstNewChapter.chapterNo}`;


		// Same for every reader, so build once outside the send loop
		const chapterDetails = buildChapterDetails(sortedNew);
		const safeBookTitle = escapeHtml(book.title);
		const bodyChapterLabel = escapeHtml(chapterLabel);

		// Send in controlled chunks to stay well within Brevo SMTP rate limits
		for (let i = 0; i < eligibleReaders.length; i += EMAIL_BATCH_SIZE) {
			const chunk = eligibleReaders.slice(i, i + EMAIL_BATCH_SIZE);

			await Promise.all(
				chunk.map(async (progress) => {
					const token = generateBookUnsubscribeToken(progress.user._id, book._id);
					const unsubscribeUrl = `${apiUrl}/api/v1/books/${book._id}/unsubscribe-updates?userId=${progress.user._id}&token=${token}`;

					const result = await sendEmail({
						to: progress.user.email,
						subject,
						preheader: `${chapterLabel} is now live on Novel Angel`,
						topLabel: 'New release',
						eyebrow: isSingle ? 'NEW CHAPTER RELEASE' : 'NEW CHAPTERS RELEASED',
						title: isSingle
							? `New Chapter<br><span style="color:${GOLD};">Available Now</span>`
							: `${sortedNew.length} New Chapters<br><span style="color:${GOLD};">Available Now</span>`,
						body: `<p style="margin:0 0 14px;">Hi <strong style="color:${HEADLINE};">${escapeHtml(progress.user.username)}</strong>,</p>
										<p style="margin:0 0 14px;">The wait is over! <strong style="color:${GOLD};">${safeBookTitle}</strong> has just been updated${isSingle ? ` with <strong style="color:${HEADLINE};">${bodyChapterLabel}</strong>` : ` with <strong style="color:${HEADLINE};">${sortedNew.length} new chapters</strong>`}.</p>
										<p style="margin:0;">Jump right back into the story before spoilers hit the comments!</p>`,
						details: chapterDetails,
						ctaText: ctaLabel,
						ctaUrl: chapterUrl,
						showFeatures: false,
						footnote: `You’re receiving this alert because you follow ${safeBookTitle} on Novel Angel.`,
						unsubscribeUrl,
					});

					if (result.success) {
						progress.lastNotifiedChapterNo = highestNewChapterNo;
						await progress.save();
					}
				})
			);

			// Brief 500ms pause between chunks if there are more recipients
			if (i + EMAIL_BATCH_SIZE < eligibleReaders.length) {
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
		}

		console.log(
			`[BookNotification] Sent "${chapterLabel}" alert for "${book.title}" to ${eligibleReaders.length} reader(s).`
		);
	} catch (error) {
		console.error('Error in processChapterNotificationBatch:', error);
	}
};

/**
 * Debounced entry point called by adminController & agentController.
 * Waits 5 minutes after the last chapter upload for a book before sending one combined email.
 */
const notifyReadersOfNewChapters = ({ bookId, newChapters }) => {
	if (!bookId || !newChapters || newChapters.length === 0) return;

	const bookIdStr = bookId.toString();
	let entry = pendingChapterBatches.get(bookIdStr);

	if (entry) {
		clearTimeout(entry.timer);
	} else {
		entry = {
			timer: null,
			chapters: new Map(),
		};
		pendingChapterBatches.set(bookIdStr, entry);
	}

	// Store plain chapter metadata keyed by chapter _id to prevent duplicates
	for (const ch of newChapters) {
		entry.chapters.set(ch._id.toString(), {
			_id: ch._id,
			chapterNo: ch.chapterNo,
			title: ch.title,
		});
	}

	// Generate a sorted list of chapter numbers for logging
	const queuedNumbers = Array.from(entry.chapters.values())
		.map((c) => c.chapterNo)
		.sort((a, b) => a - b)
		.join(", ");

	console.log(
		`[BookNotification] Queued Ch.${queuedNumbers} for book ${bookIdStr}. Sending in ${DEBOUNCE_DELAY_MS / 1000}s...`
	);

	// Reset the 5-minute countdown
	entry.timer = setTimeout(async () => {
		const queuedChapters = Array.from(entry.chapters.values());
		pendingChapterBatches.delete(bookIdStr);
		await processChapterNotificationBatch(bookIdStr, queuedChapters);
	}, DEBOUNCE_DELAY_MS);
};

/**
 * Optional: Flush any pending timers immediately if Render/Node receives SIGTERM during a deploy.
 */
const flushPendingChapterNotifications = async () => {
	const flushTasks = [];
	for (const [bookIdStr, entry] of pendingChapterBatches.entries()) {
		clearTimeout(entry.timer);
		const queuedChapters = Array.from(entry.chapters.values());
		pendingChapterBatches.delete(bookIdStr);
		flushTasks.push(processChapterNotificationBatch(bookIdStr, queuedChapters));
	}
	await Promise.all(flushTasks);
};

module.exports = {
	generateBookUnsubscribeToken,
	notifyReadersOfNewChapters,
	flushPendingChapterNotifications,
};