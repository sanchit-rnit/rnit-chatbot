/* ============================================================
   RNIT Chat — application logic
   Talks directly to an OpenAI-compatible server (LM Studio on
   the office Mac Studio). No backend: the server sends
   Access-Control-Allow-Origin: *, so the browser calls it.
   ============================================================ */
(function () {
  "use strict";

  /* ── Config ───────────────────────────────────────────── */
  var DEFAULTS = {
    base:   "https://rnitmac.faceify.in/v1",
    model:  "google/gemma-4-26b-a4b",
    system: "You are a helpful assistant.",
    temp:   0.7,
    maxTok: 0,          // 0 = let the model decide
    stream: true,
    fold:   true,       // auto-collapse thinking when the answer starts
    history: true,
    compact: true,      // fold old turns into a summary before the window fills
    theme:  "dark",
    sidebar: true       // sidebar open/collapsed, remembered
  };

  /* ── Context budgeting ────────────────────────────────────
     The server's loaded context is a pool shared by every request in flight,
     not a per-user allowance. Measured on the Mac: one ~6k-token prompt fits
     an 8192 window comfortably on its own, while two identical ones sent at
     the same moment both fail with "Context size has been exceeded". So the
     usable window shrinks as colleagues chat, we can't see how much they're
     taking, and the only safe move is to aim well under the line and recover
     gracefully when we still hit it. */
  var COMPACT_AT  = 0.6;    // fold once the prompt passes this share of the window
  var KEEP_SHARE  = 0.35;   // ...and fold back down to roughly this share
  var MIN_TAIL    = 2;      // never fold the current question or the turn before it
  var COMPACT_TOK = 1500;   // headroom for the summariser — it reasons before it answers
  var REPLY_TOK   = 1024;   // assumed answer size when max tokens is "unlimited"
  var LS_CFG     = "rnit.cfg.v1";
  var LS_THREADS = "rnit.threads.v1";
  var LS_CUR     = "rnit.cur.v1";
  var LS_LEGACY  = "rnit.msgs.v1";   // pre-sidebar single thread; migrated on boot

  /* ── Element refs ─────────────────────────────────────── */
  var $ = function (id) { return document.getElementById(id); };
  var el = {
    thread: $("thread"), scroll: $("scroll"), welcome: $("welcome"),
    input: $("input"), send: $("btn-send"), stop: $("btn-stop"),
    jump: $("jump"), dot: $("brand-dot"), foot: $("foot-hint"),
    modelBtn: $("model-btn"), modelMenu: $("model-menu"), modelLabel: $("model-label"),
    drawer: $("drawer"), scrim: $("scrim"), toasts: $("toasts"),
    sidebar: $("sidebar"), sbScrim: $("sb-scrim"), threadList: $("thread-list"),
    threadSearch: $("thread-search"), threadCount: $("thread-count"),
    setSystem: $("set-system"), setTemp: $("set-temp"), setTempOut: $("set-temp-out"),
    setMax: $("set-max"), setMaxOut: $("set-max-out"), setStream: $("set-stream"),
    setFold: $("set-fold"), setHistory: $("set-history"), setBase: $("set-base"),
    setCompact: $("set-compact"), ctxMeter: $("ctx-meter"),
    connStatus: $("conn-status")
  };

  /* ── State ────────────────────────────────────────────── */
  var cfg = load(LS_CFG, DEFAULTS);
  var threads = [];                 // [{id, title, msgs, created, updated}]
  var curId = null;                 // id of the thread on screen
  var msgs = [];                    // current thread's messages, live
  var models = [];
  var abort = null;                 // AbortController while streaming
  var busy = false;
  var stick = true;                 // auto-scroll pinned to bottom
  var online = false;               // last known reachability of the server
  var ctxLen = 0;                   // current model's loaded window; 0 = unknown, guard off

  /* ── Small helpers ────────────────────────────────────── */
  function load(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return clone(fallback);
      var val = JSON.parse(raw);
      // Merge so newly added config keys still get defaults. Only for plain
      // objects on BOTH sides — arrays are typeof "object" too, and merging one
      // into a null fallback throws, which the catch below would silently turn
      // into lost data.
      if (isPlain(fallback) && isPlain(val)) {
        var out = clone(fallback);
        for (var k in val) if (Object.prototype.hasOwnProperty.call(val, k)) out[k] = val[k];
        return out;
      }
      return val;
    } catch (e) { return clone(fallback); }
  }
  function save(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); }
    catch (e) { /* quota / private mode — non-fatal */ }
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function isPlain(o) { return !!o && typeof o === "object" && !Array.isArray(o); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function rootOf(base) {
    // LM Studio's /api/v0 sits beside /v1, not under it.
    return String(base).replace(/\/+$/, "").replace(/\/v1$/, "");
  }
  // Deliberately pessimistic. English prose runs ~4 chars/token; dividing by 3.6
  // overshoots, so code and markdown — which tokenise denser — don't quietly
  // overrun a budget we thought we had room in.
  function estTok(s) { return Math.ceil(String(s || "").length / 3.6); }
  function kfmt(n) {
    if (n < 1000) return String(n);
    return (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, "") + "k";
  }
  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
                    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function render(md) {
    // md.js is the sanitising renderer; fall back to escaped text if it failed to load.
    if (window.mdRender) { try { return window.mdRender(md); } catch (e) {} }
    return "<p>" + esc(md).replace(/\n/g, "<br>") + "</p>";
  }
  function toast(text, ms, actionLabel, actionFn) {
    var t = document.createElement("div");
    t.className = "toast";
    var label = document.createElement("span");
    label.textContent = text;
    t.appendChild(label);
    if (actionLabel && actionFn) {
      var b = document.createElement("button");
      b.className = "toast-action";
      b.textContent = actionLabel;
      b.addEventListener("click", function () { actionFn(); t.remove(); });
      t.appendChild(b);
    }
    el.toasts.appendChild(t);
    setTimeout(function () { t.remove(); }, ms || 2000);
  }
  function icon(paths) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true">' + paths + "</svg>";
  }
  var ICO = {
    copy:  '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    redo:  '<path d="M1 4v6h6M23 20v-6h-6"/><path d="M20.5 9a9 9 0 00-15.9-3.4L1 10m22 4l-3.6 4.4A9 9 0 013.5 15"/>',
    edit:  '<path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 013 3L12 15l-4 1 1-4z"/>',
    trash: '<path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/>',
    warn:  '<path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    spark: '<path d="M12 3l1.9 5.8L19.7 10l-5.8 1.9L12 17.7l-1.9-5.8L4.3 10l5.8-1.2z"/>',
    chev:  '<path d="M9 6l6 6-6 6"/>',
    tick:  '<path d="M20 6L9 17l-5-5"/>',
    fold:  '<path d="M4 7h16M7 12h10M10 17h4"/>'
  };

  /* ── Scroll management ────────────────────────────────── */
  function atBottom() {
    return el.scroll.scrollHeight - el.scroll.scrollTop - el.scroll.clientHeight < 90;
  }
  function toBottom(smooth) {
    el.scroll.scrollTo({ top: el.scroll.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }
  el.scroll.addEventListener("scroll", function () {
    var bot = atBottom();
    stick = bot;
    el.jump.hidden = bot || msgs.length === 0;
  }, { passive: true });
  el.jump.addEventListener("click", function () { stick = true; toBottom(true); });

  /* ── Composer ─────────────────────────────────────────── */
  function autosize() {
    el.input.style.height = "auto";
    el.input.style.height = Math.min(el.input.scrollHeight, window.innerHeight * 0.45) + "px";
  }
  el.input.addEventListener("input", function () {
    autosize();
    el.send.disabled = !el.input.value.trim() || busy;
  });
  el.input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!busy && el.input.value.trim()) submit();
    }
  });

  el.send.addEventListener("click", function () { if (!busy) submit(); });
  el.stop.addEventListener("click", function () { if (abort) abort.abort(); });

  document.getElementById("suggestions").addEventListener("click", function (e) {
    var b = e.target.closest(".sugg");
    if (!b) return;
    el.input.value = b.getAttribute("data-p");
    autosize();
    el.send.disabled = false;
    el.input.focus();
    submit();
  });

  /* ── Message store ────────────────────────────────────── */
  function findIdx(id) {
    for (var i = 0; i < msgs.length; i++) if (msgs[i].id === id) return i;
    return -1;
  }

  /* ── Thread store ─────────────────────────────────────── */
  function mkThread(initial) {
    var list = initial || [];
    return { id: uid(), title: titleFrom(list), msgs: list,
             summary: "", summaryUpTo: null,
             created: Date.now(), updated: Date.now() };
  }
  function titleFrom(list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].role === "user" && list[i].content) {
        var t = list[i].content.replace(/\s+/g, " ").trim();
        if (t.length <= 44) return t;
        return t.slice(0, 44).replace(/\s+\S*$/, "") + "…";
      }
    }
    return "";
  }
  function threadIdx(id) {
    for (var i = 0; i < threads.length; i++) if (threads[i].id === id) return i;
    return -1;
  }
  function cur() { var i = threadIdx(curId); return i < 0 ? null : threads[i]; }

  // An untouched thread isn't history yet — keep blanks out of the list.
  function pruneEmpty() {
    threads = threads.filter(function (t) { return t.msgs.length > 0 || t.id === curId; });
  }
  function saveAll() {
    save(LS_THREADS, threads.filter(function (t) { return t.msgs.length > 0; }));
    save(LS_CUR, curId);
  }

  function persist() {
    var t = cur();
    if (!t) { t = mkThread([]); threads.unshift(t); curId = t.id; }
    t.msgs = msgs.slice(-120);
    if (!t.renamed) t.title = titleFrom(t.msgs) || t.title;
    t.updated = Date.now();
    pruneEmpty();
    saveAll();
    renderSidebar();
    paintMeter();
  }

  function bootThreads() {
    var stored = load(LS_THREADS, null);
    if (Array.isArray(stored)) {
      threads = stored.filter(function (t) { return t && Array.isArray(t.msgs); });
      // Backfill anything missing a title or timestamp, so a thread written by
      // an older build (or a partial write) still shows a real name.
      threads.forEach(function (t) {
        if (!t.id) t.id = uid();
        if (!t.title) t.title = titleFrom(t.msgs);
        if (!t.updated) t.updated = t.created || Date.now();
        if (!t.created) t.created = t.updated;
      });
    } else {
      // First run after the sidebar was added: adopt the old single thread
      // rather than dropping it on the floor.
      var legacy = load(LS_LEGACY, null);
      if (Array.isArray(legacy) && legacy.length) threads = [mkThread(legacy)];
    }
    curId = load(LS_CUR, null);
    if (threadIdx(curId) < 0) curId = threads.length ? threads[0].id : null;
    if (!curId) { var t = mkThread([]); threads.unshift(t); curId = t.id; }
    msgs = (cur() || { msgs: [] }).msgs.slice();
    saveAll();
  }

  function switchTo(id) {
    if (id === curId) { closeSidebarMobile(); return; }
    if (busy && abort) abort.abort();
    var t = threads[threadIdx(id)];
    if (!t) return;
    curId = id;
    msgs = t.msgs.slice();
    pruneEmpty();
    saveAll();
    paint();
    renderSidebar();
    closeSidebarMobile();
    stick = true;
    toBottom();
    el.input.focus();
  }

  function newChat() {
    if (busy && abort) abort.abort();
    var t = cur();
    if (t && !t.msgs.length && !msgs.length) {   // already on a blank chat
      closeSidebarMobile();
      el.input.focus();
      return;
    }
    t = mkThread([]);
    threads.unshift(t);
    curId = t.id;
    msgs = [];
    pruneEmpty();
    saveAll();
    paint();
    renderSidebar();
    closeSidebarMobile();
    el.input.focus();
  }

  function deleteThread(id) {
    var i = threadIdx(id);
    if (i < 0) return;
    var removed = threads[i];
    var wasCur = id === curId;
    threads.splice(i, 1);

    if (wasCur) {
      if (threads.length) { curId = threads[0].id; msgs = threads[0].msgs.slice(); }
      else { var t = mkThread([]); threads.push(t); curId = t.id; msgs = []; }
      paint();
    }
    saveAll();
    renderSidebar();

    toast("Chat deleted", 7000, "Undo", function () {
      threads.splice(Math.min(i, threads.length), 0, removed);
      if (wasCur) { curId = removed.id; msgs = removed.msgs.slice(); paint(); }
      pruneEmpty();
      saveAll();
      renderSidebar();
    });
  }

  function renameThread(id, title) {
    var t = threads[threadIdx(id)];
    if (!t) return;
    title = String(title).replace(/\s+/g, " ").trim().slice(0, 80);
    if (!title) return;
    t.title = title;
    t.renamed = true;          // stop auto-titling from overwriting it
    saveAll();
    renderSidebar();
  }

  /* ── Sidebar rendering ────────────────────────────────── */
  function dayBucket(ts) {
    var now = new Date();
    var start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ts >= start) return "Today";
    if (ts >= start - 864e5) return "Yesterday";
    if (ts >= start - 7 * 864e5) return "Previous 7 days";
    if (ts >= start - 30 * 864e5) return "Previous 30 days";
    return "Older";
  }

  function renderSidebar() {
    var q = (el.threadSearch.value || "").toLowerCase().trim();
    var list = threads.filter(function (t) { return t.msgs.length > 0; });

    if (q) {
      list = list.filter(function (t) {
        if ((t.title || "").toLowerCase().indexOf(q) !== -1) return true;
        // Search message text too, not just titles.
        for (var i = 0; i < t.msgs.length; i++) {
          if ((t.msgs[i].content || "").toLowerCase().indexOf(q) !== -1) return true;
        }
        return false;
      });
    }
    list.sort(function (a, b) { return b.updated - a.updated; });

    el.threadList.innerHTML = "";
    if (!list.length) {
      var e = document.createElement("div");
      e.className = "sidebar-empty";
      e.textContent = q ? "No chats match “" + q + "”."
                        : "No past chats yet. Your conversations will appear here.";
      el.threadList.appendChild(e);
    } else {
      var bucket = "";
      list.forEach(function (t) {
        var b = dayBucket(t.updated);
        if (b !== bucket) {
          bucket = b;
          var g = document.createElement("div");
          g.className = "group-label";
          g.textContent = b;
          el.threadList.appendChild(g);
        }
        el.threadList.appendChild(threadNode(t));
      });
    }

    var n = threads.filter(function (t) { return t.msgs.length > 0; }).length;
    el.threadCount.textContent = n ? n + (n === 1 ? " chat" : " chats") + " · stored in this browser"
                                   : "Stored in this browser";
  }

  function threadNode(t) {
    var row = document.createElement("div");
    row.className = "thread-item" + (t.id === curId ? " active" : "");

    var open = document.createElement("button");
    open.className = "thread-open";
    open.textContent = t.title || "Untitled chat";
    open.title = t.title || "Untitled chat";
    open.addEventListener("click", function () { switchTo(t.id); });

    var menu = document.createElement("div");
    menu.className = "thread-menu";

    var ren = document.createElement("button");
    ren.className = "thread-act";
    ren.title = "Rename";
    ren.setAttribute("aria-label", "Rename chat");
    ren.innerHTML = icon(ICO.edit);
    ren.addEventListener("click", function (e) { e.stopPropagation(); startRename(row, t); });

    var del = document.createElement("button");
    del.className = "thread-act danger";
    del.title = "Delete";
    del.setAttribute("aria-label", "Delete chat");
    del.innerHTML = icon(ICO.trash);
    del.addEventListener("click", function (e) { e.stopPropagation(); deleteThread(t.id); });

    menu.appendChild(ren); menu.appendChild(del);
    row.appendChild(open); row.appendChild(menu);
    open.addEventListener("dblclick", function () { startRename(row, t); });
    return row;
  }

  function startRename(row, t) {
    row.innerHTML = "";
    var inp = document.createElement("input");
    inp.className = "thread-rename";
    inp.value = t.title || "";
    inp.maxLength = 80;
    row.appendChild(inp);
    inp.focus();
    inp.select();

    var done = false;
    function commit(ok) {
      if (done) return;
      done = true;
      if (ok) renameThread(t.id, inp.value);
      else renderSidebar();
    }
    inp.addEventListener("keydown", function (e) {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); commit(true); }
      if (e.key === "Escape") { e.preventDefault(); commit(false); }
    });
    inp.addEventListener("blur", function () { commit(true); });
  }

  /* ── Sidebar open/close ───────────────────────────────── */
  function isNarrow() { return window.matchMedia("(max-width: 860px)").matches; }
  function applySidebar() {
    var open = !!cfg.sidebar;
    el.sidebar.classList.toggle("collapsed", !open);
    el.sbScrim.hidden = !(open && isNarrow());
  }
  function setSidebar(open) {
    cfg.sidebar = open;
    save(LS_CFG, cfg);
    applySidebar();
  }
  function closeSidebarMobile() { if (isNarrow()) setSidebar(false); }

  $("btn-collapse").addEventListener("click", function () { setSidebar(false); });
  $("btn-expand").addEventListener("click", function () { setSidebar(true); });
  el.sbScrim.addEventListener("click", function () { setSidebar(false); });
  $("btn-new-chat").addEventListener("click", newChat);
  el.threadSearch.addEventListener("input", renderSidebar);
  el.threadSearch.addEventListener("keydown", function (e) {
    e.stopPropagation();
    if (e.key === "Escape") { el.threadSearch.value = ""; renderSidebar(); }
  });
  window.addEventListener("resize", applySidebar);

  /* ── Rendering ────────────────────────────────────────── */
  function msgNode(m) {
    var wrap = document.createElement("div");
    wrap.className = "msg " + m.role;
    wrap.dataset.id = m.id;

    if (m.role === "user") {
      var b = document.createElement("div");
      b.className = "bubble";
      b.textContent = m.content;
      wrap.appendChild(b);
      wrap.appendChild(userTools(m));
    } else {
      var av = document.createElement("div");
      av.className = "avatar";
      av.textContent = shortName(m.model || cfg.model);
      av.title = m.model || cfg.model;

      var body = document.createElement("div");
      body.className = "msg-body";

      if (m.reasoning) body.appendChild(thinkNode(m.reasoning, m.thinkMs, false));
      if (m.error) body.appendChild(errNode(m.error, m.id));

      var prose = document.createElement("div");
      prose.className = "prose";
      prose.innerHTML = render(m.content || "");
      body.appendChild(prose);

      if (!m.error) body.appendChild(botTools(m));
      wrap.appendChild(av);
      wrap.appendChild(body);
    }
    return wrap;
  }

  function shortName(id) {
    var s = String(id).split("/").pop();
    if (/gemma/i.test(s)) return "GM";
    if (/qwen/i.test(s))  return "QW";
    if (/gpt/i.test(s))   return "GP";
    if (/glm/i.test(s))   return "GL";
    if (/llama/i.test(s)) return "LL";
    if (/mistral/i.test(s)) return "MS";
    if (/deepseek/i.test(s)) return "DS";
    if (/phi/i.test(s))   return "PH";
    return s.slice(0, 2).toUpperCase();
  }

  function thinkNode(text, ms, live) {
    var d = document.createElement("details");
    d.className = "think" + (live ? " live" : "");
    if (live) d.open = true;

    var s = document.createElement("summary");
    s.className = "think-head";
    s.innerHTML = icon(ICO.chev) + icon(ICO.spark) +
      '<span class="think-label">' + (live ? "Thinking…" : thoughtLabel(ms)) + "</span>";

    var body = document.createElement("div");
    body.className = "think-body";
    body.textContent = text || "";

    d.appendChild(s); d.appendChild(body);
    return d;
  }
  function thoughtLabel(ms) {
    if (!ms) return "Thought process";
    var sec = ms / 1000;
    return "Thought for " + (sec < 10 ? sec.toFixed(1) : Math.round(sec)) + "s";
  }

  function errNode(text, id) {
    var d = document.createElement("div");
    d.className = "err";
    d.innerHTML = icon(ICO.warn) + '<div class="err-msg"></div>' +
                  '<button class="err-retry">Retry</button>';
    d.querySelector(".err-msg").textContent = text;
    d.querySelector(".err-retry").addEventListener("click", function () { regen(id); });
    return d;
  }

  function toolBtn(label, ico, fn) {
    var b = document.createElement("button");
    b.className = "tool-btn";
    b.title = label;
    b.innerHTML = icon(ico) + "<span>" + label + "</span>";
    b.addEventListener("click", function () { fn(b); });
    return b;
  }

  function copyFlash(btn, text) {
    var done = function () {
      var span = btn.querySelector("span");
      var old = span ? span.textContent : "";
      btn.classList.add("done");
      btn.querySelector("svg").outerHTML = icon(ICO.check);
      if (span) span.textContent = "Copied";
      setTimeout(function () {
        btn.classList.remove("done");
        btn.querySelector("svg").outerHTML = icon(ICO.copy);
        if (span) span.textContent = old;
      }, 1400);
    };
    copyText(text).then(done, function () { toast("Couldn't copy"); });
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    // file:// and plain http are not secure contexts — fall back.
    return new Promise(function (res, rej) {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;top:-9999px;opacity:0";
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand("copy");
        ta.remove();
        ok ? res() : rej();
      } catch (e) { rej(e); }
    });
  }

  function userTools(m) {
    var t = document.createElement("div");
    t.className = "msg-tools";
    t.appendChild(toolBtn("Copy", ICO.copy, function (b) { copyFlash(b, m.content); }));
    t.appendChild(toolBtn("Edit", ICO.edit, function () { editMsg(m.id); }));
    return t;
  }

  function botTools(m) {
    var t = document.createElement("div");
    t.className = "msg-tools";
    t.appendChild(toolBtn("Copy", ICO.copy, function (b) { copyFlash(b, m.content); }));
    t.appendChild(toolBtn("Retry", ICO.redo, function () { regen(m.id); }));
    t.appendChild(toolBtn("Delete", ICO.trash, function () { delMsg(m.id); }));
    if (m.ms) {
      var meta = document.createElement("span");
      meta.className = "meta";
      var bits = [(m.ms / 1000).toFixed(1) + "s"];
      if (m.tps) bits.push(m.tps.toFixed(1) + " tok/s");
      meta.textContent = bits.join(" · ");
      meta.title = m.model || "";
      t.appendChild(meta);
    }
    return t;
  }

  /* Attach copy buttons + language chrome to code blocks. */
  function decorateCode(root) {
    var blocks = root.querySelectorAll("pre.code-block");
    for (var i = 0; i < blocks.length; i++) {
      var pre = blocks[i];
      if (pre.parentNode && pre.parentNode.classList.contains("code-wrap")) continue;
      var lang = pre.getAttribute("data-lang") || "text";
      var wrap = document.createElement("div");
      wrap.className = "code-wrap";
      var head = document.createElement("div");
      head.className = "code-head";
      head.innerHTML = '<span class="code-lang">' + esc(lang) + "</span>";
      var btn = document.createElement("button");
      btn.className = "copy-btn";
      btn.innerHTML = icon(ICO.copy) + "<span>Copy</span>";
      (function (pre, btn) {
        btn.addEventListener("click", function () {
          copyText(pre.textContent).then(function () {
            btn.classList.add("done");
            btn.innerHTML = icon(ICO.check) + "<span>Copied</span>";
            setTimeout(function () {
              btn.classList.remove("done");
              btn.innerHTML = icon(ICO.copy) + "<span>Copy</span>";
            }, 1400);
          }, function () { toast("Couldn't copy"); });
        });
      })(pre, btn);
      head.appendChild(btn);
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(head);
      wrap.appendChild(pre);
    }
    // Let wide tables scroll on their own.
    var tables = root.querySelectorAll("table");
    for (var j = 0; j < tables.length; j++) {
      var tb = tables[j];
      if (tb.parentNode && tb.parentNode.classList.contains("table-wrap")) continue;
      var tw = document.createElement("div");
      tw.className = "table-wrap";
      tb.parentNode.insertBefore(tw, tb);
      tw.appendChild(tb);
    }
  }

  /* ── Export ───────────────────────────────────────────── */
  function slugify(s) {
    var slug = String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return slug.slice(0, 60) || "chat";
  }
  function downloadText(text, filename, mime) {
    var blob = new Blob([text], { type: mime + ";charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function exportMarkdown() {
    if (!msgs.length) { toast("This chat is already empty"); return; }
    var title = (cur() || {}).title || "Untitled chat";
    var lines = ["# " + title, ""];
    msgs.forEach(function (m) {
      var body = (m.role === "assistant" && m.error) ? "_Error: " + m.error + "_" : (m.content || "");
      if (!body) return;
      lines.push("## " + (m.role === "user" ? "You" : "Assistant"), "", body, "");
    });
    downloadText(lines.join("\n").trim() + "\n", slugify(title) + ".md", "text/markdown");
  }

  function paint() {
    el.thread.innerHTML = "";
    var t = cur();
    // The marker sits where the summary ends, because the folded messages stay
    // on screen: you keep your history, only the model's copy gets smaller.
    var cut = (t && t.summary) ? findIdx(t.summaryUpTo) : -1;
    for (var i = 0; i < msgs.length; i++) {
      el.thread.appendChild(msgNode(msgs[i]));
      if (i === cut) el.thread.appendChild(foldNode(t, i + 1));
    }
    decorateCode(el.thread);
    el.welcome.classList.toggle("hidden", msgs.length > 0);
    el.jump.hidden = true;
    paintMeter();
  }

  /* The "N messages folded" divider. Compaction is lossy, so the summary the
     model is actually working from stays one click away rather than hidden. */
  function foldNode(t, n) {
    var wrap = document.createElement("div");
    wrap.className = "fold-wrap";

    var row = document.createElement("div");
    row.className = "fold-mark";
    row.innerHTML = '<span class="fold-line"></span>';

    var chip = document.createElement("button");
    chip.className = "fold-chip";
    chip.type = "button";
    chip.innerHTML = icon(ICO.fold) + "<span>Earlier " + n + " message" +
                     (n === 1 ? "" : "s") + " folded into a summary</span>";
    row.appendChild(chip);

    var tail = document.createElement("span");
    tail.className = "fold-line";
    row.appendChild(tail);

    var body = document.createElement("div");
    body.className = "fold-body";
    body.hidden = true;
    body.textContent = t.summary;

    chip.addEventListener("click", function () {
      body.hidden = !body.hidden;
      chip.classList.toggle("open", !body.hidden);
    });

    wrap.appendChild(row);
    wrap.appendChild(body);
    return wrap;
  }

  function paintMeter() {
    if (!el.ctxMeter) return;
    // Nothing useful to say if we couldn't read the window, or aren't sending
    // history in the first place.
    if (!ctxLen || !cfg.history || !msgs.length) { el.ctxMeter.hidden = true; return; }
    var used = promptTok();
    var pct = Math.round(used / ctxLen * 100);
    el.ctxMeter.hidden = false;
    el.ctxMeter.textContent = kfmt(used) + " / " + kfmt(ctxLen);
    el.ctxMeter.className = "ctx-meter" + (pct >= COMPACT_AT * 100 ? " warn" : "");
    el.ctxMeter.title = "This chat sends about " + kfmt(used) + " tokens of the model's " +
      kfmt(ctxLen) + "-token window, which is shared with everyone else on the Mac." +
      (cfg.compact ? " Older turns fold into a summary past " + Math.round(COMPACT_AT * 100) + "%." : "");
  }

  /* ── Actions on messages ──────────────────────────────── */
  function delMsg(id) {
    var i = findIdx(id);
    if (i < 0) return;
    msgs.splice(i, 1);
    persist(); paint();
  }

  function editMsg(id) {
    var i = findIdx(id);
    if (i < 0) return;
    el.input.value = msgs[i].content;
    msgs = msgs.slice(0, i);       // drop this turn and everything after
    persist(); paint();
    autosize();
    el.send.disabled = false;
    el.input.focus();
    el.input.setSelectionRange(el.input.value.length, el.input.value.length);
  }

  function regen(id) {
    var i = findIdx(id);
    if (i < 0) return;
    // Rewind to just before the assistant turn we're redoing.
    var cut = msgs[i].role === "assistant" ? i : i + 1;
    msgs = msgs.slice(0, cut);
    persist(); paint();
    stick = true;
    go();
  }

  /* Fold the thread down first if this turn would crowd the window, then send.
     Compaction costs one extra request, so it only runs when it's needed. */
  function go(retried) {
    if (!needCompact()) { stream(retried); return; }
    var from = curId;
    busy = true;
    el.send.disabled = true;
    el.foot.textContent = "Folding earlier messages into a summary…";
    compactThread().then(function (ok) {
      busy = false;
      // Summarising takes seconds and isn't abortable, so the user may have
      // switched chats meanwhile. Stop rather than stream this answer into
      // whatever they're looking at now.
      if (curId !== from) { setBusy(false); return; }
      // If it failed we still send: the guard below will catch an overflow and
      // explain it, which beats refusing to send a message the user just typed.
      if (ok) toast("Folded earlier messages into a summary");
      stream(retried);
    });
  }

  /* ── Submit ───────────────────────────────────────────── */
  function submit() {
    var text = el.input.value.trim();
    if (!text || busy) return;
    msgs.push({ id: uid(), role: "user", content: text });
    el.input.value = "";
    autosize();
    el.send.disabled = true;
    persist(); paint();
    stick = true; toBottom();
    go();
  }

  /* ── Context window ───────────────────────────────────── */

  /* Ask LM Studio how big the current model's window actually is.
     loaded_context_length is the size someone chose when loading the model on
     the Mac; max_context_length is only the ceiling it could have had, and is
     usually far larger. Re-read rather than cached, because it changes the
     moment anyone reloads the model over there. */
  function loadCtx() {
    return fetch(rootOf(cfg.base) + "/api/v0/models", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        var list = (j && j.data) || [];
        ctxLen = 0;
        for (var i = 0; i < list.length; i++) {
          if (list[i].id === cfg.model) { ctxLen = list[i].loaded_context_length || 0; break; }
        }
        paintMeter();
      })
      .catch(function () {
        // Not LM Studio, or /api/v0 isn't there. Leave the guard off rather
        // than guessing a window size and compacting chats for no reason.
        ctxLen = 0;
        paintMeter();
      });
  }

  function replyTok() { return cfg.maxTok > 0 ? Number(cfg.maxTok) : REPLY_TOK; }
  function budget()   { return ctxLen ? ctxLen - replyTok() : 0; }   // 0 = unknown

  /* What we'd send right now: the rolling summary, plus every turn it doesn't
     already cover. Also repairs a summary whose anchor was edited away. */
  function sendSlice() {
    var t = cur();
    var from = 0, summary = "";
    if (cfg.history && t && t.summary) {
      var i = findIdx(t.summaryUpTo);
      if (i >= 0) { from = i + 1; summary = t.summary; }
      else { t.summary = ""; t.summaryUpTo = null; }   // anchor gone — it no longer describes this thread
    }
    return {
      summary: summary,
      list: cfg.history ? msgs.slice(from) : msgs.slice(-1)
    };
  }

  function promptTok() {
    var s = sendSlice();
    var n = estTok(cfg.system) + estTok(s.summary) + 8;
    for (var i = 0; i < s.list.length; i++) n += tokOf(s.list[i]);
    return n;
  }

  function needCompact() {
    if (!cfg.compact || !cfg.history) return false;
    var b = budget();
    if (b <= 0) return false;
    return promptTok() > b * COMPACT_AT;
  }

  function isCtxErr(err) {
    var s = (err && err.message) ? err.message : String(err || "");
    return /context size has been exceeded|exceeds the available context|context (?:size|length)/i.test(s);
  }

  function ctxHelp() {
    return "The server ran out of context" + (ctxLen ? " (" + kfmt(ctxLen) + " window)" : "") +
      ". That window is shared with everyone using the Mac at once, so this can happen " +
      "mid-chat if a colleague is also waiting on an answer. Try again in a moment, or ask " +
      "for the model to be reloaded with a larger context length.";
  }

  var COMPACT_SYS =
    "You compress conversations so they can continue in a smaller context window. " +
    "Reply with ONLY a terse third-person summary. Preserve names, decisions, stated " +
    "preferences, open questions, and any code or identifiers that were agreed on. " +
    "Drop pleasantries and repetition. No preamble, no headings.";

  function tokOf(m) {
    if (m.error || (!m.content && m.role === "assistant")) return 0;
    return estTok(m.content) + 4;
  }

  /* Where to fold: walk back from the newest message keeping turns verbatim
     until they'd fill KEEP_SHARE of the window; everything older folds.
     A fixed message count can't work here — on an 8k window six long answers
     bust the threshold on their own, so compaction would never get under it and
     every single turn would re-summarise, which is both slow and the one thing
     guaranteed to break the KV cache we're trying to keep warm. */
  function foldCut(list) {
    var cap = budget() * KEEP_SHARE;
    var n = 0, i = list.length - 1;
    for (; i >= 0; i--) {
      var tk = tokOf(list[i]);
      if (n + tk > cap && (list.length - i) > MIN_TAIL) break;
      n += tk;
    }
    return i + 1;                     // fold list[0 .. cut)
  }

  /* Fold the older turns into a rolling summary.
     Resolves true only if the thread actually got smaller. */
  function compactThread() {
    var t = cur();
    if (!t) return Promise.resolve(false);
    var s = sendSlice();
    var fold = s.list.slice(0, foldCut(s.list))
                     .filter(function (m) { return m.content && !m.error; });
    if (fold.length < 2) return Promise.resolve(false);   // nothing worth folding

    var transcript = fold.map(function (m) {
      return (m.role === "user" ? "User: " : "Assistant: ") + m.content;
    }).join("\n\n");
    // Roll the previous summary back in, or everything older than this fold
    // would be dropped on the floor at the second compaction.
    var prior = s.summary ? "Summary so far:\n\n" + s.summary + "\n\n" : "";

    return fetch(cfg.base.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: "system", content: COMPACT_SYS },
          { role: "user", content: prior + "Transcript:\n\n" + transcript }
        ],
        temperature: 0.2,
        max_tokens: COMPACT_TOK,
        stream: false
      })
    }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (j) {
      var m = (j.choices && j.choices[0] && j.choices[0].message) || {};
      var text = (m.content || "").trim();
      // Reasoning models spend their budget thinking before they answer. A
      // truncated one leaves only reasoning_content — the scratchpad. Storing
      // that as the summary would poison every later turn, so bail instead.
      if (!text) throw new Error("summary came back empty");
      t.summary = text;
      t.summaryUpTo = fold[fold.length - 1].id;
      saveAll();
      if (cur() === t) { paint(); paintMeter(); }   // may have switched chats mid-summary
      return true;
    }).catch(function () { return false; });
  }

  /* ── Build the request payload ────────────────────────── */
  function payload() {
    var out = [];
    if (cfg.system && cfg.system.trim()) out.push({ role: "system", content: cfg.system.trim() });

    var s = sendSlice();
    // The summary is stored and replayed verbatim, not regenerated each turn,
    // so this prefix stays byte-identical between messages. That's what lets
    // the Mac reuse its KV cache instead of re-reading the thread every time —
    // worth ~22s on a 16k prompt. Anything that varies per turn must not go
    // above here.
    if (s.summary) {
      out.push({ role: "system", content: "Summary of the earlier part of this conversation:\n\n" + s.summary });
    }

    for (var i = 0; i < s.list.length; i++) {
      var m = s.list[i];
      if (m.error) continue;                       // never replay failed turns
      if (!m.content && m.role === "assistant") continue;
      // reasoning_content is deliberately not sent back: it's the model's
      // scratchpad, and replaying it wastes context and confuses the turn.
      out.push({ role: m.role, content: m.content });
    }

    var body = {
      model: cfg.model,
      messages: out,
      temperature: Number(cfg.temp),
      stream: !!cfg.stream
    };
    if (cfg.maxTok > 0) body.max_tokens = Number(cfg.maxTok);
    if (cfg.stream) body.stream_options = { include_usage: true };
    return body;
  }

  /* ── Streaming ────────────────────────────────────────── */
  function setBusy(on) {
    busy = on;
    el.stop.hidden = !on;
    el.send.hidden = on;
    el.send.disabled = on || !el.input.value.trim();
    // Don't claim "online" just because a request ended — it may have ended
    // by failing. Fall back to the last known reachability instead.
    el.dot.className = "brand-dot " + (on ? "busy" : (online ? "online" : "offline"));
    el.foot.textContent = on ? "Generating… press Stop to interrupt"
                             : "Enter to send · Shift+Enter for a new line";
  }

  function stream(retried) {
    var m = { id: uid(), role: "assistant", content: "", reasoning: "", model: cfg.model };
    msgs.push(m);
    persist();

    // Build the live node by hand so we can mutate it per frame.
    var wrap = document.createElement("div");
    wrap.className = "msg assistant";
    wrap.dataset.id = m.id;
    var av = document.createElement("div");
    av.className = "avatar";
    av.textContent = shortName(cfg.model);
    av.title = cfg.model;
    var body = document.createElement("div");
    body.className = "msg-body";
    var dots = document.createElement("div");
    dots.className = "dots";
    dots.innerHTML = "<i></i><i></i><i></i>";
    body.appendChild(dots);
    var prose = document.createElement("div");
    prose.className = "prose";
    body.appendChild(prose);
    wrap.appendChild(av); wrap.appendChild(body);
    el.thread.appendChild(wrap);
    el.welcome.classList.add("hidden");
    if (stick) toBottom();

    setBusy(true);

    var thinkEl = null, thinkBody = null;
    var t0 = performance.now(), tThinkEnd = 0, tFirst = 0;
    var dirty = false, raf = 0, usage = null;
    var inThinkTag = false, tagBuf = "";   // for models that inline <think>…</think>

    function ensureThink() {
      if (thinkEl) return;
      thinkEl = thinkNode("", 0, true);
      thinkBody = thinkEl.querySelector(".think-body");
      body.insertBefore(thinkEl, prose);
    }

    function frame() {
      raf = 0;
      if (!dirty) return;
      dirty = false;
      if (m.reasoning) {
        ensureThink();
        thinkBody.textContent = m.reasoning;
        if (thinkEl.open) thinkBody.scrollTop = thinkBody.scrollHeight;
      }
      if (m.content) {
        if (dots.parentNode) dots.remove();
        prose.innerHTML = render(m.content) + '<span class="cursor"></span>';
        decorateCode(prose);
      }
      if (stick) toBottom();
    }
    function touch() {
      dirty = true;
      if (!raf) raf = requestAnimationFrame(frame);
    }

    function onReason(txt) {
      if (!txt) return;
      if (!m.reasoning) ensureThink();
      m.reasoning += txt;
      touch();
    }
    function onContent(txt) {
      if (!txt) return;
      if (!tFirst) tFirst = performance.now();
      // Some models stream reasoning inline in <think> tags instead of
      // using reasoning_content. Route those to the thinking panel.
      tagBuf += txt;
      var guard = 0;
      while (guard++ < 200) {
        if (!inThinkTag) {
          var o = tagBuf.indexOf("<think>");
          if (o === -1) {
            // Hold back a possible partial "<think>" split across chunks.
            var keep = Math.max(0, tagBuf.length - 7);
            var safe = tagBuf.slice(0, keep);
            var tail = tagBuf.slice(keep);
            if (tail.length && "<think>".indexOf(tail) !== 0 && tail.indexOf("<") === -1) {
              safe = tagBuf; tail = "";
            }
            if (safe) { m.content += safe; }
            tagBuf = tail;
            break;
          }
          m.content += tagBuf.slice(0, o);
          tagBuf = tagBuf.slice(o + 7);
          inThinkTag = true;
        } else {
          var c = tagBuf.indexOf("</think>");
          if (c === -1) {
            var keep2 = Math.max(0, tagBuf.length - 8);
            onReason(tagBuf.slice(0, keep2));
            tagBuf = tagBuf.slice(keep2);
            break;
          }
          onReason(tagBuf.slice(0, c));
          tagBuf = tagBuf.slice(c + 8);
          inThinkTag = false;
          if (!tThinkEnd) tThinkEnd = performance.now();
        }
      }
      // First real answer token: stop the shimmer, fold the reasoning.
      if (m.content && thinkEl && thinkEl.classList.contains("live")) {
        if (!tThinkEnd) tThinkEnd = performance.now();
        thinkEl.classList.remove("live");
        m.thinkMs = tThinkEnd - t0;
        thinkEl.querySelector(".think-label").textContent = thoughtLabel(m.thinkMs);
        if (cfg.fold) thinkEl.open = false;
      }
      touch();
    }

    abort = new AbortController();
    // Guards the initial connect only; cleared on first byte. Non-streaming
    // requests don't send headers until generation is done, so they get much
    // longer before we give up on them.
    var t = setTimeout(function () {
      if (abort) abort.abort("timeout");
    }, cfg.stream ? 45000 : 300000);

    request(m, onReason, onContent, function (u) { usage = u; }, function () { clearTimeout(t); })
      .then(function () { finish(null); }, function (err) { finish(err); });

    function finish(err) {
      clearTimeout(t);
      if (raf) cancelAnimationFrame(raf);
      abort = null;

      // onContent holds back a few trailing chars in case they open a <think>
      // tag. Nothing else flushes them, so drain the buffer here or the tail
      // of the answer is lost.
      if (tagBuf) {
        if (inThinkTag) m.reasoning += tagBuf;
        else m.content += tagBuf;
        tagBuf = "";
      }

      var stopped = err && (err.name === "AbortError" || err === "timeout");
      // A completed request is the freshest reachability signal we have.
      if (!err) online = true;
      else if (!stopped && /Failed to fetch|NetworkError|Load failed/i.test(err.message || "")) online = false;
      setBusy(false);

      // Overflow is usually someone else's fault: the window is shared, so a
      // prompt that fit a minute ago can bounce because a colleague is mid-
      // answer. Fold this chat down and try once more before blaming the user.
      if (err && !stopped && isCtxErr(err) && !retried && cfg.compact && cfg.history) {
        var k = findIdx(m.id);
        if (k >= 0) msgs.splice(k, 1);          // drop the failed turn
        persist(); paint();
        var from = curId;
        busy = true;
        el.send.disabled = true;
        el.foot.textContent = "The server ran out of context — compacting and retrying…";
        loadCtx();                              // it may have been reloaded smaller since boot
        compactThread().then(function (ok) {
          if (curId !== from) { setBusy(false); return; }   // switched chats mid-summary
          if (ok) { busy = false; stream(true); return; }
          // Nothing left to fold, so the window genuinely can't take this turn.
          msgs.push({ id: uid(), role: "assistant", content: "", model: cfg.model, error: ctxHelp() });
          persist(); paint();
          setBusy(false);          // also restores the composer hint we overwrote
        });
        return;
      }

      if (err && !stopped) {
        m.error = friendlyErr(err);
      } else if (stopped && !m.content && !m.reasoning) {
        // Nothing arrived at all — drop the empty turn.
        var i = findIdx(m.id);
        if (i >= 0) msgs.splice(i, 1);
        persist(); paint();
        if (err === "timeout" || (err && err.message === "timeout")) toast("The server didn't respond in time");
        return;
      }

      var end = performance.now();
      m.ms = end - t0;
      if (!m.thinkMs && m.reasoning) m.thinkMs = (tThinkEnd || end) - t0;
      if (usage && usage.completion_tokens && m.ms > 0) {
        m.tps = usage.completion_tokens / (m.ms / 1000);
        m.usage = usage;
      }
      if (!m.content && !m.error && !m.reasoning) m.error = "The model returned an empty response.";

      persist();
      paint();
      if (stick) toBottom();
    }
  }

  function friendlyErr(err) {
    var msg = (err && err.message) ? err.message : String(err);
    if (isCtxErr(err)) return ctxHelp();
    if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
      return "Can't reach the server at " + cfg.base + ". Check that the Mac Studio is awake and the model is loaded.";
    }
    return msg;
  }

  /* Perform the HTTP call; dispatch deltas through callbacks. */
  function request(m, onReason, onContent, onUsage, onFirstByte) {
    var body = payload();
    return fetch(cfg.base.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: abort.signal
    }).then(function (res) {
      onFirstByte();
      if (!res.ok) {
        return res.text().then(function (txt) {
          var detail = txt;
          try {
            var j = JSON.parse(txt);
            detail = (j.error && (j.error.message || j.error)) || j.message || txt;
          } catch (e) {}
          if (typeof detail !== "string") detail = JSON.stringify(detail);
          throw new Error("Server returned " + res.status + ": " + (detail || res.statusText).slice(0, 400));
        });
      }

      if (!body.stream || !res.body || !res.body.getReader) {
        return res.json().then(function (j) {
          var ch = j.choices && j.choices[0];
          var msg = (ch && ch.message) || {};
          if (msg.reasoning_content) onReason(msg.reasoning_content);
          if (msg.content) onContent(msg.content);
          if (j.usage) onUsage(j.usage);
        });
      }

      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = "";

      return (function pump() {
        return reader.read().then(function (r) {
          if (r.done) { flush(true); return; }
          buf += dec.decode(r.value, { stream: true });
          flush(false);
          return pump();
        });
      })();

      // Parse whole SSE events out of the buffer; keep any partial tail.
      function flush(final) {
        var parts = buf.split(/\r?\n\r?\n/);
        buf = final ? "" : parts.pop();
        for (var i = 0; i < parts.length; i++) handleEvent(parts[i]);
        if (final && parts.length === 0 && buf) handleEvent(buf);
      }
      function handleEvent(block) {
        var lines = block.split(/\r?\n/);
        var data = "";
        for (var i = 0; i < lines.length; i++) {
          var ln = lines[i];
          if (ln.indexOf("data:") === 0) data += ln.slice(5).trim();
          // ignore `event:` / `:` comment lines
        }
        if (!data || data === "[DONE]") return;
        var j;
        try { j = JSON.parse(data); } catch (e) { return; }
        if (j.error) throw new Error((j.error.message || j.error) + "");
        if (j.usage) onUsage(j.usage);
        var ch = j.choices && j.choices[0];
        if (!ch) return;
        var d = ch.delta || {};
        if (d.reasoning_content) onReason(d.reasoning_content);
        if (d.reasoning) onReason(d.reasoning);          // some builds use `reasoning`
        if (typeof d.content === "string") onContent(d.content);
      }
    });
  }

  /* ── Models ───────────────────────────────────────────── */
  function tagFor(id) {
    if (/embed/i.test(id))   return "embed";
    if (/whisper/i.test(id)) return "audio";
    if (/ocr|vl|vision/i.test(id)) return "vision";
    return "";
  }
  function chatty(id) {
    // Hide models that can't serve /chat/completions.
    return !/embed|whisper/i.test(id);
  }

  function loadModels() {
    return fetch(cfg.base.replace(/\/+$/, "") + "/models", { cache: "no-store" })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (j) {
        models = (j.data || []).map(function (d) { return d.id; }).filter(Boolean);
        online = true;
        el.dot.className = "brand-dot online";
        if (models.indexOf(cfg.model) === -1) {
          var first = models.filter(chatty)[0];
          if (first) { cfg.model = first; save(LS_CFG, cfg); }
        }
        el.modelLabel.textContent = pretty(cfg.model);
        buildMenu();
        el.connStatus.innerHTML = "<b>Connected.</b> " + models.length +
          " model" + (models.length === 1 ? "" : "s") + " available on the server.";
        return models;
      })
      .catch(function (e) {
        online = false;
        el.dot.className = "brand-dot offline";
        el.modelLabel.textContent = pretty(cfg.model);
        el.connStatus.innerHTML = "<b>Offline.</b> Couldn't reach " + esc(cfg.base) +
          " (" + esc(e.message) + "). The Mac Studio may be asleep.";
        buildMenu();
      });
  }

  function pretty(id) { return String(id).split("/").pop(); }

  function buildMenu() {
    el.modelMenu.innerHTML = "";
    var list = models.filter(chatty);
    if (!list.length) list = [cfg.model];
    list.forEach(function (id) {
      var b = document.createElement("button");
      b.className = "model-opt";
      b.setAttribute("role", "option");
      b.setAttribute("aria-selected", id === cfg.model ? "true" : "false");
      b.title = id;
      var tag = tagFor(id);
      b.innerHTML = '<svg class="tick" viewBox="0 0 24 24" aria-hidden="true">' + ICO.tick + "</svg>" +
        '<span class="model-opt-name">' + esc(pretty(id)) + "</span>" +
        (tag ? '<span class="model-tag">' + tag + "</span>" : "");
      b.addEventListener("click", function () {
        cfg.model = id;
        save(LS_CFG, cfg);
        el.modelLabel.textContent = pretty(id);
        closeMenu();
        buildMenu();
        loadCtx();                 // each model is loaded with its own window size
        toast("Switched to " + pretty(id));
      });
      el.modelMenu.appendChild(b);
    });
    var note = document.createElement("div");
    note.className = "model-menu-note";
    note.textContent = "Served from the office Mac Studio. The first message to a new model is slower while it loads into memory.";
    el.modelMenu.appendChild(note);
  }

  function openMenu() {
    el.modelMenu.hidden = false;
    el.modelBtn.setAttribute("aria-expanded", "true");
  }
  function closeMenu() {
    el.modelMenu.hidden = true;
    el.modelBtn.setAttribute("aria-expanded", "false");
  }
  el.modelBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    el.modelMenu.hidden ? openMenu() : closeMenu();
  });
  document.addEventListener("click", function (e) {
    if (!el.modelMenu.hidden && !el.modelMenu.contains(e.target)) closeMenu();
  });

  /* ── Settings drawer ──────────────────────────────────── */
  function openDrawer() {
    el.setSystem.value = cfg.system;
    el.setTemp.value = cfg.temp;      el.setTempOut.textContent = Number(cfg.temp).toFixed(2);
    el.setMax.value = cfg.maxTok;     el.setMaxOut.textContent = cfg.maxTok > 0 ? cfg.maxTok : "Unlimited";
    el.setStream.checked = !!cfg.stream;
    el.setFold.checked = !!cfg.fold;
    el.setHistory.checked = !!cfg.history;
    el.setCompact.checked = !!cfg.compact;
    el.setBase.value = cfg.base;
    el.drawer.hidden = false; el.scrim.hidden = false;
  }
  function closeDrawer() { el.drawer.hidden = true; el.scrim.hidden = true; }

  $("btn-settings").addEventListener("click", openDrawer);
  $("btn-close-settings").addEventListener("click", closeDrawer);
  el.scrim.addEventListener("click", closeDrawer);

  el.setSystem.addEventListener("input", function () { cfg.system = el.setSystem.value; save(LS_CFG, cfg); });
  el.setTemp.addEventListener("input", function () {
    cfg.temp = parseFloat(el.setTemp.value);
    el.setTempOut.textContent = cfg.temp.toFixed(2);
    save(LS_CFG, cfg);
  });
  el.setMax.addEventListener("input", function () {
    cfg.maxTok = parseInt(el.setMax.value, 10) || 0;
    el.setMaxOut.textContent = cfg.maxTok > 0 ? cfg.maxTok : "Unlimited";
    save(LS_CFG, cfg);
  });
  el.setStream.addEventListener("change", function () { cfg.stream = el.setStream.checked; save(LS_CFG, cfg); });
  el.setFold.addEventListener("change", function () { cfg.fold = el.setFold.checked; save(LS_CFG, cfg); });
  el.setHistory.addEventListener("change", function () {
    cfg.history = el.setHistory.checked; save(LS_CFG, cfg); paintMeter();
  });
  el.setCompact.addEventListener("change", function () {
    cfg.compact = el.setCompact.checked; save(LS_CFG, cfg); paintMeter();
  });
  el.setBase.addEventListener("change", function () {
    cfg.base = el.setBase.value.trim().replace(/\/+$/, "");
    save(LS_CFG, cfg);
    el.dot.className = "brand-dot";
    loadModels().then(loadCtx);
  });

  $("btn-export").addEventListener("click", function () {
    closeDrawer();
    exportMarkdown();
  });

  $("btn-clear").addEventListener("click", function () {
    closeDrawer();
    if (!msgs.length) { toast("This chat is already empty"); return; }
    deleteThread(curId);       // deletable + undoable, rather than wiped
  });

  $("btn-new").addEventListener("click", newChat);

  /* ── Theme ────────────────────────────────────────────── */
  function applyTheme() { document.documentElement.setAttribute("data-theme", cfg.theme); }
  $("btn-theme").addEventListener("click", function () {
    cfg.theme = cfg.theme === "dark" ? "light" : "dark";
    save(LS_CFG, cfg);
    applyTheme();
  });

  /* ── Shortcuts ────────────────────────────────────────── */
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (!el.modelMenu.hidden) return closeMenu();
      if (!el.drawer.hidden) return closeDrawer();
      if (busy && abort) return abort.abort();
    }
    // Cmd/Ctrl+K → new chat
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      $("btn-new").click();
    }
    // Slash focuses the composer when not already typing
    if (e.key === "/" && document.activeElement !== el.input &&
        !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) {
      e.preventDefault(); el.input.focus();
    }
  });

  window.addEventListener("beforeunload", function (e) {
    if (busy) { e.preventDefault(); e.returnValue = ""; }
  });

  /* ── Boot ─────────────────────────────────────────────── */
  applyTheme();
  bootThreads();
  applySidebar();
  renderSidebar();
  paint();
  autosize();
  // Window size is per-model, and loadModels may pick a different one than the
  // stored config if that model is gone — so read the context only after it settles.
  loadModels().then(loadCtx);
  el.input.focus();
  if (msgs.length) toBottom();
})();
