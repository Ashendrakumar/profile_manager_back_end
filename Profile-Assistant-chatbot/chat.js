// Chatbot logic: an LLM (any OpenAI-compatible API) that answers from your JSON data
// (and optionally your MCP server's tools), with role-based access:
//   admin -> all profiles, user -> only their own profile, public -> display fields only.
// The filtering happens HERE on the server, before anything reaches the model, so a user
// cannot talk the bot into revealing data it was never given.
//
// Mount it in any Express app:  app.use("/api", createChatRouter());

import express from "express";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import OpenAI from "openai";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { authConfig, authEnabled, AuthError, getPrincipal } from "./auth.js";

const list = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);

// ---------- Settings (from environment variables) ----------
const config = {
  llmBaseUrl: process.env.LLM_BASE_URL || "http://localhost:11434/v1",
  llmApiKey: process.env.LLM_API_KEY || "ollama",
  model: process.env.MODEL || "gpt-oss:20b",

  // Server-side data (Mode A)
  dataFile: process.env.DATA_FILE || "",
  dataUrl: process.env.DATA_URL || "",
  dataUrlAuth: process.env.DATA_URL_AUTH || "",
  dataRefreshSeconds: Number(process.env.DATA_REFRESH_SECONDS || 300),
  dataRetrySeconds: Number(process.env.DATA_RETRY_SECONDS || 10),
  adminKey: process.env.ADMIN_KEY || "",

  // Backend origin for the token-scoped read-only profile endpoint.
  // If omitted, it is derived from DATA_URL, e.g.
  // https://backend.onrender.com/api/chatbot/profiles -> https://backend.onrender.com
  profileApiBaseUrl: process.env.PROFILE_API_BASE_URL || "",

  // Where the profiles are inside the JSON, and which field is the profile id
  profileListPath: process.env.PROFILE_LIST_PATH || "", // e.g. "profiles" or "data.items" (auto-detected if empty)
  profileIdField: process.env.PROFILE_ID_FIELD || "id",

  // Data sent by the app from the browser (Modes B and C)
  allowClientData: process.env.ALLOW_CLIENT_DATA !== "false",
  sessionHours: Number(process.env.SESSION_HOURS || 4),
  maxSessions: Number(process.env.MAX_SESSIONS || 500),
  maxDataMB: Number(process.env.MAX_DATA_MB || 10),

  // Keep prompts safely below small TPM limits (e.g. Groq free tier 8000).
  maxInlineChars: Number(process.env.MAX_INLINE_CHARS || 12000),
  maxToolResultChars: Number(process.env.MAX_TOOL_RESULT_CHARS || 12000),
  maxHistoryMessages: Number(process.env.MAX_HISTORY_MESSAGES || 8),
  maxOutputTokens: Number(process.env.MAX_OUTPUT_TOKENS || 1024),

  publicRateLimit: Number(process.env.PUBLIC_RATE_LIMIT || 20), // messages per minute per visitor IP (public only)

  mcpUrl: process.env.MCP_SERVER_URL || "",
  mcpCommand: process.env.MCP_SERVER_COMMAND || "",
  mcpAuth: process.env.MCP_SERVER_AUTH || "", // e.g. "Bearer <MCP_API_KEY>" if your MCP server requires a key
  mcpRoles: list(process.env.MCP_ROLES || "admin,open"), // who may use the live MCP tools

  maxToolRounds: 6,
  botDescription:
    process.env.SYSTEM_PROMPT || "You are a helpful profile assistant inside our app. Be concise and friendly.",
};

const llm = new OpenAI({ baseURL: config.llmBaseUrl, apiKey: config.llmApiKey });

function clipText(value, limit = config.maxToolResultChars) {
  const text = String(value ?? "");
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  return `${text.slice(0, limit)}\n\n[TRUNCATED ${omitted} CHARACTERS. Ask a narrower question or use a more specific filter.]`;
}

