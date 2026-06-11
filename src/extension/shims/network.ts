/**
 * `fetch` and `XMLHttpRequest` capture shims.
 *
 * Wraps both APIs non-destructively: every call still goes through to the
 * original, and capture happens asynchronously (after the response is in
 * flight) so that page latency is unaffected. Bodies are capped at
 * {@link MAX_BODY_BYTES} and explicitly marked as truncated when they exceed
 * the cap.
 *
 * Idempotent: a repeat install on the same window is a no-op.
 *
 * **Scope of capture (and what we deliberately miss).** Only the page-world
 * `fetch` and `XMLHttpRequest` APIs are monkey-patched here. The following
 * are intentionally **NOT** intercepted, because Safari Web Extensions
 * don't surface `chrome.webRequest` (let alone a `chrome.debugger`-
 * equivalent) and we have no other vantage point:
 *
 *   - `WebSocket` connections (no handshake, no frames).
 *   - `EventSource` / Server-Sent Events streams.
 *   - `navigator.sendBeacon` calls (analytics-on-unload).
 *   - Browser-initiated subresource and navigation requests: the document
 *     HTML itself, `<img>`, `<link rel="stylesheet"\|"preload"\|"prefetch">`,
 *     `<script src>`, fonts, favicons, prefetch hints, and any
 *     service-worker-initiated requests.
 *
 * Pages that route data over those surfaces will simply not appear in
 * `read_network_requests`. This is documented in `docs/PROTOCOL.md` under
 * Limitations so callers can plan around it.
 *
 * **Redaction:** Sensitive headers (see {@link SENSITIVE_HEADERS}), PII
 * headers (see {@link PII_HEADERS}), and sensitive URL query parameters
 * (see {@link SENSITIVE_QUERY_PARAMS}) are replaced with `<redacted>`
 * before capture, so that downstream consumers (the `read_network_requests`
 * tool surface) never see raw credentials. The redaction is applied to
 * both request and response headers and to URLs in both fetch and XHR
 * paths. Basic-auth credentials embedded in the URL
 * (`https://user:pass@host/...`) are redacted at the userinfo level —
 * `URL.toString()` would otherwise re-emit them.
 *
 * For request and response bodies declared as
 * `application/x-www-form-urlencoded`, the same parameter-name set used for
 * URL queries is redacted within the body. JSON, multipart, and other
 * content types are NOT redacted (the keys vary too widely to do safely);
 * the body cap is the only mitigation for those.
 */

import { dispatchCaptured } from './dispatch';

/** Cap on captured request/response bodies, in bytes (UTF-8). */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Maximum time (ms) the capture pipeline is allowed to hold a cloned response
 * body reader open. Open-ended / streamed responses that never deliver `done:
 * true` would otherwise keep the clone tee alive indefinitely; this bound
 * ensures they are cancelled and the accumulated bytes dispatched promptly.
 * Placed next to {@link MAX_BODY_BYTES} so both budget constants stay together.
 */
export const CAPTURE_TIMEOUT_MS = 5000;

/**
 * H-05: cadence (ms) at which the fetch shim re-checks whether the page has
 * reassigned `window.fetch` above our wrapper. When a reassignment is detected,
 * we re-wrap the page's wrapper so capture continues — without writing back to
 * `window.fetch` (which would retrigger the page's own setter and the
 * c681fdc-era Next.js TypeError).
 *
 * 750 ms is a deliberate balance: long enough that the per-tick overhead is
 * negligible (one strict-equality check per page per second on average); short
 * enough that capture is restored before the typical AJAX-heavy SPA bootstrap
 * (which on GitHub/MDN finishes its initial `fetch` flurry within ~1-2 s of
 * first paint).
 */
export const FETCH_REWRAP_POLL_MS = 750;

/**
 * Header names whose values are replaced with `<redacted>` before capture.
 * Compared case-insensitively (callers normalize via `.toLowerCase()` first).
 * Keep this list in sync with {@link SENSITIVE_QUERY_PARAMS}'s rationale —
 * we only redact things that are commonly used as bearer-style credentials,
 * not arbitrary tracking values.
 *
 * Categories:
 *   - Generic auth: `authorization`, `authentication`, `bearer`,
 *     `proxy-authorization`, `authentication-info`.
 *   - Session/cookie: `cookie`, `set-cookie`.
 *   - CSRF tokens (credential-equivalent in modern web apps):
 *     `x-csrf-token`, `x-xsrf-token`.
 *   - Cloud / SaaS API keys: `x-api-key`, `x-auth-token`, `x-session-token`,
 *     `x-access-token`, `x-refresh-token`, `x-amz-security-token`,
 *     `x-goog-api-key`.
 *   - LLM provider keys (becoming common as agents make outbound calls):
 *     `anthropic-api-key`, `x-anthropic-api-key`, `openai-api-key`.
 */
const SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
    'authorization',
    'authentication',
    'authentication-info',
    'bearer',
    'cookie',
    'set-cookie',
    'proxy-authorization',
    'x-api-key',
    'x-auth-token',
    'x-session-token',
    'x-access-token',
    'x-refresh-token',
    'x-csrf-token',
    'x-xsrf-token',
    'x-amz-security-token',
    'x-goog-api-key',
    'anthropic-api-key',
    'x-anthropic-api-key',
    'openai-api-key',
]);

/**
 * Headers that aren't credentials but do leak PII (the originating client's
 * IP address). Defense-in-depth: the model rarely needs these for debugging,
 * and they're trivial to leak across capture boundaries. Treated identically
 * to {@link SENSITIVE_HEADERS} at redaction time but split into a separate
 * set so the categorization is documented in source.
 */
const PII_HEADERS: ReadonlySet<string> = new Set([
    'x-forwarded-for',
    'x-real-ip',
]);

/**
 * URL query parameter names whose values are replaced with `<redacted>`
 * before capture. Compared case-insensitively.
 *
 * **OAuth trade-off:** `code` (authorization code) is a short-lived but
 * fully transactable credential — redact. `state` is a CSRF nonce that is
 * often public and useful for debugging redirect flows; we deliberately do
 * NOT redact it. If a particular app puts session info in `state`, that's
 * an app-level mistake we won't paper over here.
 */
const SENSITIVE_QUERY_PARAMS: ReadonlySet<string> = new Set([
    'token',
    'password',
    'pwd',
    'secret',
    'api_key',
    'apikey',
    'access_token',
    'auth',
    'auth_token',
    'id_token',
    'refresh_token',
    'client_secret',
    'code',
    'nonce',
    'assertion',
    'session',
    'sid',
    'jsessionid',
]);

/** Sentinel placeholder substituted for redacted values. */
export const REDACTED_PLACEHOLDER = '<redacted>';

