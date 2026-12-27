/*
 * Profile Assistant chat widget. Add ONE script tag to your app.
 *
 * The bubble stays hidden while the data loads. When the data is ready it appears,
 * opens, and greets the user with what was loaded and some example questions.
 *
 * ── Where the data comes from (pick one) ─────────────────────────────────────
 *
 * A) The chatbot server loads it (DATA_URL / DATA_FILE on the server):
 *      <script src="https://YOUR-CHATBOT/widget.js" defer></script>
 *
 * B) The widget calls your API itself, then hands the JSON to the bot:
 *      <script src="https://YOUR-CHATBOT/widget.js"
 *              data-source="https://your-api.com/profiles" defer></script>
 *    (window.CHATBOT_TOKEN, if set, is sent as "Authorization: Bearer <token>")
 *
 * C) Your app already called its API and has the JSON. Pass it in:
 *      <script src="https://YOUR-CHATBOT/widget.js" data-mode="manual" defer></script>
 *      ...
 *      const data = await fetch("/api/profiles").then(r => r.json());
 *      AppChat.setData(data);   // bot appears once the data is loaded
 *
 * ── Login (roles) ─────────────────────────────────────────────────────────────
 *   Admin / user pages: set window.CHATBOT_TOKEN = "<JWT from your backend>" before this
 *   script, or call AppChat.setToken(jwt) after login. Public pages: no token.
 *
 * ── Options (all optional) ──────────────────────────────────────────────────
 *   data-title        "Profile Assistant"
 *   data-greeting     "We're ready for Profile Assistance!"
 *   data-suggestions  "Who lives in Pune?|Who knows React?|How many profiles are there?"
 *   data-color        "#2563eb"
 *   data-auto-open    "true" | "false"   open the chat when ready (default true)
 *   data-api          base URL of the chatbot API (default: <this script's origin>/api)
 *
 * ── JavaScript API ───────────────────────────────────────────────────────────
 *   AppChat.setData(json)  give / replace the data (mode C, or to refresh)
 *   AppChat.setToken(token) call after login / logout / token refresh (null = logged out)
 *   AppChat.open() / AppChat.close()
 *   AppChat.hide() / AppChat.show()  hide or reveal the whole widget host
 *   AppChat.isReady()
 *   window.addEventListener("appchat:ready", e => console.log(e.detail))  // { info }
 */