// Read-only profile tool. The browser token is used by THIS SERVER when calling
// the backend, so the token and raw user record are never placed in the prompt.
function profileApiOrigin() {
  if (config.profileApiBaseUrl) return config.profileApiBaseUrl.replace(/\/+$/, "");
  if (config.dataUrl) {
    try {
      return new URL(config.dataUrl).origin;
    } catch {}
  }
  return "";
}

const READ_PROFILE_TOOL = {
  type: "function",
  function: {
    name: "get_profile_readonly",
    description:
      "Get the complete read-only profile for the logged-in user. Normal users can only read their own profile; admins may optionally pass userId to read another user.",
    parameters: {
      type: "object",
      properties: {
        userId: {
          type: "string",
          description: "Admin only. Ignored for normal users.",
        },
      },
      additionalProperties: false,
    },
  },
};

async function readProfileFromApi(args, authHeader, principal) {
  const base = profileApiOrigin();
  if (!base) {
    return JSON.stringify({ error: "PROFILE_API_BASE_URL is not configured" });
  }

  const ownId = String(principal.profileId ?? principal.sub ?? "");
  const isAdmin = principal.role === "admin";
  const userId = isAdmin && args.userId ? String(args.userId) : ownId;
  if (!userId) return JSON.stringify({ error: "no_profile_id" });

  const query = isAdmin ? `?userId=${encodeURIComponent(userId)}` : "";
  const res = await fetch(`${base}/api/chatbot/profile${query}`, {
    headers: { Authorization: authHeader },
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) {
    return clipText(JSON.stringify({ error: `profile_api_http_${res.status}`, details: text }));
  }
  return clipText(text);
}

// =====================================================================
// Datasets and role-based views
// =====================================================================

function flatten(value, path = "$", out = []) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      if (v && typeof v === "object" && !Array.isArray(v)) out.push({ path: `${path}[${i}]`, item: v });
      else flatten(v, `${path}[${i}]`, out);
    });
  } else if (value && typeof value === "object") {
    const scalars = Object.fromEntries(Object.entries(value).filter(([, v]) => !v || typeof v !== "object"));
    if (Object.keys(scalars).length) out.push({ path, item: scalars });
    for (const [k, v] of Object.entries(value)) if (v && typeof v === "object") flatten(v, `${path}.${k}`, out);
  } else if (value !== null && value !== undefined) {
    out.push({ path, item: value });
  }
  return out;
}

const getPath = (obj, path) => path.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);

// Split the JSON into: the profile list, and shared top-level info (e.g. company name, support email)
function splitData(json) {
  if (Array.isArray(json)) return { listKey: "profiles", items: json, shared: {} };
  const shared = {};
  let listKey = config.profileListPath;
  if (json && typeof json === "object") {
    for (const [k, v] of Object.entries(json)) if (v === null || typeof v !== "object") shared[k] = v;
    if (!listKey) {
      let best = null;
      for (const [k, v] of Object.entries(json)) if (Array.isArray(v) && (!best || v.length > json[best].length)) best = k;
      listKey = best;
    }
  }
  const items = listKey ? getPath(json, listKey) : undefined;
  return { listKey: listKey ? listKey.split(".").pop() : "profiles", items: Array.isArray(items) ? items : null, shared };
}

function fieldsOf(items) {
  const counts = {};
  for (const it of items) if (it && typeof it === "object") for (const k of Object.keys(it)) counts[k] = (counts[k] || 0) + 1;
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k)
    .filter((k) => !/^(_?id|uuid|password|hash|token|secret)$/i.test(k))
    .slice(0, 6);
}

function makeDataset(json, info) {
  return { json, text: JSON.stringify(json), records: flatten(json), info: { ...info, loadedAt: new Date().toISOString() } };
}

function pick(obj, fields) {
  const out = {};
  if (obj && typeof obj === "object") for (const f of fields) if (f in obj) out[f] = obj[f];
  return out;
}