/**
 * Redact sensitive query parameters in a URL string. Returns the input
 * unchanged if it doesn't parse as a URL (e.g. relative paths under a
 * non-DOM environment). Param-name comparison is case-insensitive.
 *
 * Also redacts basic-auth credentials of the form
 * `https://user:pass@host/...` — `URL.toString()` re-emits the userinfo
 * verbatim, which would otherwise leak through capture even when no query
 * params are sensitive.
 *
 * **URL fragments (OAuth implicit flow):** OAuth implicit/hybrid grants
 * return access tokens in the URL fragment (`#access_token=…&id_token=…`)
 * rather than the query string. The fragment never appears in the wire
 * `Referer`, but it does appear in `window.location` and in any URL
 * captured via the navigation/network paths. We treat fragments that
 * parse as `URLSearchParams` (i.e. shaped like a query string) the same
 * as `parsed.searchParams` and apply the same redaction list. Plain
 * fragments (e.g. `#section-name`) and fragments that don't tokenize as
 * `k=v&k2=v2` are left untouched.
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- URL redaction has inherently branchy structure (try-parse, userinfo, query-params, fragment, base-stripping); each branch is a distinct privacy concern and extracting them would obscure the flow
export function redactUrl(url: string): string {
    if(url === '') {
        return url;
    }
    let parsed: URL;
    try {
        // The two-arg form lets us redact relative URLs like `/foo?token=x`.
        // Scheme is `https` rather than `http` purely to satisfy the
        // no-clear-text-protocols lint — the URL never goes anywhere.
        parsed = new URL(url, 'https://__csc_redact_base__/');
    } catch{
        return url;
    }
    let mutated = false;
    // Basic-auth userinfo: `https://user:pass@host/...`. The WHATWG URL
    // ctor normalizes these into `username` / `password` props. Either may
    // be empty; redact whichever is present.
    if(parsed.username !== '' || parsed.password !== '') {
        if(parsed.username !== '') {
            parsed.username = REDACTED_PLACEHOLDER;
        }
        if(parsed.password !== '') {
            parsed.password = REDACTED_PLACEHOLDER;
        }
        mutated = true;
    }
    const params = parsed.searchParams;
    // Collect first to avoid mutating during iteration.
    const keys: string[] = [];
    for(const key of params.keys()) {
        keys.push(key);
    }
    for(const key of keys) {
        if(SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
            params.set(key, REDACTED_PLACEHOLDER);
            mutated = true;
        }
    }
    // Fragment-side redaction (OAuth implicit/hybrid flow). The hash on
    // a parsed URL includes the leading `#`. We only re-emit if at least
    // one sensitive key was present AND the fragment was query-string-
    // shaped (`k=v[&k=v]…`). Plain fragments like `#section-1` leave the
    // hash untouched.
    if(parsed.hash.length > 1) {
        const redactedHash = redactUrlFragment(parsed.hash);
        if(redactedHash !== parsed.hash) {
            parsed.hash = redactedHash;
            mutated = true;
        }
    }
    if(!mutated) {
        return url;
    }
    // If we used the synthetic base, strip it back out.
    if(parsed.hostname === '__csc_redact_base__') {
        return parsed.pathname + parsed.search + parsed.hash;
    }
    return parsed.toString();
}

/**
 * Redact OAuth-style sensitive parameters in a URL fragment string. The
 * input includes the leading `#`. Returns the input unchanged when:
 *   - the fragment has no sensitive keys, OR
 *   - the fragment isn't query-string-shaped (e.g. `#section-name`).
 *
 * "Query-string-shaped" is defined operationally: re-serializing the
 * `URLSearchParams` round-trip must preserve the input modulo the
 * sensitive-key replacements. If `URLSearchParams` round-trips a plain
 * `#section-name` to `#section-name=` (which it does), we'd corrupt the
 * fragment by re-emitting; we detect that case and bail.
 */
function redactUrlFragment(hashWithLeadingHash: string): string {
    // Strip the `#` for parsing, then prepend it on emission.
    const inner = hashWithLeadingHash.slice(1);
    let params: URLSearchParams;
    try {
        params = new URLSearchParams(inner);
    } catch{
        return hashWithLeadingHash;
    }
    // If the fragment doesn't have any `=` in it, treat as a plain
    // anchor and return untouched. Avoids `#section-name` →
    // `#section-name=` corruption.
    if(!inner.includes('=')) {
        return hashWithLeadingHash;
    }
    let mutated = false;
    const keys: string[] = [];
    for(const key of params.keys()) {
        keys.push(key);
    }
    for(const key of keys) {
        if(SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
            params.set(key, REDACTED_PLACEHOLDER);
            mutated = true;
        }
    }
    if(!mutated) {
        return hashWithLeadingHash;
    }
    return `#${params.toString()}`;
}

/**
 * Redact sensitive header values in-place on the supplied dict. Returns the
 * same reference for chaining. Header-name comparison is case-insensitive
 * but the dict is expected to already be lowercased by the caller (which
 * matches how `mergeHeaders` and `parseRawHeaders` build their output).
 *
 * Both credential-bearing headers ({@link SENSITIVE_HEADERS}) and PII-bearing
 * headers ({@link PII_HEADERS}) are redacted. They're tracked in separate
 * sets in source so the categorization stays explicit, but at runtime there
 * is no behavioral difference.
 */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
    for(const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if(SENSITIVE_HEADERS.has(lower) || PII_HEADERS.has(lower)) {
            headers[key] = REDACTED_PLACEHOLDER;
        }
    }
    return headers;
}

/**
 * Redact sensitive parameter values inside a form-encoded body string. The
 * parameter-name set is identical to {@link SENSITIVE_QUERY_PARAMS} on the
 * theory that anything dangerous in a query string is equally dangerous in
 * a `application/x-www-form-urlencoded` body — both are user-credential
 * carriers in OAuth flows, login forms, etc.
 *
 * Returns the input unchanged if it doesn't parse as URL-encoded form data
 * (best-effort: `URLSearchParams` is permissive and rarely throws). If no
 * sensitive params are present we still re-emit through `URLSearchParams` to
 * keep the path uniform; callers compare on equality so an unchanged body
 * stays unchanged at the byte level only when no redaction was needed AND
 * `URLSearchParams` round-trips it identically. We don't promise byte
 * equality otherwise.
 *
 * **Known limitations:**
 *   - JSON bodies: not redacted. A real implementation would have to parse,
 *     walk the tree, and re-emit — the field names vary too widely (e.g.
 *     `password`, `pass`, `pwd`, `client_secret`, `access_token`, custom
 *     keys) and the false-positive cost on legitimate fields named `code`
 *     or `auth` is high. Body-cap remains the only mitigation.
 *   - Multipart (`multipart/form-data`): not redacted. Bodies are typically
 *     boundary-delimited and may contain binary; we'd need a proper parser.
 *   - Other content types (XML, protobuf, msgpack): not redacted.
 */
export function redactFormEncodedBody(body: string): string {
    if(body === '') {
        return body;
    }
    let params: URLSearchParams;
    try {
        params = new URLSearchParams(body);
    } catch{
        return body;
    }
    let mutated = false;
    const keys: string[] = [];
    for(const key of params.keys()) {
        keys.push(key);
    }
    for(const key of keys) {
        if(SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
            params.set(key, REDACTED_PLACEHOLDER);
            mutated = true;
        }
    }
    return mutated ? params.toString() : body;
}

/**
 * True when the given header value indicates a form-encoded body. The
 * `Content-Type` header may include parameters (`; charset=utf-8`); we just
 * check the prefix. Matching is case-insensitive.
 */
function isFormEncoded(contentType: string | undefined): boolean {
    if(typeof contentType !== 'string') {
        return false;
    }
    return contentType.toLowerCase().startsWith('application/x-www-form-urlencoded');
}

