/**
 * chatbot-integration.cjs
 * Backend side of the Profile Assistant chatbot.
 *
 * Provides:
 *   1. issueChatbotToken(user)  -> JWT with role + profileId, signed with JWT_SECRET
 *   2. chatbotDataRouter(load)  -> GET /chatbot/profiles (key-protected JSON for the bot)
 *   3. requireMcpKey            -> middleware protecting the existing /mcp endpoint
 *   4. verifyChatbotToken(token)-> validates a chatbot token (used by /mcp)
 *
 * Environment variables (in this backend's .env):
 *   CHATBOT_JWT_SECRET secret used only for chatbot tokens. If unset, JWT_SECRET is reused.
 *                      The chatbot service's JWT_SECRET must match this value.
 *   CHATBOT_DATA_KEY   secret the chatbot sends to read /api/chatbot/profiles
 *   MCP_API_KEY        secret the chatbot sends to call /mcp (optional)
 *   CHATBOT_TOKEN_TTL  chatbot token lifetime, default "8h"
 */

const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

const TOKEN_TTL = process.env.CHATBOT_TOKEN_TTL || "8h";

/** Use a dedicated chatbot secret when present; otherwise reuse the app secret. */
function tokenSecret() {
  return process.env.CHATBOT_JWT_SECRET || process.env.JWT_SECRET || "";
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Read "Authorization: Bearer <key>" or "x-api-key: <key>". */
function keyFrom(req) {
  const h = req.get("authorization") || "";
  if (h.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  return req.get("x-api-key") || "";
}

/** Middleware: only requests carrying the expected key get through. */
function requireKey(envName) {
  return (req, res, next) => {
    const expected = process.env[envName];
    if (!expected) {
      console.warn(`[chatbot] ${envName} is not set: ${req.originalUrl} is NOT protected`);
      return next();
    }
    if (!safeEqual(keyFrom(req), expected)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    next();
  };
}

/**
 * Create the token the chat widget sends to the chatbot service.
 *
 * Adjusted for this app's User model:
 *   - admins are users with role === "admin"
 *   - each user IS a profile, so profileId is the user's MongoDB _id
 */
function issueChatbotToken(user) {
  const secret = tokenSecret();
  if (!secret) throw new Error("CHATBOT_JWT_SECRET / JWT_SECRET is not set");

  const isAdmin = user?.role === "admin" || user?.isAdmin === true;
  const profileId = user?.profileId ?? user?._id ?? user?.id;

  const claims = isAdmin
    ? { role: "admin" }
    : { role: "user", profileId: String(profileId) };

  return jwt.sign(claims, secret, {
    algorithm: "HS256",
    expiresIn: TOKEN_TTL,
    subject: String(user?._id ?? user?.id ?? profileId),
  });
}

/** Never break login if the chatbot is not configured yet. */
function issueChatbotTokenSafe(user) {
  if (!tokenSecret()) {
    console.warn(
      "[chatbot] CHATBOT_JWT_SECRET / JWT_SECRET is not set: chatbotToken was skipped",
    );
    return undefined;
  }
  try {
    return issueChatbotToken(user);
  } catch (err) {
    console.error("[chatbot] could not issue chatbotToken:", err.message);
    return undefined;
  }
}

/**
 * GET /api/chatbot/profiles — the complete JSON the chatbot reads every 5 min.
 * Mount with: app.use("/api", chatbotDataRouter(loadData))
 */
function chatbotDataRouter(loadData) {
  const router = express.Router();
  router.get("/chatbot/profiles", requireKey("CHATBOT_DATA_KEY"), async (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(await loadData());
    } catch (err) {
      console.error("[chatbot] could not load profiles:", err);
      res.status(500).json({ error: "could_not_load_profiles" });
    }
  });
  return router;
}

/**
 * Verify a chatbot token (issued by issueChatbotToken) and return its payload,
 * or null when the token is missing / invalid / expired / not configured.
 * Used by the read-only profile route and by the MCP endpoint (the chatbot
 * forwards the signed-in user's token in x-chatbot-user-token so MCP tools can
 * act as that user without asking the LLM for credentials).
 */
function verifyChatbotToken(token) {
  const secret = tokenSecret();
  if (!secret || !token) return null;
  try {
    return jwt.verify(String(token), secret, { algorithms: ["HS256"] });
  } catch (err) {
    return null;
  }
}

/**
 * Verify the token issued by issueChatbotToken(). This is separate from
 * jwtService: MCP tools use `userId`, while chatbot tokens use `profileId`.
 */
function requireChatbotAuth(req, res, next) {
  const h = req.get("authorization") || "";
  const token = h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
  if (!token) return res.status(401).json({ error: "chatbot_token_required" });
  if (!tokenSecret()) return res.status(503).json({ error: "chatbot_token_not_configured" });

  const payload = verifyChatbotToken(token);
  if (!payload) return res.status(401).json({ error: "invalid_chatbot_token" });
  req.chatbotPrincipal = payload;
  next();
}

/**
 * GET /api/chatbot/profile?userId=<id>
 *
 * Read-only profile lookup for the chatbot. A normal user may only read their
 * own profile; admins may pass any userId. Never expose this without the token
 * check above, otherwise visitors could enumerate users by id.
 */
function chatbotProfileRouter(loadProfile) {
  const router = express.Router();
  router.get("/chatbot/profile", requireChatbotAuth, async (req, res) => {
    const principal = req.chatbotPrincipal || {};
    const isAdmin = principal.role === "admin";
    const ownId = String(principal.profileId ?? principal.sub ?? "");
    const requested = String(req.query.userId ?? req.query.profileId ?? ownId);

    if (!isAdmin) {
      if (!ownId) return res.status(403).json({ error: "no_profile_id" });
      if (requested !== ownId) return res.status(403).json({ error: "forbidden" });
    }
    if (!requested) return res.status(400).json({ error: "userId_required" });

    try {
      const profile = await loadProfile(requested);
      if (!profile) return res.status(404).json({ error: "profile_not_found" });
      res.set("Cache-Control", "no-store");
      res.json({ profile });
    } catch (err) {
      console.error("[chatbot] could not load profile:", err);
      res.status(500).json({ error: "could_not_load_profile" });
    }
  });
  return router;
}

/** Protect the existing MCP endpoint: app.use("/mcp", requireMcpKey) before it. */
const requireMcpKey = requireKey("MCP_API_KEY");

module.exports = {
  issueChatbotToken,
  issueChatbotTokenSafe,
  chatbotDataRouter,
  chatbotProfileRouter,
  requireChatbotAuth,
  verifyChatbotToken,
  requireMcpKey,
};
