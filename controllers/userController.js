const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const Bookmark = require('../models/Bookmark');
const Book = require('../models/Book');
const { registerValidation, loginValidation } = require("../utils/validate");
const { generateToken } = require("../utils/helpFunction")
const { uploadImage, deleteImage } = require("../utils/s3")
const { sendEmail } = require('../utils/emailService');
const { creditBonusCoins, getActiveBonusWalletSummary } = require('../services/wallet.service');
const {
	generateUniqueReferralCode,
	attributeReferralOnSignup,
	processReferralEmailVerified,
} = require('../services/referral.service');
const UserNovelProgress = require("../models/UserNovelProgress");
const Transaction = require('../models/Transaction');
const WalletLedger = require('../models/WalletLedger');
const Referral = require('../models/Referral');

const escapeHtml = (str = '') =>
	String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');


const PAGE_SIZE_DEFAULT = 20;
const PAGE_SIZE_MAX = 50;

// Reads ?page and ?limit safely (no NaN, no negatives, no huge limits)
const getPageParams = (query) => {
	const page = Math.max(parseInt(query.page, 10) || 1, 1);
	const limit = Math.min(
		Math.max(parseInt(query.limit, 10) || PAGE_SIZE_DEFAULT, 1),
		PAGE_SIZE_MAX
	);
	return { page, limit, skip: (page - 1) * limit };
};

// @description: Register Users 
// @route POST /api/v1/user/register
// @access public

const registerUser = async (req, res) => {
	// VALIDATING THE DATA BEFORE WE CREATE A USER
	const { error } = registerValidation(req.body);
	if (error) {
		return res.status(400).json({
			status: "fail",
			error: error.details[0].message,
		});
	}

	const { username, email, password, role, adminCode } = req.body;

	// Everyone becomes a "user" unless they supply the correct admin code
	let finalRole = "user";
	if (role === "admin") {
		if (!process.env.ADMIN_SIGNUP_CODE || adminCode !== process.env.ADMIN_SIGNUP_CODE) {
			return res.status(403).json({ status: "fail", error: "Invalid admin access code." });
		}
		finalRole = "admin";
	}

	try {
		// Check if user already exists
		const userExists = await User.findOne({ email });
		if (userExists) {
			return res.status(400).json({
				status: "fail",
				message: 'User already exists'
			});
		}

		// Hash password
		const hashedPassword = await bcrypt.hash(password, 10);
		const formattedUsername = username.replaceAll(" ", "_");

		const referralCodeInput = req.body.referralCode;
		const ownReferralCode = await generateUniqueReferralCode();
		const rawVerifyToken = crypto.randomBytes(32).toString('hex');
		const hashedVerifyToken = crypto.createHash('sha256').update(rawVerifyToken).digest('hex');

		// Create user
		const user = await User.create({
			username: formattedUsername,
			email,
			password: hashedPassword,
			role: finalRole,
			referralCode: ownReferralCode,
			isEmailVerified: false,
			emailVerificationToken: hashedVerifyToken,
			emailVerificationExpires: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
		});

		// Process referral attribution if a referral code was provided
		const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
		await attributeReferralOnSignup({
			newUser: user,
			referralCode: referralCodeInput,
			signupIp: clientIp,
		});

		// Credit 30 welcome bonus coins via ledger (tracks monthly expiry + reward history)
		const welcomeCredit = await creditBonusCoins({
			userId: user._id,
			amount: 30,
			source: 'WELCOME_GIFT',
			idempotencyKey: `welcome:${user._id}`,
			description: 'Welcome gift: 30 bonus coins',
		});

		const { password: _, emailVerificationToken: __, emailVerificationExpires: ___, ...rest } = user._doc; // Exclude password from the response
		rest.bonusCoinBalance = welcomeCredit.bonusBalance ?? 30;

		const verifyUrl = `${process.env.FRONTEND_USER_URL}/verify-email?token=${rawVerifyToken}`;

		// 🔥 Send Automatic Welcome Email (Fire and forget, don't await so it doesn't block the response)
		const emailResult = await sendEmail({
			to: user.email,
			subject: "Welcome to Novel Angel - Verify your email 🎉",
			preheader: "Your 30 welcome bonus coins are waiting. Verify your email to begin.",
			topLabel: "Welcome",
			eyebrow: "ACCOUNT CREATED",
			title: `Welcome to<br><span style="color:#E4883E;">Novel Angel</span>`,
			body: `<p style="margin:0 0 14px;">Hi <strong style="color:#F5F2EA;">${escapeHtml(user.username)}</strong>,</p>
							<p style="margin:0 0 14px;">We’re thrilled to have you join our community of readers. As a welcome gift, <strong style="color:#E4883E;">30 Bonus Coins</strong> have been added to your account so you can start unlocking chapters right away.</p>
							<p style="margin:0;">Please confirm your email address below to activate your account.</p>
							<p>Link Expires in 24 hours</p>
							`,
			ctaText: "VERIFY EMAIL ADDRESS",
			ctaUrl: verifyUrl,
			showFeatures: true,
			footnote: "If you didn’t create a Novel Angel account, you can safely ignore this email.",
		});

		if (!emailResult.success) {
			return res.status(201).json({
				status: 'success',
				message: 'Account created, but the verification email could not be sent. Please resend it.',
				data: rest,
				emailSent: false,
			});
		}

		res.status(201).json({
			status: "success",
			message: 'Account created and verification email sent.',
			data: rest,
			emailSent: true,
		});
	} catch (error) {
		res.status(400).json({
			status: "fail",
			error: error.message,
		});
	}
};


