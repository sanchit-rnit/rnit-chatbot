/*!
 * sql-demo/app.js — Northwind text-to-SQL chatbot demo.
 *
 * Pipeline per question: build the frozen eval prompt -> ask the model for
 * SQL -> extract it -> execute it (read-only) -> ask the model to explain
 * the result in plain language. Steps 1/3/5 hit our own local server.py,
 * which reuses the real eval harness (models.build_prompt, extract.extract_sql,
 * a read-only DB connection) so the demo pipeline never drifts from scoring.
 * Steps 2 and 5's model calls go straight to the Mac Studio's OpenAI-compatible
 * server from the browser (it sends Access-Control-Allow-Origin: *).
 */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };

  var el = {
    thread: $("thread"), welcome: $("welcome"), scroll: $("scroll"),
    input: $("input"), send: $("btn-send"),
    modelBtn: $("model-btn"), modelLabel: $("model-label"), modelMenu: $("model-menu"),
    baseUrl: $("base-url"), dot: $("brand-dot"), toasts: $("toasts")
  };

  var LS = "rnit.sqldemo.cfg.v1";
  var busy = false;

  var cfg = Object.assign({ base: "http://192.168.1.180:1234/v1", model: "", theme: "dark" }, loadCfg());

  function loadCfg() {
    try { return JSON.parse(localStorage.getItem(LS)) || {}; } catch (e) { return {}; }
  }
  function saveCfg() { try { localStorage.setItem(LS, JSON.stringify(cfg)); } catch (e) {} }

  document.documentElement.setAttribute("data-theme", cfg.theme);
  $("btn-theme").addEventListener("click", function () {
    cfg.theme = cfg.theme === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", cfg.theme);
    saveCfg();
  });

  el.baseUrl.value = cfg.base;
  el.baseUrl.addEventListener("change", function () {
    cfg.base = el.baseUrl.value.trim().replace(/\/+$/, "");
    saveCfg();
    loadModels();
  });

  function toast(text, ms) {
    var t = document.createElement("div");
    t.className = "toast";
    t.textContent = text;
    el.toasts.appendChild(t);
    setTimeout(function () { t.remove(); }, ms || 3000);
  }

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function autosize() {
    el.input.style.height = "auto";
    el.input.style.height = Math.min(el.input.scrollHeight, 200) + "px";
  }
  el.input.addEventListener("input", function () {
    autosize();
    el.send.disabled = !el.input.value.trim() || busy;
  });
  el.input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!busy) submit(); }
  });
  el.send.addEventListener("click", function () { if (!busy) submit(); });
  $("suggestions").addEventListener("click", function (e) {
    var b = e.target.closest(".sugg");
    if (!b) return;
    el.input.value = b.dataset.p;
    autosize();
    el.send.disabled = false;
    submit();
  });

  /* ── Models (from the Mac Studio's OpenAI-compatible server) ───── */
  var models = [];
  function pretty(id) { return String(id).split("/").pop(); }

  function loadModels() {
    el.modelLabel.textContent = "Loading models…";
    fetch(cfg.base.replace(/\/+$/, "") + "/models", { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (j) {
        models = (j.data || []).map(function (d) { return d.id; })
          .filter(function (id) { return !/embed|whisper/i.test(id); });
        if (!models.length) throw new Error("no chat models reported");
        if (!cfg.model || models.indexOf(cfg.model) < 0) cfg.model = models[0];
        el.modelLabel.textContent = pretty(cfg.model);
        el.dot.className = "brand-dot online";
        buildMenu();
        saveCfg();
      })
      .catch(function (e) {
        el.modelLabel.textContent = "Offline";
        el.dot.className = "brand-dot offline";
        toast("Can't reach " + cfg.base + " (" + e.message + ")", 5000);
      });
  }

  function buildMenu() {
    el.modelMenu.innerHTML = "";
    models.forEach(function (id) {
      var b = document.createElement("button");
      b.className = "model-opt" + (id === cfg.model ? " active" : "");
      b.setAttribute("role", "option");
      b.innerHTML = '<span class="model-opt-name">' + esc(pretty(id)) + "</span>";
      b.title = id;
      b.addEventListener("click", function () {
        cfg.model = id;
        el.modelLabel.textContent = pretty(id);
        saveCfg();
        closeMenu();
      });
      el.modelMenu.appendChild(b);
    });
  }
  function openMenu() { el.modelMenu.hidden = false; el.modelBtn.setAttribute("aria-expanded", "true"); }
  function closeMenu() { el.modelMenu.hidden = true; el.modelBtn.setAttribute("aria-expanded", "false"); }
  el.modelBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    if (el.modelMenu.hidden) openMenu(); else closeMenu();
  });
  document.addEventListener("click", function () { closeMenu(); });

  /* ── Local API (server.py) — reuses the real eval harness ─────── */
  function api(path, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
        return j;
      });
    });
  }

  /* ── One-shot chat completion against the Mac (no streaming — kept
     simple and robust for a live demo) ──────────────────────────── */
  // Qwen3's chat template drops into a long hidden <think> block by default —
  // measured 2.5k-15k reasoning chars per call, which is what turned a two-call
  // turn (SQL + explanation) into ~21s. Appending the literal "/no_think" token
  // to the last user turn is Qwen3's own convention for skipping that block;
  // measured this cutting per-call time from seconds/tens-of-seconds to <1s
  // with no SQL quality loss. (chat_template_kwargs/enable_thinking params are
  // ignored by LM Studio's OpenAI-compatible endpoint — only the literal
  // in-prompt token works here.)
  function complete(prompt) {
    return fetch(cfg.base.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: "user", content: prompt + "\n/no_think" }],
        temperature: 0,
        stream: false
      })
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error("HTTP " + r.status + ": " + t.slice(0, 200)); });
      return r.json();
    }).then(function (j) {
      var m = (j.choices && j.choices[0] && j.choices[0].message) || {};
      return (m.content || "").trim();
    });
  }

  /* ── Rendering ──────────────────────────────────────────────────── */
  function mkUserMsg(text) {
    var wrap = document.createElement("div");
    wrap.className = "msg user";
    var b = document.createElement("div");
    b.className = "bubble";
    b.textContent = text;
    wrap.appendChild(b);
    el.thread.appendChild(wrap);
    el.welcome.classList.add("hidden");
    el.scroll.scrollTop = el.scroll.scrollHeight;
  }

  function mkAssistantMsg() {
    var wrap = document.createElement("div");
    wrap.className = "msg assistant";
    var av = document.createElement("div");
    av.className = "avatar";
    av.textContent = "AI";
    var body = document.createElement("div");
    body.className = "msg-body";
    wrap.appendChild(av); wrap.appendChild(body);
    el.thread.appendChild(wrap);
    el.welcome.classList.add("hidden");
    el.scroll.scrollTop = el.scroll.scrollHeight;
    return body;
  }

  function decorate(root) {
    var tables = root.querySelectorAll("table");
    for (var j = 0; j < tables.length; j++) {
      var tb = tables[j];
      if (tb.parentNode.classList.contains("table-wrap")) continue;
      var tw = document.createElement("div");
      tw.className = "table-wrap";
      tb.parentNode.insertBefore(tw, tb);
      tw.appendChild(tb);
    }
  }

  function resultsMarkdownTable(columns, rows, truncated) {
    if (!rows || !rows.length) return "_(query returned 0 rows)_";
    var head = "| " + columns.join(" | ") + " |";
    var sep = "| " + columns.map(function () { return "---"; }).join(" | ") + " |";
    var body = rows.map(function (r) {
      return "| " + r.map(function (v) {
        return v === null ? "_null_" : String(v).replace(/\|/g, "\\|");
      }).join(" | ") + " |";
    }).join("\n");
    var out = [head, sep, body].join("\n");
    if (truncated) out += "\n\n_(showing first " + rows.length + " rows)_";
    return out;
  }

  /* ── The pipeline ─────────────────────────────────────────────── */
  function setBusy(on) {
    busy = on;
    el.send.disabled = on || !el.input.value.trim();
  }

  function submit() {
    var text = el.input.value.trim();
    if (!text || busy) return;
    el.input.value = "";
    autosize();
    setBusy(true);

    mkUserMsg(text);

    var body = mkAssistantMsg();
    var step = document.createElement("div");
    step.className = "step";
    step.innerHTML = '<div class="dots"><i></i><i></i><i></i></div><span>Writing SQL…</span>';
    body.appendChild(step);
    var prose = document.createElement("div");
    prose.className = "prose";
    body.appendChild(prose);
    el.scroll.scrollTop = el.scroll.scrollHeight;

    var t0 = performance.now();
    var sql = "";

    api("/api/prompt", { question: text })
      .then(function (j) { return complete(j.prompt); })
      .then(function (raw) { return api("/api/extract", { text: raw }); })
      .then(function (j) {
        sql = j.sql;
        if (!sql) throw { message: "The model didn't produce a SQL query." };
        prose.innerHTML = window.mdRender("```sql\n" + sql + "\n```");
        decorate(prose);
        step.querySelector("span").textContent = "Running query…";
        el.scroll.scrollTop = el.scroll.scrollHeight;
        return api("/api/query", { sql: sql });
      })
      .then(function (result) {
        if (result.error) throw { message: result.error, sql: sql, execFail: true };
        var table = resultsMarkdownTable(result.columns, result.rows, result.truncated);
        prose.innerHTML = window.mdRender("```sql\n" + sql + "\n```\n\n" + table);
        decorate(prose);
        step.querySelector("span").textContent = "Writing explanation…";
        el.scroll.scrollTop = el.scroll.scrollHeight;

        var explainPrompt =
          "You are a helpful data analyst. A user asked a question about the Northwind " +
          "sales database. Below are the question, the SQL query that was run against " +
          "the real database, and the result it returned.\n\n" +
          "Question: " + text + "\n\n" +
          "SQL used:\n" + sql + "\n\n" +
          "Result:\n" + table + "\n\n" +
          "Write a short, clear, plain-language answer to the question using this result. " +
          "Reference the actual numbers. Do not show SQL or mention row counts/database " +
          "mechanics unless it's relevant to the answer. If the result is empty, say so plainly.";

        return complete(explainPrompt).then(function (explanation) {
          var ms = performance.now() - t0;
          step.remove();
          prose.innerHTML = window.mdRender(
            "```sql\n" + sql + "\n```\n\n" + table + "\n\n---\n\n" + (explanation || "_(no explanation returned)_")
          );
          decorate(prose);
          var meta = document.createElement("div");
          meta.className = "meta";
          meta.textContent = (ms / 1000).toFixed(1) + "s · " + pretty(cfg.model);
          body.appendChild(meta);
        });
      })
      .catch(function (err) {
        step.remove();
        var message = (err && err.message) || String(err);
        var shown = err && err.execFail
          ? "```sql\n" + err.sql + "\n```\n\n**Query failed:** " + esc(message)
          : "**" + esc(message) + "**";
        prose.innerHTML = window.mdRender(shown);
        decorate(prose);
        toast(message, 5000);
      })
      .finally(function () {
        setBusy(false);
        el.scroll.scrollTop = el.scroll.scrollHeight;
      });
  }

  loadModels();
  autosize();
})();