/** The slice of `base` that this principal is allowed to see (cached per data version). */
function viewFor(principal, base) {
  const cacheKey = principal.scope === "own" ? `own:${principal.profileId}` : principal.scope;
  if (base.views.has(cacheKey)) return base.views.get(cacheKey);

  const { listKey, items, shared } = splitData(base.json);
  let ds;
  if (principal.scope === "all") {
    ds = makeDataset(base.json, { scope: "all", count: items ? items.length : 0, label: listKey, fields: fieldsOf(items || []) });
  } else if (principal.scope === "own") {
    const mine = (items || []).find(
      (p) => p && typeof p === "object" && String(p[config.profileIdField]) === principal.profileId
    );
    ds = makeDataset(mine ? { ...shared, your_profile: mine } : { ...shared }, {
      scope: "own",
      count: mine ? 1 : 0,
      label: "profile",
      fields: mine ? fieldsOf([mine]) : [],
    });
  } else {
    // public
    const visible = (items || []).map((p) => pick(p, authConfig.publicFields));
    ds = makeDataset({ ...shared, [listKey]: visible }, {
      scope: "public",
      count: visible.length,
      label: listKey,
      fields: authConfig.publicFields.slice(0, 6),
    });
  }
  base.views.set(cacheKey, ds);
  if (base.views.size > 2000) base.views.delete(base.views.keys().next().value);
  return ds;
}

const makeBase = (json) => ({ json, views: new Map() });

// ---------- Server-side data: load at startup, retry, refresh ----------
const server = { base: null, status: config.dataFile || config.dataUrl ? "loading" : "none", error: null, mtime: 0 };

async function fetchServerJson() {
  if (config.dataFile) {
    const stat = await fs.stat(config.dataFile);
    if (server.base && stat.mtimeMs === server.mtime) return null;
    server.mtime = stat.mtimeMs;
    return JSON.parse(await fs.readFile(config.dataFile, "utf8"));
  }
  const res = await fetch(config.dataUrl, {
    headers: config.dataUrlAuth ? { Authorization: config.dataUrlAuth } : {},
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`DATA_URL returned HTTP ${res.status}`);
  return res.json();
}

async function loadServerData() {
  try {
    const json = await fetchServerJson();
    if (json !== null) {
      server.base = makeBase(json);
      const { listKey, items } = splitData(json);
      console.log(`Data loaded: ${items ? items.length : "?"} ${listKey}`);
      if (!items) console.warn("⚠ Couldn't find the profile list in the JSON. Set PROFILE_LIST_PATH.");
    }
    server.status = "ready";
    server.error = null;
    setTimeout(loadServerData, (config.dataFile ? 30 : config.dataRefreshSeconds) * 1000).unref();
  } catch (err) {
    server.error = err.message;
    if (!server.base) server.status = "loading";
    console.error(`Data load failed (retrying in ${config.dataRetrySeconds}s): ${err.message}`);
    setTimeout(loadServerData, config.dataRetrySeconds * 1000).unref();
  }
}

// ---------- Data handed over by the app (Modes B and C) ----------
const sessions = new Map(); // id -> { base, owner, expires }

function cleanSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) if (s.expires < now) sessions.delete(id);
  while (sessions.size > config.maxSessions) sessions.delete(sessions.keys().next().value);
}

// ---------- Simple rate limit for public (not logged-in) visitors ----------
const hits = new Map();
function publicRateLimited(ip) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || h.reset < now) {
    hits.set(ip, { count: 1, reset: now + 60_000 });
    if (hits.size > 10000) hits.clear();
    return false;
  }
  return ++h.count > config.publicRateLimit;
}

// =====================================================================
// Search tools over a dataset (used when the data is too big to send whole)
// =====================================================================
const normalize = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");

