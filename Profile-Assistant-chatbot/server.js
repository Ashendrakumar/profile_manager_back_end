// Standalone chatbot server. Serves the widget + demo page at / and the API at /api.
//   npm install
//   npm start            (npm scripts preload .env / .env.local; see README.md)

import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createChatRouter } from "./chat.js";

const app = express();
const PORT = process.env.PORT || 9000;

// Behind Render/Heroku/Nginx: use the real visitor IP (needed for the public rate limit)
app.set("trust proxy", Number(process.env.TRUST_PROXY ?? 1));

// Which websites may use the chatbot (your app, your public site...). Comma-separated.
const allowedOrigins = String(process.env.ALLOWED_ORIGIN || "")
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);

if (allowedOrigins.length) {
  app.use((req, res, next) => {
    const origin = req.get("origin");
    if (origin && (allowedOrigins.includes(origin) || allowedOrigins.includes("*"))) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.set("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });
} else {
  console.warn(
    "⚠ ALLOWED_ORIGIN is empty: browsers on other origins (e.g. the portfolio site) will be blocked by CORS.",
  );
}

// Health check for Render / uptime monitors
app.get("/health", (req, res) => res.json({ ok: true }));

app.use("/api", createChatRouter());
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "public")));

app.listen(PORT, () => console.log(`Chatbot running at http://localhost:${PORT}`));
