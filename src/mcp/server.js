import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import "dotenv/config";
import { jwtService } from "../services/jwtService.js";
import User  from "../models/User.js";
import integration from "../chatbot-integration.cjs";

const { verifyChatbotToken } = integration;

// -----------------------------------------------------------------
// Point this at your real model file, e.g. "../models/User.js"
// -----------------------------------------------------------------

// ===================================================================
// PER-SECTION SCHEMAS
// These mirror the Mongoose sub-schemas field-for-field, including
// which fields are required vs optional in User.js.
// ===================================================================

// --- Education (standard, institution, passingYear are required) ---
const EducationInput = z.object({
  standard: z.string().describe("e.g. Bachelor's Degree, Class 12 (required)"),
  institution: z.string().describe("required"),
  university: z.string().optional(),
  passingYear: z.number().describe("required"),
  grade: z.string().optional(),
  specialization: z.string().optional(),
});

// --- Experience (companyName, role, startDate are required) ---
const ExperienceProjectRef = z.object({
  projectId: z.string().describe("ObjectId of a project already in `projects` (required)"),
  title: z.string().describe("required"),
});

const ExperienceInput = z.object({
  companyName: z.string().describe("required"),
  role: z.string().describe("required"),
  roleDescription: z.string().optional(),
  startDate: z.coerce.date().describe("required, e.g. 2023-06-01"),
  endDate: z.coerce.date().optional(),
  isCurrentlyWorking: z.boolean().optional().default(false),
  responsibilities: z.array(z.string()).optional(),
  technologiesUsed: z.array(z.string()).optional(),
  projects: z.array(ExperienceProjectRef).optional(),
});

// --- Project (title, description required; company required IF projectType is Professional) ---
// NOTE: there is no startDate/endDate on Project in the Mongoose model.
// Project timelines live only on the linked Experience entry.
const ProjectInputBase = z.object({
  title: z.string().describe("required"),
  description: z.string().describe("required"),
  projectType: z.enum(["Personal", "Professional"]).optional().default("Personal"),
  company: z
    .string()
    .trim()
    .optional()
    .describe("required only when projectType is 'Professional'"),
  technologies: z.array(z.string()).optional(),
  projectUrl: z.string().optional(),
  githubRepo: z.string().optional(),
});

const ProjectInput = ProjectInputBase.refine(
  (data) => data.projectType !== "Professional" || !!data.company,
  {
    message: "`company` is required when projectType is 'Professional'",
    path: ["company"],
  },
);

// --- Skill (name, category, level are required) ---
const SkillInput = z.object({
  name: z.string().describe("required"),
  category: z.string().describe("required"),
  level: z
    .enum(["BEGINNER", "INTERMEDIATE", "ADVANCED", "EXPERT"])
    .describe("required"),
  yearsOfExperience: z.number().min(0).optional(),
});

// --- Resume (fileName, filePath are required) ---
const ResumeInput = z.object({
  fileName: z.string().describe("required"),
  filePath: z.string().describe("required"),
  isPrimary: z.boolean().optional().default(false),
});

// --- Certification (name, issuingOrganization, issueDate are required) ---
const CertificationInput = z.object({
  name: z.string().describe("required"),
  issuingOrganization: z.string().describe("required"),
  issueDate: z.coerce.date().describe("required"),
  expirationDate: z.coerce.date().optional(),
  credentialId: z.string().optional(),
  credentialUrl: z.string().optional(),
  description: z.string().optional(),
});

// Tool-facing variant: MCP input schemas are published as JSON Schema, which
// can't express Date, so dates are advertised as strings here and coerced by
// CertificationInput when the handler parses them.
const CertificationToolInput = CertificationInput.extend({
  issueDate: z.string().describe("required, e.g. 2024-01-15"),
  expirationDate: z
    .string()
    .optional()
    .describe("e.g. 2027-01-15; omit if it never expires"),
});

const SECTION_SCHEMAS = {
  education: EducationInput,
  experience: ExperienceInput,
  projects: ProjectInput,
  skills: SkillInput,
  resumes: ResumeInput,
  certifications: CertificationInput,
};

