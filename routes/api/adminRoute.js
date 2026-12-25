const express = require('express');
const multer = require('multer');
const { addBook, updateBook, deleteBook, getChapter, addChapter, updateChapter, deleteChapter, getDashboardStats, swapChapterNumbers } = require('../../controllers/adminController');
const { getDashboardAnalytics, getDashboardTopBooks, getDashboardActivity } = require('../../controllers/dashboardController');

const { protect, admin } = require('../../middlewares/authMiddleware');

const router = express.Router();
const storage = multer.memoryStorage()
const upload = multer({
	storage,
	limits: { fileSize: 3 * 1024 * 1024 }, // 3MB file size limit
});


// Book Routes
router.post('/books', protect, admin, upload.single('bookImage'), addBook);             // Create new book
router.put('/books/:bookId', protect, admin, upload.single('bookImage'), updateBook);   // Update a book
router.delete('/books/:bookId', protect, admin, deleteBook); // Delete a book

// Admin can upload chapters
router.get("/chapters/:chapterId", protect, admin, getChapter); // Get a single chapter
router.post("/books/:bookId/chapters", protect, admin, addChapter); // Add a new chapter
router.put('/chapters/:chapterId', protect, admin, updateChapter);  // Update a chapter
router.delete('/books/:bookId/chapters/:chapterId', protect, admin, deleteChapter); // Delete a chapter
router.patch('/books/:bookId/chapters/swap', protect, admin, swapChapterNumbers); // Swap chapter numbers

// Dashboard statistics
router.get('/dashboard', protect, admin, getDashboardStats); // Get dashboard stats
router.get('/dashboard/analytics', protect, admin, getDashboardAnalytics);
router.get('/dashboard/top-books', protect, admin, getDashboardTopBooks);
router.get('/dashboard/activity', protect, admin, getDashboardActivity);

module.exports = router;
