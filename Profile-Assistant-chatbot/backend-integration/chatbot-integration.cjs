/**
 * chatbot-integration.cjs
 * Copy this file into your EXISTING backend (profile-manager-back-end).
 * Works with CommonJS (require) and ES modules (import).
 *
 * It gives your backend three things the chatbot needs:
 *   1. issueChatbotToken(user)   -> a JWT with role + profileId, signed with JWT_SECRET
 *   2. chatbotDataRouter(load)   -> GET /chatbot/profiles, the complete JSON for the chatbot (key-protected)
 *   3. requireMcpKey             -> middleware that protects your /mcp endpoint with MCP_API_KEY
 *
 * Install once in your backend:   npm install jsonwebtoken
 *
 * Environment variables for your backend (same JWT_SECRET as the chatbot service!):
 *   JWT_SECRET         long random secret, identical on the backend and the chatbot
 *   CHATBOT_DATA_KEY   random key the chatbot uses to read /api/chatbot/profiles
 *   MCP_API_KEY        random key the chatbot uses to call /mcp (optional)
 *   CHATBOT_TOKEN_TTL  token lifetime, default "8h"
 */
const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

const TOKEN_TTL = process.env.CHATBOT_TOKEN_TTL || "8h";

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

/** Middleware: only requests that carry the expected key get through. */
function requireKey(envName) {
  return (req, res, next) => {
    const expected = process.env[envName];
    if (!expected) {
      console.warn(`[chatbot] ${envName} is not set: ${req.originalUrl} is NOT protected`);
      return next();
    }
    if (!safeEqual(keyFrom(req), expected)) return res.status(401).json({ error: "unauthorized" });
    next();
  };
}

/**
 * 1) Create the token the chat widget sends to the chatbot.
 *    Call it in your login route and return it to the frontend.
 *
 *    user: your user object. Adjust the two lines marked ADJUST to your schema.
 */
function issueChatbotToken(user) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not set");

  const isAdmin = user.role === "admin" || user.isAdmin === true; // ADJUST: how you mark admins
  const profileId = user.profileId ?? user._id ?? user.id; //          ADJUST: which profile belongs to this user

  const claims = isAdmin ? { role: "admin" } : { role: "user", profileId: String(profileId) };
  return jwt.sign(claims, secret, {
    algorithm: "HS256",
    expiresIn: TOKEN_TTL,
    subject: String(user._id ?? user.id ?? profileId),
  });
}

/**
 * 2) The complete JSON for the chatbot (Mode A: the chatbot server reads it with DATA_URL).
 *    loadData: async function that returns { ...shared info, profiles: [ ... ] }
 *    Mount it:  app.use("/api", chatbotDataRouter(loadData))  ->  GET /api/chatbot/profiles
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

/** 3) Protect your MCP endpoint:  app.use("/mcp", requireMcpKey)  BEFORE your MCP handler. */
const requireMcpKey = requireKey("MCP_API_KEY");

module.exports = { issueChatbotToken, chatbotDataRouter, requireMcpKey };
