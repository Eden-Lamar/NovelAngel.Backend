// Import the Book model
const mongoose = require('mongoose');
const Book = require('../models/Book');
const Chapter = require('../models/Chapter');
const User = require('../models/User');
const Comment = require('../models/Comment');
const { calculateTimeAgo } = require("../utils/helpFunction")
const { getRecommendedBooks } = require("../utils/bookRecommendations")
const { spendCoinsForChapter } = require('../services/wallet.service');
const UserNovelProgress = require('../models/UserNovelProgress');
const { generateBookUnsubscribeToken } = require('../services/bookNotification.service');

// Helper function to determine visibility filter based on user role
const getVisibilityFilter = (req) => {
	return req.user?.role === 'admin' ? {} : { isPublished: { $ne: false } };
};


// @description: Search and filter books based on query parameters
// @route GET /api/v1/books/search
// @access public

const searchBooks = async (req, res) => {
	try {
		// 1. Extract query parameters from the request
		const { keyword, category, tags, status, page = 1, limit = 10 } = req.query;

		// 2. Initialize the query object
		let query = { ...getVisibilityFilter(req) };

		// 3. Keyword Search on Title and Author
		if (keyword) {
			// Using MongoDB's $regex operator for case-insensitive search on title and author
			query.$or = [
				{ title: { $regex: keyword, $options: 'i' } }, // Case-insensitive search on title
				{ author: { $regex: keyword, $options: 'i' } } // Case-insensitive search on author
			];
		}

		// 4. Filter by Category (Exact Match)
		if (category) {
			const decodedCategory = decodeURIComponent(category.trim()).replace(/\+/g, " ").trim(); // convert + → space
			query.category = { $regex: `^${decodedCategory}$`, $options: 'i' };
		}

		// 5. Filter by Tags (All Specified Tags Must Match)
		if (tags) {
			// Split the comma-separated tags into an array and trim whitespace
			const tagsArray = tags.split(',').map(tag => tag.trim());
			query.tags = { $all: tagsArray.map(tag => new RegExp(`^${tag}$`, 'i')) };
		}

		// filter by status (Exact Match)
		if (status) {
			query.status = { $regex: `^${status}$`, $options: 'i' };
		}

		// 7. Pagination Calculations
		const pageNumber = parseInt(page, 10) || 1; // Current page number
		const limitNumber = parseInt(limit, 10) || 10; // Number of books per page
		const skip = (pageNumber - 1) * limitNumber; // Number of books to skip
		console.log(query);
		// 8. Execute the Query with Filters, Sorting, and Pagination
		const booksPromise = Book.find(query)
			.select('title slug author description category chapters bookImage tags status likeCount country views isAutoUnlockEnabled autoUnlockCount autoUnlockTime buyMeACoffeeLink, isPublished')
			.sort({ createdAt: -1 }) // Apply sorting
			.skip(skip) // Skip books for pagination
			.limit(limitNumber) // Limit the number of books returned

		// 9. Get the total count of books matching the query for pagination metadata
		const countPromise = Book.countDocuments(query);

		// Execute both promises in parallel
		const [books, total] = await Promise.all([booksPromise, countPromise]);

		// 10. Calculate total pages
		const totalPages = Math.ceil(total / limitNumber);

		// 11. Send the response
		res.status(200).json({
			status: 'success',
			results: books.length, // Number of books returned in this response
			data: books, // Array of book objects
			pagination: {
				total, // Total number of books matching the query
				currentPage: pageNumber, // Current page number
				totalPages // Total number of pages
			}
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			error: error.message || 'Server Error'
		});
	}
};


// @description: Get details of a specific book by ID
// @route GET /api/v1/books/:identifier
// @access public