function searchData(ds, query, limit = 10) {
  const words = normalize(query).split(/[^\p{L}\p{N}@.\-]+/u).filter((w) => w.length > 1);
  const scored = [];
  for (const r of ds.records) {
    const hay = normalize(JSON.stringify(r.item));
    let score = 0;
    for (const w of words) if (hay.includes(w)) score += hay.includes(`"${w}"`) ? 3 : 1;
    if (score) scored.push({ score, ...r });
  }
  scored.sort((a, b) => b.score - a.score);
  return { total_matches: scored.length, results: scored.slice(0, Math.min(limit, 25)).map(({ path, item }) => ({ path, item })) };
}

function filterData(ds, field, value, limit = 25) {
  const want = normalize(value);
  const matches = ds.records.filter((r) => {
    const v = r.item && typeof r.item === "object" ? r.item[field] : undefined;
    return v !== undefined && v !== null && normalize(Array.isArray(v) ? v.join(" ") : typeof v === "object" ? JSON.stringify(v) : v).includes(want);
  });
  return { total_matches: matches.length, results: matches.slice(0, Math.min(limit, 50)).map(({ path, item }) => ({ path, item })) };
}

const dataOverview = (ds) => ({ ...ds.info, total_records: ds.records.length, sample_records: ds.records.slice(0, 3) });

const DATA_TOOLS = [
  {
    type: "function",
    function: {
      name: "search_data",
      description: "Keyword search over the JSON data. Returns the best matching records and how many matched in total.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "integer", description: "Max results (default 10)" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "filter_data",
      description: "Find all records whose field contains a value (e.g. field 'city', value 'Pune'). Use it to count or list records.",
      parameters: {
        type: "object",
        properties: { field: { type: "string" }, value: { type: "string" }, limit: { type: "integer" } },
        required: ["field", "value"],
      },
    },
  },
  {
    type: "function",
    function: { name: "data_overview", description: "How many records, which fields, and a few samples.", parameters: { type: "object", properties: {} } },
  },
];

function runDataTool(ds, name, args) {
  if (name === "search_data") return searchData(ds, args.query || "", args.limit || 10);
  if (name === "filter_data") return filterData(ds, args.field || "", args.value || "", args.limit || 25);
  if (name === "data_overview") return dataOverview(ds);
  return undefined;
}

// =====================================================================
// MCP server (optional; by default only admins get its tools)
// =====================================================================
let mcpPromise = null;

function getMcp() {
  if (!config.mcpUrl && !config.mcpCommand) return Promise.resolve(null);
  if (!mcpPromise) {
    mcpPromise = (async () => {
      const transport = config.mcpUrl
        ? new StreamableHTTPClientTransport(new URL(config.mcpUrl), {
            requestInit: config.mcpAuth ? { headers: { Authorization: config.mcpAuth } } : undefined,
          })
        : (() => {
            const [command, ...args] = config.mcpCommand.split(" ").filter(Boolean);
            return new StdioClientTransport({ command, args });
          })();
      const client = new Client({ name: "app-chatbot", version: "1.0.0" });
      transport.onclose = () => { mcpPromise = null; };
      await client.connect(transport);
      return client;
    })().catch((err) => {
      mcpPromise = null;
      throw err;
    });
  }
  return mcpPromise;
}

const mcpToOpenAITools = (tools) =>
  tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description || "", parameters: t.inputSchema || { type: "object", properties: {} } },
  }));

function mcpResultToText(result) {
  const text = (result.content || []).map((c) => (c.type === "text" ? c.text : JSON.stringify(c))).join("\n");
  const body = text || JSON.stringify(result.structuredContent ?? null);
  return result.isError ? `Tool error: ${body}` : body;
}

// =====================================================================
// The chat loop
// =====================================================================
const SCOPE_PROMPTS = {
  all: "The person chatting is an administrator and may see every profile.",
  own:
    "The person chatting is a logged-in user. The data contains ONLY their own profile (under your_profile). " +
    "If they ask about other people, politely explain that you can only help with their own profile.",
  public:
    "The person chatting is a public visitor. You only have the public display information shown in the data. " +
    "If they ask for anything else (contact details, private information) that is not in the data, say it isn't available here.",
};

