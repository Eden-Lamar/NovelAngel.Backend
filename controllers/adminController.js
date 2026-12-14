const Book = require("../models/Book");
const Chapter = require("../models/Chapter");
const User = require("../models/User");
const Vocab = require("../models/Vocab");
const { uploadImage, deleteImage } = require("../utils/s3");
const UserNovelProgress = require("../models/UserNovelProgress");
const { notifyReadersOfNewChapters } = require("../services/bookNotification.service");

// @description: Add a new book
// @route POST /api/v1/admin/books
// @access private (Admin)
const addBook = async (req, res) => {
	const { title, author, description, category, country, tags, status, buyMeACoffeeLink, isPublished } = req.body;
	// Validate tags
	if (!tags) {
		return res.status(400).json({
			status: "fail",
			error: "tags is required"
		});
	}

	const tagsArr = tags.split(",").map(tag => tag.trim()); // Split tags and trim spaces

	if (!Array.isArray(tagsArr) || tagsArr.length === 0 || tagsArr[0].length === 0) {
		return res.status(400).json({
			status: "fail",
			error: "tags must be a non-empty array"
		});
	}

	try {
		// Check if the bookImage is provided
		if (!req.file) {
			return res.status(400).json({ status: "fail", error: "bookImage is required" });
		}

		// Upload thumbnail
		const bookImageUrl = await uploadImage(req?.file);

		const newBook = await Book.create({
			title,
			author,
			description,
			category,
			country,
			tags: tagsArr,
			status,
			buyMeACoffeeLink,
			isPublished: isPublished !== undefined ? isPublished : true,
			bookImage: bookImageUrl,
			uploadedBy: req.user._id,
		});

		res.status(201).json({
			status: "success",
			data: newBook
		});
	} catch (error) {
		res.status(400).json({
			status: "fail",
			error: error.message
		});
	}
};


// @description: Update a Book
// @route PUT /api/v1/admin/books/:bookId
// @access private (Admin)
const updateBook = async (req, res) => {
	const { bookId } = req.params;
	let { title, author, description, category, country, tags, status, buyMeACoffeeLink, isPublished } = req.body;

	try {
		const book = await Book.findById(bookId);
		if (!book) {
			return res.status(404).json({
				status: "fail",
				error: "Book not found",
			});
		}

		// Convert tags string -> array only if tags was actually sent
		if (tags !== undefined) {
			try {
				tags = JSON.parse(tags); // comes as stringified array
			} catch {
				tags = Array.isArray(tags) ? tags : tags.split(",");
			}

			// clean up tags
			tags = tags.map(tag => tag.trim()).filter(Boolean);

			if (tags.length > 0) {
				book.tags = tags; // overwrite only if non-empty
			}
			// if empty, do nothing → keeps old tags
		}

		// Handle book image upload
		if (req.file) {
			if (book.bookImage) {
				await deleteImage(book.bookImage); // delete old one
			}
			const bookImageUrl = await uploadImage(req.file);
			book.bookImage = bookImageUrl;
		}

		// If neither req.file is provided, book.bookImage remains unchanged
		// Update the book fields
		book.title = title || book.title;
		book.author = author || book.author;
		book.description = description || book.description;
		book.category = category || book.category;
		book.country = country || book.country;
		book.status = status || book.status;

		// Check for undefined so the admin can explicitly remove the link by sending an empty string or null
		if (buyMeACoffeeLink !== undefined) {
			book.buyMeACoffeeLink = buyMeACoffeeLink;
		}

		if (isPublished !== undefined) {
			book.isPublished = isPublished === 'true' || isPublished === true;
		}

		// Prevent automatic updatedAt change on save
		const updatedBook = await book.save({ timestamps: false });

		res.status(200).json({
			status: "success",
			data: updatedBook,
		});
	} catch (error) {
		res.status(400).json({
			status: "fail",
			error: error.message,
		});
	}
};