/**
 * Apply form-encoded body redaction if `headers` indicates the body is
 * form-encoded. Returns the (possibly redacted) body. A `null`/`undefined`
 * body or a non-string body sentinel (e.g. `[unread body: Blob]`) is passed
 * through untouched.
 */
function maybeRedactBody(body: string | null | undefined, headers: Record<string, string> | undefined): string | null | undefined {
    if(typeof body !== 'string' || body === '') {
        return body;
    }
    if(headers === undefined) {
        return body;
    }
    if(!isFormEncoded(headers['content-type'])) {
        return body;
    }
    // Sentinels emitted by readInitBody / serializeXhrBody for unreadable
    // bodies start with `[unread body:`. Don't try to redact those.
    if(body.startsWith('[unread body:')) {
        return body;
    }
    return redactFormEncodedBody(body);
}

/**
 * Captured network entry. The shape matches the upstream
 * `read_network_requests` tool fairly closely so the P6 handler can pass-
 * through after light filtering.
 */
export interface CapturedNetworkRequest {
    /** `Date.now()` at request start. */
    t:                  number
    /** Populated on completion (success or error). */
    durationMs?:        number
    type:               'fetch' | 'xhr'
    method:             string
    url:                string
    requestHeaders?:    Record<string, string>
    requestBody?:       string | null
    /**
     * `true` when the captured `requestBody` was truncated to fit within the
     * MAX_BODY_BYTES cap. Mirrors {@link responseTruncated} so callers can
     * distinguish a body that legitimately ends at the cap from one that
     * was cut. Only applies to readable string bodies — `[unread body: …]`
     * sentinels are never truncated and do not set this flag.
     */
    requestTruncated?:  boolean
    status?:            number
    responseHeaders?:   Record<string, string>
    responseBody?:      string
    responseTruncated?: boolean
    /** Network error / aborted, if the request never produced a response. */
    error?:             string
}

const INSTALL_MARKER_FETCH = Symbol.for('csc.shims.network.fetch.installed');
const INSTALL_MARKER_XHR = Symbol.for('csc.shims.network.xhr.installed');

/**
 * Slice of the global `fetch` we override. The native signature accepts
 * `RequestInfo | URL`; we type loosely to avoid pulling DOM lib.
 */
type FetchFn = (input: unknown, init?: unknown) => Promise<unknown>;

interface FetchTarget {
    fetch?:              FetchFn
    [key:  PropertyKey]: unknown
}

interface XhrCtor {
    new(): XhrInstance
    prototype: XhrInstance
}

/**
 * Slice of `XMLHttpRequest.prototype` we hook. Methods are typed as `unknown`
 * so we can swap in our override without TS forcing us to mirror the entire
 * native signature surface.
 */
interface XhrInstance {
    open:                           (...args: unknown[]) => void
    send:                           (body?: unknown) => void
    setRequestHeader:               (name: string, value: string) => void
    addEventListener:               (type: string, handler: () => void) => void
    removeEventListener?:           (type: string, handler: () => void) => void
    getAllResponseHeaders?:         () => string
    status?:                        number
    response?:                      unknown
    responseText?:                  string
    responseType?:                  string
    [key:             PropertyKey]: unknown
}

interface XhrHostShape {
    XMLHttpRequest?:               XhrCtor
    [key:            PropertyKey]: unknown
}

/**
 * Install both fetch and XHR shims. Returns a teardown function that restores
 * originals (used by tests; production never tears down).
 */
export function installNetworkShim(
    target?: FetchTarget & XhrHostShape
): () => void {
    // boundary cast: globalThis carries real fetch/XMLHttpRequest at runtime but its TS type describes the full DOM surface; FetchTarget/XhrHostShape are intentionally minimal slices so we route through unknown to hand installers a typed view of just what they need.
    const resolved = target ?? (globalThis as unknown as FetchTarget & XhrHostShape);
    const teardownFetch = installFetchShim(resolved);
    const teardownXhr = installXhrShim(resolved);
    return () => {
        teardownFetch();
        teardownXhr();
    };
}

// ─────────────────────────── fetch ───────────────────────────────────────

/**
 * Build and dispatch an error-shaped network entry for a failed fetch. Used
 * by both the original-fetch-rejected path and the capture-pipeline-error path
 * so both emit a consistent entry shape to `read_network_requests`.
 *
 * Extracted to a standalone function so `installFetchShim` can call it from
 * inside `.then()` handlers without creating nested promise chains (the
 * `promise/no-nesting` rule fires when `.catch()` is chained on a promise
 * created inside a `.then()` callback).
 */
function dispatchFetchError(err: unknown, meta: FetchMeta, start: number): void {
    const entry: CapturedNetworkRequest = {
        t:          start,
        durationMs: Date.now() - start,
        type:       'fetch',
        method:     meta.method,
        url:        meta.url,
        error:      err instanceof Error ? err.message : String(err),
    };
    if(meta.requestHeaders !== undefined) {
        entry.requestHeaders = meta.requestHeaders;
    }
    if(meta.requestBody !== undefined) {
        entry.requestBody = meta.requestBody;
    }
    if(meta.requestTruncated === true) {
        entry.requestTruncated = true;
    }
    dispatchCaptured('network', entry);
}

/**
 * Start a fire-and-forget capture pipeline for a successful response.
 * Errors from the capture pipeline are swallowed into an error-shaped entry
 * so a capture failure never propagates back to the page.
 *
 * Extracted to a standalone function for the same `promise/no-nesting`
 * reason as {@link dispatchFetchError}: building a `.catch()`-terminated
 * promise chain inside a `.then()` handler is flagged by the rule.
 */
function startCapture(res: unknown, meta: FetchMeta, start: number): void {
    void cloneAndCapture(res, meta, start).catch((err: unknown) => {
        // Capture errors are non-fatal to the page; dispatch an error-shaped
        // entry so the request at least appears in read_network_requests (even
        // if the body is missing).
        dispatchFetchError(err, meta, start);
    });
}

/**
 * Fingerprint-resistant placeholder for the fetch toString override. Bot-
 * detectors (DataDome, PerimeterX, Cloudflare) commonly test:
 *   - `fetch.toString().includes('[native code]')`
 *   - `fetch.name === 'fetch'`
 *   - `Object.getOwnPropertyDescriptor(window,'fetch').get` presence
 *
 * We satisfy the first two by overriding `name` and `toString` on the
 * wrapper. The getter-descriptor check is satisfied by using
 * `Object.defineProperty` with a `get` accessor rather than a plain
 * value assignment.
 */
const FETCH_NATIVE_TOSTRING = 'function fetch() {\n    [native code]\n}';

/**
 * Apply fingerprint-resistance properties to a wrapped method so that
 * bot-detectors see `[native code]` in `toString()` and the correct name.
 * Uses non-enumerable, configurable descriptors to stay close to native.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- widest callable type needed so callers pass any function without a cast
function disguiseWrapper(fn: (...args: any[]) => unknown, name: string, nativeToString: string): void {
    Object.defineProperty(fn, 'name', { value: name, configurable: true });
    Object.defineProperty(fn, 'toString', {
        value:        () => nativeToString,
        configurable: true,
        writable:     true,
    });
}

/**
 * Build a capture-wrapping fetch around `inner`. Extracted so the H-05 re-wrap
 * detector can wrap the page's reassigned `fetch` after install, reusing the
 * same capture path (`extractFetchMeta` → `startCapture` / `dispatchFetchError`).
 * The wrapper invokes `inner.call(target, input, init)` so a page wrapper that
 * relies on `this` being the original host (window / globalThis) keeps working.
 */
