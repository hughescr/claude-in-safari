/**
 * Page-world injected function for `javascript_tool`.
 *
 * **Two-stage execution model (H-04 hybrid):**
 *
 *   1. **Primary path (eval).** Wraps `(0, eval)(text)` in a try/catch and
 *      returns a structured-clone-safe payload. On most sites this is the only
 *      path exercised — the page allows `unsafe-eval`, the eval succeeds, and
 *      we return synchronously.
 *
 *   2. **CSP fallback (script-tag).** When the eval path throws an `EvalError`
 *      (the failure mode for strict-CSP sites such as MDN, GitHub, Bluesky,
 *      most banking sites, and many SaaS apps that ship CSP `script-src` without
 *      `'unsafe-eval'`), the function falls through to a `<script>` element
 *      injection path. The injected script writes its result back into the
 *      page via a single-shot `CustomEvent` dispatched on `document` with a
 *      cryptographic-random event id. The injected function listens for that
 *      event and resolves a Promise with the captured value. `executeScript`
 *      awaits Promise results, so the round-trip is invisible to the caller.
 *
 * **Nonce sniffing.** Strict-CSP sites usually allow inline `<script>` elements
 * that carry a per-document nonce (`<script nonce="abc">…</script>`). The
 * fallback path sniffs that nonce off the first `<script>` element it finds
 * with a `nonce` attribute and applies it to the injected element. On pages
 * with no nonce (most permissive CSPs) the script tag is appended without —
 * cheap to try, and if CSP rejects it the listener simply times out and the
 * function returns a structured error.
 *
 * **Reduced-privilege trade-off (script-tag path).** The eval path runs in the
 * exact same execution context as `executeScript({world: 'MAIN'})` — the
 * runtime call frame is the extension's, and the syntactic source text is
 * directly evaluated by the JS engine. The script-tag path is one step
 * removed: the page's HTML parser materializes the script element, the
 * page's script-loader runs the text, and the result crosses back via a
 * DOM event. That ordering means:
 *
 *   - The result is the JS value evaluated as a script body (last expression
 *     completion value), not the value of a single expression at the call
 *     site. We preserve the eval-form contract by wrapping the user text in
 *     `void (result = (function(){ ... })())` patterns inside the injected
 *     body (see {@link buildScriptTagBody}).
 *   - Any `try/catch` the caller wraps around their text observes the same
 *     errors, but errors that fire AFTER the synchronous block (e.g. an
 *     `addEventListener` callback the user installed inside the script) are
 *     not captured by the event channel and surface only to the page's
 *     uncaught-error path.
 *   - The event channel is technically observable by hostile site JS that
 *     installs its own `document.addEventListener('__csc_js_…', …)`. We use
 *     a 128-bit random per-call event id so this is practically a no-op, but
 *     callers must not pass secrets through `text` and expect them to be
 *     unobservable. The eval path has the same property (any function inside
 *     `text` can be patched by the page), so this is not a new exposure.
 *
 * CRITICAL: Page-world execution has NO access to the extension's module
 * scope — only what is literally in the function body at `.toString()` time.
 * The module-level helpers below are pasted into `javascriptInjected`'s body
 * by the inline-injected-helpers transform (`tools/inline-injected-helpers.ts`),
 * which fails the build if any other module-scope reference is left.
 *
 * IMPORTANT: This runs in the page's main world (`world: "MAIN"` is passed at
 * `executeScript` time). The user's code therefore has access to page globals
 * but **not** to the extension's `chrome.runtime`.
 */

import type { FullOutput } from '../../shared';

export interface InjectedJavascriptArgs {
    text:           string
    /**
     * The inline limit, in UTF-8 bytes of the value's JSON
     * (`INLINE_RESULT_MAX_BYTES`, passed in because the page world cannot
     * import). A value over it is not returned inline.
     */
    maxInlineBytes: number
    /**
     * Cap, in UTF-8 bytes, on the full value returned in `full` when the
     * value is over `maxInlineBytes` (the full-output side channel).
     * Absent → no full value is returned.
     */
    fullMaxBytes?:  number
}