// @description: Delete a book
// @route DELETE /api/v1/admin/books/:bookId
// @access private (Admin)
const deleteBook = async (req, res) => {
	const { bookId } = req.params;

	try {
		const book = await Book.findById(bookId);
		if (!book) {
			return res.status(404).json({
				status: "fail",
				error: "Book not found",
			});
		}

		// 1. Delete book image from S3 if it exists
		if (book.bookImage) {
			await deleteImage(book.bookImage);
		}

		// 2. Delete associated chapters
		await Chapter.deleteMany({ book: bookId });

		// 3. Delete associated vocabulary (Clean up orphans)
		await Vocab.deleteMany({ book: bookId });

		// 4. Delete the book
		await Book.deleteOne({ _id: bookId });

		res.status(200).json({
			status: "success",
			message: "Book and associated chapters and vocabulary deleted",
		});
	} catch (error) {
		res.status(500).json({
			status: "fail",
			error: error.message,
		});
	}
};

// @description: Get single chapter details
// @route GET /api/v1/admin/chapters/:chapterId
// @access private (Admin)
const getChapter = async (req, res) => {
	const { chapterId } = req.params;

	try {
		const chapter = await Chapter.findById(chapterId).select("title content chapterNo isLocked coinCost book scheduledReleaseDate").populate("book", "title");

		if (!chapter) {
			return res.status(404).json({
				status: "fail",
				error: "Chapter not found",
			});
		}

		res.status(200).json({
			status: "success",
			data: chapter,
		});
	} catch (error) {
		res.status(500).json({
			status: "fail",
			error: error.message,
		});
	}
};



// @description: Add new chapter
// @route POST /api/v1/admin/books/:bookId/chapters
// @access private (Admin)
const addChapter = async (req, res) => {
	const { title, content, isLocked, coinCost, scheduledReleaseDate, chapterNo } = req.body;
	const { bookId } = req.params;

	try {
		// Find the book by its ID
		const book = await Book.findById(bookId);
		if (!book) {
			return res.status(404).json({
				status: "fail",
				error: "Book not found"
			});
		}

		// Determine the next chapter number (use custom if provided, otherwise auto-increment from highest)
		let newChapterNumber;
		if (chapterNo !== undefined && chapterNo !== null && chapterNo !== "") {
			const parsedNo = Number(chapterNo);
			if (!Number.isInteger(parsedNo) || parsedNo < 1) {
				return res.status(400).json({
					status: "fail",
					error: "chapterNo must be a positive integer (1 or greater).",
				});
			}

			// Check for collision on this book
			const existingChapter = await Chapter.exists({
				book: bookId,
				chapterNo: parsedNo,
			});
			if (existingChapter) {
				return res.status(409).json({
					status: "fail",
					error: `Chapter ${parsedNo} already exists for this book.`,
				});
			}

			newChapterNumber = parsedNo;
		} else {
			const lastChapter = await Chapter.findOne({ book: bookId })
				.sort({ chapterNo: -1 })
				.select("chapterNo")
				.lean();
			newChapterNumber = lastChapter ? lastChapter.chapterNo + 1 : 1;
		}

		// Logic for locking
		let finalIsLocked;
		let lockedAt = null;

		let finalCoinCost = 0;

		if (newChapterNumber <= book.freeChapters) {
			// Chapters within freeChapters are always free
			finalIsLocked = false;
		} else {
			// Beyond freeChapters: lock by default, unless explicitly set to false
			finalIsLocked = isLocked !== undefined ? isLocked : true;
			lockedAt = finalIsLocked ? new Date() : null;
			finalCoinCost = finalIsLocked ? (coinCost || 10) : 0;
		}

		// Create the new chapter
		const newChapter = await Chapter.create({
			title,
			content,
			book: bookId,
			chapterNo: newChapterNumber, // Assign the new chapter number
			isLocked: finalIsLocked,
			coinCost: finalCoinCost,
			lockedAt,
			scheduledReleaseDate: scheduledReleaseDate || null, // Save the scheduled date (or null if not provided)
			uploadedBy: req.user._id
		});

		// Add the chapter to the book's chapters array
		book.chapters.push(newChapter._id);
		await book.save();

		// Notify eligible readers (>= 80% read) in the background
		notifyReadersOfNewChapters({
			bookId: book._id,
			newChapters: [newChapter],
		});

		res.status(201).json({
			status: "success",
			data: newChapter
		});
	} catch (error) {
		// Handle race-condition duplicate key error if unique index is present
		if (error.code === 11000) {
			return res.status(409).json({
				status: "fail",
				error: "That chapter number already exists for this book.",
			});
		}
		res.status(400).json({ status: "fail", error: error.message });
	}
};