function wrapFetch(target: FetchTarget, inner: FetchFn): FetchFn {
    const wrapped: FetchFn = (input, init) => {
        const start = Date.now();
        // H3: wrap extractFetchMeta in try/catch so a hostile/exotic Headers
        // Proxy (e.g. Apollo HttpLink, GraphQL tracing headers) can throw
        // without breaking the caller's fetch. Capture is best-effort.
        let meta: FetchMeta;
        try {
            meta = extractFetchMeta(input, init);
        } catch{
            meta = { method: 'GET', url: '<extraction-failed>' };
        }
        const capturedMeta = meta;

        return inner.call(target, input, init)
            .then((res: unknown) => {
                // Fire-and-forget: kick off capture without gating the caller's
                // promise on it. cloneAndCapture may block for up to
                // CAPTURE_TIMEOUT_MS on open-ended streams; the caller must
                // not wait for that.
                startCapture(res, capturedMeta, start);
                return res;
            })
            .catch((err: unknown) => {
                // Original fetch itself rejected (network error, abort, etc.).
                // The capture never produced a response; dispatch the error.
                dispatchFetchError(err, capturedMeta, start);
                throw err;
            });
    };
    // H2: disguise the wrapper so fingerprint checks see [native code].
    disguiseWrapper(wrapped, 'fetch', FETCH_NATIVE_TOSTRING);
    return wrapped;
}

/**
 * Minimal `setInterval`/`clearInterval` shape so the polling re-wrap loop can
 * be installed in any environment that exposes timer-like globals (DOM,
 * jsdom, Node.js, Bun). Both `setInterval` and `clearInterval` are
 * standardized on `globalThis` in every runtime we target, so we look them up
 * lazily off the host.
 */
interface TimerHostShape {
    setInterval?:   (handler: () => void, ms: number) => unknown
    clearInterval?: (handle: unknown) => void
}

/**
 * H-05: install the periodic re-wrap detector. Returns a teardown that clears
 * the interval handle.
 *
 * Background. The fetch property descriptor we install has both a getter and a
 * setter (see `installFetchShim` for the full rationale). The setter stores
 * any page-level `window.fetch = newFn` assignment into the closure-private
 * `currentFetch`. That keeps strict-mode page code from throwing
 * `TypeError: Attempted to assign to readonly property` (commit c681fdc fix
 * for Civitai / Next.js), but it also detaches our capture: the getter
 * returns the page's wrapper, not ours.
 *
 * On heavy-AJAX sites (GitHub, MDN, Bluesky) the page reassigns `window.fetch`
 * once during bootstrap to add its own instrumentation / cache layer. Without
 * detection, every request after that reassignment bypasses our shim and the
 * `read_network_requests` tool returns zero entries.
 *
 * Fix: every {@link FETCH_REWRAP_POLL_MS}, check whether `currentFetch` still
 * points to the wrapper we last installed. If not, the page has reassigned —
 * wrap the page's new fetch and replace `currentFetch` directly. Critically
 * we DO NOT write to `target.fetch`, because the property descriptor would
 * invoke our setter, which would re-store the same value and not actually
 * help anyway; worse, on some pages the page may have re-`Object.defineProperty`d
 * the slot above ours (rare but seen on bot-detection JS), and writing to
 * `target.fetch` could throw or trigger the page's own setter that re-detaches.
 * Mutating `currentFetch` directly via the closure is the surgical move: the
 * getter still returns whatever `currentFetch` holds, so the next page call
 * to `window.fetch(…)` goes through our re-wrap.
 *
 * Reentrancy. The page may reassign multiple times during its lifetime
 * (rare but happens on lazy-loaded analytics libs). Each tick of the
 * polling loop is independent — we don't track history; we just compare the
 * current closure-private `wrapped` reference against `currentFetch`. After
 * we set `currentFetch = wrapFetch(target, currentFetch)`, the next tick
 * sees the new wrapper as `wrapped` and detects only further reassignments.
 *
 * Cost. One identity comparison per tick when the page hasn't reassigned.
 * When it has, one extra closure allocation and one variable write. Both
 * are O(1) and dominated by the dispatch latency of any actual network
 * request.
 */
function installFetchRewrapPoll(
    host: TimerHostShape,
    getCurrent: () => FetchFn,
    setCurrent: (next: FetchFn) => void,
    target: FetchTarget,
    initialWrapper: FetchFn
): () => void {
    if(typeof host.setInterval !== 'function' || typeof host.clearInterval !== 'function') {
        return noop;
    }
    let lastInstalledWrapper: FetchFn = initialWrapper;
    const tick = (): void => {
        let current: FetchFn;
        try {
            current = getCurrent();
        } catch{
            // The page may have replaced the property descriptor entirely
            // (rare; some bot-detection JS does this). If the getter throws,
            // we have nothing to compare and nothing to fix. Bail this tick.
            return;
        }
        if(typeof current !== 'function') {
            return;
        }
        if(current === lastInstalledWrapper) {
            return;
        }
        // Page (or some layer above us) installed a new fetch. Wrap it so
        // capture continues. The wrapper invokes the page's fetch via
        // `.call(target, ...)`, preserving any `this`-dependent behaviour.
        const rewrapped = wrapFetch(target, current);
        lastInstalledWrapper = rewrapped;
        try {
            setCurrent(rewrapped);
        } catch{
            // Closure-private set should never throw; if it does, drop this
            // tick and let the next attempt re-detect.
        }
    };
    const handle = host.setInterval(tick, FETCH_REWRAP_POLL_MS);
    return () => {
        // `host.clearInterval` is type-narrowed by the early-out above, but
        // TS doesn't carry the narrowing across the closure. Re-check.
        if(typeof host.clearInterval === 'function') {
            host.clearInterval(handle);
        }
    };
}

function installFetchShim(target: FetchTarget): () => void {
    const original = target.fetch;
    if(typeof original !== 'function') {
        return noop;
    }
    if((target as Record<PropertyKey, unknown>)[INSTALL_MARKER_FETCH] === true) {
        return noop;
    }
    const wrapped = wrapFetch(target, original);
    // H2: install via defineProperty with a getter so
    // `Object.getOwnPropertyDescriptor(window, 'fetch').get` is present,
    // which is a common bot-detector check.
    //
    // A setter is also installed so that pages which layer their own fetch
    // wrapper on top of ours (e.g. Next.js / React apps in strict mode that do
    // `window.fetch = ourWrapper`) can reassign without throwing a TypeError.
    // In strict mode, assignment to a getter-only (no setter) property throws
    // "Attempted to assign to readonly property". Without the setter, apps like
    // Civitai (Next.js/strict-mode) crash with a React tree error on load.
    //
    // Trade-off (without H-05): once the page reassigns, `currentFetch` points
    // to the page's wrapper rather than our capture wrapper — our shim no
    // longer intercepts those fetches. H-05 (`installFetchRewrapPoll` below)
    // re-establishes capture by periodically detecting reassignment and
    // wrapping the page's wrapper in place.
    let currentFetch: FetchFn = wrapped;
    Object.defineProperty(target, 'fetch', {
        get:          () => currentFetch,
        set:          (newValue: unknown) => { currentFetch = newValue as FetchFn; },
        configurable: true,
        enumerable:   true,
    });
    (target as Record<PropertyKey, unknown>)[INSTALL_MARKER_FETCH] = true;

    // H-05: poll for page reassignment and re-wrap when detected. The
    // poll reads `currentFetch` from the closure (not `target.fetch`, which
    // would go through the getter — same value, but the direct read avoids
    // an extra property-descriptor traversal on every tick).
    // boundary cast: timer globals live on globalThis at runtime but our FetchTarget type intentionally omits them so installers don't get tempted to reach for unrelated APIs. The host shape is the same object the caller passed in; we just want the timer slots if they happen to be present.
    const teardownPoll = installFetchRewrapPoll(
        target as unknown as TimerHostShape,
        () => currentFetch,
        (next: FetchFn) => { currentFetch = next; },
        target,
        wrapped
    );

    return () => {
        teardownPoll();
        // Restore original as a plain value (matches how it was before we
        // installed the getter).
        Object.defineProperty(target, 'fetch', {
            value:        original,
            writable:     true,
            configurable: true,
            enumerable:   true,
        });
        delete (target as Record<PropertyKey, unknown>)[INSTALL_MARKER_FETCH];
    };
}

