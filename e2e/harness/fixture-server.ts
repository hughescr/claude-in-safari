/**
 * Loopback HTTP fixture server for the e2e suite.
 *
 * Serves a fixed set of pages on `127.0.0.1` on an EPHEMERAL port (the OS picks
 * it; we read `server.port` back). Every response is sent with:
 *   - NO `Content-Security-Policy` header — several tools (`javascript_tool`,
 *     page-world bootstrap) are CSP-bound, so the fixtures must be CSP-free for
 *     deterministic behavior.
 *   - `Cache-Control: no-store` — so a re-navigation always re-runs the page's
 *     load-time side effects (console logs, fetch/XHR) rather than serving a
 *     cached body.
 *
 * The routes and their on-page markers form the executable contract the
 * tool-test files assert against. Keep the markers stable: changing a marker
 * here is a breaking change for the tool tests.
 *
 * A page that records what tests do to it and is shared by several tests
 * (`harness/shared-page.ts`) defines `window.__e2eReset()`, which puts it back
 * as it loaded and returns "reset" (or, when it could not, what it left). A
 * new recorded field must be cleared there too.
 */

import { FIXTURE_BIND_HOST } from './config';

/** Common response headers: no CSP, no caching, utf-8 HTML. */
function htmlHeaders(): Record<string, string> {
    return {
        'Content-Type':  'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
    };
}