export interface InjectedJavascriptResult {
    ok:      boolean
    result?: unknown
    error?:  { name: string, message: string }
    /**
     * Present only when the value is over `args.maxInlineBytes` and
     * `args.fullMaxBytes` is set: the value (a string result as itself,
     * anything else as its JSON text) cut at `args.fullMaxBytes`.
     */
    full?:   FullOutput
    /**
     * H-04: which path produced this result. `eval` when the primary
     * `(0, eval)(text)` path succeeded (or failed with a non-CSP error);
     * `script-tag` when the CSP fallback dispatched a `<script>` element
     * and got the result back via the side-channel CustomEvent. Surfaced
     * so callers (and tests) can distinguish them; not needed by the
     * upstream wire contract but useful for debugging strict-CSP sites.
     */
    via?:    'eval' | 'script-tag'
}

/**
 * Convert a function value to a `[Function: name]` placeholder. `.name`
 * is itself read through a try/catch because a hostile function can
 * install a throwing `name` getter via `Object.defineProperty`.
 */
function convertFunction(v: unknown): string {
    let name: string | undefined;
    try {
        const raw = (v as { name?: unknown }).name;
        name = typeof raw === 'string' ? raw : undefined;
    } catch{
        name = undefined;
    }
    return `[Function: ${name !== undefined && name !== '' ? name : 'anonymous'}]`;
}

/**
 * The key of a cut object's marker: `"[Truncated]"`, or, when the kept keys
 * already include it (or the page added it to `Object.prototype`), the first
 * free one of `"[Truncated 2]"`, `"[Truncated 3]"`, …, so the marker never
 * overwrites a real key.
 */
function truncationKey(out: Record<string, unknown>): string {
    let n = 1;
    let key = '[Truncated]';
    while(key in out) {
        n += 1;
        key = `[Truncated ${n.toString()}]`;
    }
    return key;
}

/**
 * The longest leading part of `s` whose UTF-8 encoding fits `maxBytes`.
 * `TextEncoder.encodeInto` writes whole code points only (never half a
 * surrogate pair or a partial multi-byte sequence) and reports how many
 * UTF-16 code units it consumed, so `s.slice(0, read)` is a clean cut.
 */
function utf8Prefix(s: string, maxBytes: number): { text: string, cut: boolean } {
    const limit = Math.max(0, Math.floor(maxBytes));
    // A UTF-16 code unit never takes more than 3 UTF-8 bytes, so the
    // buffer never needs to be larger than `3 * s.length`.
    const buffer = new Uint8Array(Math.min(limit, s.length * 3));
    const { read } = new TextEncoder().encodeInto(s, buffer);
    return read >= s.length ? { text: s, cut: false } : { text: s.slice(0, read), cut: true };
}

// ─── H-04: CSP detection ────────────────────────────────────────────────────

/**
 * Detect whether `err` looks like the page's CSP blocking our `(0, eval)(…)`
 * call. The canonical signal is `EvalError` with a message containing
 * "Content Security Policy" or "unsafe-eval", but browsers vary in the
 * exact phrasing. We accept any of:
 *
 *   - `err.name === 'EvalError'` (every browser uses this name for the
 *     CSP-eval-block path)
 *   - message-substring match on "Content Security Policy", "unsafe-eval",
 *     "Refused to evaluate" (Safari's wording is "Refused to evaluate a
 *     string as JavaScript"); case-insensitive.
 *
 * False positives are cheap: the fallback path will run, the page's CSP
 * will block it too (or not), and the worst case is one extra DOM operation
 * before we report `ok: false`. False negatives are the real risk — a CSP
 * block we don't detect would bubble up as the original `EvalError`. To
 * mitigate, we treat *any* `EvalError` as a candidate for the fallback,
 * even without the message-substring hint.
 */
function looksLikeCspBlock(err: unknown): boolean {
    if(!(err instanceof Error)) {
        return false;
    }
    if(err.name === 'EvalError') {
        return true;
    }
    // ast-grep-ignore: no-error-message-matching -- the page-world eval error names its cause only in the message (name is a plain `EvalError` or `Error`); a false positive just runs the script-tag fallback
    const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
    return msg.includes('content security policy')
      || msg.includes('unsafe-eval')
      || msg.includes('refused to evaluate');
}

// ─── H-04: script-tag fallback helpers ──────────────────────────────────────