interface FetchMeta {
    method:            string
    url:               string
    requestHeaders?:   Record<string, string>
    requestBody?:      string | null
    requestTruncated?: boolean
}

/**
 * Parse the `input` argument (first arg of `fetch`) into `{ url, method }` and
 * merge any headers it carries into `requestHeaders`. Handles `string`,
 * `URL`, and `Request`-shaped objects.
 */
function applyFetchInput(
    input: unknown,
    into: { url: string, method: string },
    requestHeaders: Record<string, string>
): void {
    if(typeof input === 'string') {
        into.url = input;
    } else if(input instanceof URL) {
        into.url = input.toString();
    } else if(typeof input === 'object' && input !== null) {
        const r = input as { url?: unknown, method?: unknown, headers?: unknown };
        if(typeof r.url === 'string') {
            into.url = r.url;
        }
        if(typeof r.method === 'string') {
            into.method = r.method;
        }
        if(r.headers !== undefined) {
            mergeHeaders(requestHeaders, r.headers);
        }
    }
}

function extractFetchMeta(input: unknown, init: unknown): FetchMeta {
    const mutable = { method: 'GET', url: '' };
    const requestHeaders: Record<string, string> = {};

    applyFetchInput(input, mutable, requestHeaders);

    // init: RequestInit overrides
    if(typeof init === 'object' && init !== null) {
        const i = init as { method?: unknown, headers?: unknown, body?: unknown };
        if(typeof i.method === 'string') {
            mutable.method = i.method;
        }
        if(i.headers !== undefined) {
            mergeHeaders(requestHeaders, i.headers);
        }
    }

    const out: FetchMeta = { method: mutable.method.toUpperCase(), url: redactUrl(mutable.url) };
    if(Object.keys(requestHeaders).length > 0) {
        out.requestHeaders = redactHeaders(requestHeaders);
    }
    const extracted = readInitBody(init);
    if(extracted.value !== undefined) {
        // Body redaction reads `Content-Type` from the (already-redacted)
        // header dict — the redaction itself doesn't touch `content-type`,
        // so this is safe.
        out.requestBody = maybeRedactBody(extracted.value, out.requestHeaders);
    }
    if(extracted.truncated) {
        out.requestTruncated = true;
    }
    return out;
}

/**
 * Result of best-effort body extraction. `value` is the captured (possibly
 * truncated) body, or `null` for explicit null bodies, or `undefined` when
 * no body was supplied. `truncated` is `true` only when a readable string
 * body was cut to fit MAX_BODY_BYTES; sentinels (`[unread body: …]`) and
 * absent bodies always report `truncated: false`.
 */
interface BodyExtraction {
    value:     string | null | undefined
    truncated: boolean
}

/** Best-effort body extraction from a `RequestInit`. We never read a stream. */
function readInitBody(init: unknown): BodyExtraction {
    if(typeof init !== 'object' || init === null) {
        return { value: undefined, truncated: false };
    }
    const body = (init as { body?: unknown }).body;
    if(body === undefined || body === null) {
        return { value: body === null ? null : undefined, truncated: false };
    }
    if(typeof body === 'string') {
        return capBodyString(body);
    }
    if(body instanceof URLSearchParams) {
        return capBodyString(body.toString());
    }
    // Blob / FormData / ArrayBuffer / ReadableStream — don't consume. The
    // sentinel itself is short and never truncated.
    const ctor = (body as { constructor?: { name?: string } }).constructor?.name ?? typeof body;
    return { value: `[unread body: ${ctor}]`, truncated: false };
}

/**
 * Headers can arrive as `Headers`, `Record<string, string>`, or a `[k, v][]`
 * array. We accept all three and coerce into a flat dict.
 */
interface IterableHeadersLike {
    entries: () => Iterable<[string, string]>
}

/** Merge a `Headers`-like object (has `.entries()`) into `out`. Returns `true` on success. */
function mergeHeadersEntries(out: Record<string, string>, headers: IterableHeadersLike): boolean {
    try {
        for(const [key, value] of headers.entries()) {
            if(typeof key === 'string' && typeof value === 'string') {
                out[key.toLowerCase()] = value;
            }
        }
        return true;
    } catch{
        return false; // fall through to other shapes
    }
}

/** Merge a `[k, v][]` array of header pairs into `out`. */
function mergeHeadersArray(out: Record<string, string>, headers: unknown[]): void {
    for(const pair of headers) {
        if(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
            out[pair[0].toLowerCase()] = pair[1];
        }
    }
}

function mergeHeaders(out: Record<string, string>, headers: unknown): void {
    if(typeof headers !== 'object' || headers === null) {
        return;
    }
    // Headers instance: prefer `entries()` (typed Iterable<[string,string]>).
    const maybeEntries = (headers as { entries?: unknown }).entries;
    if(typeof maybeEntries === 'function' && mergeHeadersEntries(out, headers as IterableHeadersLike)) {
        return;
    }
    if(Array.isArray(headers)) {
        mergeHeadersArray(out, headers);
        return;
    }
    // H3: Object.entries can throw on exotic Proxy objects (e.g. Apollo
    // HttpLink's header proxies, GraphQL tracing instrumentation) whose
    // `ownKeys` trap throws. Wrap in try/catch so capture gets as much as
    // it can and extraction of the remaining args continues unharmed.
    try {
        for(const [k, v] of Object.entries(headers as Record<string, unknown>)) {
            if(typeof v === 'string') {
                out[k.toLowerCase()] = v;
            }
        }
    } catch{
        // best-effort: partial header capture is acceptable
    }
}

/**
 * Minimal slice of `ReadableStreamDefaultReader` we touch. Yielded by
 * `Response.body.getReader()` on a real `Response`; tests stub a compatible
 * shape. `cancel` is best-effort — not all stubs implement it.
 */
interface StreamReaderLike {
    read:    () => Promise<{ done: boolean, value?: Uint8Array }>
    cancel?: () => Promise<void> | void
}

/**
 * Minimal slice of `ReadableStream` we touch. The real `Response.body` is a
 * `ReadableStream<Uint8Array>`; we only need `getReader()`.
 */
interface ReadableStreamLike {
    getReader: () => StreamReaderLike
}

