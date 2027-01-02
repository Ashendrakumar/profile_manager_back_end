import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import User from "../models/User.js";
import config from "../config/config.js";
import * as storage from "../services/storageService.js";
import { sendOtpEmail } from "../utils/emailService.js";
import { getGoogleAuthUrl, getGoogleUserProfile } from "../utils/googleAuth.js";
import integration from "../chatbot-integration.cjs";
import {
  issueTokenPair,
  rotateRefreshToken,
  verifyRefreshToken,
  revokeRefreshToken,
} from "../services/tokenService.js";
import {
  notifySecurityAlert,
  maybeSendProfileReminder,
} from "../services/notificationService.js";

const { jwtSecret } = config;
const { issueChatbotTokenSafe } = integration;

/**
 * Generate a cryptographically secure 6-digit OTP.
 */
const generateOtp = () => {
  return crypto.randomInt(100000, 999999).toString();
};

/**
 * Hash OTP using SHA-256 for secure storage.
 */
const hashOtp = (otp) => {
  return crypto.createHash("sha256").update(otp).digest("hex");
};

/**
 * Local-development escape hatch: when email delivery is unavailable (for
 * example Brevo's IP allowlist blocks the machine), log the OTP to the
 * server console and let registration continue. Strictly disabled in
 * production, and only active when EMAIL_DEV_FALLBACK=true is set explicitly.
 */
const isDevOtpFallbackEnabled = () =>
  process.env.EMAIL_DEV_FALLBACK === "true" &&
  process.env.NODE_ENV !== "production";