/**
 * Find a usable nonce from the page so the injected `<script>` element
 * passes the page's CSP. Strategy (in priority order):
 *
 *   1. Look at the first existing `<script nonce="…">` element. The nonce
 *      is per-document so any one of them works.
 *   2. Fall back to parsing the `<meta http-equiv="Content-Security-Policy"
 *      content="…">` element. (Most strict-CSP sites ship their CSP via
 *      HTTP headers, not meta tags, but a few do — and meta is the only
 *      programmatically-accessible source. Headers are not readable from
 *      page JS.)
 *
 * Returns `undefined` if no nonce is found. Callers should still try the
 * injection — many sites have permissive CSPs where the eval failure was
 * a one-off oddity rather than a true block.
 */
function findNonce(): string | undefined {
    try {
        const scripts = document.querySelectorAll('script[nonce]');
        for(const el of scripts) {
            // `el.nonce` is the IDL attribute — modern browsers hide the
            // attribute value behind it as a defense against nonce
            // exfiltration via DOM inspection. Use it directly; fall back
            // to `getAttribute('nonce')` for older browsers / test stubs.
            const nonceIdl = (el as { nonce?: unknown }).nonce;
            if(typeof nonceIdl === 'string' && nonceIdl !== '') {
                return nonceIdl;
            }
            const attr = el.getAttribute('nonce');
            if(typeof attr === 'string' && attr !== '') {
                return attr;
            }
        }
    } catch{
        // querySelectorAll can throw on detached documents; bail.
    }
    return undefined;
}

/**
 * Generate a cryptographically random event id. Uses `crypto.randomUUID`
 * when available (every browser that supports MV3 has it); falls back to
 * `crypto.getRandomValues` and finally to a low-entropy `Math.random` mix
 * for stub environments. The id only needs to be unguessable on the
 * timescale of the script-tag round-trip (~1500 ms), so this is
 * conservative enough.
 */