const ARRAY_SECTIONS = Object.keys(SECTION_SCHEMAS);
const sectionEnum = z.enum(ARRAY_SECTIONS);

function textResult(obj) {
  return {
    content: [
      {
        type: "text",
        text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2),
      },
    ],
  };
}
function errorResult(err) {
  return {
    content: [{ type: "text", text: `Error: ${err.message}` }],
    isError: true,
  };
}

// Turns a ZodError into a compact, readable message for the MCP client.
function zodErrorResult(zodErr) {
  // zod v4 exposes validation problems on `.issues` (`.errors` was removed).
  const details = zodErr.issues
    .map((e) => `${e.path.join(".") || "(root)"}: ${e.message}`)
    .join("; ");
  return errorResult(new Error(`Validation failed — ${details}`));
}

// Expiry must not precede the issue date (checked on the resulting values).
function certificationDateError(issueDate, expirationDate) {
  if (issueDate && expirationDate && expirationDate < issueDate) {
    return errorResult(
      new Error("expirationDate cannot be before issueDate"),
    );
  }
  return null;
}

const sortByIssueDateDesc = (certifications) =>
  [...certifications].sort((a, b) => b.issueDate - a.issueDate);

// -----------------------------------------------------------------
// Build a fresh McpServer instance with all tools registered.
// (Created per-request in stateless mode — see notes below.)
//
// `context.userId` is set when the trusted chatbot calls this endpoint with a
// signed-in user's token in `x-chatbot-user-token`. In that mode the tools act
// as that user, `authToken` arguments are not advertised, and `login` is not
// registered (the LLM never needs — or sees — a password or token).
// -----------------------------------------------------------------
function buildMcpServer(context = {}) {
  const boundUserId = context.userId ? String(context.userId) : "";
  const authField = boundUserId
    ? {}
    : {
        authToken: z.string().describe("Token returned by the 'login' tool"),
      };
  const authNote = boundUserId ? "" : " Requires authToken from 'login'.";
  const resolveUserId = (authToken) =>
    boundUserId || jwtService.requireAuth(authToken).userId;

  const server = new McpServer({
    name: "profile-manager-mcp",
    version: "1.0.0",
  });

  // ---------------------------------------------------------------
  // LOGIN — only for direct MCP clients. Chatbot calls are already
  // authenticated as the signed-in user, so login is not exposed there.
  // ---------------------------------------------------------------
  if (!boundUserId) {
    server.registerTool(
      "login",
      {
        title: "Login",
        description:
          "Log in with email and password to receive an authToken. Call this FIRST — every other tool requires the authToken this returns.",
        inputSchema: {
          email: z.string().email(),
          password: z.string(),
        },
      },
      async ({ email, password }) => {
        try {
          const user = await User.findOne({ email });
          if (!user) return errorResult(new Error("Invalid email or password"));

          const isMatch = await user.comparePassword(password);
          if (!isMatch)
            return errorResult(new Error("Invalid email or password"));

          const authToken = jwtService.sign({
            userId: user._id.toString(),
            role: user.role,
          });

          return textResult({
            message:
              "Login successful. Use this authToken in every subsequent tool call.",
            authToken,
            expiresIn: jwtService.expiresIn,
            userId: user._id.toString(),
          });
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }

  // ---------------------------------------------------------------
  // GET PROFILE
  // ---------------------------------------------------------------
  server.registerTool(
    "get_profile",
    {
      title: "Get Profile",
      description:
        "Get your full profile (personal details, contact, education, experience, projects, skills, resumes, certifications). Password is never returned." +
        authNote,
      inputSchema: {
        ...authField,
      },
    },
    async ({ authToken }) => {
      try {
        const userId = resolveUserId(authToken);
        const user = await User.findById(userId).select("-password -otp");
        if (!user) return errorResult(new Error("User not found"));
        return textResult(user);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---------------------------------------------------------------
  // UPDATE PERSONAL DETAILS
  // ---------------------------------------------------------------
  server.registerTool(
    "update_personal_details",
    {
      title: "Update Personal Details",
      description:
        "Update personalDetails fields (firstName, lastName, profileName, profileDescription, jobRole). All optional — only send fields you want to change." +
        authNote,
      inputSchema: {
        ...authField,
        data: z
          .object({
            firstName: z.string().optional(),
            lastName: z.string().optional(),
            profileName: z.string().optional(),
            profileDescription: z.string().max(160).optional(),
            jobRole: z.string().optional(),
          })
          .describe("Fields to update"),
      },
    },
    async ({ authToken, data }) => {
      try {
        const userId = resolveUserId(authToken);
        const user = await User.findByIdAndUpdate(
          userId,
          { $set: { personalDetails: data } },
          { new: true, runValidators: true },
        ).select("-password -otp");
        if (!user) return errorResult(new Error("User not found"));
        return textResult(user.personalDetails);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---------------------------------------------------------------
  // UPDATE CONTACT DETAILS
  // ---------------------------------------------------------------
  server.registerTool(
    "update_contact_details",
    {
      title: "Update Contact Details",
      description:
        "Update contactDetails (phones, addresses, socialLinks). Max 2 phones and 2 addresses." +
        authNote,
      inputSchema: {
        ...authField,
        data: z
          .object({
            phones: z
              .array(
                z.object({
                  number: z.string(),
                  type: z.enum(["mobile", "home", "work"]).optional(),
                }),
              )
              .max(2)
              .optional(),
            addresses: z
              .array(
                z.object({
                  street: z.string(),
                  city: z.string(),
                  state: z.string().optional(),
                  zipCode: z.string().optional(),
                  country: z.string(),
                  type: z.enum(["home", "work"]).optional(),
                }),
              )
              .max(2)
              .optional(),
            socialLinks: z
              .array(
                z.object({
                  platform: z.enum([
                    "linkedin",
                    "github",
                    "twitter",
                    "portfolio",
                  ]),
                  url: z.string(),
                }),
              )
              .optional(),
          })
          .describe(
            "e.g. { phones: [...], addresses: [...], socialLinks: [...] }",
          ),
      },
    },
    async ({ authToken, data }) => {
      try {
        const userId = resolveUserId(authToken);
        const user = await User.findByIdAndUpdate(
          userId,
          { $set: { contactDetails: data } },
          { new: true, runValidators: true },
        ).select("-password -otp");
        if (!user) return errorResult(new Error("User not found"));
        return textResult(user.contactDetails);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---------------------------------------------------------------
  // ADD SECTION ITEM
  // ---------------------------------------------------------------
  server.registerTool(
    "add_section_item",
    {
      title: "Add Section Item",
      description:
        "Add a new item to one of: education, experience, projects, skills, resumes, certifications. " +
        "Each section is validated against its schema before saving:\n" +
        "- education: standard, institution, passingYear required\n" +
        "- experience: companyName, role, startDate required\n" +
        "- projects: title, description required; company required if projectType='Professional' (no date fields exist on projects — dates live on the linked experience)\n" +
        "- skills: name, category, level required\n" +
        "- resumes: fileName, filePath required\n" +
        "- certifications: name, issuingOrganization, issueDate required" +
        authNote,
      inputSchema: {
        ...authField,
        section: sectionEnum,
        data: z.record(z.any()).describe("Fields for the new item"),
      },
    },
    async ({ authToken, section, data }) => {
      try {
        const userId = resolveUserId(authToken);

        // Validate against the section's schema before touching the DB
        const schema = SECTION_SCHEMAS[section];
        const parsed = schema.safeParse(data);
        if (!parsed.success) return zodErrorResult(parsed.error);

        const user = await User.findById(userId);
        if (!user) return errorResult(new Error("User not found"));

        user[section].push(parsed.data);
        await user.save();

        const added = user[section][user[section].length - 1];
        return textResult({ message: `Added to ${section}`, item: added });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---------------------------------------------------------------
  // UPDATE SECTION ITEM
  // ---------------------------------------------------------------
  server.registerTool(
    "update_section_item",
    {
      title: "Update Section Item",
      description:
        "Update an existing item (by its subdocument _id) within one of: education, experience, projects, skills, resumes, certifications. " +
        "Only send the fields you want to change — partial updates are validated against the same schema as add_section_item, but all fields become optional." +
        authNote,
      inputSchema: {
        ...authField,
        section: sectionEnum,
        itemId: z.string().describe("The subdocument's _id"),
        data: z.record(z.any()).describe("Fields to update on that item"),
      },
    },
    async ({ authToken, section, itemId, data }) => {
      try {
        const userId = resolveUserId(authToken);

        // Partial validation: same field types/enums, but nothing required
        // (the item already exists, so we only check the fields being changed).
        const baseSchema =
          section === "projects" ? ProjectInputBase : SECTION_SCHEMAS[section];
        const partialSchema = baseSchema.partial();
        const parsed = partialSchema.safeParse(data);
        if (!parsed.success) return zodErrorResult(parsed.error);

        const user = await User.findById(userId);
        if (!user) return errorResult(new Error("User not found"));

        const item = user[section].id(itemId);
        if (!item)
          return errorResult(new Error(`Item not found in ${section}`));

        // Extra cross-field check for projects: if the resulting projectType
        // will be 'Professional', a company must exist (either already on
        // the item or supplied in this update).
        if (section === "projects") {
          const resultingType = parsed.data.projectType ?? item.projectType;
          const resultingCompany = parsed.data.company ?? item.company;
          if (resultingType === "Professional" && !resultingCompany) {
            return errorResult(
              new Error(
                "`company` is required when projectType is 'Professional'",
              ),
            );
          }
        }

        Object.assign(item, parsed.data);
        await user.save();

        return textResult({ message: `Updated ${section} item`, item });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---------------------------------------------------------------
  // DELETE SECTION ITEM
  // ---------------------------------------------------------------
  server.registerTool(
    "delete_section_item",
    {
      title: "Delete Section Item",
      description:
        "Delete an item (by its subdocument _id) from one of: education, experience, projects, skills, resumes, certifications." +
        authNote,
      inputSchema: {
        ...authField,
        section: sectionEnum,
        itemId: z.string(),
      },
    },
    async ({ authToken, section, itemId }) => {
      try {
        const userId = resolveUserId(authToken);
        const user = await User.findById(userId);
        if (!user) return errorResult(new Error("User not found"));

        const item = user[section].id(itemId);
        if (!item)
          return errorResult(new Error(`Item not found in ${section}`));

        item.deleteOne();
        await user.save();

        return textResult({ message: `Deleted item from ${section}` });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---------------------------------------------------------------
  // CERTIFICATIONS — dedicated tools (same data as the generic
  // section tools with section='certifications', plus date checks).
  // ---------------------------------------------------------------
  server.registerTool(
    "list_certifications",
    {
      title: "List Certifications",
      description:
        "List your certifications, most recently issued first. Each item includes its _id (needed for update/delete) and an isExpired flag." +
        authNote,
      inputSchema: {
        ...authField,
      },
    },
    async ({ authToken }) => {
      try {
        const userId = resolveUserId(authToken);
        const user = await User.findById(userId).select("certifications");
        if (!user) return errorResult(new Error("User not found"));

        const now = new Date();
        const certifications = sortByIssueDateDesc(user.certifications).map(
          (c) => ({
            ...c.toObject(),
            isExpired: !!c.expirationDate && c.expirationDate < now,
          }),
        );
        return textResult({ count: certifications.length, certifications });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "add_certification",
    {
      title: "Add Certification",
      description:
        "Add a certification. name, issuingOrganization and issueDate are required; omit expirationDate if it never expires." +
        authNote,
      inputSchema: {
        ...authField,
        data: CertificationToolInput.describe("The certification to add"),
      },
    },
    async ({ authToken, data }) => {
      try {
        const userId = resolveUserId(authToken);

        const parsed = CertificationInput.safeParse(data);
        if (!parsed.success) return zodErrorResult(parsed.error);
        const dateError = certificationDateError(
          parsed.data.issueDate,
          parsed.data.expirationDate,
        );
        if (dateError) return dateError;

        const user = await User.findById(userId).select("certifications");
        if (!user) return errorResult(new Error("User not found"));

        user.certifications.push(parsed.data);
        await user.save();

        const added = user.certifications[user.certifications.length - 1];
        return textResult({ message: "Certification added", item: added });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "update_certification",
    {
      title: "Update Certification",
      description:
        "Update a certification by its _id (from list_certifications). Only send the fields you want to change." +
        authNote,
      inputSchema: {
        ...authField,
        certificationId: z.string().describe("The certification's _id"),
        data: CertificationToolInput.partial().describe("Fields to update"),
      },
    },
    async ({ authToken, certificationId, data }) => {
      try {
        const userId = resolveUserId(authToken);

        const parsed = CertificationInput.partial().safeParse(data);
        if (!parsed.success) return zodErrorResult(parsed.error);

        const user = await User.findById(userId).select("certifications");
        if (!user) return errorResult(new Error("User not found"));

        const item = user.certifications.id(certificationId);
        if (!item) return errorResult(new Error("Certification not found"));

        const dateError = certificationDateError(
          parsed.data.issueDate ?? item.issueDate,
          parsed.data.expirationDate ?? item.expirationDate,
        );
        if (dateError) return dateError;

        Object.assign(item, parsed.data);
        await user.save();

        return textResult({ message: "Certification updated", item });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "delete_certification",
    {
      title: "Delete Certification",
      description:
        "Delete a certification by its _id (from list_certifications)." +
        authNote,
      inputSchema: {
        ...authField,
        certificationId: z.string().describe("The certification's _id"),
      },
    },
    async ({ authToken, certificationId }) => {
      try {
        const userId = resolveUserId(authToken);
        const user = await User.findById(userId).select("certifications");
        if (!user) return errorResult(new Error("User not found"));

        const item = user.certifications.id(certificationId);
        if (!item) return errorResult(new Error("Certification not found"));

        item.deleteOne();
        await user.save();

        return textResult({ message: "Certification deleted" });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

// -----------------------------------------------------------------
// Express router: mount this at /mcp in your existing app
// -----------------------------------------------------------------
const CHATBOT_USER_HEADER = "x-chatbot-user-token";

// The chatbot calls this endpoint with MCP_API_KEY (checked by requireMcpKey
// before this router) and forwards the signed-in user's chatbot JWT in
// x-chatbot-user-token. Only trust that header because the request already
// passed requireMcpKey; the token itself is still verified with the chatbot
// JWT secret, so it cannot be forged.
function contextFromRequest(req) {
  const raw = req.get(CHATBOT_USER_HEADER);
  if (!raw) return { context: {}, error: null };

  const token = String(raw).replace(/^Bearer\s+/i, "").trim();
  const payload = verifyChatbotToken(token);
  if (!payload) {
    return {
      context: null,
      error: { status: 401, code: -32001, message: "Invalid or expired user token" },
    };
  }

  const userId = payload.profileId ?? payload.userId ?? payload.sub;
  if (!userId) {
    return {
      context: null,
      error: { status: 403, code: -32002, message: "User token has no user id" },
    };
  }

  return {
    context: { userId: String(userId), role: payload.role || "user" },
    error: null,
  };
}

export function createMcpRouter() {
  const router = express.Router();
  router.use(express.json());

  router.post("/", async (req, res) => {
    try {
      const { context, error } = contextFromRequest(req);
      if (error) {
        return res.status(error.status).json({
          jsonrpc: "2.0",
          error: { code: error.code, message: error.message },
          id: null,
        });
      }

      const server = buildMcpServer(context);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
      });

      res.on("close", () => {
        transport.close();
        server.close();
      });

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("[profile-manager-mcp] Error handling MCP request:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  router.get("/", (req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed (stateless server)" },
      id: null,
    });
  });
  router.delete("/", (req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed (stateless server)" },
      id: null,
    });
  });

  return router;
}