const getBookBySlug = async (req, res) => {
	try {
		const { identifier } = req.params;

		// Allow fetching by both ObjectId (old links) or Slug (new links)
		const isObjectId = mongoose.Types.ObjectId.isValid(identifier);
		const query = {
			...(isObjectId ? { _id: identifier } : { slug: identifier }),
			...getVisibilityFilter(req),
		};

		// Find the book by query and populate the uploadedBy field with user details
		const book = await Book.findOne(query)
			.populate({
				path: 'uploadedBy',
				select: 'username -_id'
			})
			.populate({
				path: 'chapters',
				select: 'title chapterNo isLocked createdAt coinCost buyMeACoffeeLink scheduledReleaseDate', // Select specific fields from chapters
				options: { sort: { chapterNo: 1 } } // Optional: Sort chapters by chapter number in asce order
			});

		if (!book) {
			return res.status(404).json({
				status: 'fail',
				message: 'Book not found'
			});
		}

		res.status(200).json({
			status: 'success',
			data: book
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};


// @description: Get comments for a specific book
// @route GET /api/v1/books/:bookId/comments
// @access public
const getBookComments = async (req, res) => {
	try {
		const { bookId } = req.params;
		const page = parseInt(req.query.page, 10) || 1; // Default to page 1
		const limit = parseInt(req.query.limit, 10) || 10; // Default to 10 comments per page
		const skip = (page - 1) * limit;

		// Verify that the book exists
		const book = await Book.findOne({ _id: bookId, ...getVisibilityFilter(req) });
		if (!book) {
			return res.status(404).json({
				status: 'fail',
				message: 'Book not found',
			});
		}

		// Get the total count of comments for the book
		const totalComments = await Comment.countDocuments({ book: bookId });

		// Fetch the comments, sorted by newest first
		const comments = await Comment.find({ book: bookId })
			.sort({ createdAt: -1 }) // Sort by latest
			.skip(skip)
			.limit(limit)
			.populate('user', 'username avatar'); // Populate user info (assuming you have user references)

		res.status(200).json({
			status: 'success',
			results: comments.length,
			total: totalComments,
			page,
			totalPages: Math.ceil(totalComments / limit),
			data: comments,
		});
	} catch (error) {
		console.error('Error in getBookComments:', error);
		res.status(500).json({
			status: 'fail',
			message: 'Server Error',
		});
	}
};

// @description:  Get details of a specific book together with it's comments
// @route GET /api/v1/books/:id/comments/together
// @access public
const getBookWithComments = async (req, res) => {
	try {
		const { id } = req.params;
		const page = parseInt(req.query.page, 10) || 1;
		const limit = parseInt(req.query.limit, 10) || 10;
		const skip = (page - 1) * limit;

		const [book, comments, totalComments] = await Promise.all([
			Book.findOne({ _id: id, ...getVisibilityFilter(req) })
				.populate('uploadedBy', 'username -_id')
				.populate('chapters', 'title chapterNo'),
			Comment.find({ book: id })
				.sort({ createdAt: -1 })
				.skip(skip)
				.limit(limit)
				.populate('user', 'username avatar'),
			Comment.countDocuments({ book: id })
		]);

		if (!book) {
			return res.status(404).json({
				status: 'fail',
				message: 'Book not found'
			});
		}

		res.status(200).json({
			status: 'success',
			data: {
				book,
				comments: {
					results: comments.length,
					total: totalComments,
					page,
					totalPages: Math.ceil(totalComments / limit),
					data: comments
				}
			}
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};

//  @description: Get details of a specific chapter by ID within a specific book
//  @route GET /api/v1/books/:identifier/chapters/:chapterNo
//  @access public (Optional)
const getChapterBySlugAndNumber = async (req, res) => {
	try {
		const { identifier, chapterNo } = req.params;
		const userId = req.user ? req.user._id : null; // Only available for logged-in users

		const isObjectId = mongoose.Types.ObjectId.isValid(identifier);
		const bookQuery = {
			...(isObjectId ? { _id: identifier } : { slug: identifier }),
			...getVisibilityFilter(req),
		};
		// Verify that the book exists
		const book = await Book.findOne(bookQuery);
		if (!book) {
			return res.status(404).json({
				status: 'fail',
				message: 'Book not found'
			});
		}

		// Find the specific chapter within the book by using the book's _id and the chapterNo or chapter ID
		// Allow fetching chapter by either ObjectId or chapter number ---
		const isChapterObjectId = mongoose.Types.ObjectId.isValid(chapterNo);

		const chapterQuery = isChapterObjectId
			? { book: book._id, _id: chapterNo }
			: { book: book._id, chapterNo: Number(chapterNo) };

		// Find the specific chapter within the book
		const chapter = await Chapter.findOne(chapterQuery);

		if (!chapter) {
			return res.status(404).json({
				status: 'fail',
				message: 'Chapter not found'
			});
		}

		let canAccess = !chapter.isLocked;
		let user = null; // Initialize user

		// If a user is logged in, check their role and unlocks
		if (userId) {
			// Fetch role, unlockedChapters, and readingHistory
			// We need all these fields for logic within this function.
			user = await User.findById(userId).select('unlockedChapters role readingHistory');

			if (user) {
				// 1.  Grant access if user is an 'admin'
				if (user.role === 'admin') {
					canAccess = true;
				}	// 2. Grant access if chapter is locked BUT user has unlocked it
				else if (chapter.isLocked && user.unlockedChapters.some(id => id.equals(chapter._id))) {
					canAccess = true;
				}

			}
		}

		// If the chapter is locked and the user cannot access it, return limited info
		if (!canAccess) {
			return res.status(200).json({
				status: 'locked',
				data: {
					bookTitle: book.title,
					chapter: {
						_id: chapter._id,
						title: chapter.title,
						chapterNo: chapter.chapterNo,
						createdAt: chapter.createdAt,
						isLocked: true,
						coinCost: chapter.coinCost,
						// Don’t send content since it’s locked
						content: null,
					},
				}
			});
		}

		// --- NEW VIEW TRACKING LOGIC ---

		// 1. Get the user's IP address (handles proxies/load balancers)
		let clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;

		// If multiple IPs are returned, grab the first one (the original client)
		if (clientIp && typeof clientIp === 'string' && clientIp.includes(',')) {
			clientIp = clientIp.split(',')[0].trim();
		}

		let isNewView = false;

		if (userId) {
			// Logic for logged-in users
			if (!book.viewedBy.includes(userId)) {
				book.viewedBy.push(userId);
				isNewView = true;
			}
		} else {
			// Logic for anonymous users
			if (!book.anonymousViewers.includes(clientIp)) {
				book.anonymousViewers.push(clientIp);
				isNewView = true;
			}
		}

		// Increment views and save only if it's a new unique view
		if (isNewView) {
			book.views += 1;
			await book.save();
		}

		// --- END VIEW TRACKING LOGIC ---

		// Track reading history for logged-in users
		if (user) {
			// Check if the BOOK is already in the user's reading history
			const existingBookIndex = user.readingHistory.findIndex(
				(history) => history.book.toString() === book._id.toString()
			);

			// If the book exists, remove the old entry so we can move it to the top
			if (existingBookIndex !== -1) {
				// Remove the chapter from its current position
				user.readingHistory.splice(existingBookIndex, 1);
			}

			// add a new entry for the book in reading history
			user.readingHistory.unshift({
				book: book._id,
				lastChapterRead: chapter._id,
				createdAt: new Date() // Ensure timestamp is updated
			});

			// Limit the readingHistory to 10 items
			if (user.readingHistory.length > 10) {
				user.readingHistory.pop(); // Remove the last item (oldest)
			}

			const dbTasks = [user.save()];

			// Only track novel notification progress for regular readers
			if (user.role === 'user') {
				dbTasks.push(
					(async () => {
						const progress = await UserNovelProgress.findOneAndUpdate(
							{ user: user._id, book: book._id },
							{
								$addToSet: { readChapters: chapter._id },
								$set: { lastReadAt: new Date() },
							},
							{ upsert: true, new: true }
						);
						const totalChapters = book.chapters?.length || 0;
						const minRequired = Math.ceil(totalChapters * 0.8);

						if (
							!progress.isSubscribedToUpdates &&
							totalChapters >= 3 &&
							progress.readChapters.length >= minRequired
						) {
							progress.isSubscribedToUpdates = true;
							await progress.save();
						}
					})()
				);
			}

			await Promise.all(dbTasks);
		}

		res.status(200).json({
			status: 'success',
			data: {
				bookTitle: book.title,
				chapter: {
					_id: chapter._id,
					title: chapter.title,
					chapterNo: chapter.chapterNo,
					createdAt: chapter.createdAt,
					isLocked: false, // Override for users who can access
					coinCost: chapter.coinCost,
					content: chapter.content,
				},
			},
		});

	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};


// @description: Unlock a locked chapter using coins
// @route POST /api/v1/books/:bookId/chapters/:chapterId/unlock
// @access private
const unlockChapter = async (req, res) => {
	try {
		const { bookId, chapterId } = req.params;
		const userId = req.user._id;

		const [chapter, book] = await Promise.all([
			Chapter.findOne({ _id: chapterId, book: bookId }),
			Book.findOne({ _id: bookId, ...getVisibilityFilter(req) }).select('title'),
		]);

		if (!chapter || !book) {
			return res.status(404).json({
				status: 'fail',
				message: 'Book or chapter not found',
			});
		}

		if (!chapter.isLocked) {
			return res.status(400).json({
				status: 'fail',
				message: 'Chapter is already free',
			});
		}

		const result = await spendCoinsForChapter({
			userId,
			chapter,
			bookTitle: book.title,
		});

		res.status(200).json({
			status: 'success',
			message: 'Chapter unlocked successfully',
			remainingCoins: result.remainingPurchasedCoins, // Preserves existing frontend key
			remainingBonusCoins: result.remainingBonusCoins,
			breakdown: {
				purchasedCoinsSpent: result.purchasedCoinsSpent,
				bonusCoinsSpent: result.bonusCoinsSpent,
			},
		});
	} catch (error) {
		res.status(error.statusCode || 500).json({
			status: 'fail',
			message: error.message,
		});
	}
};

// @description: Get the 10 newest books added to the platform
// @route GET /api/v1/books/new
// @access public

const getNewBooks = async (req, res) => {
	try {
		// 1. Fetch the 10 newest books, sorted by creation date in descending order
		const books = await Book.find(getVisibilityFilter(req))
			.sort({ createdAt: -1 }) // Sort by createdAt field in descending order
			.limit(10); // Limit to 10 books

		// 2. Send the response with the retrieved books
		res.status(200).json({
			status: 'success',
			results: books.length, // Number of books returned
			data: books, // Array of book objects
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};

// @description: Get latest updated books (with the most recent chapters added)
// @route GET /api/v1/books/latest-updates
// @access public
const getLatestUpdatedBooks = async (req, res) => {
	try {
		const books = await Book.aggregate([
			// Only include books with chapters and valid status
			{
				$match: {
					...getVisibilityFilter(req),
					chapters: { $exists: true, $ne: [] },
					status: { $in: ['ongoing', 'completed'] }
				}
			},
			// Lookup chapters
			{
				$lookup: {
					from: 'chapters',
					localField: 'chapters',
					foreignField: '_id',
					as: 'chaptersData'
				}
			},
			// Unwind chapters for sorting
			{ $unwind: '$chaptersData' },
			// Sort by most recently updated chapter
			{ $sort: { 'chaptersData.createdAt': -1 } },
			// Group by book and take latest chapter
			{
				$group: {
					_id: '$_id',
					title: { $first: '$title' },
					slug: { $first: '$slug' },
					bookImage: { $first: '$bookImage' },
					latestChapter: { $first: '$chaptersData' },
				}
			},
			// Ensure response itself is sorted newest-to-oldest
			{ $sort: { "latestChapter.createdAt": -1 } },
			// Limit results
			{ $limit: 20 },
		]);

		// Format response
		const latestBooks = books.map(book => {
			const latestChapter = book.latestChapter;
			const timeAgo = calculateTimeAgo(latestChapter.createdAt);

			return {
				bookId: book._id,
				slug: book.slug,
				title: book.title,
				bookImage: book.bookImage,
				latestChapter: {
					title: latestChapter.title,
					chapterNo: latestChapter.chapterNo,
					updatedAt: timeAgo,
				},
			};
		});

		res.status(200).json({
			status: 'success',
			result: latestBooks.length,
			data: latestBooks
		});

	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};


// @description: Get the top 10 trending books
// @route GET /api/v1/books/trending
// @access public
const getTrendingBooks = async (req, res) => {
	try {
		const now = new Date();

		const trendingBooks = await Book.aggregate([
			{ $match: getVisibilityFilter(req) },
			// Lookup chapters
			{
				$lookup: {
					from: 'chapters',
					localField: 'chapters',
					foreignField: '_id',
					as: 'chaptersData'
				}
			},
			// Compute fields safely
			{
				$addFields: {
					numericViews: { $ifNull: [{ $toInt: "$views" }, 0] },
					numericLikes: { $ifNull: [{ $toInt: "$likeCount" }, 0] },
					safeUpdatedAt: { $ifNull: ["$updatedAt", "$createdAt"] },
					daysSinceUpdate: {
						$divide: [
							{ $subtract: [now, { $ifNull: ["$updatedAt", "$createdAt"] }] },
							1000 * 60 * 60 * 24 // ms → days
						]
					}
				}
			},
			// Add decay-based score
			{
				$addFields: {
					decayFactor: { $exp: { $multiply: ["$daysSinceUpdate", -0.1] } },
					trendingScore: {
						$multiply: [
							{
								$add: [
									{ $multiply: ["$numericViews", 3] },  // Views weight
									{ $multiply: ["$numericLikes", 5] },  // Likes weight
									{ $multiply: [{ $size: "$chaptersData" }, 1] }  // Chapters weight
								]
							},
							{ $exp: { $multiply: ["$daysSinceUpdate", -0.1] } } // Decay over time
						]
					}
				}
			},
			{ $sort: { trendingScore: -1 } },
			{ $limit: 10 },
			{
				$project: {
					title: 1,
					slug: 1,
					description: 1,
					country: 1,
					category: 1,
					tags: 1,
					status: 1,
					bookImage: 1,
					views: "$numericViews",
					likeCount: "$numericLikes",
					chapterCount: { $size: "$chaptersData" },
					daysSinceUpdate: 1,
					trendingScore: 1,
					decayFactor: 1
				}
			}
		]);

		res.status(200).json({
			status: 'success',
			results: trendingBooks.length,
			data: trendingBooks
		});
	} catch (error) {
		console.error('Error in getTrendingBooks:', error);
		res.status(500).json({
			status: 'fail',
			message: 'Server Error'
		});
	}
};

// @description: Get random book recommendations
// @route GET /api/v1/books/recommendations
// @access public (Optional)
const getBookRecommendations = async (req, res) => {
	try {
		const userId = req.user ? req.user.id : null; // Only available for logged-in users

		const isAdmin = req.user?.role === 'admin';
		const recommendedBooks = await getRecommendedBooks(userId, 7, isAdmin);


		res.status(200).json({
			status: 'success',
			results: recommendedBooks.length,
			data: recommendedBooks
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};

// @description: Get all books with pagination
// @route GET /api/v1/books
// @access public
const getAllBooks = async (req, res) => {
	try {
		const { page = 1, limit = 6, autoUnlock } = req.query;// Extract autoUnlock
		const pageNumber = parseInt(page, 10) || 1;
		const limitNumber = parseInt(limit, 10) || 6;
		const skip = (pageNumber - 1) * limitNumber;

		// 1. Initialize query object
		let query = { ...getVisibilityFilter(req) };

		// 2. Add filter if autoUnlock is explicitly requested
		if (autoUnlock === 'true') {
			query.isAutoUnlockEnabled = true;
		}

		const booksPromise = Book.find(query)
			.sort({ createdAt: -1 }) // Sort by creation date descending so that mean the newest books appear first
			.skip(skip)
			.limit(limitNumber)
			.select('title slug description bookImage status chapters views likeCount country tags isAutoUnlockEnabled autoUnlockCount autoUnlockTime buyMeACoffeeLink, isPublished'); // Select only necessary fields for listing
		const countPromise = Book.countDocuments(query);

		// Execute both promises in parallel to improve performance that means we are fetching the books and counting the total number of books at the same time
		const [books, total] = await Promise.all([booksPromise, countPromise]);
		const totalPages = Math.ceil(total / limitNumber);

		res.status(200).json({
			status: 'success',
			results: books.length,
			data: books,
			pagination: {
				total,
				currentPage: pageNumber,
				totalPages
			}
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};

// @description: Toggle the daily auto-unlock feature for a specific book
// @route PATCH /api/v1/books/:id/toggle-auto-unlock
// @access private (Admin only)
const toggleAutoUnlock = async (req, res) => {
	try {
		const { id } = req.params;
		// Expecting these values from the frontend modal/form
		const { isEnabled, count, time } = req.body;

		// 1. Security Check: Ensure only admins can toggle this
		if (!req.user || req.user.role !== 'admin') {
			return res.status(403).json({
				status: 'fail',
				message: 'Not authorized. Only admins can toggle daily unlocks.'
			});
		}

		// 2. Find the book
		const book = await Book.findById(id);
		if (!book) {
			return res.status(404).json({
				status: 'fail',
				message: 'Book not found'
			});
		}

		// 3. Update the fields if they were provided in the request
		if (isEnabled !== undefined) book.isAutoUnlockEnabled = isEnabled;
		if (count !== undefined) book.autoUnlockCount = Number(count);
		if (time !== undefined) book.autoUnlockTime = time;

		await book.save();

		// 4. Send response
		res.status(200).json({
			status: 'success',
			message: `Auto-unlock settings updated for "${book.title}"`,
			data: {
				isAutoUnlockEnabled: book.isAutoUnlockEnabled,
				autoUnlockCount: book.autoUnlockCount,
				autoUnlockTime: book.autoUnlockTime
			}
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};

// @description: Opt out of chapter update emails for a specific book
// @route GET /api/v1/books/:bookId/unsubscribe-updates
// @access public (Signed HMAC token)
const unsubscribeBookUpdates = async (req, res) => {
	try {
		const { bookId } = req.params;
		const { userId, token } = req.query;

		if (!userId || !token) {
			return res.status(400).send('Invalid unsubscribe link.');
		}

		const expectedToken = generateBookUnsubscribeToken(userId, bookId);
		if (token !== expectedToken) {
			return res.status(403).send('Invalid or tampered unsubscribe token.');
		}

		const [book, existingProgress] = await Promise.all([
			Book.findById(bookId).select('title chapters').lean(),
			UserNovelProgress.findOne({ user: userId, book: bookId }).select('readChapters').lean(),
		]);

		const totalChapters = book?.chapters?.length || 0;
		const readCount = existingProgress?.readChapters?.length || 0;
		const reached80Percent =
			totalChapters >= 3 && readCount >= Math.ceil(totalChapters * 0.8);

		// Keep >= 80% books muted so auto-subscribe won't override opt-out; cleanly remove < 80% books
		const updateFields = reached80Percent
			? { muteUpdateEmails: true }
			: { isSubscribedToUpdates: false, muteUpdateEmails: false };

		await UserNovelProgress.findOneAndUpdate(
			{ user: userId, book: bookId },
			{ $set: updateFields },
			{ upsert: true }
		);

		const bookTitle = book ? book.title : 'this novel';
		const frontendUrl = process.env.FRONTEND_USER_URL || 'https://novelangel.com';
		const bookUrl = book?.slug ? `${frontendUrl}/book/${book.slug}` : frontendUrl;

		res.status(200).send(`
			<!DOCTYPE html>
			<html lang="en">
			<head>
				<meta charset="utf-8">
				<meta name="viewport" content="width=device-width, initial-scale=1">
				<title>Unsubscribed — Novel Angel</title>
			</head>
			<body style="margin:0;padding:24px;min-height:100vh;background:#0A0C14;color:#A4A8BD;font-family:Helvetica,Arial,sans-serif;display:flex;align-items:center;justify-content:center;box-sizing:border-box;">
				<div style="width:100%;max-width:460px;border:1px solid #1F2335;border-radius:10px;padding:40px 32px;text-align:left;background:#0A0C14;">
					<div style="font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#E4883E;margin-bottom:16px;">
						NOTIFICATION PREFERENCES
					</div>
					<h1 style="margin:0 0 16px;font-family:Georgia,'Times New Roman',serif;font-size:30px;line-height:1.2;font-weight:normal;color:#F5F2EA;">
						Chapter Alerts<br><span style="color:#E4883E;">Turned Off</span>
					</h1>
					<p style="margin:0 0 28px;font-size:15px;line-height:1.7;color:#A4A8BD;">
						You will no longer receive new chapter email alerts for <strong style="color:#EDEAE3;">${bookTitle}</strong>. You can re-enable notifications anytime from the novel&apos;s page.
					</p>
					<a href="${bookUrl}" style="display:inline-block;background:#E4883E;color:#0A0C14;font-size:12px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;text-decoration:none;padding:14px 28px;border-radius:6px;">
						BACK TO NOVEL
					</a>
				</div>
			</body>
			</html>
		`);
	} catch (error) {
		res.status(500).send('Something went wrong while unsubscribing.');
	}
};

// @description: Get the logged-in user's email notification status for a book
// @route GET /api/v1/books/:bookId/notifications
// @access private
const getBookNotificationStatus = async (req, res) => {
	try {
		const { bookId } = req.params;

		if (!mongoose.Types.ObjectId.isValid(bookId)) {
			return res.status(400).json({ status: 'fail', message: 'Invalid book ID' });
		}

		// Admins don't receive reader chapter alerts
		if (req.user.role !== 'user') {
			return res.status(200).json({
				status: 'success',
				data: {
					isSubscribed: false,
					isMuted: false,
					eligibleForAlerts: false,
				},
			});
		}

		const progress = await UserNovelProgress.findOne({
			user: req.user._id,
			book: bookId,
		}).select('isSubscribedToUpdates muteUpdateEmails');

		const isSubscribed = Boolean(progress?.isSubscribedToUpdates);
		const isMuted = Boolean(progress?.muteUpdateEmails);

		res.status(200).json({
			status: 'success',
			data: {
				isSubscribed,
				isMuted,
				// True if actively receiving emails when new chapters drop
				isReceivingAlerts: isSubscribed && !isMuted,
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Subscribe to or mute chapter email alerts for a specific book
// @route PATCH /api/v1/books/:bookId/notifications
// @access private
const toggleBookNotifications = async (req, res) => {
	try {
		const { bookId } = req.params;
		const { subscribe } = req.body; // Boolean: true = enable alerts, false = mute alerts

		if (!mongoose.Types.ObjectId.isValid(bookId)) {
			return res.status(400).json({ status: 'fail', message: 'Invalid book ID' });
		}

		if (typeof subscribe !== 'boolean') {
			return res.status(400).json({
				status: 'fail',
				message: 'Request body must include "subscribe" as a boolean (true or false).',
			});
		}

		if (req.user.role !== 'user') {
			return res.status(403).json({
				status: 'fail',
				message: 'Only reader accounts can subscribe to novel alerts.',
			});
		}

		const book = await Book.findById(bookId).select('title chapters');
		if (!book) {
			return res.status(404).json({ status: 'fail', message: 'Book not found' });
		}

		let updateFields;
		let isMutedAction = false;

		if (subscribe) {
			updateFields = { isSubscribedToUpdates: true, muteUpdateEmails: false };
		} else {
			const existingProgress = await UserNovelProgress.findOne({
				user: req.user._id,
				book: bookId,
			}).select('readChapters');

			const totalChapters = book.chapters?.length || 0;
			const readCount = existingProgress?.readChapters?.length || 0;
			const reached80Percent =
				totalChapters >= 3 && readCount >= Math.ceil(totalChapters * 0.8);

			if (reached80Percent) {
				// Keep in SubscribedNovels as Muted so auto-subscribe won't override their choice
				updateFields = { muteUpdateEmails: true };
				isMutedAction = true;
			} else {
				// Below 80%: cleanly unsubscribe and remove from SubscribedNovels
				updateFields = { isSubscribedToUpdates: false, muteUpdateEmails: false };
			}
		}

		const progress = await UserNovelProgress.findOneAndUpdate(
			{ user: req.user._id, book: bookId },
			{
				$set: updateFields,
				$setOnInsert: { lastReadAt: new Date() },
			},
			{ upsert: true, new: true }
		).select('isSubscribedToUpdates muteUpdateEmails');

		res.status(200).json({
			status: 'success',
			message: subscribe
				? `Chapter alerts enabled for "${book.title}".`
				: isMutedAction
					? `Chapter alerts muted for "${book.title}".`
					: `Unsubscribed from "${book.title}" chapter alerts.`,
			data: {
				isSubscribed: Boolean(progress.isSubscribedToUpdates),
				isMuted: Boolean(progress.muteUpdateEmails),
				isReceivingAlerts:
					Boolean(progress.isSubscribedToUpdates) && !Boolean(progress.muteUpdateEmails),
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

module.exports = { searchBooks, getBookBySlug, getChapterBySlugAndNumber, unlockChapter, getNewBooks, getLatestUpdatedBooks, getTrendingBooks, getBookRecommendations, getBookComments, getBookWithComments, getAllBooks, toggleAutoUnlock, unsubscribeBookUpdates, getBookNotificationStatus, toggleBookNotifications };