function randomEventId(): string {
    try {
        const c = (globalThis as { crypto?: { randomUUID?: () => string, getRandomValues?: (buf: Uint8Array) => Uint8Array } }).crypto;
        if(c?.randomUUID !== undefined) {
            return `csc_js_${c.randomUUID()}`;
        }
        if(c?.getRandomValues !== undefined) {
            const buf = new Uint8Array(16);
            c.getRandomValues(buf);
            let hex = '';
            for(const b of buf) {
                hex += b.toString(16).padStart(2, '0');
            }
            return `csc_js_${hex}`;
        }
    } catch{
        // Fall through to the Math.random path.
    }
    // eslint-disable-next-line sonarjs/pseudo-random -- last-resort id when crypto.* is unavailable (some test stubs and very old browsers); see docstring — the id only needs to be unguessable on a ~1.5s timescale, and we're already through the crypto.* fast paths
    return `csc_js_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

/**
 * Build the source body the `<script>` element will execute. The user's
 * `text` is inlined DIRECTLY into the script body as an expression — we
 * cannot route through `new Function(…)` or `eval(…)` inside the script
 * because the same CSP `unsafe-eval` directive that blocked the primary
 * path also blocks those. The whole point of the script-tag fallback is
 * that nonce'd `<script>` elements bypass the inline-script restriction;
 * eval/Function calls from within those scripts are still subject to
 * `unsafe-eval`.
 *
 * Inlining the user text directly imposes one constraint: `text` MUST be
 * a JS *expression*, not a sequence of statements. The upstream connector
 * documents this requirement ("Do NOT use 'return' statements - just
 * write the expression you want to evaluate"), so models trained on it
 * already produce expression-only payloads. Statements like `throw new
 * Error('…')` work on the primary `eval` path (eval accepts both) but
 * surface as `SyntaxError` on the CSP fallback — that's an acceptable
 * regression for the 5% of inputs that aren't pure expressions, given
 * the primary path covers most of them.
 *
 * The body wraps the expression in `(<text>)` so object-literal returns
 * (`{a: 1}` parsed as a block) are unambiguous. A try/catch around the
 * assignment captures user-thrown errors and routes them through the same
 * CustomEvent channel as success cases.
 */
function buildScriptTagBody(eventId: string, text: string): string {
    // CRITICAL: `text` is inlined verbatim. We rely on the outer
    // `MAX_JS_TEXT_LENGTH` cap in handlers.ts to bound the payload size
    // (1 MB) and on `JSON.stringify(eventId)` to safely embed the id.
    // The user text itself cannot be JSON.stringified because the
    // script body needs to execute it as JS, not consume it as a string.
    // Escaping the closing-script-tag sequence is a defense in depth
    // even though we set textContent (not innerHTML): some browsers
    // parse `</script>` even inside a property assignment as a close
    // tag when the script element is later cloned to the DOM via
    // outerHTML. Replace any `</script>` substring with a JS-level
    // equivalent that can't terminate the surrounding script.
    // eslint-disable-next-line unicorn/prefer-string-replace-all, unicorn/prefer-string-raw -- String#replaceAll has equivalent semantics here but the regex form predates it and is universally available; String.raw is just stylistic and we keep the explicit escape for clarity inside the inline string
    const safe = text.replace(/<\/script>/gi, '<\\/script>');
    return `
(function(){
  try {
    var __csc_result = (${safe});
    document.dispatchEvent(new CustomEvent(${JSON.stringify(eventId)}, {
      detail: { ok: true, result: __csc_result }
    }));
  } catch (e) {
    var __csc_name = "Error";
    var __csc_msg = "";
    try { __csc_name = (e && e.name) ? String(e.name) : "Error"; } catch (_) {}
    try { __csc_msg = (e && e.message) ? String(e.message) : String(e); } catch (_) {}
    document.dispatchEvent(new CustomEvent(${JSON.stringify(eventId)}, {
      detail: { ok: false, error: { name: __csc_name, message: __csc_msg } }
    }));
  }
})();
`;
}

export function javascriptInjected(args: InjectedJavascriptArgs): InjectedJavascriptResult | Promise<InjectedJavascriptResult> {
    // ─── Constants ──────────────────────────────────────────────────────────

    const SERIALIZE_MAX_DEPTH = 6;
    const SERIALIZE_MAX_KEYS = 50;

    /**
     * Maximum time (ms) the CSP fallback path waits for the injected `<script>`
     * to dispatch its result CustomEvent. The synchronous script body runs
     * immediately after the element is appended, so 1500 ms is a generous
     * upper bound on legitimate completion (parse + run for the largest
     * realistic snippet under 1 MB). Past the deadline we return a structured
     * error indicating the fallback didn't deliver a result — either CSP
     * rejected the inline script (no nonce, no `unsafe-inline`) or the user's
     * code never reached the closing brace.
     */
    const SCRIPT_TAG_TIMEOUT_MS = 1500;

    /**
     * Sentinel returned by {@link convertPrimitive} when the value is not a
     * primitive (object reference). Using a unique symbol-shaped object means
     * the conversion result `null` / `undefined` / `0` / `''` are still
     * distinguishable from "fall through to object handling".
     */
    const NOT_PRIMITIVE = Symbol('not-primitive');

    // ─── Type ────────────────────────────────────────────────────────────────

    interface ClassifyResult {
        isArray:  boolean
        isDate:   boolean
        isRegExp: boolean
        isError:  boolean
    }

    // ─── Helpers ─────────────────────────────────────────────────────────────

    /**
     * Hostile-page brand check. `instanceof` invokes `Symbol.hasInstance`
     * (and on Proxies, `getPrototypeOf`), both of which can throw on a
     * malicious page. Wrap the suite once and fall back to "treat as plain
     * object" so a single bad target doesn't drop the entire walk.
     */
    function classifyValue(v: unknown): ClassifyResult {
        try {
            return {
                isArray:  Array.isArray(v),
                isDate:   v instanceof Date,
                isRegExp: v instanceof RegExp,
                isError:  v instanceof Error,
            };
        } catch{
            return { isArray: false, isDate: false, isRegExp: false, isError: false };
        }
    }

    /**
     * Tag-shape conversions for branded types. Each branch wraps the
     * conversion in its own try/catch so a hostile getter on a Date / RegExp /
     * Error doesn't propagate.
     */
    function convertBranded(v: unknown, c: ClassifyResult): unknown {
        if(c.isDate) {
            try {
                return (v as Date).toISOString();
            } catch{
                return '[Throwing getter]';
            }
        }
        if(c.isRegExp) {
            try {
                return (v as RegExp).toString();
            } catch{
                return '[Throwing getter]';
            }
        }
        // isError — name and message are independently guarded so a single bad
        // property doesn't discard the other.
        const e = v as Error;
        let name: string;
        let message: string;
        try {
            name = e.name;
        } catch{
            name = 'Error';
        }
        try {
            message = e.message;
        } catch{
            message = '[Throwing getter]';
        }
        return { name, message };
    }

    /**
     * Convert a primitive value to its serialized form. Returns the unique
     * {@link NOT_PRIMITIVE} sentinel for object/function values so the caller
     * can dispatch on it without a second `typeof` check. Functions are also
     * primitive-shaped here because they collapse to a `[Function: name]`
     * placeholder rather than walked recursively.
     */
    function convertPrimitive(v: unknown): unknown {
        if(v === null || v === undefined) {
            return v;
        }
        const t = typeof v;
        if(t === 'string' || t === 'number' || t === 'boolean') {
            return v;
        }
        if(t === 'bigint') {
            return `${(v as bigint).toString()}n`;
        }
        if(t === 'symbol') {
            return (v as symbol).toString();
        }
        if(t === 'function') {
            return convertFunction(v);
        }
        return NOT_PRIMITIVE;
    }

    /**
     * Inline structured-clone-safe serializer mirroring `safe-serialize.ts` but
     * tiny enough to inline into the page-world bundle. Caps depth/breadth so a
     * cyclic page object can't blow the wire payload.
     *
     * Hostile-page hardening: a page can install throwing getters, throwing
     * `getPrototypeOf` Proxy traps, throwing `ownKeys` traps, throwing
     * `Symbol.hasInstance` overrides, or hostile `@@iterator` patches. Any of
     * those would otherwise propagate out of `walk`, surface to the caller as an
     * eval *error*, and discard the legitimate return value. We mirror
     * `safe-serialize.ts`'s defenses (Round 4 expansion):
     *
     *   - Top-level `try/catch` returns `'[Serialization failed]'` so the
     *     enclosing `javascriptInjected` still reports `ok: true`.
     *   - `Object.keys` wrapped against `ownKeys` Proxy traps.
     *   - `instanceof` suite wrapped against `getPrototypeOf` /
     *     `Symbol.hasInstance` traps.
     *   - Property reads wrapped against throwing getters; the missing value is
     *     replaced with the `'[Throwing getter]'` placeholder.
     *
     * We deliberately don't refactor to share code with `safe-serialize.ts` — the
     * two serializers have different output shapes (safe-serialize emits a
     * structured wire shape with `__type` envelopes; this one returns whatever
     * JSON-shape matches the value) and the duplication is cheap.
     */
    function serializeValue(value: unknown): unknown {
        const seen = new WeakMap<object, true>();

        /**
         * An object's first {@link SERIALIZE_MAX_KEYS} own keys; when it has
         * more, a last key ({@link truncationKey}) says how many were left
         * out, so a cut object never passes for a whole one.
         */
        function walkObject(v: object, depth: number): unknown {
            let allKeys: string[];
            try {
                allKeys = Object.keys(v);
            } catch{
                return '[Throwing getter]';
            }
            const out: Record<string, unknown> = {};
            for(const key of allKeys.slice(0, SERIALIZE_MAX_KEYS)) {
                let propValue: unknown;
                try {
                    propValue = (v as Record<string, unknown>)[key];
                } catch{
                    out[key] = '[Throwing getter]';
                    continue;
                }
                out[key] = walk(propValue, depth + 1);
            }
            if(allKeys.length > SERIALIZE_MAX_KEYS) {
                out[truncationKey(out)] = `${(allKeys.length - SERIALIZE_MAX_KEYS).toString()} more keys`;
            }
            return out;
        }

        /**
         * An array's first {@link SERIALIZE_MAX_KEYS} items; when it has more,
         * a last item `"[Truncated: N more items]"` says how many were left
         * out. Iterating `v` directly would invoke `@@iterator` (patchable);
         * `slice` is safer but still goes through a proxy, so the whole read
         * is guarded.
         */
        function walkArray(v: unknown[], depth: number): unknown {
            try {
                const items = v.slice(0, SERIALIZE_MAX_KEYS).map(item => walk(item, depth + 1));
                if(v.length > SERIALIZE_MAX_KEYS) {
                    items.push(`[Truncated: ${(v.length - SERIALIZE_MAX_KEYS).toString()} more items]`);
                }
                return items;
            } catch{
                return '[Throwing iterator]';
            }
        }

        function walk(v: unknown, depth: number): unknown {
            try {
                return walkInner(v, depth);
            } catch{
                // Top-level catch-all: any uncaught throw from a hostile page
                // (Proxy trap, throwing prototype, etc.) collapses to a typed
                // marker rather than propagating up and turning the legitimate
                // eval result into an error.
                return '[Serialization failed]';
            }
        }

        function walkInner(v: unknown, depth: number): unknown {
            const primitive = convertPrimitive(v);
            if(primitive !== NOT_PRIMITIVE) {
                return primitive;
            }
            if(depth > SERIALIZE_MAX_DEPTH) {
                return '[Truncated]';
            }
            // Narrowed: v is an object reference after the primitive guard.
            const obj = v as object;
            if(seen.has(obj)) {
                return '[Circular]';
            }
            seen.set(obj, true);
            const c = classifyValue(v);
            if(c.isArray) {
                return walkArray(v as unknown[], depth);
            }
            if(c.isDate || c.isRegExp || c.isError) {
                return convertBranded(v, c);
            }
            return walkObject(obj, depth);
        }

        return walk(value, 0);
    }

    /**
     * `full` is ALWAYS an own property (`undefined` when there is none), so
     * reading it never consults the prototype chain: a hostile page can set
     * `Object.prototype.full`, and an inherited `full` must never be taken
     * for a side channel.
     */
    interface CappedResult {
        result: unknown
        full:   FullOutput | undefined
    }

    /**
     * `args[name]` when it is an own number property, else `undefined`: a
     * page-polluted prototype never supplies a limit.
     */
    function ownNumberArg(name: 'maxInlineBytes' | 'fullMaxBytes'): number | undefined {
        const descriptor = Object.getOwnPropertyDescriptor(args, name);
        const value: unknown = descriptor?.value;
        return typeof value === 'number' ? value : undefined;
    }

    /**
     * Cap a serialized JS eval result at `args.maxInlineBytes` UTF-8 bytes of
     * its JSON text (the inline result limit, review pass #12 fix #3: without
     * a cap a buggy or hostile-page eval could send a multi-MB structure to
     * the conversation). Under the cap (inclusive) the value passes through
     * unchanged; the handler then re-checks the result it will actually send
     * (`{ result, method }`), which is a few bytes larger. Over it, `result`
     * becomes `{ _truncated: true, originalSize }` — no part of the value
     * stays inline — and, when `args.fullMaxBytes` is set, `full` carries the
     * value cut at `args.fullMaxBytes`, which the handler forwards as the
     * `_fullOutput` side channel (the app saves it to a file):
     *
     *   - a string result is kept as itself (`ext: 'txt'`) — the text the
     *     agent asked for, not a JSON-escaped copy of it;
     *   - anything else is its JSON text: `ext: 'json'` when it fits whole
     *     (valid JSON of the value), `ext: 'txt'` when cut (no longer JSON).
     *
     * Hostile-page note: `JSON.stringify` itself can throw on values
     * `serializeValue` doesn't already collapse (e.g. a hostile `toJSON`
     * thrower we missed). Wrap in try/catch so a stringify failure surfaces as
     * a typed sentinel rather than discarding the legitimate eval result.
     */
    function capResult(value: unknown): CappedResult {
        // `JSON.stringify` is typed as `string` but at runtime returns `undefined`
        // for top-level `undefined` / functions / symbols. Use `typeof` so the
        // guard is honest about that runtime possibility without tripping
        // sonarjs/different-types-comparison (a `=== undefined` check on a
        // declared `string` looks always-false to the rule).
        let serialized: string;
        try {
            serialized = JSON.stringify(value);
        } catch{
            return { result: { _truncated: true, reason: 'stringify-failed' }, full: undefined };
        }

        if(typeof serialized !== 'string') {
            // Top-level `undefined` / function / symbol — already
            // structured-clone safe via `serializeValue`, byte-cost zero.
            return { result: value, full: undefined };
        }
        const bytes = new TextEncoder().encode(serialized).length;
        const maxInlineBytes = ownNumberArg('maxInlineBytes') ?? 0;
        if(bytes <= maxInlineBytes) {
            return { result: value, full: undefined };
        }
        const sentinel = { _truncated: true, originalSize: bytes };
        const fullMaxBytes = ownNumberArg('fullMaxBytes');
        if(fullMaxBytes === undefined) {
            return { result: sentinel, full: undefined };
        }
        const isText = typeof value === 'string';
        const content = isText ? value : serialized;
        const full = utf8Prefix(content, fullMaxBytes);
        return {
            result: sentinel,
            full:   { content: full.text, ext: isText || full.cut ? 'txt' : 'json', truncated: full.cut },
        };
    }

    /** The `ok: true` result for a value the user's code produced. */
    function okResult(value: unknown, via: 'eval' | 'script-tag'): InjectedJavascriptResult {
        const capped = capResult(serializeValue(value));
        const out: InjectedJavascriptResult = { ok: true, result: capped.result, via };
        if(capped.full !== undefined) {
            out.full = capped.full;
        }
        return out;
    }

    // ─── H-04: script-tag fallback ──────────────────────────────────────────

    /**
     * Run the script-tag fallback. Returns a Promise that resolves with the
     * structured-clone-safe `InjectedJavascriptResult`.
     *
     * Lifecycle:
     *   1. Generate event id, install one-shot listener on document.
     *   2. Build script element with text+nonce, append to head.
     *   3. Set a {@link SCRIPT_TAG_TIMEOUT_MS} timer.
     *   4. On event: clear timer, remove listener, remove element, resolve.
     *   5. On timeout: clear listener, remove element, resolve with an
     *      `EvalError`-shaped envelope so the wire surface stays consistent.
     */
    function runScriptTagFallback(text: string): Promise<InjectedJavascriptResult> {
        return new Promise<InjectedJavascriptResult>((resolve) => {
            const eventId = randomEventId();
            const doc = document;
            let resolved = false;
            // Two-stage initialization: declared here so `cleanup` can read
            // the handle/element, assigned below after `setTimeout` /
            // `createElement` return.
            // eslint-disable-next-line prefer-const -- declare-then-init pattern; assigned below where the timer / element are constructed, but cleanup needs the binding in scope first
            let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

            let scriptEl: Element | undefined;

            interface ScriptTagEventDetail {
                ok:      boolean
                result?: unknown
                error?:  { name: string, message: string }
            }

            function cleanup(): void {
                if(timeoutHandle !== undefined) {
                    clearTimeout(timeoutHandle);
                }
                try {
                    doc.removeEventListener(eventId, listener);
                } catch{
                    // Listener already removed; ignore.
                }
                if(scriptEl !== undefined) {
                    try {
                        scriptEl.remove();
                    } catch{
                        // Element already detached.
                    }
                }
            }

            function safeResolve(value: InjectedJavascriptResult): void {
                if(resolved) {
                    return;
                }
                resolved = true;
                cleanup();
                resolve(value);
            }

            function listener(ev: Event): void {
                // The page-world script body dispatches `new CustomEvent(id, { detail })`,
                // so `ev.detail` is whatever the body put on it. The structure
                // is `{ ok, result }` or `{ ok, error }` — we re-narrow defensively
                // because a hostile listener (rare) could synthesize the event
                // with a non-object detail.
                const rawDetail: unknown = (ev as { detail?: unknown }).detail;
                if(typeof rawDetail !== 'object' || rawDetail === null) {
                    safeResolve({
                        ok:    false,
                        error: { name: 'EvalError', message: 'script-tag fallback: missing event detail' },
                        via:   'script-tag',
                    });
                    return;
                }
                const detail = rawDetail as ScriptTagEventDetail;
                if(detail.ok === true) {
                    // The event is dispatched and handled in the page's main
                    // world, so `detail.result` is the value itself (no
                    // structured clone, no size limit on this hop); it is
                    // capped here exactly like the eval path's value.
                    safeResolve(okResult(detail.result, 'script-tag'));
                    return;
                }
                const err = detail.error;
                safeResolve({
                    ok:    false,
                    error: {
                        name:    typeof err?.name === 'string' ? err.name : 'Error',
                        message: typeof err?.message === 'string' ? err.message : '[unknown]',
                    },
                    via: 'script-tag',
                });
            }

            try {
                doc.addEventListener(eventId, listener, { once: true });
            } catch{
                safeResolve({
                    ok:    false,
                    error: { name: 'EvalError', message: 'script-tag fallback: addEventListener unavailable' },
                    via:   'script-tag',
                });
                return;
            }

            timeoutHandle = setTimeout(() => {
                safeResolve({
                    ok:    false,
                    error: {
                        name:    'EvalError',
                        message: 'This page blocks eval, so the code ran as an inline script, and it never reported back: '
                          + "either the page's CSP blocked it, or the code is not a single expression (statements and "
                          + 'declarations need eval). Retry with one expression, e.g. (() => { …; return x; })(); '
                          + 'if that also fails, use read_page, find or get_page_text.',
                    },
                    via: 'script-tag',
                });
            }, SCRIPT_TAG_TIMEOUT_MS);

            try {
                scriptEl = doc.createElement('script');
                const nonce = findNonce();
                if(nonce !== undefined) {
                    // Set both the IDL attr and the content attr; some
                    // browsers consult one and not the other depending on
                    // CSP version.
                    try {
                        (scriptEl as { nonce?: string }).nonce = nonce;
                    } catch{
                        // Some test stubs throw on unknown IDL props; ignore.
                    }
                    scriptEl.setAttribute('nonce', nonce);
                }
                // Inline text content. Some sites enforce
                // require-trusted-types-for 'script' — assigning a string to
                // textContent throws TypeError on those, in which case there
                // is no portable way to inject script without going through
                // a TrustedTypes policy the extension cannot create. The
                // timeout path delivers a structured error on those sites.
                scriptEl.textContent = buildScriptTagBody(eventId, text);
                // `document.head` is typed as `HTMLHeadElement` in the DOM lib
                // but at runtime can be `null` on `XMLDocument` / test stubs.
                // Use `??` and a single nullish check before reaching for
                // `append`.
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard: DOM lib declares head/documentElement non-null but real-world DOMs return null on detached/XML/stubbed docs
                const head = doc.head ?? doc.documentElement;
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition, eqeqeq -- intentional null-or-undefined check; == null catches both null and undefined for robustness in detached/XML/stubbed DOMs
                if(head == null) {
                    safeResolve({
                        ok:    false,
                        error: { name: 'EvalError', message: 'script-tag fallback: no document.head or documentElement' },
                        via:   'script-tag',
                    });
                    return;
                }
                head.append(scriptEl);
            } catch (e) {
                // Building or inserting the script element threw: the page
                // refused the inline script itself (e.g. it requires Trusted
                // Types). Say so; the browser's own words are quoted.
                const err = e as { name?: unknown, message?: unknown };
                const detail = typeof err.message === 'string' ? err.message : String(e);
                safeResolve({
                    ok:    false,
                    error: {
                        name:    typeof err.name === 'string' ? err.name : 'Error',
                        message: `javascript_tool cannot run code on this page: it blocks eval and refused the inline script (${detail}). `
                          + 'Use read_page, find or get_page_text instead.',
                    },
                    via: 'script-tag',
                });
            }
        });
    }

    // ─── Main body ──────────────────────────────────────────────────────────

    try {
        // The MCP contract: "result of the last expression". `eval` already
        // returns the last completion value, which matches.
        // eslint-disable-next-line no-eval -- the entire purpose of javascript_tool is to evaluate user code in the page
        const value: unknown = (0, eval)(args.text);
        return okResult(value, 'eval');
    } catch (err) {
        // H-04: if the eval failed because the page's CSP forbids unsafe-eval,
        // fall through to the script-tag fallback. Any other error (the user's
        // code threw, syntax errors, etc.) is reported synchronously.
        if(looksLikeCspBlock(err)) {
            return runScriptTagFallback(args.text);
        }
        if(err instanceof Error) {
            return { ok: false, error: { name: err.name, message: err.message }, via: 'eval' };
        }
        return { ok: false, error: { name: 'UnknownError', message: String(err) }, via: 'eval' };
    }
}
