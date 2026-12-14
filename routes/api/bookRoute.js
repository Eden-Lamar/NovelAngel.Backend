const express = require('express');
const { searchBooks, getBookBySlug, getChapterBySlugAndNumber, unlockChapter, getNewBooks, getLatestUpdatedBooks, getTrendingBooks, getBookRecommendations, getBookComments, getBookWithComments, getAllBooks, toggleAutoUnlock, unsubscribeBookUpdates, getBookNotificationStatus, toggleBookNotifications } = require('../../controllers/bookController');
const { postChapterToPinterest } = require('../../controllers/pinterestController');
const { protect, optionalAuthMiddleware, admin } = require("../../middlewares/authMiddleware")

const router = express.Router();

router.get('/books/search', optionalAuthMiddleware, searchBooks); // Search and filter books based on query parameters
router.get('/books/new', optionalAuthMiddleware, getNewBooks); // Get the 10 newest books added to the platform
router.get('/books/trending', optionalAuthMiddleware, getTrendingBooks); // Get the top 10 trending books
router.get('/books/latest-updates', optionalAuthMiddleware, getLatestUpdatedBooks); // Get latest updated books
router.get('/books/recommendations', optionalAuthMiddleware, getBookRecommendations); //Get random book recommendations

// Per-book chapter notification routes
router.get('/books/:bookId/unsubscribe-updates', unsubscribeBookUpdates);
router.get('/books/:bookId/notifications', protect, getBookNotificationStatus);
router.patch('/books/:bookId/notifications', protect, toggleBookNotifications);

router.get('/books/:identifier', optionalAuthMiddleware, getBookBySlug); // Get details of a specific book by ID
router.get('/books/:bookId/comments', optionalAuthMiddleware, getBookComments); // Get comments for a specific book by ID
router.get('/books/:id/comments/together', optionalAuthMiddleware, getBookWithComments); // Get comments for a specific book by ID
router.get('/books/:identifier/chapters/:chapterNo', optionalAuthMiddleware, getChapterBySlugAndNumber); // Get details of a specific chapter by ID within a specific book
router.post('/books/:bookId/chapters/:chapterId/unlock', admin, protect, unlockChapter); // Unlock a locked chapter using coins

router.get('/books/', optionalAuthMiddleware, getAllBooks); // Get all books with pagination 

router.patch('/books/:id/toggle-auto-unlock', admin, protect, toggleAutoUnlock);

router.post('/books/:bookId/chapters/:chapterId/pinterest', admin, protect, postChapterToPinterest); // Post a chapter recap to Pinterest

module.exports = router;