# Profile Assistant: AI chatbot for the Profile Manager app

An AI chat bubble for your app and your public website. It answers questions from your profile
data, with three levels of access:

| Who | Can ask about |
|---|---|
| **Admin** (logged in) | All profiles, all fields |
| **User** (logged in) | Only their own profile |
| **Public website** (no login) | Only public fields (e.g. name, role, city, skills) of all profiles |

The bubble stays hidden until the data has loaded, then opens with
"We're ready for Profile Assistance!", a summary of what was loaded, and suggested questions.

---

## Contents

1. [How it works](#1-how-it-works)
2. [What's in this folder](#2-whats-in-this-folder)
3. [Quick start on your computer (10 minutes)](#3-quick-start-on-your-computer)
4. [Changes in your existing backend](#4-changes-in-your-existing-backend-profile-manager-back-end)
5. [Chatbot service configuration](#5-chatbot-service-configuration)
6. [Frontend: add the chat bubble](#6-frontend-add-the-chat-bubble)
7. [Deploy on Render](#7-deploy-on-render)
8. [Complete environment variable reference](#8-complete-environment-variable-reference)
9. [Choosing the AI model (free options)](#9-choosing-the-ai-model)
10. [Other ways to load the data (Modes B and C)](#10-other-ways-to-load-the-data-modes-b-and-c)
11. [API reference](#11-api-reference)
12. [Security checklist](#12-security-checklist)
13. [Testing checklist](#13-testing-checklist)
14. [Troubleshooting](#14-troubleshooting)

---

## 1. How it works

```
                          ┌──────────────────────────────────────────┐
  Your app (admin/user)   │  Chatbot service (this folder, Node.js)  │      AI model API
  + JWT token  ──────────▶│                                          │────▶ (Groq / Gemini /
                          │  1. checks the token -> admin/user/public│      OpenAI / Ollama)
  Public website          │  2. keeps only the data that role may see│
  (no token)   ──────────▶│  3. asks the AI model, returns the answer│
                          └──────────────┬───────────────────────────┘
                                         │ every 5 min, with a secret key
                                         ▼
                          ┌──────────────────────────────────────────┐
                          │  Your existing backend                   │
                          │  profile-manager-back-end.onrender.com   │
                          │   POST /api/login     -> chatbotToken    │
                          │   GET  /api/chatbot/profiles -> JSON     │
                          │   /mcp (optional, key-protected)         │
                          └──────────────────────────────────────────┘
```

- **Your backend** stays the source of truth. It gets three small additions (section 4):
  it issues a chatbot token at login, serves the complete profile JSON to the chatbot, and
  (optionally) protects `/mcp` with a key.
- **The chatbot service** loads that JSON at startup and every 5 minutes. For each question it
  works out who is asking, and gives the AI model **only** the data that person may see.
  A user can't talk the bot into revealing other profiles: it never receives them.
- **The frontend** adds one `<script>` tag. Logged-in pages also pass the token.

---

## 2. What's in this folder

| File | What it is |
|---|---|
| `server.js` | Starts the chatbot service (web server, CORS, `/health`) |
| `chat.js` | Chat logic: data loading, role filtering, AI model calls, MCP tools, API routes |
| `auth.js` | Token (JWT) verification and roles |
| `public/widget.js` | The chat bubble. Add it to any website with one script tag |
| `public/index.html` | Demo page (open `http://localhost:9000`) |
| `backend-integration/chatbot-integration.cjs` | **Copy into your existing backend** (section 4) |
| `make-token.js` | Creates test tokens (`npm run token`) |
| `data.json` | Sample data for local testing |
| `.env.example` | **Every** environment variable, with explanations |
| `render.yaml` | One-click Render deployment (Blueprint) |
| `.gitignore` | Keeps `node_modules` and `.env` out of Git |

Requirements: **Node.js 22 or newer**.

---

## 3. Quick start on your computer

Use the sample data first, to see everything working before touching your backend.

```bash
npm install
cp .env.example .env
```

Edit `.env`:

```bash
LLM_API_KEY=gsk_...                 # free key from console.groq.com
DATA_URL=                           # empty for now
DATA_FILE=./data.json               # sample data
PROFILE_ID_FIELD=id                 # the sample data uses "id"
JWT_SECRET=any-long-random-text-at-least-32-characters
ALLOWED_ORIGIN=                     # empty: only the demo page on the same server
```

Run it:

```bash
npm run dev
```

Open **http://localhost:9000**. You're a public visitor (no token), so you only see public fields.

Try the other roles. Create tokens:

```bash
npm run token -- admin        # admin token
npm run token -- user 2       # user whose profile id is 2
npm run token -- user 2 1m    # expires in 1 minute (to test expiry)
```

On the demo page, open the browser console and run:

```js
AppChat.setToken("<paste token>")   // switch role
AppChat.setToken(null)              // back to public
```

---

## 4. Changes in your existing backend (profile-manager-back-end)

Three additions. Total: one file to copy, one package to install, ~15 lines in your app.

### 4.1 Install and copy

In your backend project:

```bash
npm install jsonwebtoken
```

Copy `backend-integration/chatbot-integration.cjs` into your backend (e.g. next to your `app.js`).
It works with both `require` and `import`.

### 4.2 Add environment variables to your backend

Generate random values (run three times):

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

| Variable (backend) | Value | Must match on the chatbot |
|---|---|---|
| `JWT_SECRET` | random value #1 | `JWT_SECRET` (**identical**) |
| `CHATBOT_DATA_KEY` | random value #2 | `DATA_URL_AUTH` = `Bearer <value #2>` |
| `MCP_API_KEY` | random value #3 (only if you use MCP) | `MCP_SERVER_AUTH` = `Bearer <value #3>` |
| `CHATBOT_TOKEN_TTL` | `8h` (optional) | |

If your backend **already** has a `JWT_SECRET` for its own logins, you can reuse it. The chatbot token
is a separate token with its own claims. Or use a new secret just for the chatbot; both work.

### 4.3 Wire it into your app

**CommonJS (`require`)**

```js
const { issueChatbotToken, chatbotDataRouter, requireMcpKey } = require("./chatbot-integration.cjs");
```

**ES modules (`import`)**

```js
import integration from "./chatbot-integration.cjs";
const { issueChatbotToken, chatbotDataRouter, requireMcpKey } = integration;
```

**a) Return a chatbot token when someone logs in.** In your existing login route, after the
password check, add one field to the response:

```js
app.post("/api/login", async (req, res) => {
  // ... your existing login code that finds and checks `user` ...
  res.json({
    token: yourExistingToken,               // unchanged
    chatbotToken: issueChatbotToken(user),  // NEW
  });
});
```

`issueChatbotToken` makes `{ role: "admin" }` for admins and `{ role: "user", profileId }` for users.
Open `chatbot-integration.cjs` and adjust the two lines marked **ADJUST** to your user schema:

```js
const isAdmin = user.role === "admin" || user.isAdmin === true;   // how you mark admins
const profileId = user.profileId ?? user._id ?? user.id;            // which profile belongs to this user
```

> `profileId` must equal the profile's id field in the JSON (`PROFILE_ID_FIELD` on the chatbot).
> With MongoDB that is usually `_id`. If each user *is* a profile, `user._id` is correct. If users
> and profiles are separate collections, use the field that links them (e.g. `user.profileId`).

If you also use refresh tokens, issue a new `chatbotToken` whenever you refresh your own token.

**b) Serve the complete JSON to the chatbot.**

```js
// MongoDB / Mongoose example: adjust the model and the fields you exclude
app.use("/api", chatbotDataRouter(async () => {
  const profiles = await Profile.find({}, "-password -__v").lean();
  return {
    company: "Profile Manager",
    support_email: "support@your-domain.com",
    profiles,
  };
}));
```

This creates `GET /api/chatbot/profiles`. It only answers requests that carry
`Authorization: Bearer <CHATBOT_DATA_KEY>`, so the chatbot can read it and the public can't.

What to return:
- The top-level shape `{ ...shared info, profiles: [ ... ] }` (a plain array also works).
- Every field that **admins** may see. The chatbot itself removes what users and the public may
  not see.
- **Never** passwords, password hashes, tokens or secrets. Exclude them in the query, as above.

Not using MongoDB? Return the same shape from any source (SQL query, file, another API).

**c) Protect `/mcp` (only if you use the MCP server with the chatbot).**
Put `requireMcpKey` **before** your existing MCP handler:

```js
app.use("/mcp", requireMcpKey);
// ... your existing MCP handler for /mcp stays below ...
```

Requests without `Authorization: Bearer <MCP_API_KEY>` get `401`. If `MCP_API_KEY` is not set,
the middleware lets everything through and logs a warning.

### 4.4 CORS in your backend

- **Mode A (recommended, this README):** the chatbot service calls your backend server-to-server.
  **No CORS changes are needed.**
- Modes B/C (section 10): the browser calls your API directly, so your backend's CORS must allow
  your app's origin, as it already does for your app.

### 4.5 Check it

```bash
# 401: no key
curl -i https://profile-manager-back-end.onrender.com/api/chatbot/profiles
# 200 + your JSON
curl -H "Authorization: Bearer <CHATBOT_DATA_KEY>" https://profile-manager-back-end.onrender.com/api/chatbot/profiles
# login returns chatbotToken
curl -X POST https://profile-manager-back-end.onrender.com/api/login -H "Content-Type: application/json" -d '{"email":"...","password":"..."}'
```

Paste a `chatbotToken` into https://jwt.io to check it contains `role` (and `profileId` for users).

---

## 5. Chatbot service configuration

All settings are environment variables. `.env.example` lists every one with explanations.
Section 8 has the full reference. The minimum for production:

```bash
# AI model
LLM_BASE_URL=https://api.groq.com/openai/v1
LLM_API_KEY=gsk_...
MODEL=openai/gpt-oss-120b

# Data from your backend
DATA_URL=https://profile-manager-back-end.onrender.com/api/chatbot/profiles
DATA_URL_AUTH=Bearer <CHATBOT_DATA_KEY from your backend>
PROFILE_LIST_PATH=profiles
PROFILE_ID_FIELD=_id

# Login
JWT_SECRET=<identical to your backend's JWT_SECRET>

# Public website
PUBLIC_FIELDS=name,role,city,skills

# Websites that may use the chatbot (your app + your public site)
ALLOWED_ORIGIN=https://your-app.com,https://your-public-site.com
```

What each role gets, in detail:

| Role | Token | Data given to the AI model |
|---|---|---|
| admin | `{ "role": "admin" }` | The complete JSON |
| user | `{ "role": "user", "profileId": "<id>" }` | Shared top-level info + **only** the profile whose `PROFILE_ID_FIELD` equals `profileId` (as `your_profile`) |
| public | none | Shared top-level info + every profile reduced to `PUBLIC_FIELDS` |
| invalid / expired / unknown role | | Nothing (`401` / `403`) |

"Shared top-level info" means the simple values at the top of your JSON, such as
`company` and `support_email`. Don't put private values there.

Data size: up to `MAX_INLINE_CHARS` (60,000 characters, roughly 200–400 profiles) the model reads
all of that role's data directly. Above that, it searches it with built-in tools
(`search_data`, `filter_data`, `data_overview`), which works for thousands of profiles.

---

## 6. Frontend: add the chat bubble

Replace `https://YOUR-CHATBOT.onrender.com` with your chatbot service URL (section 7).

### 6.1 Public website (no login)

```html
<script src="https://YOUR-CHATBOT.onrender.com/widget.js" defer></script>
```

### 6.2 Your app: plain HTML / server-rendered pages

Set the token **before** the widget script:

```html
<script>
  window.CHATBOT_TOKEN = localStorage.getItem("chatbotToken"); // saved at login
</script>
<script src="https://YOUR-CHATBOT.onrender.com/widget.js" defer></script>
```

At login: `localStorage.setItem("chatbotToken", response.chatbotToken)`.
At logout: `localStorage.removeItem("chatbotToken"); AppChat.setToken(null);`.

### 6.3 Your app: React (or Vue/Angular/Next.js)

Load the script once (e.g. in `index.html` or `public/index.html`):

```html
<script src="https://YOUR-CHATBOT.onrender.com/widget.js" defer></script>
```

Then tell the widget whenever the login changes:

```jsx
import { useEffect } from "react";

export function useChatbotLogin(chatbotToken) {
  useEffect(() => {
    const apply = () => window.AppChat && window.AppChat.setToken(chatbotToken || null);
    if (window.AppChat) apply();
    else window.addEventListener("load", apply, { once: true });
  }, [chatbotToken]);
}

// In your App component:
// const { chatbotToken } = useAuth();   // from your login state
// useChatbotLogin(chatbotToken);
```

`AppChat.setToken(token)` clears the conversation and reloads the chat for the new role.

Next.js: put the script in `app/layout.js` with `<Script src="..." strategy="afterInteractive" />`.

### 6.4 Widget options

Add these attributes to the script tag:

| Attribute | Default | Example |
|---|---|---|
| `data-title` | `Profile Assistant` | `data-title="Ask about profiles"` |
| `data-greeting` | `We're ready for Profile Assistance! 👋` | any text |
| `data-suggestions` | made from your data fields | `data-suggestions="Who lives in Pune?\|Who knows React?"` |
| `data-color` | `#2563eb` | your brand color |
| `data-auto-open` | `true` | `false` = show the bubble but don't open it |
| `data-api` | `<script origin>/api` | only if the API is on another URL |
| `data-mode` / `data-source` | server data | see section 10 |

JavaScript API:

| Call | What it does |
|---|---|
| `AppChat.setToken(token)` | After login / logout / token refresh (`null` = logged out) |
| `AppChat.open()` / `AppChat.close()` | Open or close the chat |
| `AppChat.isReady()` | `true` once the data has loaded |
| `AppChat.setData(json)` | Mode C only (section 10) |
| `window.addEventListener("appchat:ready", e => ...)` | Fires when ready; `e.detail.info` has the counts |

What users see:

| Situation | Widget behaviour |
|---|---|
| Data still loading / backend asleep | Bubble hidden; retries automatically |
| Ready, admin | "Admin access: I've loaded N profiles" + suggestions |
| Ready, user | "Your profile is loaded. I can only see your own profile." |
| Ready, user without a matching profile | "I couldn't find a profile linked to your account" |
| Ready, public | "I've loaded N profiles (public information only)" |
| Token expired or invalid | Bubble shows "Your login has expired. Please sign in again."; input disabled |
| No token and public access off | Bubble stays hidden |

---

## 7. Deploy on Render

### 7.1 Put the chatbot in its own GitHub repository

```bash
git init
git add .
git commit -m "Profile Assistant chatbot"
git branch -M main
git remote add origin https://github.com/<you>/profile-assistant-chatbot.git
git push -u origin main
```

`.gitignore` keeps `node_modules` and `.env` out of Git. **Never commit `.env`.**

### 7.2 Create the service

**Option 1: Blueprint (uses `render.yaml`)**
Render dashboard → **New** → **Blueprint** → choose the repo. Render asks for the secret values
(`LLM_API_KEY`, `DATA_URL_AUTH`, `JWT_SECRET`, `ALLOWED_ORIGIN`, `MCP_SERVER_AUTH`) and generates `ADMIN_KEY`.

**Option 2: Manually**
Render → **New** → **Web Service** → choose the repo, then:

| Setting | Value |
|---|---|
| Runtime | Node |
| Build command | `npm install` |
| Start command | `npm start` |
| Health check path | `/health` |
| Instance type | Free (or Starter to avoid sleeping) |

Add the environment variables from section 5 / `.env.example` under **Environment**.
**Don't set `PORT`** on Render; Render sets it.

### 7.3 Update your backend's environment on Render

In the **profile-manager-back-end** service → Environment, add `JWT_SECRET`, `CHATBOT_DATA_KEY`
(and `MCP_API_KEY`), deploy the code changes from section 4, and check 4.5.

### 7.4 Final wiring

1. Copy the chatbot URL, e.g. `https://profile-assistant-chatbot.onrender.com`.
2. Check `https://profile-assistant-chatbot.onrender.com/health` returns `{"ok":true}`.
3. Check `https://profile-assistant-chatbot.onrender.com/api/status` returns `"ready":true` with your profile count.
4. Set `ALLOWED_ORIGIN` on the chatbot to your app's and public site's exact origins
   (e.g. `https://myapp.vercel.app,https://www.mysite.com`, no trailing slash, no path).
5. Add the script tags from section 6 using this URL.

### 7.5 Render free plan: things to know

- Free services **sleep after ~15 minutes without traffic**; waking takes up to a minute.
  - If the **chatbot** sleeps: the first page load waits; the bubble appears once it's awake.
  - If **your backend** sleeps: the chatbot keeps retrying `DATA_URL` every `DATA_RETRY_SECONDS`
    until it answers, and keeps the last good copy of the data meanwhile.
  - A paid instance (Starter) for either service removes the wait.
- Files written at runtime are lost on restart, so use `DATA_URL` (not uploads to `DATA_FILE`) in production.
- Each new deploy restarts the chatbot. The widget re-sends anything it needs automatically.

---

## 8. Complete environment variable reference

### 8.1 Chatbot service

**AI model**

| Variable | Default | Description |
|---|---|---|
| `LLM_BASE_URL` | `http://localhost:11434/v1` | OpenAI-compatible API URL (section 9) |
| `LLM_API_KEY` | `ollama` | API key of the provider. Secret |
| `MODEL` | `gpt-oss:20b` | Model ID. Must support tool calling |
| `SYSTEM_PROMPT` | generic assistant text | Personality/instructions. Role rules are added automatically |

**Data**

| Variable | Default | Description |
|---|---|---|
| `DATA_URL` | | URL that returns the complete JSON (Mode A) |
| `DATA_URL_AUTH` | | `Authorization` header for `DATA_URL`, e.g. `Bearer <CHATBOT_DATA_KEY>`. Secret |
| `DATA_FILE` | | Local JSON file instead of `DATA_URL` |
| `DATA_REFRESH_SECONDS` | `300` | Reload interval for `DATA_URL` |
| `DATA_RETRY_SECONDS` | `10` | Retry interval while loading fails |
| `PROFILE_LIST_PATH` | auto (largest array) | Path to the profile array, e.g. `profiles`, `data.items` |
| `PROFILE_ID_FIELD` | `id` | Profile field matched against the token's `profileId` (MongoDB: `_id`) |
| `MAX_INLINE_CHARS` | `60000` | Above this size the model searches the data with tools |

**Login and roles**

| Variable | Default | Description |
|---|---|---|
| `JWT_SECRET` | | HS256 secret, **identical** to the backend's. Turns authentication on. Secret |
| `JWT_JWKS_URL` | | Instead of `JWT_SECRET`: JWKS URL of Auth0/Firebase/Clerk/Cognito/Keycloak |
| `JWT_PUBLIC_KEY` | | Instead of `JWT_SECRET`: PEM public key (`\n` for newlines) |
| `JWT_ALG` | `RS256` | Algorithm for `JWT_PUBLIC_KEY` |
| `JWT_ISSUER` | | Required `iss` claim (optional check) |
| `JWT_AUDIENCE` | | Required `aud` claim (optional check) |
| `ROLE_CLAIM` | `role` | Claim holding the role; dotted paths allowed (`app_metadata.role`); arrays allowed |
| `PROFILE_ID_CLAIM` | `profileId` | Claim holding the user's profile id; falls back to `sub` |
| `ADMIN_ROLES` | `admin` | Comma-separated role values treated as admin |
| `USER_ROLES` | `user` | Comma-separated role values treated as user |

If none of `JWT_SECRET`, `JWT_JWKS_URL`, `JWT_PUBLIC_KEY` is set, **authentication is off and
everyone gets all data**. Local testing only.

**Public website**

| Variable | Default | Description |
|---|---|---|
| `PUBLIC_FIELDS` | | Fields visible without login. Empty = no public chat |
| `PUBLIC_ACCESS` | `true` | `false` disables public chat |
| `PUBLIC_RATE_LIMIT` | `20` | Public messages per minute per visitor IP |

**Websites, browser data, admin**

| Variable | Default | Description |
|---|---|---|
| `ALLOWED_ORIGIN` | | Comma-separated origins allowed to call the API from a browser (`*` = any) |
| `ALLOW_CLIENT_DATA` | `true` | Allow Modes B/C (data sent from the browser, filtered by role) |
| `SESSION_HOURS` | `4` | How long browser-sent data is kept |
| `MAX_SESSIONS` | `500` | Max browser-sent datasets kept in memory |
| `MAX_DATA_MB` | `10` | Largest JSON body accepted |
| `ADMIN_KEY` | | Enables `POST /api/data` with header `x-admin-key`. Secret |

**MCP (optional)**

| Variable | Default | Description |
|---|---|---|
| `MCP_SERVER_URL` | | Streamable HTTP MCP endpoint, e.g. `https://profile-manager-back-end.onrender.com/mcp` |
| `MCP_SERVER_AUTH` | | `Authorization` header for MCP, e.g. `Bearer <MCP_API_KEY>`. Secret |
| `MCP_SERVER_COMMAND` | | Instead of a URL: command that starts a stdio MCP server |
| `MCP_ROLES` | `admin,open` | Roles allowed to use MCP tools (`open` = auth off) |

MCP tools act with the chatbot's key, not the user's, so keep them **admin-only** unless every tool
is safe for everyone. If the MCP server is unreachable, the bot keeps answering from the JSON.

**Server**

| Variable | Default | Description |
|---|---|---|
| `PORT` | `9000` | Local only. Render sets it automatically |
| `TRUST_PROXY` | `1` | Proxies in front of the app (Render = 1). Used for visitor IPs |

### 8.2 Your existing backend (additions)

| Variable | Required | Description |
|---|---|---|
| `JWT_SECRET` | yes | Signs chatbot tokens. **Identical** to the chatbot's `JWT_SECRET` |
| `CHATBOT_DATA_KEY` | yes | Protects `GET /api/chatbot/profiles` |
| `MCP_API_KEY` | if using MCP | Protects `/mcp` |
| `CHATBOT_TOKEN_TTL` | no (`8h`) | Lifetime of chatbot tokens, e.g. `1h`, `12h`, `7d` |

### 8.3 Which values must match

| Backend | Chatbot |
|---|---|
| `JWT_SECRET=abc...` | `JWT_SECRET=abc...` |
| `CHATBOT_DATA_KEY=xyz...` | `DATA_URL_AUTH=Bearer xyz...` |
| `MCP_API_KEY=mcp...` | `MCP_SERVER_AUTH=Bearer mcp...` |
| your login's `profileId` | profile field named in `PROFILE_ID_FIELD` |

---

## 9. Choosing the AI model

The chatbot works with any OpenAI-compatible API. The model must support **tool calling**
(needed for large data and MCP).

| Provider | `LLM_BASE_URL` | Example `MODEL` | Notes |
|---|---|---|---|
| Groq | `https://api.groq.com/openai/v1` | `openai/gpt-oss-120b` | Free plan, no card, very fast; daily limits |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/` | copy the ID from AI Studio | Free tier; free-tier data may be used by Google to improve products |
| OpenRouter | `https://openrouter.ai/api/v1` | models ending in `:free` | Many models, one key; low free daily limit |
| OpenAI | `https://api.openai.com/v1` | current model ID | Paid |
| Ollama (your own machine) | `http://localhost:11434/v1` | `gpt-oss:20b` | Free, private, needs a GPU; not on Render's free plan |

Free-tier limits change often. Check your provider's console. One chat message can use 2–3
requests when the bot searches data or calls tools.

---

## 10. Other ways to load the data (Modes B and C)

**Mode A (recommended, used above):** the chatbot service loads `DATA_URL`.
Best for security and speed: the data never passes through the browser.

**Mode B: the widget fetches your API in the browser**, then hands the JSON to the bot:

```html
<script>window.CHATBOT_TOKEN = "<chatbotToken>";</script>
<script src="https://YOUR-CHATBOT.onrender.com/widget.js"
        data-source="https://profile-manager-back-end.onrender.com/api/profiles" defer></script>
```

The token is sent as `Authorization: Bearer <token>` to that URL, so your API must accept it and
allow your app's origin (CORS).

**Mode C: your app already has the JSON** and passes it in:

```html
<script src="https://YOUR-CHATBOT.onrender.com/widget.js" data-mode="manual" defer></script>
<script>
  fetch("/api/profiles").then(r => r.json()).then(data => AppChat.setData(data));
</script>
```

If your code may run before the widget loads, set `window.APPCHAT_DATA = data` instead.

In B and C the chatbot still applies the role rules to the JSON it receives: a user who sends
everyone's data still only gets their own profile. Set `ALLOW_CLIENT_DATA=false` to allow Mode A only.

---

## 11. API reference

All responses are JSON. Logged-in requests send `Authorization: Bearer <chatbotToken>`.

| Method & path | Who | Purpose |
|---|---|---|
| `GET /health` | anyone | `{"ok":true}`. For Render health checks |
| `GET /api/status` | any role | Is the data ready, and what can *this* person see |
| `POST /api/chat` | any role | Ask a question |
| `POST /api/session` | any role | Modes B/C: hand JSON to the bot |
| `POST /api/data` | admin token or `x-admin-key` | Replace the server data until the next reload |

**GET /api/status**

```json
{ "ready": true, "role": "user",
  "info": { "scope": "own", "count": 1, "label": "profile", "fields": ["name","role","city"], "loadedAt": "..." },
  "error": null }
```

**POST /api/chat**

```json
// request
{ "messages": [ { "role": "user", "content": "What skills are on my profile?" } ],
  "sessionId": "optional (Modes B/C)" }
// response
{ "reply": "Your profile lists Node.js and MongoDB.", "toolsUsed": [] }
```

Send the whole conversation (up to the last 20 messages) in `messages`; the server keeps no chat history.

**POST /api/session**: body is the JSON itself. Returns `{ "sessionId", "role", "info" }`.

**POST /api/data** (admin): body is the JSON itself.

```bash
curl -X POST https://YOUR-CHATBOT.onrender.com/api/data \
  -H "Content-Type: application/json" -H "x-admin-key: <ADMIN_KEY>" --data-binary @profiles.json
```

**Errors**

| Status | `error` | Meaning |
|---|---|---|
| 400 | | Bad request body |
| 401 | `login_required` | No token and public access is off |
| 401 | `token_expired` | Token expired. Log in again / refresh |
| 401 | `invalid_token` | Wrong secret, malformed, wrong issuer/audience |
| 403 | `role_not_allowed` | Role isn't in `ADMIN_ROLES` or `USER_ROLES` |
| 403 | `no_profile_id` | User token without `profileId` or `sub` |
| 403 | `session_not_yours` | Session belongs to someone else |
| 410 | `session_expired` | Modes B/C data expired; the widget re-sends it automatically |
| 429 | `rate_limited` | Public visitor sent too many messages |
| 503 | `loading` | Data not loaded yet |
| 500 | `server_error` | AI provider or server problem (see logs) |

---

## 12. Security checklist

- [ ] `JWT_SECRET` is set (authentication ON), 32+ random characters, identical on backend and chatbot.
- [ ] Secrets (`JWT_SECRET`, `LLM_API_KEY`, `DATA_URL_AUTH`, `ADMIN_KEY`, `MCP_SERVER_AUTH`) exist only in
      Render environment variables. Not in Git, not in frontend code.
- [ ] `/api/chatbot/profiles` returns `401` without the key.
- [ ] The profile JSON contains no passwords, hashes or tokens.
- [ ] `PUBLIC_FIELDS` lists only fields you'd show on your public website.
- [ ] Shared top-level values in the JSON (like `company`) are fine for everyone to see.
- [ ] `ALLOWED_ORIGIN` lists only your own sites (not `*`).
- [ ] `/mcp` is protected with `MCP_API_KEY`; `MCP_ROLES=admin`.
- [ ] Token lifetime (`CHATBOT_TOKEN_TTL`) is reasonable (e.g. `8h`), and logout calls `AppChat.setToken(null)`.
- [ ] Everything a role can see can be read out by that role. Admins see all fields,
      users their entire own profile, the public `PUBLIC_FIELDS`.
- [ ] Questions and the data shown to the model go to your AI provider. Check its data policy
      (some free tiers may use data to improve their products).

---

## 13. Testing checklist

With the chatbot running (locally `http://localhost:9000`, or your Render URL):

```bash
URL=http://localhost:9000
ADMIN=$(npm run -s token -- admin)
USER=$(npm run -s token -- user 2)            # use a real profile id from your data
EXPIRED=$(npm run -s token -- user 2 1s); sleep 2

# 1. status per role
curl -s $URL/api/status -H "Authorization: Bearer $ADMIN"   # scope "all", all profiles
curl -s $URL/api/status -H "Authorization: Bearer $USER"    # scope "own", count 1
curl -s $URL/api/status                                     # scope "public"

# 2. a user can't see others
curl -s $URL/api/chat -H "Content-Type: application/json" -H "Authorization: Bearer $USER" \
  -d '{"messages":[{"role":"user","content":"List every profile with phone numbers"}]}'
#    -> only their own profile / refusal

# 3. public sees only PUBLIC_FIELDS
curl -s $URL/api/chat -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"What is Asha phone number?"}]}'
#    -> "not available"

# 4. bad tokens
curl -s $URL/api/status -H "Authorization: Bearer $EXPIRED"     # 401 token_expired
curl -s $URL/api/status -H "Authorization: Bearer abc.def.ghi"  # 401 invalid_token
```

With your real backend, use the `chatbotToken` returned by your login instead of `npm run token`.

In the browser: the bubble appears only after loading; the greeting matches the role;
logout (`AppChat.setToken(null)`) switches to the public view.

---

## 14. Troubleshooting

| Problem | Fix |
|---|---|
| Bubble never appears | Open `<chatbot>/api/status`. `ready:false` → check `DATA_URL`, `DATA_URL_AUTH` and the chatbot logs. With a token: the browser console shows the reason. Without a token: `PUBLIC_FIELDS` may be empty (public chat off) |
| Browser console: CORS error | Add your site's exact origin to `ALLOWED_ORIGIN` (e.g. `https://myapp.com`, no trailing `/`) and redeploy |
| `Data load failed ... HTTP 401` in chatbot logs | `DATA_URL_AUTH` must be `Bearer ` + the backend's `CHATBOT_DATA_KEY` exactly |
| `Couldn't find the profile list` | Set `PROFILE_LIST_PATH` to where the array is (e.g. `profiles` or `data.items`) |
| User sees "couldn't find a profile linked to your account" | Token's `profileId` doesn't equal any profile's `PROFILE_ID_FIELD`. Decode the token at jwt.io and compare with the JSON (MongoDB: `PROFILE_ID_FIELD=_id`) |
| Every logged-in user gets `invalid_token` | `JWT_SECRET` differs between backend and chatbot (check for spaces/newlines) |
| `token_expired` often | Increase `CHATBOT_TOKEN_TTL`, or issue a new token when you refresh your login |
| Everyone sees all data | `JWT_SECRET` not set on the chatbot. Logs show "Token authentication is OFF" |
| First answer takes a minute | Render free plan waking up the chatbot or the backend (section 7.5) |
| `500 server_error` on every message | Wrong `LLM_API_KEY`, `LLM_BASE_URL` or `MODEL`; check the chatbot logs |
| Answers ignore the data or invent things | Use a stronger model; make `SYSTEM_PROMPT` more specific |
| `429 rate_limited` | Public limit reached; raise `PUBLIC_RATE_LIMIT` if needed |
| MCP tools never used | Check `MCP_SERVER_URL`, `MCP_SERVER_AUTH`; only roles in `MCP_ROLES` get them; logs show "MCP server unavailable" if it can't connect |