// @description: Update a chapter
// @route PUT /api/v1/admin/chapters/:chapterId
// @access private (Admin)
const updateChapter = async (req, res) => {
	const { chapterId } = req.params;
	const { title, content, isLocked, coinCost, scheduledReleaseDate, chapterNo } = req.body;

	try {
		const chapter = await Chapter.findById(chapterId);
		if (!chapter) {
			return res.status(404).json({
				status: "fail",
				error: "Chapter not found",
			});
		}

		// Safely validate and update chapterNo if provided and changed
		if (chapterNo !== undefined && chapterNo !== null && chapterNo !== "") {
			const parsedNo = Number(chapterNo);
			if (!Number.isInteger(parsedNo) || parsedNo < 1) {
				return res.status(400).json({
					status: "fail",
					error: "chapterNo must be a positive integer (1 or greater).",
				});
			}

			if (parsedNo !== chapter.chapterNo) {
				const duplicate = await Chapter.exists({
					book: chapter.book,
					chapterNo: parsedNo,
					_id: { $ne: chapter._id },
				});
				if (duplicate) {
					return res.status(409).json({
						status: "fail",
						error: `Chapter ${parsedNo} already exists for this book.`,
					});
				}
				chapter.chapterNo = parsedNo;
			}
		}

		// Update the chapter fields
		chapter.title = title || chapter.title;
		chapter.content = content || chapter.content;

		// Check if the lock status is changing
		const previousIsLocked = chapter.isLocked;
		const newIsLocked = isLocked !== undefined ? isLocked : chapter.isLocked;

		// --- NEW: RSS FEED TRIGGER LOGIC ---
		// If the chapter is becoming FREE, or is free but missing a release date, set releasedAt to NOW.
		if (newIsLocked === false && (previousIsLocked === true || !chapter.releasedAt)) {
			chapter.releasedAt = new Date();
		}


		chapter.isLocked = newIsLocked;
		chapter.coinCost = newIsLocked ? (coinCost !== undefined ? coinCost : chapter.coinCost) : 0;

		// Allow updating or clearing the scheduled release date
		if (scheduledReleaseDate !== undefined) {
			chapter.scheduledReleaseDate = scheduledReleaseDate;
		}

		const updatedChapter = await chapter.save();

		res.status(200).json({
			status: "success",
			data: updatedChapter,
		});
	} catch (error) {
		if (error.code === 11000) {
			return res.status(409).json({
				status: "fail",
				error: "That chapter number already exists for this book.",
			});
		}
		res.status(400).json({
			status: "fail",
			error: error.message,
		});
	}
};

