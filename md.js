/*!
 * md.js — dependency-free Markdown renderer + syntax highlighter for LLM chat UIs.
 *
 * Exposes exactly one global:  window.mdRender(markdownText) -> HTML string
 *
 * SECURITY MODEL (read this before changing anything):
 *   The entire input is HTML-escaped ONCE, up front, before any parsing happens.
 *   Everything downstream (block parser, inline parser, highlighter) operates on
 *   that already-escaped string and only ever ADDS markup that this file authors.
 *   Therefore raw model/user HTML can never reach the output. The corollary is:
 *   NEVER call escapeHtml() a second time on parsed text (that would produce
 *   &amp;lt; double-escaping), and NEVER insert text into the output that did not
 *   come through the escaped pipeline.
 *
 *   Because `&` becomes `&amp;` at step one, entity-smuggling tricks like
 *   `&#106;avascript:` are inert: they end up as the literal text "&#106;avascript:"
 *   which is not a scheme our URL sanitizer accepts.
 *
 * STREAMING MODEL:
 *   mdRender() is called repeatedly on partial markdown as tokens arrive. Every
 *   construct degrades gracefully when unterminated (an open ``` fence renders as
 *   a code block in progress), and the whole body is wrapped in try/catch so the
 *   UI can never be broken by a parse bug.
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 1. Escaping / URL sanitizing
   * ------------------------------------------------------------------ */

  // The one and only escape. Called once per render on the raw input.
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Matches any entity our escaper can emit (plus a few tolerated extras).
  // Used by the highlighter so a token scan can never start inside an entity.
  var ENTITY_SRC = '&(?:amp|lt|gt|quot|nbsp|#39|#x27|#\\d{1,7}|#[xX][0-9a-fA-F]{1,6});';

  /**
   * Link href sanitizer. Input is ALREADY escaped text.
   * Only http://, https:// and mailto: survive; everything else returns null and
   * the caller renders plain text instead of an anchor.
   */
  function safeUrl(url) {
    if (!url) return null;
    var u = String(url);
    // Strip whitespace + C0/C1 controls anywhere in the scheme region: browsers
    // ignore them, so `java\tscript:` must not sneak past the scheme test.
    var probe = u.replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
    if (/^(?:https?:\/\/|mailto:)/.test(probe)) return u.replace(/[\u0000-\u001f\u007f]/g, '');
    return null;
  }

  /**
   * Image src sanitizer. http/https, or data:image/* for common raster types.
   * data:image/svg+xml is deliberately REJECTED — SVG can carry script.
   */
  function safeImgUrl(url) {
    if (!url) return null;
    var u = String(url);
    var probe = u.replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
    if (/^https?:\/\//.test(probe)) return u.replace(/[\u0000-\u001f\u007f]/g, '');
    if (/^data:image\/(?:png|jpe?g|gif|webp|bmp|x-icon|avif);base64,[a-z0-9+/=]+$/.test(probe)) {
      return u.replace(/[\u0000-\u0020\u007f]/g, '');
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * 2. Syntax highlighter
   *
   * Design: a single left-to-right scanner over ALREADY-ESCAPED code. Rules are
   * sticky regexes tried in order at the current index. The critical invariant is
   * that the scanner never starts a match inside an HTML entity and no rule can
   * end inside one:
   *   - an entity rule is always present and consumes `&...;` atomically, so the
   *     cursor can never land mid-entity;
   *   - rules that may swallow `&` (strings/comments) only terminate on a full
   *     delimiter, a newline, or EOF — never mid-entity;
   *   - the single-character fallback is only reachable for chars no rule claimed,
   *     and `&` is always claimed.
   * ------------------------------------------------------------------ */

  function rx(src, flags) { return new RegExp(src, 'y' + (flags || '')); }

  // String literals, expressed against the ESCAPED forms of the quote chars.
  // Body = a backslash escape, OR any entity that isn't the closing quote, OR a
  // plain non-&/non-backslash char. Terminates on the closing quote or EOL/EOF,
  // so an unterminated string still highlights (streaming-friendly).
  var STR_DQ = rx('&quot;(?:\\\\[\\s\\S]|&(?:amp|lt|gt|#39|nbsp);|[^&\\\\\\n])*(?:&quot;|(?=\\n|$))');
  var STR_SQ = rx('&#39;(?:\\\\[\\s\\S]|&(?:amp|lt|gt|quot|nbsp);|[^&\\\\\\n])*(?:&#39;|(?=\\n|$))');
  var STR_TICK = rx('`(?:\\\\[\\s\\S]|[^`\\\\])*(?:`|$)');

  var ENTITY = rx(ENTITY_SRC);
  // Operators that got escaped into entities. Listed longest-first. Every
  // alternative is a whole entity, so matching these can't corrupt escaping.
  var ENTITY_OP = rx('(?:&lt;&lt;&lt;|&gt;&gt;&gt;|&amp;&amp;|&lt;&lt;=?|&gt;&gt;=?|&lt;=|&gt;=|&amp;=|&amp;|&lt;|&gt;)');
  var WS = rx('\\s+');
  var NUM = rx('(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\\d[\\d_]*)?\\.?\\d[\\d_]*(?:[eE][+-]?\\d+)?)[nlLfFdDuU]?');
  var LINE_C_SLASH = rx('//[^\\n]*');
  var BLOCK_C = rx('/\\*[\\s\\S]*?(?:\\*/|$)');
  var LINE_C_HASH = rx('#[^\\n]*');

  // flags: pass 'i' for case-insensitive keyword sets (SQL).
  function kw(words, flags) { return rx('\\b(?:' + words + ')\\b', flags); }

  var JS_KW = 'const|let|var|function|class|extends|implements|interface|type|enum|namespace|declare|' +
    'return|if|else|for|while|do|switch|case|default|break|continue|throw|try|catch|finally|' +
    'new|delete|typeof|instanceof|in|of|void|yield|await|async|static|get|set|public|private|' +
    'protected|readonly|abstract|import|export|from|as|with|debugger|super|this|constructor|' +
    'true|false|null|undefined|NaN|Infinity|satisfies|keyof|infer|is|any|unknown|never|string|' +
    'number|boolean|symbol|bigint|object';

  var PY_KW = 'def|class|lambda|return|yield|if|elif|else|for|while|break|continue|pass|import|' +
    'from|as|with|try|except|finally|raise|assert|del|global|nonlocal|in|is|not|and|or|' +
    'async|await|match|case|self|cls|None|True|False';

  var SQL_KW = 'select|from|where|and|or|not|insert|into|values|update|set|delete|create|alter|drop|' +
    'table|view|index|primary|foreign|key|references|join|inner|left|right|full|outer|cross|on|' +
    'group|by|order|having|limit|offset|union|all|distinct|as|case|when|then|else|end|null|is|' +
    'in|between|like|exists|count|sum|avg|min|max|cast|with|asc|desc|default|constraint|unique|' +
    'check|begin|commit|rollback|transaction|if|returning|using|over|partition';

  var BASH_KW = 'if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|select|time|' +
    'return|local|export|readonly|declare|unset|shift|source|alias|eval|exec|trap|set|' +
    'echo|printf|cd|pwd|exit|read|test|true|false';

  var GENERIC_KW = 'if|else|elif|for|while|do|done|end|then|fi|switch|case|default|break|continue|' +
    'return|function|func|fn|def|class|struct|enum|interface|trait|impl|module|package|import|' +
    'include|require|from|as|new|delete|try|catch|finally|throw|throws|raise|public|private|' +
    'protected|static|const|let|var|val|final|void|null|nil|none|true|false|self|this|and|or|not|in|is';

  // Identifier immediately followed by "(" => call site.
  var FN_CALL = rx('[A-Za-z_$][A-Za-z0-9_$]*(?=\\s*\\()');
  var IDENT = rx('[A-Za-z_$][A-Za-z0-9_$]*');
  var PUNCT = rx('[{}()\\[\\];,.]');
  var OP = rx('[+\\-*/%=!?:|^~@]+');

  var LANGS = {};

  LANGS.js = [
    { re: LINE_C_SLASH, cls: 'com' },
    { re: BLOCK_C, cls: 'com' },
    { re: STR_DQ, cls: 'str' },
    { re: STR_SQ, cls: 'str' },
    { re: STR_TICK, cls: 'str' },
    { re: NUM, cls: 'num' },
    { re: ENTITY_OP, cls: 'op' },
    { re: ENTITY, cls: null },
    { re: kw(JS_KW), cls: 'kw' },
    { re: FN_CALL, cls: 'fn' },
    { re: IDENT, cls: null },
    { re: WS, cls: null },
    { re: PUNCT, cls: 'punct' },
    { re: OP, cls: 'op' }
  ];

  LANGS.python = [
    { re: LINE_C_HASH, cls: 'com' },
    // Triple-quoted strings first (with optional r/b/f/u prefix), else the pair
    // of quotes would be read as an empty string.
    { re: rx('[rRbBuUfF]{0,2}&quot;&quot;&quot;[\\s\\S]*?(?:&quot;&quot;&quot;|$)'), cls: 'str' },
    { re: rx('[rRbBuUfF]{0,2}&#39;&#39;&#39;[\\s\\S]*?(?:&#39;&#39;&#39;|$)'), cls: 'str' },
    { re: rx('[rRbBuUfF]{0,2}' + STR_DQ.source), cls: 'str' },
    { re: rx('[rRbBuUfF]{0,2}' + STR_SQ.source), cls: 'str' },
    { re: rx('@[A-Za-z_][A-Za-z0-9_.]*'), cls: 'fn' },
    { re: NUM, cls: 'num' },
    { re: ENTITY_OP, cls: 'op' },
    { re: ENTITY, cls: null },
    { re: kw(PY_KW), cls: 'kw' },
    { re: FN_CALL, cls: 'fn' },
    { re: IDENT, cls: null },
    { re: WS, cls: null },
    { re: PUNCT, cls: 'punct' },
    { re: OP, cls: 'op' }
  ];

  LANGS.json = [
    // Object keys: a string followed by ':'.
    { re: rx(STR_DQ.source + '(?=\\s*:)'), cls: 'fn' },
    { re: STR_DQ, cls: 'str' },
    { re: STR_SQ, cls: 'str' },
    { re: NUM, cls: 'num' },
    { re: kw('true|false|null'), cls: 'kw' },
    { re: ENTITY, cls: null },
    { re: IDENT, cls: null },
    { re: WS, cls: null },
    { re: rx('[{}\\[\\],:]'), cls: 'punct' },
    { re: OP, cls: 'op' }
  ];

  LANGS.html = [
    { re: rx('&lt;!--[\\s\\S]*?(?:--&gt;|$)'), cls: 'com' },
    { re: rx('&lt;!\\[CDATA\\[[\\s\\S]*?(?:\\]\\]&gt;|$)'), cls: 'str' },
    { re: rx('&lt;![A-Za-z][^&\\n]*(?:&gt;|(?=\\n|$))'), cls: 'kw' },
    { re: rx('&lt;\\?[\\s\\S]*?(?:\\?&gt;|$)'), cls: 'kw' },
    { re: rx('&lt;/?[A-Za-z][A-Za-z0-9:._-]*'), cls: 'kw' },
    { re: rx('/?&gt;'), cls: 'kw' },
    { re: rx('[A-Za-z_:][A-Za-z0-9:._-]*(?=\\s*=)'), cls: 'fn' },
    { re: STR_DQ, cls: 'str' },
    { re: STR_SQ, cls: 'str' },
    { re: ENTITY, cls: null },
    { re: IDENT, cls: null },
    { re: WS, cls: null },
    { re: rx('[=/]'), cls: 'punct' }
  ];

  LANGS.css = [
    { re: BLOCK_C, cls: 'com' },
    { re: STR_DQ, cls: 'str' },
    { re: STR_SQ, cls: 'str' },
    { re: rx('@[A-Za-z-]+'), cls: 'kw' },
    { re: rx('#[0-9a-fA-F]{3,8}\\b'), cls: 'num' },
    { re: rx('-?(?:\\d*\\.)?\\d+(?:%|[A-Za-z]{1,4})?'), cls: 'num' },
    { re: rx('[-A-Za-z_][A-Za-z0-9_-]*(?=\\s*\\()'), cls: 'fn' },
    // Property names: an identifier directly before ':'. (Pseudo-selectors like
    // a:hover get the same class — cosmetic only.)
    { re: rx('[-A-Za-z_][A-Za-z0-9_-]*(?=\\s*:)'), cls: 'kw' },
    { re: ENTITY_OP, cls: 'op' },
    { re: ENTITY, cls: null },
    { re: rx('[-A-Za-z_][A-Za-z0-9_-]*'), cls: null },
    { re: WS, cls: null },
    { re: rx('[{}();:,]'), cls: 'punct' },
    { re: OP, cls: 'op' }
  ];

  LANGS.bash = [
    { re: LINE_C_HASH, cls: 'com' },
    { re: STR_DQ, cls: 'str' },
    { re: STR_SQ, cls: 'str' },
    { re: rx('\\$(?:\\{[^}\\n]*\\}?|\\((?:[^()\\n]*\\)?)|[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])'), cls: 'fn' },
    { re: rx('--?[A-Za-z][A-Za-z0-9-]*'), cls: 'op' },
    { re: NUM, cls: 'num' },
    { re: ENTITY_OP, cls: 'op' },
    { re: ENTITY, cls: null },
    { re: kw(BASH_KW), cls: 'kw' },
    { re: IDENT, cls: null },
    { re: WS, cls: null },
    { re: rx('[{}()\\[\\];,]'), cls: 'punct' },
    { re: rx('[|&+*/%=!?:^~]+'), cls: 'op' }
  ];

  LANGS.sql = [
    { re: rx('--[^\\n]*'), cls: 'com' },
    { re: BLOCK_C, cls: 'com' },
    { re: STR_SQ, cls: 'str' },
    { re: STR_DQ, cls: 'str' },
    { re: rx('`(?:[^`\\n])*(?:`|$)'), cls: 'str' },
    { re: NUM, cls: 'num' },
    { re: ENTITY_OP, cls: 'op' },
    { re: ENTITY, cls: null },
    { re: kw(SQL_KW, 'i'), cls: 'kw' },
    { re: FN_CALL, cls: 'fn' },
    { re: IDENT, cls: null },
    { re: WS, cls: null },
    { re: PUNCT, cls: 'punct' },
    { re: OP, cls: 'op' }
  ];

  LANGS.generic = [
    { re: LINE_C_SLASH, cls: 'com' },
    { re: BLOCK_C, cls: 'com' },
    { re: LINE_C_HASH, cls: 'com' },
    { re: STR_DQ, cls: 'str' },
    { re: STR_SQ, cls: 'str' },
    { re: STR_TICK, cls: 'str' },
    { re: NUM, cls: 'num' },
    { re: ENTITY_OP, cls: 'op' },
    { re: ENTITY, cls: null },
    { re: kw(GENERIC_KW), cls: 'kw' },
    { re: FN_CALL, cls: 'fn' },
    { re: IDENT, cls: null },
    { re: WS, cls: null },
    { re: PUNCT, cls: 'punct' },
    { re: OP, cls: 'op' }
  ];

  var LANG_ALIAS = {
    js: 'js', jsx: 'js', javascript: 'js', mjs: 'js', cjs: 'js', node: 'js',
    ts: 'js', tsx: 'js', typescript: 'js', 'js/ts': 'js', es6: 'js',
    py: 'python', python: 'python', python3: 'python', py3: 'python',
    json: 'json', json5: 'json', jsonc: 'json',
    html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html',
    xhtml: 'html', markup: 'html',
    css: 'css', scss: 'css', sass: 'css', less: 'css',
    bash: 'bash', sh: 'bash', shell: 'bash', zsh: 'bash', ksh: 'bash',
    console: 'bash', shellsession: 'bash', terminal: 'bash',
    sql: 'sql', mysql: 'sql', postgres: 'sql', postgresql: 'sql',
    psql: 'sql', sqlite: 'sql', plsql: 'sql'
  };

  // Above this size we skip highlighting entirely — correctness/perf over polish.
  var MAX_HIGHLIGHT = 100000;

  function highlight(escapedCode, lang) {
    try {
      if (!escapedCode || escapedCode.length > MAX_HIGHLIGHT) return escapedCode;
      var key = LANG_ALIAS[String(lang || '').toLowerCase()];
      var rules = key ? LANGS[key] : (lang ? LANGS.generic : null);
      if (!rules) return escapedCode; // no lang tag -> leave plain
      var out = [];
      var i = 0;
      var n = escapedCode.length;
      var guard = 0;
      while (i < n) {
        if (++guard > n + 16) return escapedCode; // paranoia: never loop forever
        var hit = false;
        for (var r = 0; r < rules.length; r++) {
          var rule = rules[r];
          rule.re.lastIndex = i;
          var m = rule.re.exec(escapedCode);
          if (m && m[0].length > 0) {
            if (rule.cls) out.push('<span class="tok-' + rule.cls + '">', m[0], '</span>');
            else out.push(m[0]);
            i += m[0].length;
            hit = true;
            break;
          }
        }
        if (!hit) {
          // Unclaimed char. `&` is always claimed by an entity rule, so this can
          // never slice an entity in half.
          out.push(escapedCode.charAt(i));
          i++;
        }
      }
      return out.join('');
    } catch (e) {
      return escapedCode; // escaping intact beats highlighting, always
    }
  }

  /* ------------------------------------------------------------------ *
   * 3. Inline rendering (operates on escaped text)
   * ------------------------------------------------------------------ */

  var PH = '\u0000'; // placeholder delimiter; stripped from input up front

  function InlineCtx() { this.store = []; }
  InlineCtx.prototype.hold = function (html) {
    this.store.push(html);
    return PH + (this.store.length - 1) + PH;
  };
  InlineCtx.prototype.restore = function (s) {
    var self = this;
    for (var pass = 0; pass < 12 && s.indexOf(PH) !== -1; pass++) {
      s = s.replace(/\u0000(\d+)\u0000/g, function (m, n) {
        var v = self.store[+n];
        return v === undefined ? '' : v;
      });
    }
    return s.replace(/\u0000/g, '');
  };

  // Trim trailing junk off an autolinked URL without ever cutting an entity in half.
  function trimAutolink(u) {
    u = u.replace(/(?:&quot;|&#39;|&lt;|&gt;)+$/, '');
    var guard = 0;
    while (u.length && /[.,;:!?]$/.test(u) && guard++ < 64) {
      if (/&(?:[A-Za-z]+|#[0-9A-Fa-fxX]+);$/.test(u)) break; // ends in a full entity: keep
      u = u.slice(0, -1);
    }
    // Balance a trailing ")" that isn't matched by a "(" inside the URL.
    while (/\)$/.test(u) && (u.split(')').length - 1) > (u.split('(').length - 1)) u = u.slice(0, -1);
    return u;
  }

  function emphasis(s) {
    // ~~strike~~
    s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
    // ***bold italic*** / ___bold italic___
    s = s.replace(/(\*\*\*|___)(?=\S)([\s\S]*?\S)\1/g, '<strong><em>$2</em></strong>');
    // **bold** / __bold__
    s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^A-Za-z0-9_])__(?=\S)([\s\S]*?\S)__(?![A-Za-z0-9_])/g, '$1<strong>$2</strong>');
    // *italic*
    s = s.replace(/\*(?=\S)([^*]*?\S)\*/g, '<em>$1</em>');
    // _italic_ — word-boundary guarded so snake_case_names survive.
    s = s.replace(/(^|[^A-Za-z0-9_])_(?=\S)([^_]*?\S)_(?![A-Za-z0-9_])/g, '$1<em>$2</em>');
    return s;
  }

  function renderInline(src) {
    var ctx = new InlineCtx();
    var s = String(src);

    // Backslash-escaped backslash/backtick must be neutralized before code spans.
    s = s.replace(/\\\\/g, function () { return ctx.hold('\\'); });
    s = s.replace(/\\`/g, function () { return ctx.hold('`'); });

    // Inline code, longest fence first via the backreference. Double-backtick
    // spans can contain single backticks. Unterminated backticks simply stay
    // literal, which is exactly what we want mid-stream.
    s = s.replace(/(`+)([\s\S]*?)\1(?!`)/g, function (m, ticks, code) {
      var c = code;
      // CommonMark: strip one leading AND trailing space (lets you write `` ` ``),
      // but not when the content is nothing but spaces.
      if (/^ /.test(c) && / $/.test(c) && /[^ ]/.test(c)) c = c.slice(1, -1);
      return ctx.hold('<code class="md-code-inline">' + c + '</code>');
    });

    // Remaining backslash escapes of markdown punctuation.
    s = s.replace(/\\([\\`*_{}\[\]()#+\-.!>~|])/g, function (m, ch) { return ctx.hold(ch); });

    // Images: ![alt](src "title")
    s = s.replace(/!\[([^\]]*)\]\(\s*([^\s)]*)(?:\s+[^)]*?)?\)/g, function (m, alt, url) {
      var src2 = safeImgUrl(url);
      if (!src2) return ctx.hold(alt || ''); // unsafe scheme -> alt text only
      return ctx.hold('<img src="' + src2 + '" alt="' + alt + '" loading="lazy">');
    });

    // Links: [text](url "title")
    s = s.replace(/\[((?:[^\[\]]|\[[^\]]*\])*)\]\(\s*([^\s)]*)(?:\s+[^)]*?)?\)/g, function (m, text, url) {
      var href = safeUrl(url);
      var label = emphasis(text);
      if (!href) return ctx.hold(label); // javascript:/data:/etc -> plain text
      return ctx.hold('<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + '</a>');
    });

    // <http://...> style autolinks (angle brackets are escaped by now).
    s = s.replace(/&lt;(https?:\/\/[^\s&]*(?:&amp;[^\s&]*)*)&gt;/g, function (m, url) {
      var href = safeUrl(url);
      if (!href) return m;
      return ctx.hold('<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + href + '</a>');
    });

    // Bare autolinks. Existing links are placeholders already, so no double-linking.
    s = s.replace(/(^|[\s(\[;])(https?:\/\/[^\s<>()\[\]\u0000]+)/g, function (m, pre, url) {
      var trimmed = trimAutolink(url);
      var tail = url.slice(trimmed.length);
      var href = safeUrl(trimmed);
      if (!href) return m;
      return pre + ctx.hold('<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + href + '</a>') + tail;
    });

    s = emphasis(s);
    return ctx.restore(s);
  }

  /* ------------------------------------------------------------------ *
   * 4. Block parsing helpers
   * ------------------------------------------------------------------ */

  function expandLeadingTabs(line) {
    return line.replace(/^[ \t]+/, function (ws) {
      var col = 0, out = '';
      for (var i = 0; i < ws.length; i++) {
        if (ws.charAt(i) === '\t') { var add = 4 - (col % 4); out += new Array(add + 1).join(' '); col += add; }
        else { out += ' '; col++; }
      }
      return out;
    });
  }

  function indentOf(line) { return /^ */.exec(line)[0].length; }
  function isBlank(line) { return !line || !line.trim(); }

  var RE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\n]*)$/;
  var RE_HR = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  var RE_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+([^\n]*?))?[ \t]*$/;
  var RE_QUOTE = /^ {0,3}&gt;/;
  var RE_BULLET = /^( *)([-*+])([ \t]+|$)([\s\S]*)$/;
  var RE_ORDERED = /^( *)(\d{1,9})([.)])([ \t]+|$)([\s\S]*)$/;
  var RE_INDENT_CODE = /^ {4}/;

  function matchItem(line) {
    var m = RE_BULLET.exec(line);
    if (m) {
      // "---" / "***" are horizontal rules, not list items.
      if (RE_HR.test(line)) return null;
      return {
        indent: m[1].length, ordered: false, num: 1,
        markerLen: m[1].length + 1 + m[3].length
      };
    }
    m = RE_ORDERED.exec(line);
    if (m) {
      return {
        indent: m[1].length, ordered: true, num: parseInt(m[2], 10),
        markerLen: m[1].length + m[2].length + 1 + m[4].length
      };
    }
    return null;
  }

  // Does this line start a block that terminates an open paragraph?
  function isBlockStart(line) {
    if (RE_FENCE.test(line)) return true;
    if (RE_HR.test(line)) return true;
    if (RE_HEADING.test(line)) return true;
    if (RE_QUOTE.test(line)) return true;
    if (matchItem(line) && indentOf(line) < 4) return true;
    return false;
  }

  function isDelimRow(line) {
    if (!line || line.indexOf('|') === -1 && line.indexOf('-') === -1) return false;
    return /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(line) && /-/.test(line);
  }

  // Split a table row on unescaped pipes.
  function splitRow(line) {
    var s = line.trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|' && s.charAt(s.length - 2) !== '\\') s = s.slice(0, -1);
    var cells = [];
    var cur = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === '\\' && s.charAt(i + 1) === '|') { cur += '|'; i++; continue; }
      if (ch === '|') { cells.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur);
    return cells.map(function (c) { return c.trim(); });
  }

  function sanitizeLang(info) {
    // info is escaped text; keep only a conservative identifier charset.
    var first = String(info || '').trim().split(/\s+/)[0] || '';
    first = first.replace(/[^A-Za-z0-9_+#.-]/g, '');
    return first.slice(0, 32);
  }

  function codeBlockHtml(code, lang) {
    var l = lang || 'text';
    return '<pre class="code-block" data-lang="' + l + '"><code class="language-' + l + '">' +
      highlight(code, lang) + '</code></pre>';
  }

  /* ------------------------------------------------------------------ *
   * 5. Block parser
   * ------------------------------------------------------------------ */

  function parseBlocks(lines, depth) {
    depth = depth || 0;
    var out = [];
    if (depth > 12) return ''; // runaway-nesting guard
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      if (isBlank(line)) { i++; continue; }

      // ---- fenced code -------------------------------------------------
      var fm = RE_FENCE.exec(line);
      if (fm) {
        var fence = fm[1];
        var fchar = fence.charAt(0);
        var info = fm[2];
        // ``` fences can't have backticks in the info string.
        if (!(fchar === '`' && info.indexOf('`') !== -1)) {
          var lang = sanitizeLang(info);
          var body = [];
          i++;
          while (i < lines.length) {
            var cl = lines[i];
            var cm = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(cl);
            if (cm && cm[1].charAt(0) === fchar && cm[1].length >= fence.length) { i++; break; }
            body.push(cl);
            i++;
          }
          // Unterminated fence: we simply emit what we have so far (streaming).
          out.push(codeBlockHtml(body.join('\n'), lang));
          continue;
        }
      }

      // ---- horizontal rule ---------------------------------------------
      if (RE_HR.test(line)) { out.push('<hr>'); i++; continue; }

      // ---- heading ------------------------------------------------------
      var hm = RE_HEADING.exec(line);
      if (hm) {
        var lvl = hm[1].length;
        var text = (hm[2] || '').replace(/[ \t]+#+[ \t]*$/, '');
        out.push('<h' + lvl + '>' + renderInline(text) + '</h' + lvl + '>');
        i++;
        continue;
      }

      // ---- blockquote ---------------------------------------------------
      if (RE_QUOTE.test(line)) {
        var q = [];
        var prevBlank = false;
        while (i < lines.length) {
          var ql = lines[i];
          if (RE_QUOTE.test(ql)) {
            q.push(ql.replace(/^ {0,3}&gt; ?/, ''));
            prevBlank = false;
            i++;
          } else if (!isBlank(ql) && !prevBlank && !isBlockStart(ql)) {
            q.push(ql); // lazy continuation
            i++;
          } else break;
        }
        out.push('<blockquote>' + parseBlocks(q, depth + 1) + '</blockquote>');
        continue;
      }

      // ---- table --------------------------------------------------------
      if (line.indexOf('|') !== -1 && i + 1 < lines.length && isDelimRow(lines[i + 1])) {
        var res = parseTable(lines, i, depth);
        if (res) { out.push(res.html); i = res.next; continue; }
      }

      // ---- list ---------------------------------------------------------
      var it = matchItem(line);
      if (it && it.indent < 4) {
        var lres = parseList(lines, i, depth);
        out.push(lres.html);
        i = lres.next;
        continue;
      }

      // ---- indented code -------------------------------------------------
      if (RE_INDENT_CODE.test(line)) {
        var cbody = [];
        while (i < lines.length && (RE_INDENT_CODE.test(lines[i]) || isBlank(lines[i]))) {
          // Don't swallow trailing blank lines that belong to the next block.
          if (isBlank(lines[i])) {
            var j = i;
            while (j < lines.length && isBlank(lines[j])) j++;
            if (j >= lines.length || !RE_INDENT_CODE.test(lines[j])) break;
            for (var b = i; b < j; b++) cbody.push('');
            i = j;
            continue;
          }
          cbody.push(lines[i].slice(4));
          i++;
        }
        out.push(codeBlockHtml(cbody.join('\n'), ''));
        continue;
      }

      // ---- paragraph -----------------------------------------------------
      var p = [];
      while (i < lines.length && !isBlank(lines[i])) {
        if (p.length && isBlockStart(lines[i])) break;
        if (p.length && lines[i].indexOf('|') !== -1 && i + 1 < lines.length && isDelimRow(lines[i + 1])) break;
        p.push(lines[i].trim());
        i++;
      }
      if (p.length) {
        // Single newlines inside a paragraph become <br>.
        var html = p.map(renderInline).join('<br>');
        out.push('<p>' + html + '</p>');
      } else {
        i++; // defensive: always make progress
      }
    }

    return out.join('\n');
  }

  function parseTable(lines, start, depth) {
    var header = splitRow(lines[start]);
    var delim = splitRow(lines[start + 1]);
    if (!header.length || !delim.length) return null;

    var aligns = delim.map(function (d) {
      var left = /^:/.test(d), right = /:$/.test(d);
      if (left && right) return 'center';
      if (right) return 'right';
      if (left) return 'left';
      return '';
    });

    var i = start + 2;
    var rows = [];
    while (i < lines.length && !isBlank(lines[i]) && lines[i].indexOf('|') !== -1) {
      if (isBlockStart(lines[i])) break;
      rows.push(splitRow(lines[i]));
      i++;
    }

    function cell(tag, content, idx) {
      var a = aligns[idx] || '';
      return '<' + tag + (a ? ' style="text-align:' + a + '"' : '') + '>' + renderInline(content || '') + '</' + tag + '>';
    }

    var html = '<table class="md-table"><thead><tr>';
    for (var h = 0; h < header.length; h++) html += cell('th', header[h], h);
    html += '</tr></thead>';
    if (rows.length) {
      html += '<tbody>';
      for (var r = 0; r < rows.length; r++) {
        html += '<tr>';
        for (var c = 0; c < header.length; c++) html += cell('td', rows[r][c], c);
        html += '</tr>';
      }
      html += '</tbody>';
    }
    html += '</table>';
    return { html: html, next: i };
  }

  function parseList(lines, start, depth) {
    var first = matchItem(lines[start]);
    var base = first.indent;
    var ordered = first.ordered;
    var items = [];
    var loose = false;
    var i = start;

    while (i < lines.length) {
      var line = lines[i];

      if (isBlank(line)) {
        // Peek past the blank run: does the list continue?
        var j = i;
        while (j < lines.length && isBlank(lines[j])) j++;
        if (j >= lines.length) { i = j; break; }
        var nxItem = matchItem(lines[j]);
        var nxInd = indentOf(lines[j]);
        var continues = (nxItem && nxItem.indent >= base && nxItem.indent <= base + 1 && nxItem.ordered === ordered) ||
          nxInd >= base + 2;
        if (!continues) break;
        loose = true;
        if (items.length) items[items.length - 1].lines.push('');
        i = j;
        continue;
      }

      var it = matchItem(line);
      var ind = indentOf(line);

      // Sibling item at this level.
      if (it && ind >= base && ind <= base + 1) {
        if (it.ordered !== ordered) break; // different list type -> new list
        items.push({ lines: [line.slice(it.markerLen)], contentIndent: it.markerLen, num: it.num });
        i++;
        continue;
      }

      if (!items.length) break;
      var cur = items[items.length - 1];
      var lastLine = cur.lines[cur.lines.length - 1];

      // Deeper content (nested list, code, extra paragraphs) -> belongs to item.
      if (ind >= base + 2) {
        cur.lines.push(line.slice(Math.min(cur.contentIndent, ind)));
        i++;
        continue;
      }

      // Lazy paragraph continuation.
      if (!isBlank(lastLine) && !isBlockStart(line) && !(it && ind < base)) {
        cur.lines.push(line.trim());
        i++;
        continue;
      }

      break;
    }

    // Item is loose if it contains an internal blank line.
    for (var k = 0; k < items.length && !loose; k++) {
      var ls = items[k].lines;
      for (var q2 = 0; q2 < ls.length - 1; q2++) if (isBlank(ls[q2])) { loose = true; break; }
    }

    var html = [];
    for (var n = 0; n < items.length; n++) {
      html.push(renderItem(items[n], !loose, depth));
    }

    var tag = ordered ? 'ol' : 'ul';
    var attrs = '';
    if (ordered && items.length && items[0].num !== 1 && !isNaN(items[0].num)) attrs += ' start="' + items[0].num + '"';
    return {
      html: '<' + tag + ' class="md-list"' + attrs + '>' + html.join('') + '</' + tag + '>',
      next: i
    };
  }

  function renderItem(item, tight, depth) {
    var lines = item.lines.slice();
    var task = null;

    // Task list marker: "[ ] " / "[x] " at the very start of the item.
    var tm = /^\[([ xX])\](?:[ \t]+|$)([\s\S]*)$/.exec(lines[0] || '');
    if (tm) {
      task = tm[1].toLowerCase() === 'x';
      lines[0] = tm[2];
    }

    var body = parseBlocks(lines, depth + 1);
    if (tight) {
      // Tight items don't wrap their leading text in <p>.
      body = body.replace(/^<p>([\s\S]*?)<\/p>\n?/, '$1');
    }

    if (task !== null) {
      var box = '<input type="checkbox" disabled' + (task ? ' checked' : '') + '> ';
      return '<li class="task-list-item">' + box + body + '</li>';
    }
    return '<li>' + body + '</li>';
  }

  /* ------------------------------------------------------------------ *
   * 6. Entry point
   * ------------------------------------------------------------------ */

  function mdRender(markdownText) {
    try {
      if (markdownText === null || markdownText === undefined) return '';
      var raw = String(markdownText);
      if (!raw) return '';

      // STEP 1 — escape everything, exactly once. Nothing below re-escapes.
      var text = escapeHtml(raw)
        .replace(/\u0000/g, '')      // reserve NUL for internal placeholders
        .replace(/\r\n?/g, '\n');    // normalize newlines

      var lines = text.split('\n').map(expandLeadingTabs);
      var html = parseBlocks(lines, 0);
      return html;
    } catch (e) {
      // Never break the UI: fall back to fully-escaped plain text.
      try {
        return '<p>' + escapeHtml(String(markdownText)) + '</p>';
      } catch (e2) {
        return '<p></p>';
      }
    }
  }

  if (typeof window !== 'undefined') window.mdRender = mdRender;
  // Node/test harness convenience only; browsers use window.mdRender.
  if (typeof module !== 'undefined' && module.exports) module.exports = mdRender;
})();