/** Build a complete HTML document body from a `<head>` extra + `<body>` inner. */
function htmlDoc(title: string, head: string, body: string): string {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
${head}
</head>
<body>
${body}
</body>
</html>`;
}

// ─── Route bodies ────────────────────────────────────────────────────────────
// Each constant is the full HTML document for one route. Pulled out as
// top-level constants (not inlined in the router) so they stay readable and the
// router stays a flat switch.

const BASIC_HTML = htmlDoc(
    'E2E Basic Page',
    '',
    `<h1 id="hdr">Hello E2E</h1>
<p id="sentence">The quick brown fox jumps over the lazy dog.</p>
<a id="lnk" href="/basic2">Next</a>`
);

const BASIC2_HTML = htmlDoc(
    'E2E Basic Page 2',
    '',
    `<h1>Page Two</h1>
<p>You navigated to the second page.</p>`
);

const FORM_HTML = htmlDoc(
    'E2E Form',
    '',
    `<form id="form" onsubmit="return false">
  <input id="name" name="name" type="text">
  <input id="email" name="email" type="email">
  <label><input id="agree" type="checkbox"> Agree</label>
  <select id="color">
    <option value="red">red</option>
    <option value="green">green</option>
    <option value="blue">blue</option>
  </select>
  <select id="colors" multiple>
    <option value="red">red</option>
    <option value="green">green</option>
    <option value="blue">blue</option>
  </select>
  <button id="submit" type="submit">Submit</button>
</form>
<div id="result"></div>
<div id="nameMirror"></div>
<script>
(function () {
  var nameEl = document.getElementById('name');
  var mirror = document.getElementById('nameMirror');
  // Mirror the live #name value somewhere observable on every input/change.
  function mirrorName() { mirror.textContent = nameEl.value; }
  nameEl.addEventListener('input', mirrorName);
  nameEl.addEventListener('change', mirrorName);
  // Every input/change event on a form control, as "<id>:<type>", in
  // arrival order (form_input must fire them like a user edit would).
  window.__e2eFormEvents = [];
  ['name', 'email', 'agree', 'color', 'colors'].forEach(function (id) {
    ['input', 'change'].forEach(function (type) {
      document.getElementById(id).addEventListener(type, function () {
        window.__e2eFormEvents.push(id + ':' + type);
      });
    });
  });

  document.getElementById('form').addEventListener('submit', function () {
    var colorsEl = document.getElementById('colors');
    var selected = [];
    for (var i = 0; i < colorsEl.options.length; i++) {
      if (colorsEl.options[i].selected) { selected.push(colorsEl.options[i].value); }
    }
    var payload = {
      name: nameEl.value,
      email: document.getElementById('email').value,
      agree: document.getElementById('agree').checked,
      color: document.getElementById('color').value,
      colors: selected
    };
    var json = JSON.stringify(payload);
    document.getElementById('result').textContent = json;
    console.log('FORM_SUBMIT:' + json);
    window.__e2eFormSubmit = payload;
  });

  // The page as it loaded: every control at its default (form.reset() fires
  // no input/change), the mirrors and the event log empty.
  window.__e2eReset = function () {
    document.getElementById('form').reset();
    mirror.textContent = '';
    document.getElementById('result').textContent = '';
    window.__e2eFormEvents = [];
    delete window.__e2eFormSubmit;
    if (document.activeElement && document.activeElement !== document.body) { document.activeElement.blur(); }
    var state = [
      nameEl.value,
      document.getElementById('email').value,
      document.getElementById('agree').checked,
      document.getElementById('color').value,
      document.getElementById('colors').selectedOptions.length
    ];
    var want = ['', '', false, 'red', 0];
    return JSON.stringify(state) === JSON.stringify(want) ? 'reset' : 'form.reset() left ' + JSON.stringify(state);
  };
})();
</script>`
);

const CONSOLE_HTML = htmlDoc(
    'E2E Console',
    `<script>
console.log('E2E_LOG marker');
console.info('E2E_INFO');
console.warn('E2E_WARN');
console.error('E2E_ERROR boom');
</script>`,
    '<h1>Console fixture</h1>'
);

// /network builds its requests against its own origin, computed at request
// time from the Host header so the fetched URL matches the page origin.
function networkHtml(origin: string): string {
    return htmlDoc(
        'E2E Network',
        '',
        `<h1>Network fixture</h1>
<script>
(function () {
  window.__e2eNetDone = false;
  var done = 0;
  function settle() { done++; if (done >= 2) { window.__e2eNetDone = true; } }
  fetch('${origin}/echo?tag=E2E_FETCH').then(settle, settle);
  var xhr = new XMLHttpRequest();
  xhr.open('GET', '${origin}/echo?tag=E2E_XHR');
  xhr.onloadend = settle;
  xhr.send();
})();
</script>`
    );
}

/**
 * /click — a button (`#clickme`) whose mouse events are recorded, plus an
 * empty, unselectable drag pad (`#dragpad`, viewport 0,120 → 400,420) for the
 * `left_click_drag` tests.
 *
 *   - `window.__e2eMouse`: every mousedown / mouseup / click / dblclick /
 *     contextmenu / mouseover / mouseenter / mousemove on `#clickme`.
 *   - `window.__e2eDrag`: every mousedown / mousemove / mouseup anywhere in
 *     the page (window, capture phase).
 *
 * Each record carries `type`, `button`, `buttons`, `isTrusted`, `clientX`,
 * `clientY` and the four modifier flags.
 */
const CLICK_HTML = htmlDoc(
    'E2E Click',
    `<style>
  #dragpad { position: absolute; left: 0; top: 120px; width: 400px; height: 300px;
             background: #eee; user-select: none; -webkit-user-select: none; }
</style>`,
    `<button id="clickme">Click me</button>
<div id="count">0</div>
<ul id="log"></ul>
<div id="dragpad"></div>
<script>
(function () {
  window.__e2eClicks = 0;
  window.__e2eDbl = 0;
  window.__e2eCtx = 0;
  var btn = document.getElementById('clickme');
  var countEl = document.getElementById('count');
  var logEl = document.getElementById('log');
  btn.addEventListener('click', function (e) {
    window.__e2eClicks++;
    countEl.textContent = String(window.__e2eClicks);
    var li = document.createElement('li');
    li.textContent = 'clicked:' + window.__e2eClicks + ':' + e.isTrusted;
    logEl.appendChild(li);
    console.log('CLICK:' + window.__e2eClicks + ':' + e.isTrusted);
  });
  btn.addEventListener('dblclick', function () { window.__e2eDbl++; });
  btn.addEventListener('contextmenu', function (e) {
    window.__e2eCtx++;
    e.preventDefault();
  });
  // Every mouse event the click tests assert on, in arrival order, with the
  // fields the UI Events spec pins down (read back as JSON by the tests).
  function record(e) {
    return {
      type: e.type,
      button: e.button,
      buttons: e.buttons,
      isTrusted: e.isTrusted,
      clientX: e.clientX,
      clientY: e.clientY,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey
    };
  }
  window.__e2eMouse = [];
  ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'mouseover', 'mouseenter', 'mousemove'].forEach(function (type) {
    btn.addEventListener(type, function (e) { window.__e2eMouse.push(record(e)); });
  });
  window.__e2eDrag = [];
  ['mousedown', 'mousemove', 'mouseup'].forEach(function (type) {
    window.addEventListener(type, function (e) { window.__e2eDrag.push(record(e)); }, true);
  });

  // The page as it loaded: counters, logs, selection, focus and scroll.
  window.__e2eReset = function () {
    window.__e2eClicks = 0;
    window.__e2eDbl = 0;
    window.__e2eCtx = 0;
    window.__e2eMouse = [];
    window.__e2eDrag = [];
    countEl.textContent = '0';
    logEl.textContent = '';
    window.getSelection().removeAllRanges();
    if (document.activeElement && document.activeElement !== document.body) { document.activeElement.blur(); }
    window.scrollTo(0, 0);
    return 'reset';
  };
})();
</script>`
);

const SCROLL_HTML = htmlDoc(
    'E2E Scroll',
    `<style>
  body { margin: 0; }
  #spacer { min-height: 5000px; min-width: 5000px; }
  #top { position: absolute; top: 0; }
  #bottom { position: absolute; bottom: 0; }
</style>`,
    `<div id="spacer">
  <div id="top">TOP_MARKER</div>
  <div id="bottom">BOTTOM_MARKER</div>
</div>
<script>
(function () {
  window.__e2eMaxScrollY = 0;
  window.__e2eMaxScrollX = 0;
  window.addEventListener('scroll', function () {
    if (window.scrollY > window.__e2eMaxScrollY) {
      window.__e2eMaxScrollY = window.scrollY;
    }
    if (window.scrollX > window.__e2eMaxScrollX) {
      window.__e2eMaxScrollX = window.scrollX;
    }
  }, { passive: true });

  // The page as it loaded: scrolled to the origin.
  window.__e2eReset = function () {
    window.scrollTo(0, 0);
    window.__e2eMaxScrollY = 0;
    window.__e2eMaxScrollX = 0;
    return window.scrollX === 0 && window.scrollY === 0
      ? 'reset'
      : 'scrollTo(0, 0) left ' + window.scrollX + ', ' + window.scrollY;
  };
})();
</script>`
);

const BATCH_HTML = htmlDoc(
    'E2E Batch',
    '',
    `<h1>BATCH_MARKER</h1>
<input id="bi" type="text" placeholder="Batch input">
<div id="bresult"></div>
<script>
(function () {
  var bi = document.getElementById('bi');
  var br = document.getElementById('bresult');
  bi.addEventListener('input', function () { br.textContent = bi.value; });

  // The page as it loaded: #bi and its mirror empty.
  window.__e2eReset = function () {
    if (document.activeElement && document.activeElement !== document.body) { document.activeElement.blur(); }
    bi.value = '';
    br.textContent = '';
    return 'reset';
  };
})();
</script>`
);

const REFS_HTML = htmlDoc(
    'E2E Refs',
    '',
    `<ul>
  <li><button class="rb" id="rb1">Item 1</button></li>
  <li><button class="rb" id="rb2">Item 2</button></li>
  <li><button class="rb" id="rb3">Item 3</button></li>
  <li><button class="rb" id="rb4">Item 4</button></li>
  <li><button class="rb" id="rb5">Item 5</button></li>
</ul>
<script>
(function () {
  window.__e2eRefClicks = {};
  var btns = document.querySelectorAll('button.rb');
  for (var i = 0; i < btns.length; i++) {
    (function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.id;
        window.__e2eRefClicks[id] = (window.__e2eRefClicks[id] || 0) + 1;
      });
    })(btns[i]);
  }
})();
</script>`
);

/**
 * /manyrefs — 25 buttons all sharing the literal text "Pick me".
 *
 * 25 exceeds FIND_LIMIT (20) so `find({query:'Pick me'})` exercises the
 * documented truncation contract: `returned === 20`, `total === 21`
 * (FIND_LIMIT + 1, the handler's ">20 matches exist" sentinel). The stable
 * on-page marker is the literal text "MANYREFS_MARKER" in the heading.
 */
const MANYREFS_MARKER = 'MANYREFS_MARKER';
const pickMeButtons = Array.from(
    { length: 25 },
    (_, i) => `<button class="pm" id="pm${(i + 1).toString()}">Pick me</button>`
).join('\n');
/**
 * /names — `read_page` names: a container is named by its own text, a control
 * by the text of its whole subtree, an explicit label over both, each with its
 * whitespace collapsed (the markup spreads the text over lines on purpose).
 */
const NAMES_HTML = htmlDoc(
    'E2E Names',
    '',
    `<div id="wrap">
  <p id="mixed">Hello
      <b>world</b>
      again</p>
  <p id="glued">$<span>10</span>.00</p>
  <ul id="items"><li>One</li><li>Two</li></ul>
  <button id="save"><span>Save</span>
      now</button>
  <h2 id="labelled" aria-label="  Labelled
      heading ">Own text</h2>
</div>`
);

const MANYREFS_HTML = htmlDoc(
    'E2E Many Refs',
    '',
    `<h1>${MANYREFS_MARKER}</h1>
${pickMeButtons}`
);

/**
 * /modkeys — the keyboard fixture: two text inputs (`#k1`, then `#k2` in tab
 * order). Every keydown / keypress / keyup anywhere in the page (window,
 * capture phase) is recorded into `window.__e2eKeys` as
 * `{type, key, isTrusted, target, ctrlKey, shiftKey, altKey, metaKey}`
 * (`target` is the event target's id).
 *
 * Used to assert that `computer` `type` / `key` deliver real keystrokes
 * (`isTrusted: true`) to the focused field, that a chord such as "cmd+a"
 * carries its modifier flags, and that `Tab` moves focus. The stable on-page
 * marker is "MODKEYS_MARKER".
 */
const MODKEYS_MARKER = 'MODKEYS_MARKER';
const MODKEYS_HTML = htmlDoc(
    'E2E Mod Keys',
    '',
    `<h1>${MODKEYS_MARKER}</h1>
<input id="k1" type="text">
<input id="k2" type="text">
<script>
(function () {
  window.__e2eKeys = [];
  ['keydown', 'keypress', 'keyup'].forEach(function (type) {
    window.addEventListener(type, function (e) {
      window.__e2eKeys.push({
        type: e.type,
        key: e.key,
        isTrusted: e.isTrusted,
        target: (e.target && e.target.id) || '',
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey
      });
    }, true);
  });

  // The page as it loaded: no field focused, both empty, no key recorded.
  window.__e2eReset = function () {
    if (document.activeElement && document.activeElement !== document.body) { document.activeElement.blur(); }
    document.getElementById('k1').value = '';
    document.getElementById('k2').value = '';
    window.__e2eKeys = [];
    return 'reset';
  };
})();
</script>`
);

/** A colour accepted by the /swatch route: six hex digits, no `#`. */
const HEX_COLOUR = /^[\da-f]{6}$/i;

/**
 * /swatch?bg=<hex>&block=<hex> — a page whose whole viewport is the solid
 * colour `bg`, with one `block`-coloured square `#block` at viewport
 * (200, 100) → (300, 200) (CSS pixels). No text, no scrollbars. The capture
 * tests decode screenshot / zoom pixels to prove WHICH tab and WHICH region
 * was captured. Colours default to red (bg) and blue (block); a malformed
 * colour falls back to its default. Title: "E2E Swatch".
 */
function swatchHtml(url: URL): string {
    const bg = url.searchParams.get('bg') ?? '';
    const block = url.searchParams.get('block') ?? '';
    const bgColour = HEX_COLOUR.test(bg) ? bg : 'ff0000';
    const blockColour = HEX_COLOUR.test(block) ? block : '0000ff';
    return htmlDoc(
        'E2E Swatch',
        `<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #${bgColour}; }
  #block { position: absolute; left: 200px; top: 100px; width: 100px; height: 100px; background: #${blockColour}; }
</style>`,
        '<div id="block"></div>'
    );
}

/** `count` paragraphs of 88 ASCII characters each (`innerText` adds a blank line between them). */
function bigParagraphs(count: number): string {
    return Array.from(
        { length: count },
        (_, i) => `<p>Paragraph ${i.toString().padStart(5, '0')}: the quick brown fox jumps over the lazy dog, again and again and again.</p>`
    ).join('\n');
}

/**
 * /bigpage — about 4.5 MB of visible text: 50,000 paragraphs of 88 ASCII
 * characters each. Big enough that a `read_page` / `get_page_text` full output
 * is several MB, so the multi-MB response really crosses Safari native
 * messaging and the extension → app transport. The text fits the 5,000,000-byte
 * `get_page_text` file cap; the `read_page` tree (50,000 nodes, well over
 * 5,000,000 characters of JSON) does not. The stable on-page marker is the
 * literal text "BIGPAGE_MARKER" in the heading (first in document order).
 */
const BIGPAGE_MARKER = 'BIGPAGE_MARKER';
const BIGPAGE_PARAGRAPHS = 50_000;
const BIGPAGE_HTML = htmlDoc(
    'E2E Big Page',
    '',
    `<h1>${BIGPAGE_MARKER}</h1>
${bigParagraphs(BIGPAGE_PARAGRAPHS)}`
);

/**
 * /hugepage — more than 5,000,000 bytes of visible ASCII text: 60,000
 * paragraphs of 88 characters each (≥ 5.28 MB), so a `get_page_text` file is
 * cut at exactly the 5,000,000-byte cap. Marker: "HUGEPAGE_MARKER".
 */
const HUGEPAGE_MARKER = 'HUGEPAGE_MARKER';
const HUGEPAGE_PARAGRAPHS = 60_000;
const HUGEPAGE_HTML = htmlDoc(
    'E2E Huge Page',
    '',
    `<h1>${HUGEPAGE_MARKER}</h1>
${bigParagraphs(HUGEPAGE_PARAGRAPHS)}`
);

/** JSON body for `/echo`, echoing the `tag` query param. */
function echoBody(tag: string): string {
    return JSON.stringify({ ok: true, tag });
}

/**
 * Resolve a request URL path to a response, or `undefined` for a 404.
 *
 * Split out from the server so it is testable without binding a socket and so
 * the `/network` and `/echo` routes can read the request URL.
 */
/** Routes whose body is a fixed HTML document. */
const STATIC_HTML_ROUTES: ReadonlyMap<string, string> = new Map([
    ['/basic', BASIC_HTML],
    ['/basic2', BASIC2_HTML],
    ['/form', FORM_HTML],
    ['/console', CONSOLE_HTML],
    ['/click', CLICK_HTML],
    ['/scroll', SCROLL_HTML],
    ['/batch', BATCH_HTML],
    ['/refs', REFS_HTML],
    ['/names', NAMES_HTML],
    ['/manyrefs', MANYREFS_HTML],
    ['/modkeys', MODKEYS_HTML],
    ['/bigpage', BIGPAGE_HTML],
    ['/hugepage', HUGEPAGE_HTML],
]);

function routeResponse(url: URL, origin: string): Response | undefined {
    const staticHtml = STATIC_HTML_ROUTES.get(url.pathname);
    if(staticHtml !== undefined) {
        return new Response(staticHtml, { headers: htmlHeaders() });
    }
    switch(url.pathname) {
        case '/network': {
            return new Response(networkHtml(origin), { headers: htmlHeaders() });
        }
        case '/swatch': {
            return new Response(swatchHtml(url), { headers: htmlHeaders() });
        }
        case '/echo': {
            const tag = url.searchParams.get('tag') ?? '';
            return new Response(echoBody(tag), {
                headers: {
                    'Content-Type':                'application/json; charset=utf-8',
                    'Cache-Control':               'no-store',
                    'Access-Control-Allow-Origin': '*',
                },
            });
        }
        default: {
            return undefined;
        }
    }
}

/**
 * The loopback fixture HTTP server.
 *
 * Lifecycle: construct → {@link start} (binds an ephemeral port) → read
 * {@link baseUrl} → {@link stop}. The preload owns one instance for the whole
 * suite.
 */
export class FixtureServer {
    private server?: ReturnType<typeof Bun.serve>;

    /** Start listening on an OS-assigned ephemeral port. Idempotent-safe to call once. */
    start(): void {
        this.server = Bun.serve({
            hostname: FIXTURE_BIND_HOST,
            port:     0,
            fetch:    (req) => {
                const url = new URL(req.url);
                // Derive origin from the request URL itself so it matches the
                // actual bound host:port (and avoids reading `this.server`
                // before the Bun.serve() assignment completes).
                const origin = url.origin;
                return routeResponse(url, origin) ?? new Response('not found', {
                    status:  404,
                    headers: { 'Cache-Control': 'no-store' },
                });
            },
        });
    }

    /** The bound port. Throws if accessed before {@link start}. */
    get port(): number {
        if(this.server === undefined) {
            throw new Error('FixtureServer.port accessed before start()');
        }
        // Bun types `port` as optional (unix-socket case); we always bind TCP,
        // so a missing port is a hard internal error rather than a valid state.
        const { port } = this.server;
        if(port === undefined) {
            throw new Error('FixtureServer bound without a TCP port');
        }
        return port;
    }

    /** Base URL (`http://127.0.0.1:<port>`), no trailing slash. */
    get baseUrl(): string {
        return `http://${FIXTURE_BIND_HOST}:${this.port}`;
    }

    /** Convenience: `baseUrl + path` (path must start with `/`). */
    url(path: string): string {
        return this.baseUrl + path;
    }

    /** Stop the server and release the port. */
    stop(): void {
        // `stop(true)` returns a promise that resolves once connections drain;
        // teardown is sync (signal/exit paths can't await), so we intentionally
        // do not await it — closing the listen socket is synchronous enough.
        void this.server?.stop(true);
        this.server = undefined;
    }
}