/** Slice of `Response` we read; defined locally to avoid DOM lib types. */
interface ResponseLike {
    clone:   () => ResponseLike
    text:    () => Promise<string>
    body?:   ReadableStreamLike | null
    status:  number
    headers: IterableHeadersLike | undefined
}

/**
 * Stream-read up to `MAX_BODY_BYTES` bytes from the cloned response body and
 * decode as UTF-8. Cancels the stream as soon as the cap is reached so a
 * malicious page returning a 1 GB body cannot OOM the SW. If the response
 * exposes `body.getReader()` we use that; otherwise we fall back to
 * `cloned.text()` (which materializes the full body — only used when the
 * stream API isn't available, e.g. test stubs and very old browsers).
 *
 * Critical invariant: the read loop walks the buffer until `totalBytes >=
 * MAX_BODY_BYTES`, then breaks. Subsequent chunks are never read; the
 * stream is cancelled so the network layer can stop pulling bytes.
 *
 * Multi-byte safety: we accumulate raw `Uint8Array` chunks and decode the
 * concatenated buffer in one pass with `TextDecoder` (`fatal: false`).
 * The final string may end mid-codepoint when the stream cuts at a
 * continuation byte; `truncateToBytes` then walks back past trailing UTF-8
 * continuation bytes (`10xxxxxx`) so the captured string never contains a
 * U+FFFD replacement char from a half-decoded codepoint.
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- streaming read loop has inherent branch density: chunk cap, timeout race, reader cancel, releaseLock, try/finally teardown; extracting sub-functions would require threading reader/chunks/truncated through multiple extra scopes
async function streamCapBody(
    body: ReadableStreamLike,
    maxBytes: number
): Promise<{ value: string, truncated: boolean }> {
    const reader = body.getReader();
    let totalBytes = 0;
    const chunks: Uint8Array[] = [];
    let truncated = false;

    // Hard time bound: an open-ended stream (e.g. a server-sent-event feed,
    // or a Next.js streaming route that never closes) must not hold the clone
    // tee alive forever. After CAPTURE_TIMEOUT_MS, cancel the reader and
    // dispatch whatever bytes arrived up to that point, marked as truncated.
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    // `resolveTimeout` lets the read loop clear the timer cleanly on early exit.
    let resolveTimeout: (() => void) | undefined;
    const timeoutRace = new Promise<'timeout'>((resolve) => {
        resolveTimeout = () => {
            resolve('timeout');
        };
        timeoutId = setTimeout(() => {
            resolve('timeout');
        }, CAPTURE_TIMEOUT_MS);
    });

    try {
        while(true) {
            // eslint-disable-next-line no-await-in-loop -- stream reader.read() loop is intrinsically sequential; each chunk must be awaited before the next
            const raceResult = await Promise.race([reader.read(), timeoutRace]);
            if(raceResult === 'timeout') {
                // Time limit reached — cancel the reader and mark as truncated.
                truncated = true;
                if(typeof reader.cancel === 'function') {
                    // cancel() may return void (older shims) or Promise<void>;
                    // wrap in Promise.resolve so .catch is always available.
                    Promise.resolve(reader.cancel()).catch(() => {
                        // best-effort: some shims don't support cancellation
                    });
                }
                break;
            }
            const result = raceResult;
            if(result.done) {
                break;
            }
            const value = result.value;
            if(value === undefined || value.byteLength === 0) {
                continue;
            }
            if(totalBytes + value.byteLength > maxBytes) {
                const remaining = maxBytes - totalBytes;
                if(remaining > 0) {
                    chunks.push(value.subarray(0, remaining));
                    totalBytes += remaining;
                }
                truncated = true;
                if(typeof reader.cancel === 'function') {
                    try {
                        // eslint-disable-next-line no-await-in-loop -- stream cancel() must be awaited to ensure clean teardown before breaking out of the loop
                        await reader.cancel();
                    } catch{
                        // best-effort: some shims don't support cancellation
                    }
                }
                break;
            }
            chunks.push(value);
            totalBytes += value.byteLength;
        }
    } finally {
        // Clear the timeout so the timer doesn't fire after we're done.
        clearTimeout(timeoutId);
        if(resolveTimeout !== undefined) {
            resolveTimeout();
        }
        // Best-effort: release any reader lock so the caller can re-read if
        // they hold a separate clone. Tests sometimes stub readers without
        // a `releaseLock`, so swallow.
        try {
            const release = (reader as { releaseLock?: () => void }).releaseLock;
            if(typeof release === 'function') {
                release.call(reader);
            }
        } catch{
            // swallow
        }
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for(const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    // Truncate to a clean UTF-8 codepoint boundary so the decode never
    // produces U+FFFD on a half-codepoint cut, but preserves complete
    // trailing characters even when the cut lands exactly on a boundary.
    const end = findCleanCutPoint(merged, merged.length);
    const text = new TextDecoder('utf-8', { fatal: false }).decode(merged.subarray(0, end));
    return { value: text, truncated };
}

// eslint-disable-next-line complexity, sonarjs/cognitive-complexity -- network capture has inherent branch density: status, headers, body-clone/stream/text, redaction, error handling; each branch is a distinct capture concern
async function cloneAndCapture(res: unknown, meta: FetchMeta, start: number): Promise<void> {
    if(typeof res !== 'object' || res === null) {
        return;
    }
    const r = res as Partial<ResponseLike>;
    const entry: CapturedNetworkRequest = {
        t:      start,
        type:   'fetch',
        method: meta.method,
        url:    meta.url,
    };
    if(meta.requestHeaders !== undefined) {
        entry.requestHeaders = meta.requestHeaders;
    }
    if(meta.requestBody !== undefined) {
        entry.requestBody = meta.requestBody;
    }
    if(meta.requestTruncated === true) {
        entry.requestTruncated = true;
    }
    if(typeof r.status === 'number') {
        entry.status = r.status;
    }
    if(r.headers !== undefined) {
        const responseHeaders: Record<string, string> = {};
        try {
            for(const [key, value] of r.headers.entries()) {
                if(typeof key === 'string' && typeof value === 'string') {
                    responseHeaders[key.toLowerCase()] = value;
                }
            }
            entry.responseHeaders = redactHeaders(responseHeaders);
        } catch{
            // fall through; missing response headers is acceptable
        }
    }
    if(typeof r.clone === 'function') {
        try {
            const cloned = r.clone();
            // Prefer streaming via `body.getReader()` so a 1 GB response
            // never materializes in memory before truncation. Fall back to
            // `cloned.text()` only when `body` is missing (test stubs and
            // ancient browsers); the byte-level cap still applies in that
            // path via `capBodyString`.
            let captured: { value: string, truncated: boolean };
            const clonedBody = (cloned as Partial<ResponseLike>).body;
            if(clonedBody !== undefined && clonedBody !== null && typeof clonedBody.getReader === 'function') {
                captured = await streamCapBody(clonedBody, MAX_BODY_BYTES);
            } else if(typeof cloned.text === 'function') {
                const text = await cloned.text();
                captured = capBodyString(text);
            } else {
                return;
            }
            const { value, truncated } = captured;
            // Form-encoded responses are unusual but possible (e.g. some
            // legacy auth flows return form-encoded tokens). Redact for
            // consistency with the request path.
            const maybeRedacted = maybeRedactBody(value, entry.responseHeaders);
            entry.responseBody = typeof maybeRedacted === 'string' ? maybeRedacted : value;
            if(truncated) {
                entry.responseTruncated = true;
            }
        } catch (err) {
            entry.error = err instanceof Error ? err.message : String(err);
        }
    }
    entry.durationMs = Date.now() - start;
    dispatchCaptured('network', entry);
}

// ─────────────────────────── XMLHttpRequest ──────────────────────────────

interface XhrPrivateState {
    method:           string
    url:              string
    requestHeaders:   Record<string, string>
    requestBody:      string | null | undefined
    requestTruncated: boolean
    start:            number
    captured:         boolean
    /**
     * H5: reference to the `loadend` handler attached by the most recent
     * `patchedSend`. Stored here so `patchedOpen` can remove it before
     * creating a fresh state — prevents stale listeners from firing when
     * a caller catches a `send()` error and retries via `.open()` + `.send()`.
     */
    loadendHandler:   (() => void) | undefined
}

