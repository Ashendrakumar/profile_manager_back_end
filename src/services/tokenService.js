import crypto from "crypto";
import jwt from "jsonwebtoken";
import config from "../config/config.js";

const ACCESS_TOKEN_EXPIRY = process.env.ACCESS_TOKEN_EXPIRY || "1h";
const REFRESH_TOKEN_EXPIRY_DAYS =
  Number(process.env.REFRESH_TOKEN_EXPIRY_DAYS) || 30;
const MAX_REFRESH_SESSIONS = 10;

const getAccessSecret = () => process.env.JWT_SECRET || config.jwtSecret;
const getRefreshSecret = () =>
  process.env.JWT_REFRESH_SECRET ||
  config.jwtRefreshSecret ||
  `${getAccessSecret() || "profile-manager"}:refresh`;

const hashToken = (token) =>
  crypto.createHash("sha256").update(String(token)).digest("hex");

const authError = (message, status = 401) => {
  const err = new Error(message);
  err.status = status;
  return err;
};

/**
 * Sign a short-lived access token (the one the app sends in Authorization).
 * The `type` claim keeps it distinct from refresh tokens.
 */
export const signAccessToken = (user) => {
  const secret = getAccessSecret();
  if (!secret) {
    throw new Error("Server misconfiguration: JWT_SECRET is not set");
  }
  return jwt.sign(
    { userId: user._id, role: user.role, type: "access" },
    secret,
    { expiresIn: ACCESS_TOKEN_EXPIRY },
  );
};

const signRefreshToken = (user) => {
  const secret = getRefreshSecret();
  if (!secret) {
    throw new Error("Server misconfiguration: JWT_SECRET is not set");
  }
  return jwt.sign(
    {
      userId: String(user._id),
      type: "refresh",
      jti: crypto.randomBytes(16).toString("hex"),
    },
    secret,
    { expiresIn: `${REFRESH_TOKEN_EXPIRY_DAYS}d` },
  );
};

/**
 * Verify a refresh token's signature, expiry and type. Throws on failure.
 */
export const verifyRefreshToken = (refreshToken) => {
  if (!refreshToken) throw authError("Refresh token is required");
  let decoded;
  try {
    decoded = jwt.verify(String(refreshToken), getRefreshSecret());
  } catch {
    throw authError("Invalid or expired refresh token");
  }
  if (decoded?.type !== "refresh" || !decoded?.userId) {
    throw authError("Invalid refresh token");
  }
  return decoded;
};

/**
 * Issue an access + refresh token pair, persist the refresh token hash on the
 * user (only the hash is stored, never the raw token) and return both.
 * Callers must pass a Mongoose user document.
 */
export const issueTokenPair = async (user) => {
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user);
  const expiresAt = new Date(
    Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
  );

  if (!Array.isArray(user.refreshTokens)) user.refreshTokens = [];
  const now = new Date();
  user.refreshTokens = user.refreshTokens.filter(
    (entry) => entry?.expiresAt && new Date(entry.expiresAt) > now,
  );
  user.refreshTokens.push({ tokenHash: hashToken(refreshToken), expiresAt });
  if (user.refreshTokens.length > MAX_REFRESH_SESSIONS) {
    user.refreshTokens = user.refreshTokens.slice(-MAX_REFRESH_SESSIONS);
  }
  await user.save();

  return { accessToken, refreshToken };
};

/**
 * Validate a presented refresh token against the stored hashes and rotate it:
 * the old token is removed and a brand-new pair is issued. Re-using an old
 * token is rejected.
 */
export const rotateRefreshToken = async (user, presentedToken) => {
  const decoded = verifyRefreshToken(presentedToken);
  if (String(decoded.userId) !== String(user._id)) {
    throw authError("Invalid refresh token");
  }

  const presentedHash = hashToken(presentedToken);
  const now = new Date();
  const match = (user.refreshTokens || []).find(
    (entry) =>
      entry.tokenHash === presentedHash &&
      entry.expiresAt &&
      new Date(entry.expiresAt) > now,
  );
  if (!match) {
    throw authError("Refresh token has been revoked or already used");
  }

  // Rotate: drop the used token before issuing the replacement pair.
  user.refreshTokens = (user.refreshTokens || []).filter(
    (entry) => entry.tokenHash !== presentedHash,
  );
  return issueTokenPair(user);
};

export const revokeRefreshToken = async (user, token) => {
  if (!user || !token) return;
  const hash = hashToken(token);
  user.refreshTokens = (user.refreshTokens || []).filter(
    (entry) => entry.tokenHash !== hash,
  );
  await user.save();
};