// @description: Delete a chapter
// @route DELETE /api/v1/admin/books/:bookId/chapters/:chapterId
// @access private (Admin)
const deleteChapter = async (req, res) => {
	const { chapterId, bookId } = req.params;

	try {
		const chapter = await Chapter.findById(chapterId);
		if (!chapter) {
			return res.status(404).json({
				status: "fail",
				error: "Chapter not found",
			});
		}

		// 1. Remove chapter from book's chapters array and clean up user read progress
		await Promise.all([
			Book.findByIdAndUpdate(bookId, {
				$pull: { chapters: chapterId },
			}),
			UserNovelProgress.updateMany(
				{ book: bookId },
				{ $pull: { readChapters: chapterId, qualifiedPremiumChapters: chapterId } }
			),
		]);

		// 2. Delete the chapter
		await Chapter.deleteOne({ _id: chapterId });

		// 3. Lower lastNotifiedChapterNo if the deleted chapter was the latest notified one
		const highestRemaining = await Chapter.findOne({ book: bookId })
			.sort({ chapterNo: -1 })
			.select("chapterNo")
			.lean();
		const newMaxChapterNo = highestRemaining ? highestRemaining.chapterNo : 0;

		await UserNovelProgress.updateMany(
			{ book: bookId, lastNotifiedChapterNo: { $gt: newMaxChapterNo } },
			{ $set: { lastNotifiedChapterNo: newMaxChapterNo } }
		);

		res.status(200).json({
			status: "success",
			message: "Chapter deleted successfully",
		});
	} catch (error) {
		res.status(500).json({
			status: "fail",
			error: error.message,
		});
	}
};

// @description: Swap chapter numbers between two chapters of the same book
// @route PATCH /api/v1/admin/books/:bookId/chapters/swap
// @access private (Admin)
const swapChapterNumbers = async (req, res) => {
	const { bookId } = req.params;
	const { chapterIdA, chapterIdB } = req.body;

	try {
		if (!chapterIdA || !chapterIdB) {
			return res.status(400).json({
				status: "fail",
				error: "Both chapterIdA and chapterIdB are required.",
			});
		}

		if (chapterIdA === chapterIdB) {
			return res.status(400).json({
				status: "fail",
				error: "Cannot swap a chapter with itself.",
			});
		}

		const [chapterA, chapterB] = await Promise.all([
			Chapter.findOne({ _id: chapterIdA, book: bookId }),
			Chapter.findOne({ _id: chapterIdB, book: bookId }),
		]);

		if (!chapterA || !chapterB) {
			return res.status(404).json({
				status: "fail",
				error: "One or both chapters were not found in this book.",
			});
		}

		const numA = chapterA.chapterNo;
		const numB = chapterB.chapterNo;
		const tempNo = -Math.abs(numA) - 100000;

		// 3-step atomic swap via temporary negative number to avoid E11000 unique collisions
		await Chapter.updateOne({ _id: chapterA._id }, { $set: { chapterNo: tempNo } });
		await Chapter.updateOne({ _id: chapterB._id }, { $set: { chapterNo: numA } });
		await Chapter.updateOne({ _id: chapterA._id }, { $set: { chapterNo: numB } });

		res.status(200).json({
			status: "success",
			message: `Swapped Chapter ${numA} and Chapter ${numB}.`,
			data: [
				{ _id: chapterA._id, title: chapterA.title, chapterNo: numB },
				{ _id: chapterB._id, title: chapterB.title, chapterNo: numA },
			],
		});
	} catch (error) {
		res.status(500).json({
			status: "fail",
			error: error.message,
		});
	}
};

// @description: Get dashboard statistics
// @route GET /api/v1/admin/dashboard
// @access private (Admin)
const getDashboardStats = async (req, res) => {
	try {
		// Fetch counts concurrently for performance
		const [totalBooks, ongoingBooks, completedBooks, totalCustomers, autoUnlockingBooks] = await Promise.all([
			Book.countDocuments(),
			Book.countDocuments({ status: 'ongoing' }),
			Book.countDocuments({ status: 'completed' }),
			User.countDocuments({ role: 'user' }),
			Book.countDocuments({ isAutoUnlockEnabled: true })
		]);

		res.status(200).json({
			status: "success",
			data: {
				totalBooks,
				ongoingBooks,
				completedBooks,
				totalCustomers,
				autoUnlockingBooks
			}
		});
	} catch (error) {
		res.status(500).json({
			status: "fail",
			error: error.message
		});
	}
};

module.exports = { addBook, addChapter, updateBook, deleteBook, getChapter, updateChapter, deleteChapter, getDashboardStats, swapChapterNumbers };