const XHR_STATE = Symbol.for('csc.shims.network.xhr.state');

function installXhrShim(target: XhrHostShape): () => void {
    const ctor = target.XMLHttpRequest;
    if(typeof ctor !== 'function') {
        return noop;
    }
    if((target as Record<PropertyKey, unknown>)[INSTALL_MARKER_XHR] === true) {
        return noop;
    }
    const proto = ctor.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    const originalSetHeader = proto.setRequestHeader;

    proto.open = function patchedOpen(this: XhrInstance, ...args: unknown[]): void {
        // H5: remove any stale `loadend` listener from a prior `send()` call
        // that never completed (e.g. originalSend threw a SecurityError or
        // InvalidStateError). The stale listener holds a closure over the old
        // state object; if it fires alongside the new listener on the next
        // successful `loadend`, it produces a double-dispatch with stale data.
        // Removing it here — before creating fresh state — ensures exactly one
        // dispatch per request lifecycle.
        const prevState = (this as Record<PropertyKey, unknown>)[XHR_STATE] as XhrPrivateState | undefined;
        if(prevState?.loadendHandler !== undefined && typeof this.removeEventListener === 'function') {
            try {
                this.removeEventListener('loadend', prevState.loadendHandler);
            } catch{
                // best-effort: some environments don't implement removeEventListener
            }
        }
        const method = typeof args[0] === 'string' ? args[0] : 'GET';
        const url = redactUrl(parseXhrUrl(args[1]));
        const state: XhrPrivateState = {
            method:           method.toUpperCase(),
            url,
            requestHeaders:   {},
            requestBody:      undefined,
            requestTruncated: false,
            start:            0,
            captured:         false,
            loadendHandler:   undefined,
        };
        (this as Record<PropertyKey, unknown>)[XHR_STATE] = state;
        originalOpen.apply(this, args);
    };

    proto.setRequestHeader = function patchedSetHeader(this: XhrInstance, name: string, value: string): void {
        const state = (this as Record<PropertyKey, unknown>)[XHR_STATE] as XhrPrivateState | undefined;
        if(state !== undefined) {
            state.requestHeaders[name.toLowerCase()] = value;
        }
        originalSetHeader.call(this, name, value);
    };

    proto.send = function patchedSend(this: XhrInstance, body?: unknown): void {
        const state = (this as Record<PropertyKey, unknown>)[XHR_STATE] as XhrPrivateState | undefined;
        if(state !== undefined) {
            state.start = Date.now();
            const extracted = serializeXhrBody(body);
            state.requestBody = extracted.value;
            state.requestTruncated = extracted.truncated;
            const finish = makeXhrFinishHandler(this, state);
            // H5: store the handler reference so patchedOpen can remove it
            // on a subsequent open() call before the listener ever fires
            // (e.g. when originalSend threw and the caller retries via
            // .open() + .send()).
            state.loadendHandler = finish;
            try {
                this.addEventListener('loadend', finish);
            } catch{
                // Some test stubs may not have addEventListener — fall through.
            }
        }
        originalSend.call(this, body);
    };

    // H2: disguise XHR prototype wrappers so `toString()` returns `[native
    // code]` and `.name` matches the original method name. Bot-detectors
    // sometimes probe `XMLHttpRequest.prototype.open.toString()` etc.
    disguiseWrapper(proto.open, 'open',
        'function open() {\n    [native code]\n}');
    disguiseWrapper(proto.send, 'send',
        'function send() {\n    [native code]\n}');
    disguiseWrapper(proto.setRequestHeader, 'setRequestHeader',
        'function setRequestHeader() {\n    [native code]\n}');

    (target as Record<PropertyKey, unknown>)[INSTALL_MARKER_XHR] = true;

    return () => {
        proto.open = originalOpen;
        proto.send = originalSend;
        proto.setRequestHeader = originalSetHeader;
        delete (target as Record<PropertyKey, unknown>)[INSTALL_MARKER_XHR];
    };
}

/**
 * Parse the second argument to `XMLHttpRequest.open(method, url)`. Accepts
 * `string | URL | unknown` and falls back to the empty string. Lifted out of
 * the patched function so the lint rule against nested ternaries doesn't fire.
 */
function parseXhrUrl(value: unknown): string {
    if(typeof value === 'string') {
        return value;
    }
    if(value instanceof URL) {
        return value.toString();
    }
    return '';
}

/**
 * Build the once-only `loadend` handler that captures completion of an XHR
 * request. Extracted so the patched `send` doesn't have to alias `this`
 * (which the `unicorn/no-this-assignment` rule forbids).
 */
function makeXhrFinishHandler(xhr: XhrInstance, state: XhrPrivateState): () => void {
    return () => {
        if(state.captured) {
            return;
        }
        state.captured = true;
        captureXhrCompletion(xhr, state);
    };
}

function serializeXhrBody(body: unknown): BodyExtraction {
    if(body === undefined || body === null) {
        return { value: body === null ? null : undefined, truncated: false };
    }
    if(typeof body === 'string') {
        return capBodyString(body);
    }
    if(body instanceof URLSearchParams) {
        return capBodyString(body.toString());
    }
    const ctor = (body as { constructor?: { name?: string } }).constructor?.name ?? typeof body;
    return { value: `[unread body: ${ctor}]`, truncated: false };
}

function captureXhrCompletion(xhr: XhrInstance, state: XhrPrivateState): void {
    const entry: CapturedNetworkRequest = {
        t:          state.start,
        durationMs: Date.now() - state.start,
        type:       'xhr',
        method:     state.method,
        url:        state.url,
    };
    if(Object.keys(state.requestHeaders).length > 0) {
        entry.requestHeaders = redactHeaders({ ...state.requestHeaders });
    }
    if(state.requestBody !== undefined) {
        entry.requestBody = maybeRedactBody(state.requestBody, entry.requestHeaders);
    }
    if(state.requestTruncated) {
        entry.requestTruncated = true;
    }
    if(typeof xhr.status === 'number') {
        entry.status = xhr.status;
    }
    if(typeof xhr.getAllResponseHeaders === 'function') {
        try {
            const raw = xhr.getAllResponseHeaders();
            entry.responseHeaders = redactHeaders(parseRawHeaders(raw));
        } catch{
            // best-effort
        }
    }
    const body = readXhrResponseBody(xhr);
    if(body !== undefined) {
        const { value, truncated } = capBodyString(body);
        const maybeRedacted = maybeRedactBody(value, entry.responseHeaders);
        entry.responseBody = typeof maybeRedacted === 'string' ? maybeRedacted : value;
        if(truncated) {
            entry.responseTruncated = true;
        }
    }
    if(typeof xhr.status === 'number' && xhr.status === 0) {
        entry.error = 'network error or aborted';
    }
    dispatchCaptured('network', entry);
}

