const express = require('express');
const multer = require('multer');
const { registerUser, verifyEmail, loginUser, forgotPassword,
	resetPassword, getProfile, updateProfile, getUserBookmarks, getReadingHistory, getContinueReading, getAllCustomers, sendManualEmail, resendVerificationEmail, getSubscribedBooks, getCustomerAnalytics } = require('../../controllers/userController');
const { protect, admin } = require('../../middlewares/authMiddleware');
const { generateToken } = require('../../utils/helpFunction');
const passport = require('passport');
const router = express.Router();
const storage = multer.memoryStorage()
const upload = multer({
	storage,
	limits: { fileSize: 3 * 1024 * 1024 }, // 3MB file size limit
});
require('../../config/passport');  // make sure passport is initialized

// Sent through Google's OAuth "state" so the callback knows the sign-in started in the admin app.
// Must match ADMIN_OAUTH_STATE in config/passport.js
const ADMIN_OAUTH_STATE = "app:admin";

// Google OAuth route
// User app:  /auth/google?ref=REFERRALCODE (ref optional)
// Admin app: /auth/google?app=admin
router.get(
	"/auth/google", (req, res, next) => {
		const isAdminApp = req.query.app === "admin";
		const ref = typeof req.query.ref === "string" ? req.query.ref : undefined;
		const state = isAdminApp ? ADMIN_OAUTH_STATE : ref;
		passport.authenticate("google", {
			scope: ["profile", "email"],
			...(state && { state }),
		})(req, res, next);
	});


// Google callback
router.get(
	"/auth/google/callback",
	(req, res, next) => {
		const isAdminApp = req.query.state === ADMIN_OAUTH_STATE;
		const frontendUrl = isAdminApp ? process.env.FRONTEND_URL : process.env.FRONTEND_USER_URL;
		if (!frontendUrl) {
			return res.status(500).send("Frontend URL is not configured on the server.");
		}

		passport.authenticate("google", { session: false }, (err, user, info) => {
			if (err || !user) {
				const code = info && info.code === "not_admin" ? "not_admin" : "google_auth_failed";
				return res.redirect(`${frontendUrl}/login?error=${code}`);
			}
			const token = generateToken(user._id);
			// Redirect to frontend with JWT
			res.redirect(`${frontendUrl}/login?token=${token}`);
		})(req, res, next);
	}
);

// Public routes
router.post('/register', registerUser); // Register user
router.post('/login', loginUser);       // Login user
router.post("/forgot-password", forgotPassword);
router.post("/reset-password/:token", resetPassword);
router.get('/verify-email/:token', verifyEmail); // Verify user email
router.post('/resend-verification', protect, resendVerificationEmail);

// Protected routes (requires login)
router.get('/profile', protect, getProfile);       // Get user profile
router.put('/profile', protect, upload.single('avatar'), updateProfile);    // Update user profile
router.get('/bookmarks', protect, getUserBookmarks);    // Get the list of bookmarked books by the logged-in user
router.get('/history', protect, getReadingHistory);    // Get a user's reading history
router.get('/continue-reading', protect, getContinueReading);    // Get a user list of book and chapters they read last
router.get('/customers', protect, admin, getAllCustomers);    // Get all customers (users with role 'user')  (admin only)
router.post('/send-email', protect, admin, sendManualEmail); // Send manual email to a user (admin only)
router.get('/customers/:userId/analytics', protect, admin, getCustomerAnalytics); // Get analytics for a specific customer (admin only)
router.get('/subscribed-books', protect, getSubscribedBooks); // Get all books the logged-in user has subscribed to

module.exports = router;
