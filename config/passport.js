import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import User from "../models/User.js";
import walletService from "../services/wallet.service.js";
import referralService from "../services/referral.service.js";
import { sendEmail } from "../utils/emailService.js";

const { creditBonusCoins } = walletService;
const {
	generateUniqueReferralCode,
	attributeReferralOnSignup,
	processReferralEmailVerified,
} = referralService;

// Set by the admin app's "Continue with Google" button (see userRoute.js)
const ADMIN_OAUTH_STATE = "app:admin";

const escapeHtml = (str = "") =>
	String(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");


passport.use(
	new GoogleStrategy(
		{
			clientID: process.env.GOOGLE_CLIENT_ID,
			clientSecret: process.env.GOOGLE_CLIENT_SECRET,
			// 1. Logic to use the full HTTPS URL in production, relative in dev
			callbackURL: process.env.NODE_ENV === 'production'
				? `${process.env.API_URL}/api/v1/user/auth/google/callback`
				: "/api/v1/user/auth/google/callback",
			// 2. IMPORTANT: Trust the proxy so it knows it's HTTPS
			proxy: true,
			passReqToCallback: true, // Required so `req` is passed into the verify callback
		},
		async (req, accessToken, refreshToken, profile, done) => {
			try {
				const email = profile.emails?.[0]?.value;
				if (!email) return done(null, false, { message: "No email from Google" });

				const isAdminFlow = req.query?.state === ADMIN_OAUTH_STATE;
				let user = await User.findOne({ email });

				// Admin portal: only existing admins can sign in. Never create an account from here.
				if (isAdminFlow && (!user || user.role !== "admin")) {
					return done(null, false, { message: "Not an admin account", code: "not_admin" });
				}

				// If user doesn’t exist, create one (without password)
				if (!user) {
					const ownReferralCode = await generateUniqueReferralCode();
					const referralCodeFromState = req.query?.state || null;

					// Get the client's IP address for referral attribution
					const clientIp = (
						req.headers["x-forwarded-for"] ||
						req.socket.remoteAddress ||
						""
					)
						.split(",")[0]
						.trim();

					user = await User.create({
						username: profile.displayName.replaceAll(" ", "_"),
						email,
						avatar: profile.photos?.[0]?.value,
						googleId: profile.id,
						referralCode: ownReferralCode,
						isEmailVerified: true, // Google already verified this email
					});

					// Credit 30 welcome bonus coins via ledger
					const welcomeCredit = await creditBonusCoins({
						userId: user._id,
						amount: 30,
						source: 'WELCOME_GIFT',
						idempotencyKey: `welcome:${user._id}`,
						description: 'Welcome gift: 30 bonus coins',
					});
					user.bonusCoinBalance = welcomeCredit.bonusBalance ?? 30;

					// 2. Attribute & immediately verify referral if OAuth state carried a code
					if (referralCodeFromState) {
						await attributeReferralOnSignup({
							newUser: user,
							referralCode: referralCodeFromState,
							signupIp: clientIp,
						});
						await processReferralEmailVerified(user._id);
					}

					const frontendUrl = process.env.FRONTEND_USER_URL || "https://novelangel.com";

					// Send Welcome Email (fire-and-forget so OAuth redirect isn't delayed)
					sendEmail({
						to: user.email,
						subject: "Welcome to Novel Angel",
						preheader: "Your Google sign-in is verified and 30 welcome bonus coins have been added.",
						topLabel: "Welcome",
						eyebrow: "WELCOME ABOARD",
						title: `Welcome to<br><span style="color:#E4883E;">Novel Angel</span>`,
						body: `<p style="margin:0 0 14px;">Hi <strong style="color:#F5F2EA;">${escapeHtml(user.username)}</strong>,</p>
										<p style="margin:0 0 14px;">We’re thrilled to have you join our community of readers. Because you signed in with Google, your email is already verified and <strong style="color:#E4883E;">30 Bonus Coins</strong> have been added to your account.</p>
										<p style="margin:0;">Dive into our library and start unlocking chapters right away.</p>`,
						ctaText: "START EXPLORING",
						ctaUrl: `${frontendUrl}/`,
						showFeatures: true,
						footnote: "If you didn’t sign up for Novel Angel with Google, you can safely ignore this email.",
					}).catch((err) => console.error("Google signup welcome email error:", err));
				} else if (!user.googleId) {
					// Link Google account & verify email if they previously signed up via email/password
					user.googleId = profile.id;
					if (!user.avatar && profile.photos?.[0]?.value) {
						user.avatar = profile.photos[0].value;
					}
					if (!user.isEmailVerified) {
						user.isEmailVerified = true;
						user.emailVerificationToken = null;
						user.emailVerificationExpires = null;
						await user.save();
						await processReferralEmailVerified(user._id);
					} else {
						await user.save();
					}
				}

				// Passport passes this object into req.user
				done(null, user);
			} catch (err) {
				done(err, null);
			}
		}
	)
);

export default passport;