const deliverOtp = async (email, otp, username) => {
  try {
    await sendOtpEmail(email, otp, username);
    return { devFallback: false };
  } catch (err) {
    if (!isDevOtpFallbackEnabled()) throw err;
    console.warn(
      `[dev] Email delivery failed (${err.message}). EMAIL_DEV_FALLBACK is enabled; ` +
        `OTP for ${email} is ${otp}`,
    );
    return { devFallback: true };
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Register a new user — sends OTP email, does NOT return JWT yet
// ─────────────────────────────────────────────────────────────────────────────
const registerUser = async (req, res) => {
  try {
    const { username, password, email, role } = req.body;

    // Check if a verified user already exists with this email or username
    const existingUser = await User.findOne({
      $or: [{ email }, { username }],
    });

    if (existingUser) {
      // If the existing user is unverified, we can resend OTP instead
      if (!existingUser.isVerified) {
        const otp = generateOtp();
        existingUser.otp = hashOtp(otp);
        existingUser.otpExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 min
        await existingUser.save();

        let delivery;
        try {
          delivery = await deliverOtp(
            existingUser.email,
            otp,
            existingUser.username,
          );
        } catch (emailErr) {
          console.error("Failed to send OTP email:", emailErr.message);
          return res.status(500).json({
            message:
              "Failed to send verification email. Please check the email address and try again.",
          });
        }

        // Issue a short-lived OTP token so the frontend can navigate securely
        const otpToken = jwt.sign(
          { email: existingUser.email, fullName: existingUser.username },
          jwtSecret,
          { expiresIn: "10m" },
        );

        return res.status(200).json({
          message:
            "Account pending verification. A new OTP has been sent to your email.",
          email: existingUser.email,
          otpToken,
          ...(delivery.devFallback ? { devOtp: otp } : {}),
        });
      }
      return res
        .status(400)
        .json({ message: "User with this email or username already exists." });
    }

    // Only allow setting admin role if current user is admin
    const userRole =
      req.userData?.role === "admin" && role === "admin" ? "admin" : "user";

    // Generate OTP before saving
    const otp = generateOtp();

    const user = new User({
      username,
      password,
      email,
      role: userRole,
      isVerified: false,
      otp: hashOtp(otp),
      otpExpiry: new Date(Date.now() + 10 * 60 * 1000), // 10 minutes
    });

    await user.save();

    // Send the OTP email (non-blocking error handling)
    let delivery;
    try {
      delivery = await deliverOtp(email, otp, username);
    } catch (emailErr) {
      console.error("Failed to send OTP email:", emailErr.message);
      // Clean up the user if email fails to avoid orphan records
      await User.findByIdAndDelete(user._id);
      return res.status(500).json({
        message:
          "Failed to send verification email. Please check the email address and try again.",
      });
    }

    // Issue a short-lived OTP token (10 min) carrying email + fullName for the frontend
    const otpToken = jwt.sign({ email, fullName: username }, jwtSecret, {
      expiresIn: "10m",
    });

    res.status(201).json({
      message:
        "Registration successful! Please check your email for the verification code.",
      email,
      otpToken,
      ...(delivery.devFallback ? { devOtp: otp } : {}),
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: err.message || "Registration failed", error: err });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Verify OTP — marks user as verified and returns JWT
// ─────────────────────────────────────────────────────────────────────────────
const verifyOtp = async (req, res) => {
  try {
    const { email, otp } = req.body;

    if (!email || !otp) {
      return res.status(400).json({ message: "Email and OTP are required." });
    }

    const user = await User.findOne({ email });

    if (!user) {
      return res.status(404).json({ message: "User not found." });
    }

    if (user.isVerified) {
      return res
        .status(400)
        .json({ message: "This account is already verified. Please log in." });
    }

    // Check OTP expiry
    if (!user.otpExpiry || user.otpExpiry < new Date()) {
      return res.status(400).json({
        message: "OTP has expired. Please request a new one.",
        code: "OTP_EXPIRED",
      });
    }

    // Compare hashed OTP
    const hashedInput = hashOtp(otp.toString().trim());
    if (user.otp !== hashedInput) {
      return res.status(400).json({
        message: "Invalid OTP. Please try again.",
        code: "OTP_INVALID",
      });
    }

    // Mark as verified and clear OTP fields
    user.isVerified = true;
    user.otp = null;
    user.otpExpiry = null;
    await user.save();

    // Issue short-lived access token + rotating refresh token
    const { accessToken, refreshToken } = await issueTokenPair(user);

    res.status(200).json({
      message: "Email verified successfully! Welcome aboard.",
      accessToken,
      refreshToken,
      chatbotToken: issueChatbotTokenSafe(user),
      user: {
        id: user._id.toString(),
        name: user.username,
        email: user.email,
        role: user.role,
        portfolio: {
          link: user.portfolio?.link || "",
          isGenerated: user.portfolio?.isGenerated || false,
        },
      },
    });
  } catch (err) {
    res
      .status(500)
      .json({ message: err.message || "OTP verification failed", error: err });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Resend OTP — generates a fresh OTP and re-sends the email
// ─────────────────────────────────────────────────────────────────────────────
const resendOtp = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ message: "Email is required." });
    }

    const user = await User.findOne({ email });

    if (!user) {
      return res.status(404).json({ message: "User not found." });
    }

    if (user.isVerified) {
      return res
        .status(400)
        .json({ message: "This account is already verified." });
    }

    // Rate-limit: allow resend only if last OTP was sent > 60 seconds ago
    if (
      user.otpExpiry &&
      user.otpExpiry > new Date(Date.now() + 9 * 60 * 1000)
    ) {
      return res.status(429).json({
        message: "Please wait at least 60 seconds before requesting a new OTP.",
      });
    }

    const otp = generateOtp();
    user.otp = hashOtp(otp);
    user.otpExpiry = new Date(Date.now() + 10 * 60 * 1000);
    await user.save();

    const delivery = await deliverOtp(user.email, otp, user.username);

    res.status(200).json({
      message: "A new verification code has been sent to your email.",
      ...(delivery.devFallback ? { devOtp: otp } : {}),
    });
  } catch (err) {
    res
      .status(500)
      .json({ message: err.message || "Failed to resend OTP", error: err });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Login
// ─────────────────────────────────────────────────────────────────────────────
const loginUser = async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne({ email });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Block login for unverified accounts
    if (!user.isVerified) {
      return res.status(403).json({
        message:
          "Please verify your email before logging in. Check your inbox for the OTP.",
        code: "EMAIL_NOT_VERIFIED",
        email: user.email,
      });
    }

    // OAuth-only accounts have no password and must sign in with Google.
    const isMatch = user.password
      ? await bcrypt.compare(password, user.password)
      : false;
    if (!isMatch) {
      return res
        .status(400)
        .json({ message: "Email or password is incorrect" });
    }

    const { accessToken, refreshToken } = await issueTokenPair(user);

    res.json({
      accessToken,
      refreshToken,
      chatbotToken: issueChatbotTokenSafe(user),
      user: mapUserData(user),
    });

    // Fire-and-forget account notifications; they honour user settings.
    void notifySecurityAlert(user._id, {
      title: "New sign-in to your account",
      message: `We noticed a new sign-in to your Profile Manager account on ${new Date().toUTCString()}. If this wasn't you, change your password right away.`,
      subject: "New sign-in to your Profile Manager account",
    });
    void maybeSendProfileReminder(user._id);
  } catch (err) {
    res
      .status(400)
      .json({ message: err.message || "Login failed", error: err });
  }
};

// Get full download URL. Passes through absolute URLs (R2, Google avatars) and
// prefixes relative local paths with baseUrl.
const getDownloadUrl = (filePath) => {
  if (!filePath) return null;
  return storage.resolveUrl(filePath);
};

function mapUserData(user) {
  return {
    id: user._id.toString(),
    name: user.username,
    email: user.email,
    role: user.role,
    avatarUrl: getDownloadUrl(user.profileImage) || "",
    portfolio: {
      link: user.portfolio?.link || "",
      isGenerated: user.portfolio?.isGenerated || false,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Refresh access token — rotates the refresh token and returns a new pair
// ─────────────────────────────────────────────────────────────────────────────
const refreshAccessToken = async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (!refreshToken) {
      return res.status(400).json({ message: "Refresh token is required" });
    }

    // Verify signature/expiry first so we know which user is refreshing.
    const decoded = verifyRefreshToken(refreshToken);
    const user = await User.findById(decoded.userId);
    if (!user) {
      return res.status(401).json({
        message: "User not found",
        code: "REFRESH_TOKEN_INVALID",
      });
    }

    const { accessToken, refreshToken: newRefreshToken } =
      await rotateRefreshToken(user, refreshToken);

    res.json({
      accessToken,
      refreshToken: newRefreshToken,
      chatbotToken: issueChatbotTokenSafe(user),
      user: mapUserData(user),
    });
  } catch (err) {
    res.status(err.status || 401).json({
      message: err.message || "Invalid or expired refresh token",
      code: "REFRESH_TOKEN_INVALID",
    });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Logout — revokes the presented refresh token (if any)
// ─────────────────────────────────────────────────────────────────────────────
const logoutUser = async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (refreshToken) {
      const decoded = verifyRefreshToken(refreshToken);
      const user = await User.findById(decoded.userId).select("refreshTokens");
      if (user) await revokeRefreshToken(user, refreshToken);
    }
  } catch {
    // Invalid/expired tokens are already unusable; logout always succeeds.
  }
  res.json({
    message: "Logout successful. Refresh token revoked.",
  });
};

// ─────────────────────────────────────────────────────────────────────────────
// Get all users (Admin only)
// ─────────────────────────────────────────────────────────────────────────────
const getAllUsers = async (req, res) => {
  try {
    const users = await User.find().select(
      "-password -otp -otpExpiry -refreshTokens",
    );
    res.json(users);
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch users", error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Get single user by ID
// ─────────────────────────────────────────────────────────────────────────────
const getUserById = async (req, res) => {
  try {
    const { id } = req.params;
    const currentUser = req.userData;

    if (currentUser.role !== "admin" && currentUser._id.toString() !== id) {
      return res.status(403).json({
        message: "Access denied. You can only view your own profile.",
      });
    }

    const user = await User.findById(id).select(
      "-password -otp -otpExpiry -refreshTokens",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json(user);
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch user", error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Get current user's profile (self)
// ─────────────────────────────────────────────────────────────────────────────
const getCurrentUser = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select(
      "-password -otp -otpExpiry -refreshTokens",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    res.json({ user: mapUserData(user) });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to fetch user", error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Create user (Admin only)
// ─────────────────────────────────────────────────────────────────────────────
const createUser = async (req, res) => {
  try {
    const { username, password, email, role } = req.body;

    const existingUser = await User.findOne({
      $or: [{ email }, { username }],
    });

    if (existingUser) {
      return res
        .status(400)
        .json({ message: "User with this email or username already exists" });
    }

    const user = new User({
      username,
      password,
      email,
      role: role || "user",
      isVerified: true, // Admin-created users are pre-verified
    });
    await user.save();

    res.status(201).json({
      message: "User created successfully",
      user: {
        id: user._id.toString(),
        username: user.username,
        email: user.email,
        role: user.role,
      },
    });
  } catch (err) {
    res
      .status(400)
      .json({ message: err.message || "Failed to create user", error: err });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Update user
// ─────────────────────────────────────────────────────────────────────────────
const updateUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { username, email, role, password } = req.body;
    const currentUser = req.userData;

    if (currentUser.role !== "admin") {
      if (currentUser._id.toString() !== id) {
        return res.status(403).json({
          message: "Access denied. You can only update your own profile.",
        });
      }
      delete req.body.role;
    }

    const updateData = {};
    if (username) updateData.username = username;
    if (email) updateData.email = email;
    if (password) updateData.password = password;
    if (role && currentUser.role === "admin") updateData.role = role;

    const user = await User.findByIdAndUpdate(id, updateData, {
      new: true,
      runValidators: true,
    }).select("-password -otp");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ message: "User updated successfully", user });
  } catch (err) {
    res
      .status(400)
      .json({ message: err.message || "Failed to update user", error: err });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Delete user (Admin only)
// ─────────────────────────────────────────────────────────────────────────────
const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;
    const currentUser = req.userData;

    if (currentUser._id.toString() === id) {
      return res
        .status(400)
        .json({ message: "You cannot delete your own account" });
    }

    const user = await User.findByIdAndDelete(id);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ message: "User deleted successfully" });
  } catch (err) {
    res
      .status(500)
      .json({ message: "Failed to delete user", error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Google OAuth — Step 1: Redirect to Google consent screen
// ─────────────────────────────────────────────────────────────────────────────
const googleAuthRedirect = (req, res) => {
  try {
    const url = getGoogleAuthUrl();
    res.redirect(url);
  } catch (err) {
    console.error("[Google OAuth] Failed to generate auth URL:", err.message);
    res.redirect(`${config.frontendUrl}/login?error=google_init_failed`);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Google OAuth — Step 2: Handle Google callback, upsert user, issue JWT
// ─────────────────────────────────────────────────────────────────────────────
const googleAuthCallback = async (req, res) => {
  const { code, error: oauthError } = req.query;

  // User denied access on Google's consent screen
  if (oauthError) {
    console.warn("[Google OAuth] User denied access:", oauthError);
    return res.redirect(`${config.frontendUrl}/login?error=google_access_denied`);
  }

  if (!code) {
    return res.redirect(`${config.frontendUrl}/login?error=google_no_code`);
  }

  try {
    // Exchange code for Google profile
    const googleProfile = await getGoogleUserProfile(code);
    const { googleId, email, name, picture } = googleProfile;

    // ── Find or create the user ────────────────────────────────────────────────
    let user = await User.findOne({ $or: [{ googleId }, { email }] });

    if (user) {
      // Existing user — link Google ID if not already linked
      if (!user.googleId) {
        user.googleId = googleId;
        user.authProvider = "google";
      }
      // Google-verified emails are always trusted
      if (!user.isVerified) {
        user.isVerified = true;
      }
      // Update profile picture if user doesn't have one
      if (!user.profileImage && picture) {
        user.profileImage = picture;
      }
      await user.save();
    } else {
      // New user — create account without a password
      // Generate a unique username from the Google name
      const baseUsername = name
        .toLowerCase()
        .replace(/\s+/g, "_")
        .replace(/[^a-z0-9_]/g, "");

      // Ensure uniqueness by appending a random suffix if needed
      let username = baseUsername;
      const existing = await User.findOne({ username });
      if (existing) {
        username = `${baseUsername}_${crypto.randomInt(1000, 9999)}`;
      }

      user = new User({
        username,
        email,
        password: null, // OAuth users have no password
        googleId,
        authProvider: "google",
        isVerified: true, // Google has verified the email
        profileImage: picture || "",
      });
      await user.save();
    }

    // ── Issue access + refresh tokens ──────────────────────────────────────────
    const { accessToken, refreshToken } = await issueTokenPair(user);

    // ── Redirect to frontend with tokens and basic user info in query params ───
    const chatbotToken = issueChatbotTokenSafe(user);
    const params = new URLSearchParams({
      token: accessToken,
      refreshToken,
      userId: user._id.toString(),
      name: user.username,
      email: user.email,
      role: user.role,
      avatarUrl: user.profileImage || "",
    });
    if (chatbotToken) params.set("chatbotToken", chatbotToken);

    return res.redirect(
      `${config.frontendUrl}/google/callback?${params.toString()}`
    );
  } catch (err) {
    console.error("[Google OAuth] Callback error:", err.message);
    return res.redirect(
      `${config.frontendUrl}/login?error=google_auth_failed`
    );
  }
};

export {
  registerUser,
  loginUser,
  logoutUser,
  refreshAccessToken,
  getAllUsers,
  getUserById,
  getCurrentUser,
  createUser,
  updateUser,
  deleteUser,
  verifyOtp,
  resendOtp,
  googleAuthRedirect,
  googleAuthCallback,
};