// Short-lived cache (60s) so duplicate React StrictMode / browser requests still get 200 OK
const recentlyVerifiedTokens = new Map();

// @description: Verify user email address & release referral registration rewards
// @route GET /api/v1/user/verify-email/:token
// @access public
const verifyEmail = async (req, res) => {
	try {
		const hashedToken = crypto
			.createHash('sha256')
			.update(req.params.token)
			.digest('hex');

		// 1. If this exact token was verified within the last 60 seconds, return success
		if (recentlyVerifiedTokens.has(hashedToken)) {
			return res.status(200).json({
				status: 'success',
				message: 'Email verified successfully!',
			});
		}

		// 2. Atomically claim and clear the token so concurrent requests don't collide
		const user = await User.findOneAndUpdate(
			{
				emailVerificationToken: hashedToken,
				emailVerificationExpires: { $gt: new Date() },
			},
			{
				$set: {
					isEmailVerified: true,
					emailVerificationToken: null,
					emailVerificationExpires: null,
				},
			},
			{ new: true }
		);

		if (!user) {
			return res.status(400).json({
				status: 'fail',
				message: 'Verification link is invalid or has expired.',
			});
		}

		// Cache token for 60s against immediate duplicate requests
		recentlyVerifiedTokens.set(hashedToken, Date.now());
		setTimeout(() => recentlyVerifiedTokens.delete(hashedToken), 60 * 1000).unref();

		// Release 20 + 20 referral bonus coins if this user was referred
		await processReferralEmailVerified(user._id);

		res.status(200).json({
			status: 'success',
			message: 'Email verified successfully!',
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Resend email verification link to logged-in unverified user
// @route POST /api/v1/user/resend-verification
// @access private
const resendVerificationEmail = async (req, res) => {
	try {
		const user = await User.findById(req.user._id);
		if (!user) {
			return res.status(404).json({ status: 'fail', message: 'User not found' });
		}

		if (user.isEmailVerified) {
			return res.status(400).json({
				status: 'fail',
				message: 'Email is already verified.',
			});
		}

		const rawVerifyToken = crypto.randomBytes(32).toString('hex');
		const hashedVerifyToken = crypto
			.createHash('sha256')
			.update(rawVerifyToken)
			.digest('hex');

		user.emailVerificationToken = hashedVerifyToken;
		user.emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
		await user.save();

		const verifyUrl = `${process.env.FRONTEND_USER_URL}/verify-email?token=${rawVerifyToken}`;

		const emailResult = await sendEmail({
			to: user.email,
			subject: "Verify Your Novel Angel Email",
			preheader: "Confirm your email address to activate your Novel Angel account.",
			topLabel: "Verification",
			eyebrow: "ACTION REQUIRED",
			title: `Verify Your<br><span style="color:#E4883E;">Email Address</span>`,
			body: `<p style="margin:0 0 14px;">Hi <strong style="color:#F5F2EA;">${escapeHtml(user.username)}</strong>,</p>
							<p style="margin:0;">Click the button below to confirm your email address and finish setting up your Novel Angel account.</p>
							<p>Link expires in 24 hours.</p>`,
			ctaText: "VERIFY EMAIL ADDRESS",
			ctaUrl: verifyUrl,
			showFeatures: false,
			footnote: "If you didn’t request a new verification link, you can safely ignore this email.",
		});

		if (!emailResult.success) {
			return res.status(502).json({
				status: 'fail',
				message: 'Unable to send verification email right now. Please try again shortly.',
			});
		}

		res.status(200).json({
			status: 'success',
			message: 'Verification email sent. Please check your inbox.',
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

// @description: Login Users
// @route POST /api/v1/user/login
// @access public

const loginUser = async (req, res) => {
	// VALIDATING THE DATA BEFORE WE LOGIN A USER
	const { error } = loginValidation(req.body);
	if (error) {
		return res.status(400).json({
			status: "fail",
			error: error.details[0].message,
		});
	}

	const { email, password } = req.body;

	try {
		// Check if user exists
		const user = await User.findOne({ email });
		if (!user) {
			return res.status(400).json({
				status: "fail",
				error: "Account doesn't exist",
			});
		}

		// // ✅ Only allow 'user' role to log in from this route
		// if (user.role !== "user") {
		//   return res.status(403).json({
		//     status: "fail",
		//     error: "Access denied. Please use the admin portal to log in.",
		//   });
		// }

		// Accounts created with "Continue with Google" have no password
		if (!user.password) {
			return res.status(400).json({
				status: "fail",
				error:
					"This account was created with Google. Use “Continue with Google” to sign in, or use Forgot password to set a password.",
			});
		}

		// Check password
		const isMatch = await bcrypt.compare(password, user.password);

		if (!isMatch) {
			return res.status(400).json({
				status: "fail",
				error: "Authentication failed",
			});
		}

		// Generate JWT token
		const token = generateToken(user._id);
		res.header("Authorization", `Bearer ${token}`);

		res.status(200).json({
			status: "success",
			message: "User logged in, see Authorization header for token",
		});
	} catch (error) {
		res.status(500).json({
			status: "fail",
			error: error.message
		});
	}
};

// @description: Send password reset email
// @route POST /api/v1/user/forgot-password
// @access public
const forgotPassword = async (req, res) => {
	try {
		const { email, app } = req.body;
		const isAdminApp = app === "admin";

		if (!email || typeof email !== "string") {
			return res.status(400).json({
				status: "fail",
				message: "Please provide your email address.",
			});
		}

		const normalizedEmail = email.trim().toLowerCase();
		const user = await User.findOne({ email: normalizedEmail });

		// Always return 200 to prevent email enumeration attacks
		const genericResponse = {
			status: "success",
			message: "If an account exists with that email, a password reset link has been sent.",
		};

		if (!user) {
			return res.status(200).json(genericResponse);
		}

		if (isAdminApp && user.role !== "admin") {
			return res.status(200).json(genericResponse); // admin links only go to admins
		}

		// Generate raw token for email link and SHA-256 hash for DB storage
		const resetToken = crypto.randomBytes(32).toString("hex");
		const hashedToken = crypto
			.createHash("sha256")
			.update(resetToken)
			.digest("hex");

		user.passwordResetToken = hashedToken;
		user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
		await user.save({ validateBeforeSave: false });

		const frontendUrl = (isAdminApp && process.env.FRONTEND_URL) || process.env.FRONTEND_USER_URL || "https://novelangel.com";
		const resetUrl = `${frontendUrl}/reset-password?token=${resetToken}`;

		const emailResult = await sendEmail({
			to: user.email,
			subject: "Reset Your Novel Angel Password",
			preheader: "Use this link to reset your password. Valid for 1 hour.",
			topLabel: "Security",
			eyebrow: "PASSWORD RESET",
			title: `Reset Your<br><span style="color:#E4883E;">Password</span>`,
			body: `<p style="margin:0 0 14px;">Hi <strong style="color:#F5F2EA;">${escapeHtml(user.username)}</strong>,</p>
							<p style="margin:0 0 14px;">We received a request to reset the password for your Novel Angel account.</p>
							<p style="margin:0;">Click the button below to choose a new password. For your security, this link expires in <strong style="color:#E4883E;">1 hour</strong>.</p>`,
			details: [
				{ label: "Account", value: escapeHtml(user.email) },
				{ label: "Link Expires", value: "1 Hour" },
			],
			ctaText: "RESET PASSWORD",
			ctaUrl: resetUrl,
			showFeatures: false,
			footnote: "If you didn’t request a password reset, you can safely ignore this email—your password will remain unchanged.",
		});

		if (!emailResult.success) {
			// Roll back token if SMTP delivery failed
			user.passwordResetToken = null;
			user.passwordResetExpires = null;
			await user.save({ validateBeforeSave: false });

			return res.status(500).json({
				status: "fail",
				message: "Unable to send reset email right now. Please try again later.",
			});
		}

		res.status(200).json(genericResponse);
	} catch (error) {
		res.status(500).json({ status: "fail", message: error.message });
	}
};

// @description: Reset password using valid reset token
// @route POST /api/v1/user/reset-password/:token
// @access public
const resetPassword = async (req, res) => {
	try {
		const { token } = req.params;
		const { password, confirmPassword } = req.body;

		if (!token) {
			return res.status(400).json({
				status: "fail",
				message: "Reset token is missing.",
			});
		}

		if (!password || password.length < 6) {
			return res.status(400).json({
				status: "fail",
				message: "Password must be at least 6 characters long.",
			});
		}

		if (confirmPassword !== undefined && password !== confirmPassword) {
			return res.status(400).json({
				status: "fail",
				message: "Passwords do not match.",
			});
		}

		const hashedToken = crypto
			.createHash("sha256")
			.update(token)
			.digest("hex");

		const user = await User.findOne({
			passwordResetToken: hashedToken,
			passwordResetExpires: { $gt: new Date() },
		});

		if (!user) {
			return res.status(400).json({
				status: "fail",
				message: "Password reset link is invalid or has expired.",
			});
		}

		const salt = await bcrypt.genSalt(10);
		user.password = await bcrypt.hash(password, salt);
		user.passwordResetToken = null;
		user.passwordResetExpires = null;
		user.isEmailVerified = true; // Proves mailbox ownership
		await user.save();

		// Send security confirmation email (non-blocking)
		const frontendUrl = (user.role === "admin" && process.env.FRONTEND_URL) || process.env.FRONTEND_USER_URL || "https://novelangel.com";
		sendEmail({
			to: user.email,
			subject: "Your Novel Angel Password Was Changed",
			preheader: "Security notice: your Novel Angel password was just updated.",
			topLabel: "Security",
			eyebrow: "PASSWORD UPDATED",
			title: `Password<br><span style="color:#E4883E;">Changed</span>`,
			body: `<p style="margin:0 0 14px;">Hi <strong style="color:#F5F2EA;">${escapeHtml(user.username)}</strong>,</p>
						<p style="margin:0;">This is a confirmation that the password for your Novel Angel account was just updated. You can now sign in with your new password.</p>`,
			details: [
				{ label: "Account", value: escapeHtml(user.email) },
				{ label: "Status", value: "Updated" },
			],
			ctaText: "SIGN IN NOW",
			ctaUrl: `${frontendUrl}/login`,
			showFeatures: false,
			footnote: "If you did not make this change, please contact support immediately.",
		}).catch((err) => console.error("Password changed confirmation email error:", err));

		res.status(200).json({
			status: "success",
			message: "Password reset successful! You can now log in with your new password.",
		});
	} catch (error) {
		res.status(500).json({ status: "fail", message: error.message });
	}
};

// @description: Get a User Profile
// @route GET /api/v1/user/profile
// @access private

const getProfile = async (req, res) => {
	try {
		// Find the user by id
		const [user, bonusSummary] = await Promise.all([
			User.findById(req.user._id).select("-password -emailVerificationToken -emailVerificationExpires"),
			getActiveBonusWalletSummary(req.user._id),
		]); // Exclude the password, emailVerificationToken, and emailVerificationExpires from the returned data

		if (!user) {
			return res.status(404).json({
				status: "fail",
				error: "User not found"
			});
		}

		// Sync stale cached bonusCoinBalance if an expired batch hasn't been swept yet
		if (user.bonusCoinBalance !== bonusSummary.trueBonusBalance) {
			user.bonusCoinBalance = bonusSummary.trueBonusBalance;
			await User.updateOne(
				{ _id: user._id },
				{ $set: { bonusCoinBalance: bonusSummary.trueBonusBalance } }
			);
		}

		const publishedBookIds = new Set(
			(await Book.distinct('_id', { isPublished: { $ne: false } })).map((id) =>
				id.toString()
			)
		);

		const userObj = user.toObject();

		if (user.role !== 'admin' && Array.isArray(userObj.readingHistory)) {
			const publishedBookIds = new Set(
				(await Book.distinct('_id', { isPublished: { $ne: false } })).map((id) =>
					id.toString()
				)
			);

			userObj.readingHistory = userObj.readingHistory.filter(
				(entry) => entry.book && publishedBookIds.has(entry.book.toString())
			);
		}

		res.status(200).json({
			status: "success",
			data: {
				...userObj, // <-- Use userObj here instead of user.toObject()
				expiryNotice: {
					expiringAmount: bonusSummary.expiringAmount,
					expiresAt: bonusSummary.expiresAt,
				},
			},
		});

	} catch (error) {
		res.status(500).json({
			status: "fail",
			error: error.message,
		});
	}
};

// @description: Update Profile 
// @route PUT /api/v1/user/profile
// @access private

const updateProfile = async (req, res) => {
	try {
		const { username, email, removeAvatar } = req.body;

		// Find the user by id
		const user = await User.findById(req.user.id);

		if (!user) {
			return res.status(404).json({
				status: "fail",
				error: "User not found",
			});
		}

		user.username = username.replaceAll(" ", "_") || user.username;  // Update if provided, otherwise retain existing value
		user.email = email || user.email;  // Update if provided, otherwise retain existing value

		// Handle profile picture upload if a file is provided but delete old one first
		if (req.file) {
			try {
				if (user.avatar) {
					await deleteImage(user.avatar); // delete old avatar
				}
				const imageUrl = await uploadImage(req.file); // Upload the image to S3 and get the URL
				user.avatar = imageUrl; // Save the image URL to the user's profile
			} catch (error) {
				return res.status(500).json({
					status: 'fail',
					error: error.message,
				});
			}
		}

		// Handle avatar removal
		if (removeAvatar && user.avatar) {
			await deleteImage(user.avatar);
			user.avatar = null;
		}

		// Save the updated user profile
		const updatedUser = await user.save();

		res.status(200).json({
			status: "success",
			message: "Profile updated successfully",
			data: updatedUser
		});
	} catch (error) {
		res.status(500).json({
			status: "fail",
			error: error.message,
		});
	}

};

// @description: Get the list of bookmarked books by the logged-in user
// @route GET /api/v1/user/bookmarks
// @access Private
const getUserBookmarks = async (req, res) => {
	try {
		const userId = req.user.id;
		const { page, limit, skip } = getPageParams(req.query);

		// Only count and paginate bookmarks for publicly visible books
		const publishedBookIds = await Book.distinct('_id', {
			isPublished: { $ne: false },
		});

		const bookmarkFilter = {
			user: userId,
			book: { $in: publishedBookIds },
		};

		const [bookmarks, total] = await Promise.all([
			Bookmark.find(bookmarkFilter)
				.sort({ _id: -1 }) // newest bookmarks first, keeps pages stable
				.populate({
					path: 'book',
					select: 'title slug bookImage',
				})
				.skip(skip)
				.limit(limit)
				.lean(),
			Bookmark.countDocuments(bookmarkFilter),
		]);

		const visibleBooks = bookmarks
			.map((bookmark) => bookmark.book)
			.filter(Boolean);

		res.status(200).json({
			status: 'success',
			results: visibleBooks.length,
			data: visibleBooks,
			pagination: {
				total,
				currentPage: page,
				totalPages: Math.ceil(total / limit),
			},
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message,
		});
	}
};

// @description: Get a user's reading history
// @route GET /api/v1/user/history
// @access private
const getReadingHistory = async (req, res) => {
	try {
		const userId = req.user.id;

		// Find the user and populate the readingHistory field with book and chapter details
		const user = await User.findById(userId)
			.populate({
				path: 'readingHistory.book',
				match: { isPublished: { $ne: false } }, // <-- Hides admin-only books
				select: 'title slug bookImage author status category chapters',
			})
			.populate({
				path: 'readingHistory.lastChapterRead',
				select: 'title chapterNo',
			});

		if (!user) {
			return res.status(404).json({
				status: 'fail',
				message: 'User not found'
			});
		}

		// Remove entries where book populated as null (either deleted or isPublished: false)
		const visibleReadingHistory = (user.readingHistory || []).filter(
			(entry) => entry.book !== null
		);

		res.status(200).json({
			status: 'success',
			results: visibleReadingHistory.length,
			data: visibleReadingHistory
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			message: error.message
		});
	}
};

// @description: Get the user's continue reading list
// @route GET /api/v1/user/continue-reading
// @access private
const getContinueReading = async (req, res) => {
	try {
		const userId = req.user._id;
		const { page, limit, skip } = getPageParams(req.query);

		const user = await User.findById(userId)
			.populate({
				path: "readingHistory.book",
				match: { isPublished: { $ne: false } }, // Hides admin-only books
				select: "title bookImage slug chapters",
			})
			.populate({
				path: "readingHistory.lastChapterRead",
				select: "title chapterNo",
			})
			.lean();

		if (!user || !user.readingHistory?.length) {
			return res.status(200).json({
				status: "success",
				results: 0,
				data: [],
				pagination: { total: 0, currentPage: page, totalPages: 0 },
			});
		}

		// Remove entries where the book populated as null (deleted or unpublished)
		const visibleReadingHistory = user.readingHistory.filter(
			(entry) => entry.book !== null
		);

		// Deduplicate: keep the first (latest) entry per book
		const seenBooks = new Set();
		const uniqueHistory = visibleReadingHistory.filter((entry) => {
			const bookId = entry.book?._id?.toString();
			if (!bookId || seenBooks.has(bookId)) return false;
			seenBooks.add(bookId);
			return true;
		});

		const total = uniqueHistory.length;

		const continueReading = uniqueHistory
			.slice(skip, skip + limit)
			.map((entry) => ({
				bookId: entry.book?._id,
				slug: entry.book?.slug,
				bookTitle: entry.book?.title,
				bookImage: entry.book?.bookImage,
				lastChapter: {
					id: entry.lastChapterRead?._id,
					title: entry.lastChapterRead?.title,
					number: entry.lastChapterRead?.chapterNo,
				},
				totalChapters: entry.book?.chapters?.length || 0,
			}));

		res.status(200).json({
			status: "success",
			results: continueReading.length,
			data: continueReading,
			pagination: {
				total,
				currentPage: page,
				totalPages: Math.ceil(total / limit),
			},
		});
	} catch (error) {
		console.error("Error in getContinueReading:", error);
		res.status(500).json({
			status: "fail",
			message: error.message,
		});
	}
};

// @description: Get all customers (users with role 'user')
// @route GET /api/v1/user/customers
// @access private (Admin only)
const getAllCustomers = async (req, res) => {
	try {
		const { page = 1, limit = 15 } = req.query;
		const pageNumber = parseInt(page, 10);
		const limitNumber = parseInt(limit, 10);
		const skip = (pageNumber - 1) * limitNumber;

		// We only want normal users, not admins
		const query = { role: 'user' };

		const customersPromise = User.find(query)
			.select('username email avatar createdAt coinBalance bonusCoinBalance isEmailVerified unlockedChapters role')
			.sort({ createdAt: -1 })
			.skip(skip)
			.limit(limitNumber);

		const countPromise = User.countDocuments(query);

		// Execute both queries in parallel for efficiency
		const [customers, total] = await Promise.all([customersPromise, countPromise]);
		const totalPages = Math.ceil(total / limitNumber);

		res.status(200).json({
			status: 'success',
			results: customers.length,
			data: customers,
			pagination: {
				total,
				currentPage: pageNumber,
				totalPages
			}
		});
	} catch (error) {
		res.status(500).json({
			status: 'fail',
			error: error.message
		});
	}
};



// @description: Send Manual Email to Users
// @route POST /api/v1/user/send-email
// @access private (Admin only)
const sendManualEmail = async (req, res) => {
	try {
		const {
			targetEmail,
			subject,
			preheader,
			topLabel,
			eyebrow,
			title,
			body,
			details,
			ctaText,
			ctaUrl,
			showFeatures,
			footnote,
		} = req.body;

		if (!subject || !title || !body) {
			return res.status(400).json({
				status: "fail",
				message: "Subject, title, and body are required.",
			});
		}

		let recipients = [];

		// If targetEmail is "all", fetch all normal users. Otherwise, send to the specific email.
		if (targetEmail === 'all') {
			const users = await User.find({ role: 'user' }).select('email').lean();
			recipients = users.map((u) => u.email).filter(Boolean);
		} else if (targetEmail) {
			recipients = [targetEmail.trim()];
		}

		if (recipients.length === 0) {
			return res.status(404).json({ status: "fail", message: "No users found to email." });
		}



		// Wrap plain-text newlines into <p> tags if admin didn't pass raw HTML tags
		const hasHtmlTags = /<[a-z][\s\S]*>/i.test(body);
		const formattedBody = hasHtmlTags
			? body
			: body
				.split(/\n{2,}/)
				.map((para) => `<p style="margin:0 0 14px;">${para.replace(/\n/g, "<br>")}</p>`)
				.join("");

		const BATCH_SIZE = 15;
		let sentCount = 0;

		for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
			const chunk = recipients.slice(i, i + BATCH_SIZE);

			const results = await Promise.all(
				chunk.map((email) =>
					sendEmail({
						to: email,
						subject,
						preheader: preheader || subject,
						topLabel: topLabel || "Announcement",
						eyebrow: eyebrow || "NOVEL ANGEL UPDATE",
						title,
						body: formattedBody,
						details: Array.isArray(details) ? details : [],
						ctaText,
						ctaUrl,
						showFeatures: Boolean(showFeatures),
						footnote:
							footnote !== undefined
								? footnote
								: "You’re receiving this message as a registered reader on Novel Angel.",
					})
				)
			);

			sentCount += results.filter((r) => r?.success).length;

			if (i + BATCH_SIZE < recipients.length) {
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
		}

		res.status(200).json({
			status: "success",
			message: `Email successfully sent to ${sentCount} of ${recipients.length} user(s).`,
		});
	} catch (error) {
		res.status(500).json({ status: "fail", error: error.message });
	}
};

// @description: Get all books the logged-in reader has subscribed to (active or muted)
// @route GET /api/v1/user/subscribed-books
// @access private
const getSubscribedBooks = async (req, res) => {
	try {
		if (req.user.role !== "user") {
			return res.status(200).json({
				status: "success",
				data: [],
			});
		}

		// Fetch records where the user either opted in / hit 80% OR explicitly muted alerts
		const progressList = await UserNovelProgress.find({
			user: req.user._id,
			$or: [{ isSubscribedToUpdates: true }, { muteUpdateEmails: true }],
		})
			.populate({
				path: "book",
				match: { isPublished: { $ne: false } }, // Exclude admin-only books
				select: "title slug bookImage author status chapters",
			})
			.sort({ updatedAt: -1 })
			.lean();

		// Filter out entries where the book is null (deleted or unpublished)
		const visibleSubscriptions = progressList.filter((p) => p.book !== null);

		// Filter out deleted books and format clean payload
		const formattedBooks = visibleSubscriptions
			.filter((item) => item.book)
			.map((item) => {
				const totalChapters = item.book.chapters?.length || 0;
				const readCount = item.readChapters?.length || 0;
				const isReceivingAlerts =
					Boolean(item.isSubscribedToUpdates) && !Boolean(item.muteUpdateEmails);

				return {
					bookId: item.book._id,
					title: item.book.title,
					slug: item.book.slug,
					bookImage: item.book.bookImage,
					author: item.book.author,
					status: item.book.status,
					totalChapters,
					readCount,
					isSubscribed: Boolean(item.isSubscribedToUpdates),
					isMuted: Boolean(item.muteUpdateEmails),
					isReceivingAlerts,
				};
			});

		res.status(200).json({
			status: "success",
			data: formattedBooks,
		});
	} catch (error) {
		res.status(500).json({
			status: "fail",
			message: error.message,
		});
	}
};

// @description: Get detailed reading & monetization analytics for a single customer
// @route GET /api/v1/user/customers/:userId/analytics
// @access private (Admin only)
const getCustomerAnalytics = async (req, res) => {
	try {
		const { userId } = req.params;
		if (!mongoose.Types.ObjectId.isValid(userId)) {
			return res.status(400).json({ status: 'fail', message: 'Invalid user ID' });
		}

		const userObjectId = new mongoose.Types.ObjectId(userId);

		const [
			user,
			novelProgress,
			txSummary,
			recentTransactions,
			referralsMade,
			walletSummary,
		] = await Promise.all([
			User.findById(userId)
				.select(
					'username email avatar isEmailVerified coinBalance bonusCoinBalance unlockedChapters checkIn referralCode createdAt updatedAt readingHistory'
				)
				.populate('readingHistory.book', 'title slug bookImage'),
			UserNovelProgress.find({ user: userObjectId })
				.populate('book', 'title slug bookImage status')
				.sort({ lastReadAt: -1 })
				.limit(20),
			Transaction.aggregate([
				{ $match: { user: userObjectId, status: 'successful' } },
				{
					$group: {
						_id: null,
						totalSpentUSD: { $sum: '$amount' },
						totalCoinsBought: { $sum: '$coins' },
						purchaseCount: { $sum: 1 },
						lastPurchaseAt: { $max: '$createdAt' },
					},
				},
			]),
			Transaction.find({ user: userObjectId })
				.sort({ createdAt: -1 })
				.limit(5)
				.select('amount coins status paymentProvider createdAt'),
			Referral.countDocuments({ referrer: userObjectId }),
			WalletLedger.aggregate([
				{ $match: { user: userObjectId } },
				{
					$group: {
						_id: { walletType: '$walletType', entryType: '$entryType' },
						total: { $sum: '$amount' },
					},
				},
			]),
		]);

		if (!user) {
			return res.status(404).json({ status: 'fail', message: 'Customer not found' });
		}

		const tx = txSummary[0] || {
			totalSpentUSD: 0,
			totalCoinsBought: 0,
			purchaseCount: 0,
			lastPurchaseAt: null,
		};

		// Format wallet totals
		let bonusEarned = 0;
		let bonusSpent = 0;
		let purchasedSpent = 0;
		for (const row of walletSummary) {
			if (row._id.walletType === 'bonus' && row._id.entryType === 'CREDIT') bonusEarned = row.total;
			if (row._id.walletType === 'bonus' && row._id.entryType === 'SPEND') bonusSpent = Math.abs(row.total);
			if (row._id.walletType === 'purchased' && row._id.entryType === 'SPEND') purchasedSpent = Math.abs(row.total);
		}

		const booksReading = novelProgress
			.filter((p) => p.book)
			.map((p) => ({
				bookId: p.book._id,
				title: p.book.title,
				slug: p.book.slug,
				bookImage: p.book.bookImage,
				status: p.book.status,
				qualifiedPremiumChaptersCount: p.qualifiedPremiumChapters?.length || 0,
				completionRewardClaimed: Boolean(p.completionRewardClaimed),
				lastReadAt: p.lastReadAt,
			}));

		res.status(200).json({
			status: 'success',
			data: {
				user: {
					_id: user._id,
					username: user.username,
					email: user.email,
					avatar: user.avatar,
					isEmailVerified: user.isEmailVerified,
					coinBalance: user.coinBalance || 0,
					bonusCoinBalance: user.bonusCoinBalance || 0,
					unlockedChaptersCount: user.unlockedChapters?.length || 0,
					referralCode: user.referralCode || null,
					currentStreak: user.checkIn?.currentStreak || 0,
					highestStreak: user.checkIn?.highestStreak || 0,
					lastCheckInDate: user.checkIn?.lastCheckInDate || null,
					createdAt: user.createdAt,
				},
				monetization: {
					...tx,
					bonusEarned,
					bonusSpent,
					purchasedSpent,
				},
				referralsMade,
				booksReading,
				recentTransactions,
			},
		});
	} catch (error) {
		res.status(500).json({ status: 'fail', message: error.message });
	}
};

module.exports = {
	registerUser,
	verifyEmail,
	resendVerificationEmail,
	getCustomerAnalytics,
	loginUser,
	forgotPassword,
	resetPassword,
	getProfile,
	updateProfile,
	getUserBookmarks,
	getReadingHistory,
	getContinueReading,
	getAllCustomers,
	sendManualEmail,
	getSubscribedBooks
};