export async function runChat(history, ds, principal, authHeader = "") {
  // Read-only own-profile tool is available only to authenticated users/admins.
  // Public visitors never get it, and the raw token is never given to the LLM.
  const canReadProfile =
    Boolean(authHeader) && ["user", "admin"].includes(principal.role);

  // MCP is optional: if it's down, keep answering from the JSON data
  let mcp = null;
  let mcpTools = [];
  if (config.mcpRoles.includes(principal.role)) {
    try {
      mcp = await getMcp();
      if (mcp) mcpTools = (await mcp.listTools()).tools;
    } catch (err) {
      console.error("MCP server unavailable, continuing without its tools:", err.message);
      mcp = null;
    }
  }

  let systemPrompt = config.botDescription + "\n\n" + SCOPE_PROMPTS[ds?.info.scope || principal.scope];
  const tools = [];

  if (canReadProfile) {
    tools.push(READ_PROFILE_TOOL);
    systemPrompt +=
      "\n\nUse get_profile_readonly when the user asks for their complete/current profile data. " +
      "Do not ask them for a password or authToken. For normal users it always returns only their own profile.";
  }

  if (ds) {
    if (ds.text.length <= config.maxInlineChars) {
      systemPrompt +=
        "\n\nAnswer questions using ONLY the JSON data below. If the answer is not in the data, " +
        "say you don't have that information. Never invent values.\n\nDATA:\n```json\n" + ds.text + "\n```";
    } else {
      tools.push(...DATA_TOOLS);
      systemPrompt +=
        `\n\nYou answer from a JSON dataset (${ds.info.count} ${ds.info.label}; fields: ${ds.info.fields.join(", ")}) ` +
        "that is too large to show here. Use search_data, filter_data and data_overview before answering. Answer ONLY " +
        "from what the tools return; if nothing relevant is found, say so. For counts, use total_matches.";
    }
  }
  if (mcp && mcpTools.length) {
    tools.push(...mcpToOpenAITools(mcpTools));
    systemPrompt += "\n\nYou can also use the app's live tools when the question needs current data or an action.";
  }

  const messages = [{ role: "system", content: systemPrompt }, ...history];
  const toolsUsed = [];

  for (let round = 0; round < config.maxToolRounds; round++) {
    const resp = await llm.chat.completions.create({
      model: config.model,
      messages,
      max_tokens: config.maxOutputTokens,
      ...(tools.length ? { tools } : {}),
    });
    const msg = resp.choices[0].message;
    messages.push(msg);
    if (!msg.tool_calls?.length) return { reply: msg.content ?? "", toolsUsed };

    for (const call of msg.tool_calls) {
      const name = call.function.name;
      let args = {};
      let output;
      try {
        args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
        const local = ds ? runDataTool(ds, name, args) : undefined;
        if (local !== undefined) output = clipText(JSON.stringify(local));
        else if (name === "get_profile_readonly" && canReadProfile) {
          output = await readProfileFromApi(args, authHeader, principal);
        } else if (mcp) {
          output = clipText(mcpResultToText(await mcp.callTool({ name, arguments: args })));
        } else output = `Unknown tool: ${name}`;
      } catch (err) {
        output = `Tool error: ${err.message}`;
      }
      toolsUsed.push({ tool: name, args });
      messages.push({ role: "tool", tool_call_id: call.id, content: output });
    }
  }
  return { reply: "Sorry, I couldn't finish that request (too many steps).", toolsUsed };
}

// =====================================================================
// Express router
// =====================================================================
function sendAuthError(res, err) {
  if (err instanceof AuthError) return res.status(err.status).json({ error: err.code, message: err.message });
  console.error(err);
  return res.status(500).json({ error: "server_error", message: "Something went wrong." });
}

