// src/app.js

import express from "express";
import cors from "cors";
import router from "./routes/index.route.js";
import errorHandler from "./middlewares/errorHandler.js";
import path from "path";
import { fileURLToPath } from "url";

// Fix for __dirname in ES Modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Swagger setup
import swaggerUi from "swagger-ui-express";
import swaggerSpecs from "./swagger-new.js";
import { createMcpRouter } from "./mcp/server.js";
import User from "./models/User.js";
import integration from "./chatbot-integration.cjs";

const {
  chatbotDataRouter,
  chatbotProfileRouter,
  requireMcpKey,
} = integration;

const app = express();

// Enable CORS
app.use(cors());

// Body parser
app.use(express.json());

// Test base API route
app.get("/", (req, res) => {
  res.send("Server is running");
});

// Serve static files - UPLOADS folder Expose to download
// Resume files (under /uploads/portfolios) are forced to download with a
// Content-Disposition: attachment header. The HTML5 `download` attribute is
// ignored for cross-origin links on mobile browsers, so this header is what
// makes "Download Resume" work reliably on phones from the public portfolio.
app.use(
  "/uploads",
  express.static(path.join(__dirname, "uploads"), {
    setHeaders: (res, filePath) => {
      const ext = path.extname(filePath).toLowerCase();
      const isResume =
        filePath.includes(`${path.sep}portfolios${path.sep}`) &&
        [".pdf", ".doc", ".docx"].includes(ext);

      if (isResume) {
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${path.basename(filePath)}"`,
        );
      }
      // Allow cross-origin (portfolio site) to embed/fetch assets.
      res.setHeader("Access-Control-Allow-Origin", "*");
    },
  }),
);

app.get("/api", (req, res) => {
  res.json({ status: "API is running", version: "1.0.0" });
});

// Profile Assistant: complete profile JSON for the chatbot. Protected by
// CHATBOT_DATA_KEY; the public cannot read this endpoint.
app.use(
  "/api",
  chatbotDataRouter(async () => {
    const profiles = await User.find(
      {},
      "-password -otp -otpExpiry -googleId -authProvider -isVerified -__v",
    ).lean();

    return {
      company: "Profile Manager",
      support_email:
        process.env.CHATBOT_SUPPORT_EMAIL || "support@profile-manager.local",
      profiles: profiles.map((profile) => ({
        ...profile,
        // JSON.stringify turns ObjectId into a string anyway; make it explicit
        // so the bot can match a token's profileId with PROFILE_ID_FIELD=_id.
        _id: String(profile._id),
        // Public-friendly display fields (the chatbot still applies
        // PUBLIC_FIELDS filtering for visitors without a token).
        name:
          profile.personalDetails?.profileName ||
          [profile.personalDetails?.firstName, profile.personalDetails?.lastName]
            .filter(Boolean)
            .join(" ") ||
          profile.username,
        role: profile.personalDetails?.jobRole || "",
        city: profile.contactDetails?.addresses?.[0]?.city || "",
        skills: (profile.skills || []).map((skill) => skill.name),
        email: profile.email,
      })),
    };
  }),
);

// Read-only, token-scoped profile lookup for logged-in chatbot users.
// A normal user can only read their own profile; admins may pass ?userId=<id>.
// White-list fields so auth/OTP secrets never reach the assistant.
const CHATBOT_PROFILE_FIELDS = [
  "username",
  "email",
  "role",
  "personalDetails",
  "contactDetails",
  "education",
  "experience",
  "projects",
  "skills",
  "portfolio",
  "profileImage",
  "resume",
  "resumes",
  "certifications",
  "profileCompletion",
  "createdAt",
  "updatedAt",
].join(" ");

app.use(
  "/api",
  chatbotProfileRouter(async (userId) => {
    const profile = await User.findById(userId)
      .select(CHATBOT_PROFILE_FIELDS)
      .lean();
    if (!profile) return null;
    return { ...profile, _id: String(profile._id) };
  }),
);

// Routes
app.use("/api", router);

// Protect the MCP endpoint with MCP_API_KEY before any MCP handler runs.
app.use("/mcp", requireMcpKey);
app.use("/mcp", createMcpRouter());

// Swagger route
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpecs));

// Global error handler (last)
app.use(errorHandler);

export default app;