(function () {
  if (window.AppChat) return;

  var script = document.currentScript || document.querySelector('script[src*="widget.js"]');
  var attr = function (n, d) { var v = script && script.getAttribute(n); return v === null || v === undefined || v === "" ? d : v; };
  var API = attr("data-api", new URL(script.src, location.href).origin + "/api").replace(/\/$/, "");
  var AVATAR = new URL("assistant-avatar.png", script.src).href;
  var TITLE = attr("data-title", "Profile Assistant");
  var GREETING = attr("data-greeting", "We're ready for Profile Assistance! 👋");
  var COLOR = attr("data-color", "#2563eb");
  var AUTO_OPEN = attr("data-auto-open", "true") !== "false";
  var SOURCE = attr("data-source", "");
  var MODE = SOURCE ? "source" : attr("data-mode", "server");
  var SUGGESTIONS = attr("data-suggestions", "").split("|").map(function (s) { return s.trim(); }).filter(Boolean);

  var state = { gen: 0, ready: false, info: null, sessionId: null, data: null, history: [], busy: false, greeted: false };
  var queue = []; // setData calls made before the page finished loading

  // ---------------------------------------------------------------- UI
  var host, root, panel, log, form, input, sendBtn, bubble, launcher;

  function buildUI() {
    host = document.createElement("div");
    host.dataset.appchatHost = "true";
    host.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:2147483000;";
    document.body.appendChild(host);
    root = host.attachShadow({ mode: "open" });
    root.innerHTML =
      "<style>" +
      ":host{all:initial}*{box-sizing:border-box;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}" +
      ".launcher{position:relative;width:62px;height:62px;margin-left:auto;display:none;align-items:center;justify-content:center}" +
      ".launcher.show{display:flex}" +
      ".ring{position:absolute;inset:0;border-radius:50%;background:" + COLOR + ";opacity:.35;transform:scale(1);animation:pulse 2.4s ease-out infinite;pointer-events:none}" +
      ".ring.r2{animation-delay:.8s}.ring.r3{animation-delay:1.6s}" +
      ".bubble{position:relative;z-index:2;width:58px;height:58px;border-radius:50%;border:0;padding:0;overflow:hidden;background:linear-gradient(135deg," + COLOR + ",#35d0c7);color:#fff;cursor:pointer;" +
      "box-shadow:0 10px 28px rgba(0,0,0,.28),0 0 0 0 rgba(0,0,0,0);display:flex;align-items:center;justify-content:center;animation:pop .35s ease-out,glow 2.4s ease-in-out infinite}" +
      ".bubble:hover{transform:scale(1.04)}.bubble:active{transform:scale(.98)}" +
      ".bubble .avatar{width:100%;height:100%;display:block;object-fit:cover;pointer-events:none}" +
      ".launcher.open .ring{animation:none;opacity:0}" +
      ".launcher.open .bubble{animation:none}" +
      "@keyframes pop{from{transform:scale(0);opacity:0}to{transform:scale(1);opacity:1}}" +
      "@keyframes pulse{0%{transform:scale(1);opacity:.35}70%{transform:scale(1.85);opacity:0}100%{transform:scale(1.85);opacity:0}}" +
      "@keyframes glow{0%,100%{box-shadow:0 10px 28px rgba(0,0,0,.28),0 0 0 0 rgba(53,208,199,.0)}50%{box-shadow:0 12px 30px rgba(0,0,0,.3),0 0 18px 4px rgba(53,208,199,.35)}}" +
      ".panel{position:absolute;right:0;bottom:0;z-index:3;display:none;flex-direction:column;width:min(380px,calc(100vw - 40px));" +
      "height:min(560px,calc(100vh - 40px));height:min(560px,calc(100dvh - 40px));" +
      "background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.25);overflow:hidden}" +
      ".panel.open{display:flex}" +
      ".head{flex-shrink:0;background:" + COLOR + ";color:#fff;padding:14px 16px;display:flex;justify-content:space-between;align-items:center}" +
      ".head .t{font-weight:600;font-size:15px}.head .s{font-size:12px;opacity:.85;margin-top:2px}" +
      ".head button{background:none;border:0;color:#fff;font-size:22px;cursor:pointer;line-height:1}" +
      ".log{flex:1;min-height:0;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:8px;background:#fafafa}" +
      ".msg{max-width:88%;padding:9px 12px;border-radius:14px;font-size:14px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word}" +
      ".user{align-self:flex-end;background:" + COLOR + ";color:#fff;border-bottom-right-radius:4px}" +
      ".bot{align-self:flex-start;background:#fff;color:#18181b;border:1px solid #e4e4e7;border-bottom-left-radius:4px}" +
      ".typing{color:#71717a;font-style:italic}" +
      ".info{align-self:flex-start;font-size:12px;color:#52525b;background:#eef2ff;border-radius:10px;padding:8px 10px;max-width:88%}" +
      ".chips{display:flex;flex-wrap:wrap;gap:6px;align-self:flex-start;max-width:100%}" +
      ".chip{border:1px solid " + COLOR + ";color:" + COLOR + ";background:#fff;border-radius:999px;padding:6px 10px;font-size:13px;cursor:pointer}" +
      ".chip:hover{background:" + COLOR + ";color:#fff}" +
      "form{flex-shrink:0;display:flex;gap:8px;padding:10px;border-top:1px solid #e4e4e7;background:#fff}" +
      "input{flex:1;padding:10px 12px;border:1px solid #d4d4d8;border-radius:10px;font-size:14px;outline:none}" +
      "input:focus{border-color:" + COLOR + "}" +
      ".send{flex-shrink:0;width:42px;padding:0;border:0;border-radius:10px;background:" + COLOR + ";color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:filter .15s,transform .1s}" +
      ".send:hover:not(:disabled){filter:brightness(1.08)}" +
      ".send:active:not(:disabled){transform:scale(.95)}" +
      ".send svg{width:19px;height:19px;display:block}" +
      ".send:disabled{opacity:.5;cursor:default}" +
      "</style>" +
      '<div class="panel" role="dialog">' +
      '  <div class="head"><div><div class="t"></div><div class="s"></div></div><button class="close" aria-label="Close">&times;</button></div>' +
      '  <div class="log" aria-live="polite"></div>' +
      '  <form><input placeholder="Ask about the profiles…" autocomplete="off" aria-label="Message"><button class="send" type="submit" aria-label="Send message" title="Send"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><path d="M22 2 15 22 11 13 2 9 22 2z"/></svg></button></form>' +
      "</div>" +
      '<div class="launcher" aria-hidden="false">' +
      '  <span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span>' +
      '  <button class="bubble" aria-label="Open AI assistant">' +
      '    <img class="avatar" src="' + AVATAR + '" alt="" draggable="false">' +
      '  </button>' +
      '</div>';

    panel = root.querySelector(".panel");
    log = root.querySelector(".log");
    form = root.querySelector("form");
    input = root.querySelector("input");
    sendBtn = root.querySelector(".send");
    bubble = root.querySelector(".bubble");
    launcher = root.querySelector(".launcher");
    root.querySelector(".t").textContent = TITLE;
    panel.setAttribute("aria-label", TITLE);

    bubble.addEventListener("click", function () { panel.classList.contains("open") ? close() : open(); });
    root.querySelector(".close").addEventListener("click", close);
    form.addEventListener("submit", function (e) { e.preventDefault(); ask(input.value); });
  }

  function add(text, cls) {
    var div = document.createElement("div");
    div.className = cls === "info" ? "info" : "msg " + cls;
    div.textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
    return div;
  }

  function addChips(list) {
    if (!list.length) return;
    var wrap = document.createElement("div");
    wrap.className = "chips";
    list.forEach(function (q) {
      var b = document.createElement("button");
      b.className = "chip";
      b.type = "button";
      b.textContent = q;
      b.addEventListener("click", function () { wrap.remove(); ask(q); });
      wrap.appendChild(b);
    });
    log.appendChild(wrap);
    log.scrollTop = log.scrollHeight;
  }

  function open() { panel.classList.add("open"); if (launcher) launcher.classList.add("open"); input.focus(); }
  function close() { panel.classList.remove("open"); if (launcher) launcher.classList.remove("open"); }

  // ---------------------------------------------------------------- ready
  function fmtTime(iso) {
    try { return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; }
  }

  function defaultSuggestions(info) {
    var label = (info && info.label) || "records";
    if (info && info.scope === "own") return ["Summarize my profile", "What skills are on my profile?", "What's missing from my profile?"];
    var out = ["How many " + label + " are there?"];
    if (info && info.fields) {
      if (info.fields.indexOf("city") !== -1) out.push("Which cities are the " + label + " from?");
      if (info.fields.indexOf("skills") !== -1) out.push("Who knows React?");
      if (info.fields.indexOf("role") !== -1) out.push("List everyone by role");
    }
    return out.slice(0, 3);
  }

  // "1 profile" instead of "1 profiles"
  function countLabel(info) {
    var label = info.label || "records";
    if (info.count === 1) {
      if (/ies$/i.test(label)) label = label.slice(0, -3) + "y";
      else if (/s$/i.test(label) && !/ss$/i.test(label)) label = label.slice(0, -1);
    }
    return info.count + " " + label;
  }

  function headerText(info) {
    if (!info) return "Online";
    if (info.scope === "own") return (info.count ? "Your profile" : "Profile not found") + " · " + fmtTime(info.loadedAt);
    if (info.scope === "public") return countLabel(info) + " · public info";
    if (state.role === "admin") return "Admin · " + countLabel(info) + " · " + fmtTime(info.loadedAt);
    return countLabel(info) + " loaded · " + fmtTime(info.loadedAt);
  }

  function infoLine(info) {
    var line;
    if (info.scope === "own") {
      if (!info.count) return "⚠️ I couldn't find a profile linked to your account. Please contact support.";
      line = "🔒 Your profile is loaded. I can only see your own profile.";
    } else if (info.scope === "public") {
      line = "📋 I've loaded " + countLabel(info) + " (public information only).";
    } else {
      line = (state.role === "admin" ? "🛡️ Admin access: " : "📋 ") + "I've loaded " + countLabel(info) + ".";
    }
    if (info.fields && info.fields.length) line += "\nYou can ask about: " + info.fields.join(", ") + ".";
    return line;
  }

  function becomeReady(info) {
    state.ready = true;
    state.blocked = false;
    state.info = info || null;
    root.querySelector(".s").textContent = headerText(info);
    input.disabled = false;
    sendBtn.disabled = false;

    if (!state.greeted) {
      state.greeted = true;
      add(GREETING, "bot");
      if (info) add(infoLine(info), "info");
      if (!info || info.scope !== "own" || info.count) addChips(SUGGESTIONS.length ? SUGGESTIONS : defaultSuggestions(info));
    } else if (info) {
      add("🔄 Data updated: " + countLabel(info) + " loaded.", "info");
    }

    (launcher || bubble).classList.add("show");
    if (AUTO_OPEN) open();
    try { window.dispatchEvent(new CustomEvent("appchat:ready", { detail: { info: info } })); } catch (e) {}
  }

  // ---------------------------------------------------------------- data loading
  function authHeaders() {
    var h = { "Content-Type": "application/json" };
    if (window.CHATBOT_TOKEN) h.Authorization = "Bearer " + window.CHATBOT_TOKEN;
    return h;
  }

  // Login missing, expired or not allowed. With a token: tell the user. Without: stay hidden.
  function authProblem(status, d) {
    if (status !== 401 && status !== 403) return false;
    state.ready = false;
    if (!window.CHATBOT_TOKEN) {
      console.info("[AppChat] assistant not available without login:", d && d.message);
      return true;
    }
    if (!state.blocked) {
      state.blocked = true;
      root.querySelector(".s").textContent = "Sign-in needed";
      add((d && d.message) || "Please sign in again to use the assistant.", "bot");
    }
    input.disabled = true;
    sendBtn.disabled = true;
    (launcher || bubble).classList.add("show");
    return true;
  }

  function createSession(json) {
    return fetch(API + "/session", { method: "POST", headers: authHeaders(), body: JSON.stringify(json) })
      .then(function (r) {
        return r.json().then(function (d) {
          if (authProblem(r.status, d)) { var e = new Error("auth"); e.auth = true; throw e; }
          if (!r.ok) throw new Error(d.message || d.error || "Upload failed");
          return d;
        });
      })
      .then(function (d) { state.sessionId = d.sessionId; state.role = d.role; return d.info; });
  }

  function setData(json) {
    if (!root) { queue.push(json); return Promise.resolve(); }
    state.data = json;
    return createSession(json).then(becomeReady).catch(function (err) {
      if (!err.auth) console.error("[AppChat] could not load data:", err);
    });
  }

  // Call after login / logout / token refresh. Resets the conversation and reloads for the new role.
  function setToken(token) {
    if (token) window.CHATBOT_TOKEN = token;
    else delete window.CHATBOT_TOKEN;
    if (!root) return;
    state.gen++;
    state.ready = false; state.blocked = false; state.greeted = false;
    state.sessionId = null; state.history = []; state.role = null;
    log.innerHTML = "";
    close();
    (launcher || bubble).classList.remove("show");
    if (MODE === "manual" || window.APPCHAT_DATA) { if (state.data || window.APPCHAT_DATA) setData(state.data || window.APPCHAT_DATA); }
    else if (MODE === "source") loadFromSource(0);
    else waitForServer(0);
  }

  function loadFromSource(attempt, gen) {
    if (gen === undefined) gen = state.gen;
    if (gen !== state.gen) return;
    var headers = {};
    if (window.CHATBOT_TOKEN) headers.Authorization = "Bearer " + window.CHATBOT_TOKEN;
    fetch(SOURCE, { headers: headers })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (json) { if (gen === state.gen) return setData(json); })
      .catch(function (err) {
        if (gen !== state.gen) return;
        var wait = Math.min(30000, 3000 * Math.pow(2, attempt)); // 3s, 6s, 12s, 24s, 30s...
        console.warn("[AppChat] data source not ready (" + err.message + "), retrying in " + wait / 1000 + "s");
        setTimeout(function () { loadFromSource(attempt + 1, gen); }, wait);
      });
  }

  function waitForServer(attempt, gen) {
    if (gen === undefined) gen = state.gen;
    if (gen !== state.gen) return; // a newer login/logout restarted loading
    fetch(API + "/status", { headers: authHeaders() })
      .then(function (r) { return r.json().then(function (s) { return { status: r.status, s: s }; }); })
      .then(function (res) {
        if (gen !== state.gen) return;
        if (authProblem(res.status, res.s)) return; // stop polling
        if (res.s.ready) { state.role = res.s.role; return becomeReady(res.s.info); }
        throw new Error(res.s.error || "loading");
      })
      .catch(function () {
        if (gen !== state.gen) return;
        setTimeout(function () { waitForServer(attempt + 1, gen); }, Math.min(10000, 2000 + attempt * 1000));
      });
  }

  // ---------------------------------------------------------------- chat
  function ask(text) {
    text = (text || "").trim();
    if (!text || !state.ready || state.busy) return;
    input.value = "";
    add(text, "user");
    state.history.push({ role: "user", content: text });
    send(add("Thinking…", "bot typing"), false);
  }

  function send(bubbleEl, retried) {
    state.busy = true;
    sendBtn.disabled = true;
    var body = { messages: state.history.slice(-20) };
    if (state.sessionId) body.sessionId = state.sessionId;

    fetch(API + "/chat", { method: "POST", headers: authHeaders(), body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, status: r.status, d: d }; }); })
      .then(function (res) {
        // Server restarted and forgot this visitor's data: send it again, then retry once
        if (res.status === 410 && state.data && !retried) {
          return createSession(state.data).then(function () { state.busy = false; send(bubbleEl, true); });
        }
        if (res.status === 401 || res.status === 403) {
          bubbleEl.remove();
          state.history.pop();
          state.busy = false;
          authProblem(res.status, res.d);
          return;
        }
        if (!res.ok) throw new Error(res.d.message || res.d.error || "Request failed");
        bubbleEl.className = "msg bot";
        bubbleEl.textContent = res.d.reply || "(no reply)";
        state.history.push({ role: "assistant", content: res.d.reply || "" });
        done();
      })
      .catch(function (err) {
        bubbleEl.className = "msg bot";
        bubbleEl.textContent = "Sorry, something went wrong: " + err.message;
        state.history.pop();
        done();
      });
  }

  function done() {
    state.busy = false;
    if (state.blocked) return;
    sendBtn.disabled = false;
    log.scrollTop = log.scrollHeight;
    input.focus();
  }

  // ---------------------------------------------------------------- start
  window.AppChat = {
    setData: setData,
    setToken: setToken,
    open: function () { if (state.ready) open(); },
    close: function () { if (root) close(); },
    hide: function () { if (host) { close(); (launcher || bubble).classList.remove("show"); host.style.display = "none"; } },
    show: function () { if (host) host.style.display = ""; },
    isReady: function () { return state.ready; },
  };

  function start() {
    buildUI();
    queue.splice(0).forEach(setData);
    // App code that ran before this script can leave the data here
    if (window.APPCHAT_DATA) setData(window.APPCHAT_DATA);
    else if (MODE === "source") loadFromSource(0);
    else if (MODE === "server") waitForServer(0);
    // MODE "manual": wait for AppChat.setData(json)
  }

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start);
})();