export function createChatRouter() {
  if (config.dataFile || config.dataUrl) loadServerData();
  setInterval(cleanSessions, 10 * 60_000).unref();
  console.log(authEnabled ? "🔒 Token authentication is ON" : "🔓 Token authentication is OFF");

  const router = express.Router();
  router.use(express.json({ limit: `${config.maxDataMB}mb` }));

  // Is the bot ready for THIS person? Returns what they can see.
  router.get("/status", async (req, res) => {
    let principal;
    try { principal = await getPrincipal(req); } catch (err) { return sendAuthError(res, err); }
    const ready = server.status === "ready" || server.status === "none";
    res.json({
      ready,
      role: principal.role,
      info: ready && server.base ? viewFor(principal, server.base).info : null,
      error: ready ? null : server.error,
    });
  });

  // The app hands its JSON to the bot (Modes B and C). It is filtered by role just like server data.
  router.post("/session", async (req, res) => {
    let principal;
    try { principal = await getPrincipal(req); } catch (err) { return sendAuthError(res, err); }
    if (!config.allowClientData) return res.status(403).json({ error: "client_data_disabled" });
    if (req.body === undefined || typeof req.body !== "object") return res.status(400).json({ error: "Send JSON" });

    const id = crypto.randomUUID();
    const base = makeBase(req.body);
    sessions.set(id, { base, owner: principal.key, expires: Date.now() + config.sessionHours * 3600_000 });
    cleanSessions();
    res.json({ sessionId: id, role: principal.role, info: viewFor(principal, base).info });
  });

  router.post("/chat", async (req, res) => {
    let principal;
    try { principal = await getPrincipal(req); } catch (err) { return sendAuthError(res, err); }

    if (principal.scope === "public" && publicRateLimited(req.ip)) {
      return res.status(429).json({ error: "rate_limited", message: "Too many messages. Please wait a minute." });
    }
    const history = Array.isArray(req.body?.messages) ? req.body.messages : null;
    if (!history) return res.status(400).json({ error: "Body must be { messages: [...] }" });

    let base = server.base;
    if (req.body.sessionId) {
      const s = sessions.get(req.body.sessionId);
      if (!s) return res.status(410).json({ error: "session_expired" });
      if (s.owner !== principal.key) return res.status(403).json({ error: "session_not_yours" });
      s.expires = Date.now() + config.sessionHours * 3600_000;
      base = s.base;
    } else if (server.status === "loading") {
      return res.status(503).json({ error: "loading", message: "Data is still loading, please try again in a moment." });
    }

    const clean = history
      .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .map((m) => ({ role: m.role, content: clipText(m.content, 4000) }))
      .slice(-config.maxHistoryMessages);
    try {
      const ds = base ? viewFor(principal, base) : null;
      res.json(await runChat(clean, ds, principal, req.get("authorization") || ""));
    } catch (err) {
      console.error("chat error:", err);
      res.status(500).json({ error: "server_error", message: "The assistant is unavailable right now." });
    }
  });

  // Replace the server data (ADMIN_KEY header, or an admin token)
  router.post("/data", async (req, res) => {
    let isAdmin = Boolean(config.adminKey) && req.get("x-admin-key") === config.adminKey;
    if (!isAdmin && authEnabled) {
      try { isAdmin = (await getPrincipal(req)).role === "admin"; } catch { isAdmin = false; }
    }
    if (!isAdmin) return res.status(401).json({ error: "unauthorized" });
    if (req.body === undefined || typeof req.body !== "object") return res.status(400).json({ error: "Send JSON" });
    if (config.dataFile) {
      await fs.writeFile(config.dataFile, JSON.stringify(req.body, null, 2));
      server.mtime = (await fs.stat(config.dataFile)).mtimeMs;
    }
    server.base = makeBase(req.body);
    server.status = "ready";
    res.json({ ok: true, info: viewFor({ scope: "all", role: "admin" }, server.base).info });
  });

  return router;
}