function readXhrResponseBody(xhr: XhrInstance): string | undefined {
    const responseType = typeof xhr.responseType === 'string' ? xhr.responseType : '';
    if((responseType === '' || responseType === 'text') && typeof xhr.responseText === 'string') {
        return xhr.responseText;
    }
    if(responseType === 'json' && xhr.response !== undefined) {
        try {
            return JSON.stringify(xhr.response);
        } catch{
            return undefined;
        }
    }
    return undefined;
}

function parseRawHeaders(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    for(const line of raw.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if(idx === -1) {
            continue;
        }
        const key = line.slice(0, idx).trim().toLowerCase();
        const value = line.slice(idx + 1).trim();
        if(key !== '') {
            out[key] = value;
        }
    }
    return out;
}

// ─────────────────────────── helpers ─────────────────────────────────────

/**
 * Shared encoder/decoder used to measure UTF-8 byte length and truncate
 * strings on a character boundary. Both are stateless so module-level
 * instances are fine. Mirrors the philosophy from `console.ts` — we
 * deliberately measure *bytes* (not JS string `.length`, which counts
 * UTF-16 code units) so a body of mostly multi-byte characters can't
 * smuggle 2× to 4× the apparent size through the cap.
 */
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

/** UTF-8 byte length of a string. */
function byteLength(str: string): number {
    return utf8Encoder.encode(str).length;
}

/**
 * Find the largest valid UTF-8 prefix `<= cut` bytes of `buf` that ends on a
 * complete codepoint boundary. Walks back across continuation bytes
 * (`10xxxxxx`) only as needed to expose the preceding lead byte; if the lead
 * byte's full multi-byte sequence is intact, all of it is kept. Used to
 * trim a truncated buffer without dropping a complete trailing character —
 * the naive "walk continuations then drop the lead byte" pattern dropped a
 * full character whenever the cut landed exactly on a codepoint boundary.
 *
 * Algorithm:
 *   1. Walk back from `cut` while `buf[i-1]` is a continuation byte
 *      (0x80-0xBF). After the walk, `buf[i-1]` is either ASCII (`0xxxxxxx`)
 *      or a UTF-8 lead byte (`11xxxxxx`).
 *   2. If `buf[i-1]` is ASCII, keep through `buf[i-1]` (return `i`).
 *   3. If `buf[i-1]` is a multi-byte lead, decode the expected continuation
 *      count from the high bits:
 *      - `110xxxxx` → 1 continuation byte
 *      - `1110xxxx` → 2 continuation bytes
 *      - `11110xxx` → 3 continuation bytes
 *   4. If the number of continuation bytes we walked over equals the
 *      expected count, the sequence is complete — keep through `cut`.
 *      Otherwise (truncated mid-character), drop the lead byte and return
 *      `i - 1`.
 */
export function findCleanCutPoint(buf: Uint8Array, cut: number): number {
    if(cut <= 0) {
        return 0;
    }
    const upperBound = Math.min(cut, buf.length);
    // Walk back over continuation bytes.
    let i = upperBound;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 continuation-byte test
    while(i > 0 && (buf[i - 1]! & 0xC0) === 0x80) {
        i -= 1;
    }
    if(i === 0) {
        return 0;
    }
    // `buf[i-1]` is either ASCII (high bit clear) or a UTF-8 lead byte.
    const lead = buf[i - 1]!;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 ASCII test
    if((lead & 0x80) === 0) {
        // ASCII byte — keep everything through `buf[i-1]`.
        return i;
    }
    // Multi-byte lead — determine the expected continuation count.
    let needed: number;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    if((lead & 0xE0) === 0xC0) {
        needed = 1;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    } else if((lead & 0xF0) === 0xE0) {
        needed = 2;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    } else if((lead & 0xF8) === 0xF0) {
        needed = 3;
    } else {
        // Invalid lead byte — drop it.
        return i - 1;
    }
    const haveContinuations = upperBound - i;
    if(haveContinuations === needed) {
        // Full sequence is intact — keep everything through `upperBound`.
        return upperBound;
    }
    // Truncated mid-character — drop the lead byte (and any partial
    // continuations already walked past).
    return i - 1;
}

/**
 * Truncate `str` so its UTF-8 encoding fits within `maxBytes`, never
 * breaking mid-character. Encodes once and uses {@link findCleanCutPoint} to
 * land on a complete-codepoint boundary. Returns a string whose
 * {@link byteLength} is guaranteed `<= maxBytes`.
 */
function truncateToBytes(str: string, maxBytes: number): string {
    const encoded = utf8Encoder.encode(str);
    if(encoded.length <= maxBytes) {
        return str;
    }
    const cut = findCleanCutPoint(encoded, maxBytes);
    return utf8Decoder.decode(encoded.slice(0, cut));
}

/**
 * Cap a JS string at MAX_BODY_BYTES UTF-8 bytes, never breaking
 * mid-character. Optimized for the case where `text` is many MB: we avoid
 * encoding the full string just to measure it (TextEncoder allocates a new
 * Uint8Array of the byte size, so encoding 1 GB doubles the memory cost).
 *
 * Invariant: every UTF-16 code unit encodes to at least 1 UTF-8 byte. So
 * if `text.length > MAX_BODY_BYTES`, we know `byteLength(text) >
 * MAX_BODY_BYTES` and can skip the full measurement. We slice to
 * `MAX_BODY_BYTES` UTF-16 code units (each of which takes 1-3 bytes; surrogate
 * pairs are 2 code units encoding to 4 bytes = 2 bytes/code unit) before
 * calling `truncateToBytes`, which bounds the encode buffer at
 * `~3 × MAX_BODY_BYTES` regardless of the caller's input size.
 *
 * For shorter strings (`text.length <= MAX_BODY_BYTES`) we fall through to
 * the precise byte-level path; the worst-case allocation is 3 × MAX_BODY_BYTES,
 * which is acceptable.
 */
function capBodyString(text: string): { value: string, truncated: boolean } {
    if(text.length > MAX_BODY_BYTES) {
        // Definitely over (every code unit takes ≥ 1 UTF-8 byte). Slice
        // first to bound the buffer cost, then truncate on a UTF-8
        // character boundary. The slice may end mid-surrogate; the
        // following truncateToBytes call is preceded by a re-encode that
        // walks the cut point back past any UTF-8 continuation bytes, so
        // a half-surrogate encoded as a 3-byte replacement still gets
        // trimmed cleanly.
        const sliced = text.slice(0, MAX_BODY_BYTES);
        return { value: truncateToBytes(sliced, MAX_BODY_BYTES), truncated: true };
    }
    if(byteLength(text) <= MAX_BODY_BYTES) {
        return { value: text, truncated: false };
    }
    return { value: truncateToBytes(text, MAX_BODY_BYTES), truncated: true };
}

function noop(): void {
    // Intentional: returned when there's nothing to install (no fetch / XHR).
}
