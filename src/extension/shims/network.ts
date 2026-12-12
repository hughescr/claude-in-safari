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
 * **Transparency beats capture (fetch).** The page's request, result, error
 * and timing must be exactly what they would be without the shim. The fetch
 * capture observes only through natives captured from the target realm at
 * install and through plain own data properties; when an observation would
 * need a page-visible side effect it is skipped and the entry says so in
 * `captureError` (fixed vocabulary, never page text). See the fetch section
 * below for the exact rules.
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
 * URL queries is redacted within the body. A fetch request or response body
 * whose effective content type is UNKNOWN (absent, or unreadable without a
 * page-visible side effect) is treated the same way (it is redacted only if
 * it parses as form data with a sensitive key); the fetch section below says
 * how the effective type is derived. JSON, multipart, and
 * other content types are NOT redacted (the keys vary too widely to do
 * safely); the body cap is the only mitigation for those.
 */

import type { NetworkEntry } from '../../shared';
import { findCleanCutPoint, truncateToUtf8Bytes, utf8ByteLength } from '../../utils';
import { dispatchCaptured } from './dispatch';

/** Cap on captured request/response bodies, in bytes (UTF-8). */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Maximum time (ms) the capture pipeline is allowed to hold a cloned body
 * reader open. Open-ended / streamed bodies that never deliver `done: true`
 * would otherwise keep the clone tee alive indefinitely; this bound ensures
 * they are cancelled and the accumulated bytes dispatched promptly. Placed
 * next to {@link MAX_BODY_BYTES} so both budget constants stay together.
 */
export const CAPTURE_TIMEOUT_MS = 5000;

/**
 * H-05: cadence (ms) at which the fetch shim re-checks whether the page has
 * reassigned `window.fetch` above our wrapper. When a reassignment is detected,
 * we re-wrap the page's wrapper so capture continues (see
 * {@link installFetchRewrapPoll} for the exact rules).
 *
 * 750 ms is a deliberate balance: long enough that the per-tick overhead is
 * negligible (one descriptor lookup per page per tick); short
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
 * Decoder for captured body bytes (stateless, so one module-level instance
 * is fine). Like `console.ts`, the caps measure *bytes* (`utf8ByteLength`,
 * not JS string `.length`, which counts UTF-16 code units) so a body of
 * mostly multi-byte characters can't smuggle 2× to 4× the apparent size
 * through the cap.
 */
const utf8Decoder = new TextDecoder('utf-8');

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
    if(redactSensitiveParams(parsed.searchParams)) {
        mutated = true;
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
    if(!redactSensitiveParams(params)) {
        return hashWithLeadingHash;
    }
    return `#${params.toString()}`;
}

/**
 * Replace the value of every {@link SENSITIVE_QUERY_PARAMS} key in `params`
 * (case-insensitive) with {@link REDACTED_PLACEHOLDER}, in place. Returns
 * whether anything was replaced.
 */
function redactSensitiveParams(params: URLSearchParams): boolean {
    let mutated = false;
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
    return mutated;
}

/**
 * Redact sensitive header values in-place on the supplied dict. Returns the
 * same reference for chaining. Header-name comparison is case-insensitive
 * but the dict is expected to already be lowercased by the caller (which
 * matches how the fetch header readers and `parseRawHeaders` build their
 * output).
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
    return redactSensitiveParams(params) ? params.toString() : body;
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
 * XHR: apply form-encoded body redaction if `headers` indicates the body is
 * form-encoded. Returns the (possibly redacted) body. A `null`/`undefined`
 * body, or a body that is our own `[unread body: …]` placeholder
 * (`isPlaceholder`, carried as an explicit flag — never inferred from the
 * text, so a real body that happens to start with that text is still
 * redacted), is passed through untouched.
 */
function maybeRedactBody(body: string | null | undefined, headers: Record<string, string> | undefined, isPlaceholder: boolean): string | null | undefined {
    if(typeof body !== 'string' || body === '' || isPlaceholder) {
        return body;
    }
    if(headers === undefined) {
        return body;
    }
    if(!isFormEncoded(headers['content-type'])) {
        return body;
    }
    return redactFormEncodedBody(body);
}

/**
 * Captured network entry. The shape matches the upstream
 * `read_network_requests` tool fairly closely so the P6 handler can pass-
 * through after light filtering.
 */
export type CapturedNetworkRequest = NetworkEntry<'fetch' | 'xhr'>;

const INSTALL_MARKER_FETCH = Symbol.for('csc.shims.network.fetch.installed');
const INSTALL_MARKER_XHR = Symbol.for('csc.shims.network.xhr.installed');

/**
 * Slice of the global `fetch` we override. The native signature accepts
 * `RequestInfo | URL`; we type loosely to avoid pulling DOM lib, and the
 * return is `unknown` because a page wrapper may return anything.
 */
type FetchFn = (...args: unknown[]) => unknown;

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
    addEventListener:               (type: string, handler: (event?: unknown) => void) => void
    removeEventListener?:           (type: string, handler: (event?: unknown) => void) => void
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
    const teardownUnload = installUnloadWatch(resolved);
    const teardownFetch = installFetchShim(resolved);
    const teardownXhr = installXhrShim(resolved);
    return () => {
        teardownFetch();
        teardownXhr();
        teardownUnload();
    };
}

// ─────────────────────────── fetch ───────────────────────────────────────
//
// TRANSPARENCY BEATS CAPTURE. The page's request, result, error and timing
// must be exactly what they would be without the shim.
//
//   - Observation goes only through natives captured from the target realm
//     at install (`Request.prototype` url/method/headers/bodyUsed/body
//     getters and `clone`; `Response.prototype` status/headers/body/bodyUsed
//     getters and `clone`; the `URL.prototype.href` getter;
//     `Headers.prototype.forEach`; `Promise.prototype.then`; the stream
//     reader methods; the `DOMException.prototype` name/message getters; the
//     `Date.now` clock and the timer pair), invoked with `Reflect.apply`. A
//     native accessor throws a TypeError for anything that is not a genuine
//     instance — a Proxy included, without running its traps — so the call
//     doubles as the brand check. Capture never invokes page getters,
//     `toString`, iterators or an overridden `clone` on requests, responses,
//     `init` or rejection reasons, and never reads `.then` off the page's
//     result. Exception: a Proxy passed as `init`, as `init.headers` or as a
//     rejection reason observes its `getOwnPropertyDescriptor`, `ownKeys` and
//     `getPrototypeOf` traps (descriptor reads cannot avoid them), and a
//     Proxy returned as the result observes `getPrototypeOf` / `ownKeys`.
//   - `init` members are read with `Object.getOwnPropertyDescriptor`; only
//     own DATA properties are used. An accessor, or a member found only on
//     the prototype chain, is skipped (the native fetch still reads it as
//     usual); a skipped `init.method` makes the entry's method `<unknown>`.
//     `init.headers` is read as a genuine array of pairs, a native Headers
//     or a plain record; any other iterable (e.g. a Map) is skipped, never
//     iterated.
//   - Whatever is skipped or fails is recorded in `captureError` with a
//     fixed `<stage>: <reason>` vocabulary ({@link CaptureStage} ×
//     {@link CaptureReason}). Page-supplied text (error messages, header
//     values, URLs, bodies) never goes into it. Fixed placeholders in other
//     fields: `url` `<unreadable>`, `method` `<unknown>`, `error`
//     `<non-error rejection>`. The request's own `error` is built only from
//     an own data `message` string (or a native DOMException's), the `name`
//     found as a data property, or a string reason, as `name: message`
//     capped at 256 characters; anything else is `<non-error rejection>`.
//   - `response: natives unavailable` means the Response natives could not
//     be captured at install, so no response is observed;
//     `response: not a native Response` means the fulfilment value failed the
//     brand check and was handed back untouched; `response: non-native
//     promise` means the page's fetch returned something other than a native
//     promise, so its outcome was not observed at all.
//   - Redaction uses the effective content type, derived as Fetch does: an
//     explicit content-type in the effective (replacement) headers, else for
//     an own-data `init.body` the body kind's type (URLSearchParams → form,
//     string → text/plain). Unreadable replacement headers or an unobservable
//     response content type make the type UNKNOWN, and an unknown or absent
//     type is redacted conservatively (as form data, if it parses as such).
//   - The whole capture setup before the inner call sits in one outer
//     try/catch whose handler only disables capture for that call; `inner`
//     is then called exactly once with the original receiver and arguments.
//     Everything after the inner call is fenced too; nothing in capture can
//     throw into, or delay, the page.
//
// Accepted side effects and limits (also in docs/PROTOCOL.md):
//   - On the normal path the page gets a promise derived with the native
//     `then`: one extra reaction (a microtask); the fulfilment value and the
//     rejection reason are the very same objects. A fulfilment value that
//     itself has a `then` member is re-assimilated per the Promise spec.
//   - A native Request with a body is cloned with the captured native
//     `clone`, which tees its stream: afterwards `request.body` is a NEW
//     stream object (still unlocked, `bodyUsed` still false, every byte
//     still sent), the stream object the page obtained earlier is locked to
//     the tee, and a later cancellation reaches the underlying source with
//     the tee's combined reasons and timing. With N stacked wrappers of ours
//     the Request is teed N times; the outer wrappers cancel their branches
//     immediately.
//   - The clone of a request or response is used only when it is a different
//     object whose captured `body` stream differs from the original's (both
//     before and after the clone); otherwise it is neither read nor
//     cancelled (`clone unavailable`). No clone is taken when the stream
//     reader / cancel natives needed to read and release it are missing.
//   - The size and time bounds rely on the native timers and stream readers
//     captured at install. If the shim is installed after the page replaced
//     those natives, the affected observation is skipped where that is
//     detectable (the alias checks above) but it cannot always be detected.
//   - Layered wrappers are de-duplicated by a synchronous frame stack (see
//     {@link FetchShimState.frame}): the INNERMOST wrapper of ours reached
//     captures and the enclosing ones discard. A page wrapper that forwards
//     to an inner wrapper of ours ASYNCHRONOUSLY yields two entries; one that
//     synchronously issues a DIFFERENT fetch through an inner wrapper and
//     forwards the main call elsewhere or later loses the outer entry for the
//     main call; and with no inner wrapper reached, a non-native promise from
//     the page's fetch leaves the entry without response fields
//     (`response: non-native promise`).

/**
 * Intrinsic `Promise` constructor, taken when this bundle evaluates (before
 * any page script can replace `window.Promise`, as zone.js does). Capture
 * code builds its own promises from it and never calls `.then`/`.catch` on a
 * promise (zone.js also patches `Promise.prototype.then`); it uses `await`,
 * which does not go through the patchable method.
 */
const IntrinsicPromise = Promise;

/*
 * Intrinsics taken when this bundle evaluates (document start, before any page
 * script), so a page that later replaces `Reflect.apply`, `Object.*` or a
 * `String.prototype` method cannot run code inside capture through them.
 * Capture code also avoids `Array.prototype` methods and array iteration
 * (index loops and index assignment only).
 */
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const getOwnDescriptor = Object.getOwnPropertyDescriptor;
const getPrototype = Object.getPrototypeOf;
const defineOwn = Object.defineProperty;
const hasOwn = Object.hasOwn;
const isArray = Array.isArray;
// Detached on purpose: only ever invoked through `reflectApply` with an explicit receiver.
// eslint-disable-next-line @typescript-eslint/unbound-method -- captured intrinsic, always called via Reflect.apply with a string receiver
const stringToLowerCase = String.prototype.toLowerCase;
// eslint-disable-next-line @typescript-eslint/unbound-method -- captured intrinsic, always called via Reflect.apply with a string receiver
const stringToUpperCase = String.prototype.toUpperCase;
// eslint-disable-next-line @typescript-eslint/unbound-method -- captured intrinsic, always called via Reflect.apply with a string receiver
const stringSlice = String.prototype.slice;

/** Placeholder URL when the input is neither a string, a native URL nor a native Request. */
const UNREADABLE_URL = '<unreadable>';

/** The entry's method when `init.method` exists but could not be observed (or a Request's method could not be read). */
const UNKNOWN_METHOD = '<unknown>';

/** The request's `error` text when the rejection reason is neither a string nor an error with an observable message. */
const NON_ERROR_REJECTION = '<non-error rejection>';

/** Cap on the request's `error` text, in UTF-16 code units (never splitting a surrogate pair). */
const MAX_ERROR_CHARS = 256;

/** Prototypes walked (beyond the reason itself) when looking for an error's `name` data property. */
const MAX_ERROR_NAME_DEPTH = 4;

/** Cap on the joined `captureError` string (whole `<stage>: <reason>` items only). */
const MAX_CAPTURE_ERROR_CHARS = 256;

/** Cap on header entries examined from one `init.headers` value. */
const MAX_HEADER_ENTRIES = 256;

/** Cap on prototype-chain depth walked when looking for an inherited `init` member or `Symbol.iterator`. */
const MAX_PROTO_DEPTH = 32;

/** Content type Fetch derives for a URLSearchParams body. */
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded;charset=UTF-8';

/** Content type Fetch derives for a string body. */
const TEXT_CONTENT_TYPE = 'text/plain;charset=UTF-8';

/** `RequestInit` members capture looks at. */
type InitKey = 'method' | 'headers' | 'body';

const INIT_KEYS: readonly InitKey[] = ['method', 'headers', 'body'];

/** Fixed capture stages; the first half of every `captureError` item. */
type CaptureStage
    = | 'request-meta'
      | 'request-headers'
      | 'request-body'
      | 'response'
      | 'response-headers'
      | 'response-body'
      | 'dispatch'
      | 'capture';

/** Fixed capture-failure reasons; the second half of every `captureError` item. Never derived from page data. */
type CaptureReason
    = | 'threw'
      | 'natives unavailable'
      | 'input not a native Request or URL'
      | `init.${InitKey} skipped (not an own data property)`
      | `init.${InitKey} skipped (unsupported value)`
      | 'unsupported value skipped'
      | 'already used'
      | 'no readable stream'
      | 'clone unavailable'
      | 'timed out'
      | 'non-native promise'
      | 'not a native Response';

/** Accumulator for `<stage>: <reason>` items. */
interface CaptureErrorSink {
    errors: string[]
}

/** Record one capture failure (de-duplicated). */
function noteCaptureError(sink: CaptureErrorSink, stage: CaptureStage, reason: CaptureReason): void {
    const text = `${stage}: ${reason}`;
    const errors = sink.errors;
    // eslint-disable-next-line unicorn/no-for-loop, @typescript-eslint/prefer-for-of -- index loop on purpose: for-of goes through the page-replaceable Array.prototype[Symbol.iterator]
    for(let i = 0; i < errors.length; i++) {
        if(errors[i] === text) {
            return;
        }
    }
    errors[errors.length] = text;
}

/** Join capture failures with `; `, keeping whole items within {@link MAX_CAPTURE_ERROR_CHARS}. */
function formatCaptureErrors(errors: readonly string[]): string | undefined {
    let out = '';
    // eslint-disable-next-line unicorn/no-for-loop, @typescript-eslint/prefer-for-of -- index loop on purpose: for-of goes through the page-replaceable Array.prototype[Symbol.iterator]
    for(let i = 0; i < errors.length; i++) {
        const text = errors[i];
        const next = out === '' ? text : `${out}; ${text}`;
        if(next === undefined || next.length > MAX_CAPTURE_ERROR_CHARS) {
            break;
        }
        out = next;
    }
    return out === '' ? undefined : out;
}

function lowerCase(text: string): string {
    return reflectApply(stringToLowerCase, text, []);
}

function upperCase(text: string): string {
    return reflectApply(stringToUpperCase, text, []);
}

function isHttpWhitespace(ch: string | undefined): boolean {
    return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

/** Strip leading and trailing HTTP whitespace (space, tab, CR, LF), as Fetch normalizes header values. */
function trimHttpWhitespace(value: string): string {
    let start = 0;
    let end = value.length;
    while(start < end && isHttpWhitespace(value[start])) {
        start++;
    }
    while(end > start && isHttpWhitespace(value[end - 1])) {
        end--;
    }
    return start === 0 && end === value.length ? value : reflectApply(stringSlice, value, [start, end]);
}

/** At most `max` UTF-16 code units of `text`, never ending on the high half of a surrogate pair. */
function capText(text: string, max: number): string {
    if(text.length <= max) {
        return text;
    }
    const last = text[max - 1];
    const cut = last !== undefined && last >= '\uD800' && last <= '\uDBFF' ? max - 1 : max;
    return reflectApply(stringSlice, text, [0, cut]);
}

/**
 * Whether the page is being unloaded: a trusted `pagehide` fired at the window
 * and no trusted `pageshow` has followed (a page restored from the
 * back/forward cache shows again). The browser cancels a document's pending
 * requests as it unloads it, after `pagehide`; a request that ends without a
 * response then ended because its document went away, not because it failed
 * ({@link unloadingError}).
 */
let pageUnloading = false;

/** `error` prefix of a request that ended without a response while the page was unloading; `isPageAbortError` reads the `AbortError` name. */
const PAGE_UNLOADING_ERROR = 'AbortError: the page was unloading';

/** The `AbortError` name a request's `error` starts with when the page aborted it. */
const ABORT_ERROR_NAME = 'AbortError';

/** The `TimeoutError` name a request's `error` starts with when its own timer ended it. */
const TIMEOUT_ERROR_NAME = 'TimeoutError';

function errorStartsWith(error: string, name: string): boolean {
    return reflectApply(stringSlice, error, [0, name.length]) === name;
}

/**
 * `error` of a request that ended without a response, as recorded: unchanged
 * unless the page is unloading, then `AbortError: the page was unloading:
 * <error>` (capped). An abort and a timeout are the request's own end, not a
 * teardown, so they stay as they are; a request that failed synchronously
 * never comes through here.
 */
function unloadingError(error: string): string {
    if(!pageUnloading || errorStartsWith(error, ABORT_ERROR_NAME) || errorStartsWith(error, TIMEOUT_ERROR_NAME)) {
        return error;
    }
    return capText(`${PAGE_UNLOADING_ERROR}: ${error}`, MAX_ERROR_CHARS);
}

/**
 * True when `event` is a browser-dispatched event: its own `isTrusted` is
 * true. A genuine `Event` carries it as an own, non-configurable accessor, so
 * a page can neither redefine it nor shadow it from a prototype; a page's
 * synthetic event reads false.
 */
function isTrustedEvent(event: unknown): boolean {
    if(!isObjectLike(event)) {
        return false;
    }
    try {
        const desc: { get?: unknown, value?: unknown } | undefined = getOwnDescriptor(event, 'isTrusted');
        if(desc === undefined) {
            return false;
        }
        if(hasOwn(desc, 'value')) {
            return desc.value === true;
        }
        return hasOwn(desc, 'get') && typeof desc.get === 'function' && callNative(desc.get as NativeFn, event) === true;
    } catch{
        return false;
    }
}

/**
 * Track {@link pageUnloading} with capture-phase `pagehide` / `pageshow`
 * listeners on `target`, through the `addEventListener` and
 * `removeEventListener` it has at install (the page cannot reach them, and
 * ours run first). Only a trusted event fired at `target` itself counts: a
 * page's synthetic event, or one from a descendant seen in the capture phase,
 * does not. A target without the methods is not watched, and neither is one
 * whose `addEventListener` throws: the request shims install regardless.
 * Returns the teardown.
 */
function installUnloadWatch(target: FetchTarget): () => void {
    const add = target.addEventListener;
    const remove = target.removeEventListener;
    if(typeof add !== 'function' || typeof remove !== 'function') {
        return noop;
    }
    const eventTarget = nativeGetter(nativePrototype(target, 'Event'), 'target');
    const fromWindow = (event: unknown): boolean => isTrustedEvent(event) && callNative(eventTarget, event) === target;
    const onHide = (event: unknown): void => {
        if(fromWindow(event)) {
            pageUnloading = true;
        }
    };
    const onShow = (event: unknown): void => {
        if(fromWindow(event)) {
            pageUnloading = false;
        }
    };
    const removeQuietly = (type: string, handler: (event: unknown) => void): void => {
        try {
            reflectApply(remove, target, [type, handler, true]);
        } catch{
            // best-effort: a page-wrapped removeEventListener may throw
        }
    };
    const teardown = (): void => {
        removeQuietly('pagehide', onHide);
        removeQuietly('pageshow', onShow);
        pageUnloading = false;
    };
    try {
        reflectApply(add, target, ['pagehide', onHide, true]);
        reflectApply(add, target, ['pageshow', onShow, true]);
    } catch{
        teardown();
        return noop;
    }
    return teardown;
}

/** A native getter or method captured at install; only ever invoked via `Reflect.apply`. */
type NativeFn = (...args: unknown[]) => unknown;

/** Returned by {@link callNative} when the native is missing or rejected the receiver. */
const NOT_NATIVE: unique symbol = Symbol('csc.shims.network.not-native');

/**
 * Invoke a captured native on `receiver`. A throw (the native's brand check
 * rejecting a non-instance, or a missing native) yields {@link NOT_NATIVE}.
 */
function callNative(fn: NativeFn | undefined, receiver: unknown, args: readonly unknown[] = []): unknown {
    if(fn === undefined) {
        return NOT_NATIVE;
    }
    try {
        return reflectApply(fn, receiver, args);
    } catch{
        return NOT_NATIVE;
    }
}

function isObjectLike(value: unknown): value is object {
    return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** True for a data descriptor. `hasOwn` so a page-added `Object.prototype.value` cannot fake one. */
function isDataDescriptor(desc: PropertyDescriptor): boolean {
    return hasOwn(desc, 'value');
}

/** Value of an own DATA property, without ever invoking a getter; `undefined` otherwise. */
function ownDataValue(owner: unknown, key: PropertyKey): unknown {
    if(!isObjectLike(owner)) {
        return undefined;
    }
    try {
        const desc = getOwnDescriptor(owner, key);
        return desc !== undefined && isDataDescriptor(desc) ? desc.value : undefined;
    } catch{
        return undefined;
    }
}

/** String form of a primitive that converts without running page code; `undefined` for objects and symbols. */
function primitiveText(value: unknown): string | undefined {
    if(typeof value === 'string') {
        return value;
    }
    if(typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        // A template literal converts a primitive without looking anything up on the (page-replaceable) global.
        return `${value}`;
    }
    return undefined;
}

// ─── natives captured at install ─────────────────────────────────────────

/** Timer pair captured at install for the body-read deadline. */
interface TimerFns {
    set:   (handler: () => void, ms: number) => unknown
    clear: (handle: unknown) => void
}

/** Recognises one body type through a captured native brand check (for `[unread body: <name>]`). */
interface BodyKindProbe {
    name: string
    test: (value: object) => boolean
}

/** The body members shared by `Request.prototype` and `Response.prototype`. */
interface BodyNatives {
    bodyUsed: NativeFn | undefined
    body:     NativeFn | undefined
    clone:    NativeFn | undefined
}

interface FetchNatives {
    requestUrl:           NativeFn | undefined
    requestMethod:        NativeFn | undefined
    requestHeaders:       NativeFn | undefined
    request:              BodyNatives
    responseStatus:       NativeFn | undefined
    responseHeaders:      NativeFn | undefined
    response:             BodyNatives
    urlHref:              NativeFn | undefined
    headersForEach:       NativeFn | undefined
    promiseThen:          NativeFn | undefined
    promiseProto:         object | undefined
    streamGetReader:      NativeFn | undefined
    streamCancel:         NativeFn | undefined
    readerRead:           NativeFn | undefined
    readerCancel:         NativeFn | undefined
    readerReleaseLock:    NativeFn | undefined
    searchParamsToString: NativeFn | undefined
    exceptionName:        NativeFn | undefined
    exceptionMessage:     NativeFn | undefined
    bodyKinds:            readonly BodyKindProbe[]
    /** Captured `Date.now`; never throws (0 if the clock is unusable). */
    now:                  () => number
    timers:               TimerFns | undefined
}

/** `host[ctorName].prototype`, through own data properties only. */
function nativePrototype(host: unknown, ctorName: string): object | undefined {
    const proto = ownDataValue(ownDataValue(host, ctorName), 'prototype');
    return isObjectLike(proto) ? proto : undefined;
}

function nativeGetter(proto: object | undefined, key: string): NativeFn | undefined {
    if(proto === undefined) {
        return undefined;
    }
    try {
        // Typed as plain data: the getter is only ever invoked via Reflect.apply with an explicit receiver.
        const desc: { get?: unknown } | undefined = getOwnDescriptor(proto, key);
        const getter = desc?.get;
        return typeof getter === 'function' ? getter as NativeFn : undefined;
    } catch{
        return undefined;
    }
}

function nativeMethod(owner: unknown, key: string): NativeFn | undefined {
    const value = ownDataValue(owner, key);
    return typeof value === 'function' ? value as NativeFn : undefined;
}

function getterKind(name: string, getter: NativeFn | undefined): BodyKindProbe | undefined {
    if(getter === undefined) {
        return undefined;
    }
    return { name, test: value => callNative(getter, value) !== NOT_NATIVE };
}

function captureBodyKinds(target: object): BodyKindProbe[] {
    const isView = nativeMethod(ownDataValue(target, 'ArrayBuffer'), 'isView');
    const formHas = nativeMethod(nativePrototype(target, 'FormData'), 'has');
    const probes: (BodyKindProbe | undefined)[] = [
        getterKind('Blob', nativeGetter(nativePrototype(target, 'Blob'), 'size')),
        getterKind('ArrayBuffer', nativeGetter(nativePrototype(target, 'ArrayBuffer'), 'byteLength')),
        isView === undefined ? undefined : { name: 'ArrayBufferView', test: value => callNative(isView, undefined, [value]) === true },
        getterKind('ReadableStream', nativeGetter(nativePrototype(target, 'ReadableStream'), 'locked')),
        formHas === undefined ? undefined : { name: 'FormData', test: value => callNative(formHas, value, ['']) !== NOT_NATIVE },
    ];
    return probes.filter((probe): probe is BodyKindProbe => probe !== undefined);
}

function captureClock(): () => number {
    const dateNow = nativeMethod(Date, 'now');
    return () => {
        const t = callNative(dateNow, Date);
        return typeof t === 'number' ? t : 0;
    };
}

function captureTimers(): TimerFns | undefined {
    const host = globalThis as { setTimeout?: unknown, clearTimeout?: unknown };
    const set = host.setTimeout;
    const clear = host.clearTimeout;
    if(typeof set !== 'function' || typeof clear !== 'function') {
        return undefined;
    }
    return {
        set: (handler, ms): unknown => {
            const handle: unknown = reflectApply(set, globalThis, [handler, ms]);
            return handle;
        },
        clear: (handle) => {
            reflectApply(clear, globalThis, [handle]);
        },
    };
}

function captureBodyNatives(proto: object | undefined): BodyNatives {
    return {
        bodyUsed: nativeGetter(proto, 'bodyUsed'),
        body:     nativeGetter(proto, 'body'),
        clone:    nativeMethod(proto, 'clone'),
    };
}

/**
 * Capture every native the fetch shim observes through. Runs once per install
 * (at document start in production, before any page script). A native that is
 * missing on the target leaves its field `undefined`; the feature that needs it
 * is then skipped with a `natives unavailable` captureError, never emulated.
 */
function captureFetchNatives(target: object): FetchNatives {
    const request = nativePrototype(target, 'Request');
    const response = nativePrototype(target, 'Response');
    const promise = nativePrototype(target, 'Promise');
    const stream = nativePrototype(target, 'ReadableStream');
    const reader = nativePrototype(target, 'ReadableStreamDefaultReader');
    const exception = nativePrototype(target, 'DOMException');
    return {
        requestUrl:           nativeGetter(request, 'url'),
        requestMethod:        nativeGetter(request, 'method'),
        requestHeaders:       nativeGetter(request, 'headers'),
        request:              captureBodyNatives(request),
        responseStatus:       nativeGetter(response, 'status'),
        responseHeaders:      nativeGetter(response, 'headers'),
        response:             captureBodyNatives(response),
        urlHref:              nativeGetter(nativePrototype(target, 'URL'), 'href'),
        headersForEach:       nativeMethod(nativePrototype(target, 'Headers'), 'forEach'),
        promiseThen:          nativeMethod(promise, 'then'),
        promiseProto:         promise,
        streamGetReader:      nativeMethod(stream, 'getReader'),
        streamCancel:         nativeMethod(stream, 'cancel'),
        readerRead:           nativeMethod(reader, 'read'),
        readerCancel:         nativeMethod(reader, 'cancel'),
        readerReleaseLock:    nativeMethod(reader, 'releaseLock'),
        searchParamsToString: nativeMethod(nativePrototype(target, 'URLSearchParams'), 'toString'),
        exceptionName:        nativeGetter(exception, 'name'),
        exceptionMessage:     nativeGetter(exception, 'message'),
        bodyKinds:            captureBodyKinds(target),
        now:                  captureClock(),
        timers:               captureTimers(),
    };
}

// ─── per-call request description (runs before the inner call) ──────────

interface FetchCall extends CaptureErrorSink {
    start:               number
    method:              string
    url:                 string
    requestHeaders?:     Record<string, string>
    /**
     * Effective request content type, used for body redaction. `undefined`
     * when it is unknown or absent: the body is then redacted conservatively.
     */
    contentType?:        string
    requestBody?:        string | null
    requestTruncated?:   boolean
    /** Body stream of a native clone of the Request being sent, taken before the inner call; read later. */
    requestStream?:      object
    /** In-flight read of {@link requestStream}. Never rejects. */
    pendingRequestBody?: Promise<void>
}

/** What `init` supplies: present own-data values, and members that exist but were skipped. */
interface InitView {
    values:  Partial<Record<InitKey, unknown>>
    skipped: Partial<Record<InitKey, true>>
}

/** Headers read into our own dict. `complete` is false when any entry could not be observed. */
interface HeaderRead {
    headers:  Record<string, string>
    count:    number
    complete: boolean
}

/** What a native Request carries, read through the captured getters. */
interface RequestOwn {
    method:  string | undefined
    headers: HeaderRead | undefined
}

function newHeaderRead(): HeaderRead {
    return { headers: {}, count: 0, complete: true };
}

/**
 * Define (not assign) a header on our own dict, so a `__proto__` header name
 * stays plain data. The name is lower-cased and the value trimmed of HTTP
 * whitespace, as Fetch normalizes them.
 */
function setHeader(read: HeaderRead, name: string, value: string): void {
    defineOwn(read.headers, lowerCase(name), { value: trimHttpWhitespace(value), writable: true, enumerable: true, configurable: true });
    read.count += 1;
}

/** A header was present but not observed: note it and mark the read incomplete. */
function skipHeader(call: CaptureErrorSink, read: HeaderRead, reason: CaptureReason): void {
    read.complete = false;
    noteCaptureError(call, 'request-headers', reason);
}

/** Read a native Headers object through the captured `forEach`; `undefined` if it is not one. */
function readNativeHeaders(natives: FetchNatives, headers: unknown): HeaderRead | undefined {
    const read = newHeaderRead();
    const visited = callNative(natives.headersForEach, headers, [(value: unknown, name: unknown): void => {
        if(typeof name === 'string' && typeof value === 'string') {
            setHeader(read, name, value);
        }
    }]);
    return visited === NOT_NATIVE ? undefined : read;
}

/** Resolve the URL from a non-string `input`; returns the input when it is a native Request. */
function readObjectInput(natives: FetchNatives, call: FetchCall, input: object): object | undefined {
    const href = callNative(natives.urlHref, input);
    if(typeof href === 'string') {
        call.url = redactUrl(href);
        return undefined;
    }
    const url = callNative(natives.requestUrl, input);
    if(typeof url === 'string') {
        call.url = redactUrl(url);
        return input;
    }
    const nativesMissing = natives.urlHref === undefined || natives.requestUrl === undefined;
    noteCaptureError(call, 'request-meta', nativesMissing ? 'natives unavailable' : 'input not a native Request or URL');
    return undefined;
}

/**
 * Resolve the URL from `input`. Strings (and primitives, which convert
 * without page code) are used as-is; objects only through the native URL /
 * Request brand checks. Returns the input when it is a native Request.
 */
function readFetchInput(natives: FetchNatives, call: FetchCall, input: unknown): object | undefined {
    if(isObjectLike(input)) {
        return readObjectInput(natives, call, input);
    }
    if(typeof input === 'symbol') {
        noteCaptureError(call, 'request-meta', 'input not a native Request or URL');
        return undefined;
    }
    // `input` is a non-symbol primitive here; only null and undefined lack a primitiveText form.
    call.url = redactUrl(primitiveText(input) ?? (input === null ? 'null' : 'undefined'));
    return undefined;
}

/** The prototype chain of `obj` (at most {@link MAX_PROTO_DEPTH} entries), via `getPrototypeOf` only. */
function prototypeChain(obj: object): object[] {
    const chain: object[] = [];
    let proto: unknown = getPrototype(obj);
    while(isObjectLike(proto) && chain.length < MAX_PROTO_DEPTH) {
        chain[chain.length] = proto;
        proto = getPrototype(proto);
    }
    return chain;
}

/** True when some object in `chain` has an own property `key` (any kind; never read). */
function chainHasKey(chain: readonly object[], key: PropertyKey): boolean {
    // eslint-disable-next-line unicorn/no-for-loop, @typescript-eslint/prefer-for-of -- index loop on purpose: for-of goes through the page-replaceable Array.prototype[Symbol.iterator]
    for(let i = 0; i < chain.length; i++) {
        const proto = chain[i];
        if(proto !== undefined && getOwnDescriptor(proto, key) !== undefined) {
            return true;
        }
    }
    return false;
}

/** Examine one `init` member exactly once, by descriptor; never invokes a getter. */
function readInitKey(call: FetchCall, view: InitView, init: object, key: InitKey, prototypes: () => readonly object[]): void {
    let desc: PropertyDescriptor | undefined;
    try {
        desc = getOwnDescriptor(init, key);
        if(desc === undefined && !chainHasKey(prototypes(), key)) {
            return;
        }
    } catch{
        view.skipped[key] = true;
        noteCaptureError(call, 'request-meta', 'threw');
        return;
    }
    if(desc === undefined || !isDataDescriptor(desc)) {
        view.skipped[key] = true;
        noteCaptureError(call, 'request-meta', `init.${key} skipped (not an own data property)`);
        return;
    }
    if(desc.value !== undefined) {
        view.values[key] = desc.value;
    }
}

function readInit(call: FetchCall, init: unknown): InitView {
    const view: InitView = { values: {}, skipped: {} };
    if(!isObjectLike(init)) {
        return view;
    }
    let chain: object[] | undefined;
    const prototypes = (): readonly object[] => {
        chain ??= prototypeChain(init);
        return chain;
    };
    // eslint-disable-next-line unicorn/no-for-loop, @typescript-eslint/prefer-for-of -- index loop on purpose: for-of goes through the page-replaceable Array.prototype[Symbol.iterator]
    for(let i = 0; i < INIT_KEYS.length; i++) {
        const key = INIT_KEYS[i];
        if(key !== undefined) {
            readInitKey(call, view, init, key, prototypes);
        }
    }
    return view;
}

function readRequestOwn(natives: FetchNatives, call: FetchCall, request: object): RequestOwn {
    const method = callNative(natives.requestMethod, request);
    const headers = callNative(natives.requestHeaders, request);
    const own: RequestOwn = {
        method:  typeof method === 'string' ? method : undefined,
        headers: headers === NOT_NATIVE ? undefined : readNativeHeaders(natives, headers),
    };
    if(own.method === undefined || own.headers === undefined) {
        noteCaptureError(call, 'request-meta', 'natives unavailable');
    }
    return own;
}

/**
 * Effective method: own-data `init.method`, else the Request's, else GET.
 * When `init.method` exists but was not observed (accessor, inherited,
 * unsupported value), or a native Request's method could not be read, the
 * method is the literal `<unknown>`. Returns whether the method is known.
 */
function resolveMethod(call: FetchCall, view: InitView, own: RequestOwn | undefined): boolean {
    let text: string | undefined;
    if(view.skipped.method === true) {
        text = undefined;
    } else if(hasOwn(view.values, 'method')) {
        text = primitiveText(view.values.method);
        if(text === undefined) {
            noteCaptureError(call, 'request-meta', 'init.method skipped (unsupported value)');
        }
    } else {
        text = own === undefined ? 'GET' : own.method;
    }
    call.method = text === undefined ? UNKNOWN_METHOD : upperCase(text);
    return text !== undefined;
}

function readHeaderPair(pair: unknown): [string, string] | undefined {
    if(!isArray(pair) || ownDataValue(pair, 'length') !== 2) {
        return undefined;
    }
    const name = primitiveText(ownDataValue(pair, '0'));
    const value = primitiveText(ownDataValue(pair, '1'));
    return name === undefined || value === undefined ? undefined : [name, value];
}

/** `init.headers` as a genuine array of `[name, value]` pairs, read through own data elements. */
function collectArrayHeaders(call: FetchCall, list: object): HeaderRead {
    const read = newHeaderRead();
    const length = ownDataValue(list, 'length');
    let count = typeof length === 'number' ? length : 0;
    if(count > MAX_HEADER_ENTRIES) {
        count = MAX_HEADER_ENTRIES;
    }
    for(let i = 0; i < count; i++) {
        const pair = readHeaderPair(ownDataValue(list, `${i}`));
        if(pair === undefined) {
            skipHeader(call, read, 'unsupported value skipped');
        } else {
            setHeader(read, pair[0], pair[1]);
        }
    }
    if(typeof length !== 'number' || length > count) {
        skipHeader(call, read, 'unsupported value skipped');
    }
    return read;
}

/**
 * Copy one record member into `read` if it is an own ENUMERABLE string key.
 * Returns whether it was enumerable (i.e. counts as a header entry).
 */
function copyRecordHeader(call: FetchCall, record: object, key: string, read: HeaderRead): boolean {
    let desc: PropertyDescriptor | undefined;
    try {
        desc = getOwnDescriptor(record, key);
    } catch{
        skipHeader(call, read, 'threw');
        return false;
    }
    if(desc?.enumerable !== true) {
        return false;
    }
    const text = isDataDescriptor(desc) ? primitiveText(desc.value) : undefined;
    if(text === undefined) {
        skipHeader(call, read, 'unsupported value skipped');
    } else {
        setHeader(read, key, text);
    }
    return true;
}

/**
 * `init.headers` as a plain record: own enumerable DATA properties only
 * (accessors skipped). At most {@link MAX_HEADER_ENTRIES} entries; more is
 * noted as a truncation, like the array path.
 */
function collectRecordHeaders(call: FetchCall, record: object): HeaderRead {
    const read = newHeaderRead();
    let keys: (string | symbol)[];
    try {
        keys = reflectOwnKeys(record);
    } catch{
        skipHeader(call, read, 'threw');
        return read;
    }
    let entries = 0;
    // eslint-disable-next-line unicorn/no-for-loop, @typescript-eslint/prefer-for-of -- index loop on purpose: for-of goes through the page-replaceable Array.prototype[Symbol.iterator]
    for(let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if(typeof key !== 'string') {
            continue;
        }
        if(entries < MAX_HEADER_ENTRIES) {
            if(copyRecordHeader(call, record, key, read)) {
                entries++;
            }
        } else if(noteExtraRecordEntry(call, record, key, read)) {
            break;
        }
    }
    return read;
}

/** Past the entry cap: note the truncation if `key` is a real (enumerable) entry. Returns whether to stop. */
function noteExtraRecordEntry(call: FetchCall, record: object, key: string, read: HeaderRead): boolean {
    let desc: PropertyDescriptor | undefined;
    try {
        desc = getOwnDescriptor(record, key);
    } catch{
        skipHeader(call, read, 'threw');
        return true;
    }
    if(desc?.enumerable !== true) {
        return false;
    }
    skipHeader(call, read, 'unsupported value skipped');
    return true;
}

/**
 * True when `value` (or its prototype chain) has a `Symbol.iterator` member.
 * Looked up by descriptor only, so no getter or iterator runs. Fetch treats
 * such a value as a sequence of pairs.
 */
function hasIteratorMember(value: object): boolean {
    return getOwnDescriptor(value, Symbol.iterator) !== undefined || chainHasKey(prototypeChain(value), Symbol.iterator);
}

/**
 * Headers from an `init.headers` value: a genuine array of pairs, a native
 * Headers, or a plain record. Any other iterable (a Map, a generator, an
 * array-like with `Symbol.iterator`) is skipped, never iterated. `undefined`
 * when the value could not be read at all.
 */
function collectInitHeaders(natives: FetchNatives, call: FetchCall, value: unknown): HeaderRead | undefined {
    if(!isObjectLike(value)) {
        noteCaptureError(call, 'request-headers', 'unsupported value skipped');
        return undefined;
    }
    if(isArray(value)) {
        return collectArrayHeaders(call, value);
    }
    if(natives.headersForEach === undefined) {
        noteCaptureError(call, 'request-headers', 'natives unavailable');
        return undefined;
    }
    const native = readNativeHeaders(natives, value);
    if(native !== undefined) {
        return native;
    }
    let iterable: boolean;
    try {
        iterable = hasIteratorMember(value);
    } catch{
        noteCaptureError(call, 'request-headers', 'threw');
        return undefined;
    }
    if(iterable) {
        noteCaptureError(call, 'request-headers', 'unsupported value skipped');
        return undefined;
    }
    return collectRecordHeaders(call, value);
}

/** The headers actually sent, as far as they are observable: `undefined` when they are unknown. */
function effectiveHeaders(natives: FetchNatives, call: FetchCall, view: InitView, own: RequestOwn | undefined): HeaderRead | undefined {
    if(hasOwn(view.values, 'headers')) {
        // Fetch spec: a present `init.headers` REPLACES the Request's header list.
        return collectInitHeaders(natives, call, view.values.headers);
    }
    if(view.skipped.headers === true) {
        return undefined;
    }
    // No `init.headers`: a native Request's own headers, or none at all for a URL input.
    return own === undefined ? newHeaderRead() : own.headers;
}

/**
 * The explicit content type among the effective headers, if they are fully
 * known. `known` is false when the effective headers (or some of them) could
 * not be observed: the content type is then UNKNOWN, never a fallback.
 */
interface ExplicitType {
    known: boolean
    value: string | undefined
}

/** Record the effective request headers (redacted) and return the explicit content type they carry. */
function resolveRequestHeaders(natives: FetchNatives, call: FetchCall, view: InitView, own: RequestOwn | undefined): ExplicitType {
    const read = effectiveHeaders(natives, call, view, own);
    if(read === undefined) {
        return { known: false, value: undefined };
    }
    const type = ownDataValue(read.headers, 'content-type');
    if(read.count > 0) {
        call.requestHeaders = redactHeaders(read.headers);
    }
    return { known: read.complete, value: read.complete && typeof type === 'string' ? type : undefined };
}

/** A captured body string plus whether it is our `[unread body: …]` placeholder. */
interface StringBody {
    value:       string
    truncated:   boolean
    placeholder: boolean
}

interface CappedText {
    value:     string
    truncated: boolean
}

function unreadBody(kind: string): StringBody {
    return { value: `[unread body: ${kind}]`, truncated: false, placeholder: true };
}

function textBody(text: string): StringBody {
    return { ...capBodyString(text), placeholder: false };
}

function bodyKindName(natives: FetchNatives, body: object): string {
    const kinds = natives.bodyKinds;
    // eslint-disable-next-line unicorn/no-for-loop, @typescript-eslint/prefer-for-of -- index loop on purpose: for-of goes through the page-replaceable Array.prototype[Symbol.iterator]
    for(let i = 0; i < kinds.length; i++) {
        const kind = kinds[i];
        if(kind?.test(body) === true) {
            return kind.name;
        }
    }
    return 'object';
}

/** An own-data `init.body` described, plus the content type Fetch derives from its kind (if any). */
interface InitBody extends StringBody {
    derivedType: string | undefined
}

/**
 * Describe an own-data `init.body` without consuming or converting it through
 * page code. The derived type is what Fetch's body extraction sets when the
 * headers name none: URLSearchParams → form, string (a primitive converts to
 * one) → text/plain. Other kinds are never read as text (they become an
 * `[unread body: …]` placeholder, which is never redacted), so their type does
 * not matter here.
 */
function describeInitBody(natives: FetchNatives, body: unknown): InitBody {
    if(!isObjectLike(body)) {
        const text = primitiveText(body);
        return text === undefined
            ? { ...unreadBody(typeof body), derivedType: undefined }
            : { ...textBody(text), derivedType: TEXT_CONTENT_TYPE };
    }
    const params = callNative(natives.searchParamsToString, body);
    if(typeof params === 'string') {
        return { ...textBody(params), derivedType: FORM_CONTENT_TYPE };
    }
    return { ...unreadBody(bodyKindName(natives, body)), derivedType: undefined };
}

/** Final bound on a STORED body string: at most MAX_BODY_BYTES of UTF-8, flagged when cut. */
function boundStoredBody(value: string, truncated: boolean): CappedText {
    const capped = capBodyString(value);
    return { value: capped.value, truncated: truncated || capped.truncated };
}

/**
 * Form-encoded content types are redacted; so is a body whose content type is
 * unknown or absent (conservative: it is changed only when it parses as form
 * data with a sensitive key).
 */
function redactForType(text: string, contentType: string | undefined): string {
    return contentType === undefined || isFormEncoded(contentType) ? redactFormEncodedBody(text) : text;
}

/** Redact then bound a request body. Placeholders pass through. */
function storeRequestBody(body: StringBody, contentType: string | undefined): CappedText {
    if(body.placeholder) {
        return { value: body.value, truncated: body.truncated };
    }
    return boundStoredBody(redactForType(body.value, contentType), body.truncated);
}

function storeResponseBody(body: CappedText, contentType: string | undefined): CappedText {
    return boundStoredBody(redactForType(body.value, contentType), body.truncated);
}

/**
 * Settle the effective content type and, for an own-data `init.body`, the
 * stored body. An explicit content type wins; with none, an `init.body`'s
 * kind supplies it (as Fetch does); unknown headers leave it unknown.
 */
function resolveInitBody(natives: FetchNatives, call: FetchCall, view: InitView, explicit: ExplicitType): void {
    if(explicit.value !== undefined) {
        call.contentType = explicit.value;
    }
    if(!hasOwn(view.values, 'body')) {
        return;
    }
    const body = view.values.body;
    if(body === null) {
        call.requestBody = null;
        return;
    }
    const described = describeInitBody(natives, body);
    if(explicit.known && explicit.value === undefined && described.derivedType !== undefined) {
        call.contentType = described.derivedType;
    }
    const stored = storeRequestBody(described, call.contentType);
    call.requestBody = stored.value;
    if(stored.truncated) {
        call.requestTruncated = true;
    }
}

/** True when `init` supplies (or may supply) the body that is sent instead of the Request's. */
function initOverridesBody(view: InitView): boolean {
    return view.skipped.body === true || (hasOwn(view.values, 'body') && view.values.body !== null);
}

/** Every stream native a clone's body needs to be read AND released or cancelled. */
function streamNativesAvailable(natives: FetchNatives): boolean {
    const { streamGetReader, streamCancel, readerRead, readerCancel, readerReleaseLock } = natives;
    return streamGetReader !== undefined && streamCancel !== undefined && readerRead !== undefined && readerCancel !== undefined && readerReleaseLock !== undefined;
}

function bodyNativesAvailable(natives: FetchNatives, kind: BodyNatives): boolean {
    return kind.bodyUsed !== undefined && kind.body !== undefined && kind.clone !== undefined && streamNativesAvailable(natives);
}

/**
 * The body stream of a native clone of `owner`, or `undefined` when the clone
 * cannot be trusted to be independent: the clone must be a different object,
 * and its body stream must differ from `owner`'s stream both before
 * (`original`) and after the clone. An aliased result is neither read nor
 * cancelled — it may be the page's own object.
 */
function cloneBodyStream(kind: BodyNatives, owner: object, original: object): object | undefined {
    const clone = callNative(kind.clone, owner);
    if(!isObjectLike(clone) || clone === owner) {
        return undefined;
    }
    const stream = callNative(kind.body, clone);
    if(!isObjectLike(stream) || stream === original || stream === callNative(kind.body, owner)) {
        return undefined;
    }
    return stream;
}

/**
 * Take a native clone of a native Request or Response (`owner`) and return
 * its body stream, to be read later WITHOUT touching the object the page
 * holds. Uses the captured native `clone` and `body` — never `owner.clone`,
 * which a page override could point back at the page's own object. Returns
 * `undefined` (noting why, except for a null body) when there is nothing to
 * read or the clone is not trustworthy. Side effect (accepted): the clone
 * tees the stream, so `owner.body` is a new stream object afterwards.
 */
function takeClonedBody(natives: FetchNatives, sink: CaptureErrorSink, stage: 'request-body' | 'response-body', kind: BodyNatives, owner: object): object | undefined {
    if(!bodyNativesAvailable(natives, kind)) {
        noteCaptureError(sink, stage, 'natives unavailable');
        return undefined;
    }
    if(callNative(kind.bodyUsed, owner) === true) {
        noteCaptureError(sink, stage, 'already used');
        return undefined;
    }
    const original = callNative(kind.body, owner);
    if(original === null) {
        return undefined;
    }
    if(!isObjectLike(original)) {
        noteCaptureError(sink, stage, 'no readable stream');
        return undefined;
    }
    const stream = cloneBodyStream(kind, owner, original);
    if(stream === undefined) {
        noteCaptureError(sink, stage, 'clone unavailable');
    }
    return stream;
}

/**
 * Clone a native Request before the inner call so its body can be read later.
 * Only for a known, body-carrying method and when `init` does not supply the
 * body.
 */
function prepareRequestClone(natives: FetchNatives, call: FetchCall, request: object, view: InitView): void {
    if(call.method === 'GET' || call.method === 'HEAD' || initOverridesBody(view)) {
        return;
    }
    const stream = takeClonedBody(natives, call, 'request-body', natives.request, request);
    if(stream !== undefined) {
        call.requestStream = stream;
    }
}

function describeRequest(natives: FetchNatives, call: FetchCall, input: unknown, init: unknown): void {
    const request = readFetchInput(natives, call, input);
    const view = readInit(call, init);
    const own = request === undefined ? undefined : readRequestOwn(natives, call, request);
    const methodKnown = resolveMethod(call, view, own);
    const explicit = resolveRequestHeaders(natives, call, view, own);
    resolveInitBody(natives, call, view, explicit);
    if(request !== undefined && methodKnown) {
        prepareRequestClone(natives, call, request, view);
    }
}

/**
 * Build the per-call capture state. Everything it does — including its own
 * error noting — runs inside this one try/catch; ANY throw (e.g. a page that
 * replaced a method capture relies on) yields `undefined`, which disables
 * capture for this call and nothing else. NEVER throws.
 */
function beginFetchCall(natives: FetchNatives, args: readonly unknown[]): FetchCall | undefined {
    try {
        const call: FetchCall = { start: natives.now(), method: 'GET', url: UNREADABLE_URL, errors: [] };
        describeRequest(natives, call, args[0], args[1]);
        return call;
    } catch{
        return undefined;
    }
}

// ─── bounded body reading ────────────────────────────────────────────────

interface ReadResultLike {
    done?:  unknown
    value?: unknown
}

/** Reader over a clone's body stream, built from the captured native reader methods. */
interface StreamReaderLike {
    read:        () => unknown
    cancel:      () => unknown
    releaseLock: () => unknown
}

type ReadStep = { kind: 'chunk', value: unknown } | { kind: 'done' } | { kind: 'timeout' } | { kind: 'error' };

const DONE_STEP: ReadStep = { kind: 'done' };
const TIMEOUT_STEP: ReadStep = { kind: 'timeout' };
const ERROR_STEP: ReadStep = { kind: 'error' };

/** How a bounded read ended. Anything but `done` cancels the reader. */
type ReadOutcome = 'done' | 'cap' | 'timeout' | 'error';

interface StreamRead extends CappedText {
    outcome: ReadOutcome
}

/** One deadline for the whole read: covers every await in the read loop. */
interface Deadline {
    expired: boolean
    /** Resolver of the in-flight read step; the timer resolves it with `timeout`. */
    waiter:  ((step: ReadStep) => void) | undefined
    clear:   () => void
}

interface ChunkBuffer {
    chunks: Uint8Array[]
    total:  number
}

/**
 * Wait on `value` (a cancellation promise) only to absorb a rejection, so it
 * can never surface as an unhandled rejection. Never awaited by callers: a
 * tee peer can keep a cancellation pending forever.
 */
async function absorbSettlement(value: unknown): Promise<void> {
    try {
        await value;
    } catch{
        // A failed cancellation does not matter to capture.
    }
}

function swallowSettlement(value: unknown): void {
    if(isObjectLike(value)) {
        void absorbSettlement(value);
    }
}

function cancelReaderQuietly(reader: StreamReaderLike): void {
    try {
        swallowSettlement(reader.cancel());
    } catch{
        // Best-effort: the reader is abandoned either way.
    }
}

function releaseReaderQuietly(reader: StreamReaderLike): void {
    try {
        reader.releaseLock();
    } catch{
        // Best-effort.
    }
}

function startDeadline(timers: TimerFns | undefined): Deadline {
    const deadline: Deadline = { expired: false, waiter: undefined, clear: noop };
    if(timers === undefined) {
        return deadline;
    }
    try {
        const handle = timers.set(() => {
            deadline.expired = true;
            deadline.waiter?.(TIMEOUT_STEP);
        }, CAPTURE_TIMEOUT_MS);
        deadline.clear = () => {
            fenceCapture(() => {
                timers.clear(handle);
            });
        };
    } catch{
        // No timer: the read is still bounded in bytes by the cap.
    }
    return deadline;
}

async function readOneChunk(reader: StreamReaderLike, resolve: (step: ReadStep) => void): Promise<void> {
    try {
        const result = await reader.read() as ReadResultLike;
        resolve(result.done === true ? DONE_STEP : { kind: 'chunk', value: result.value });
    } catch{
        resolve(ERROR_STEP);
    }
}

/** Next read step, or `timeout` once the deadline expires (whichever comes first). */
function nextReadStep(reader: StreamReaderLike, deadline: Deadline): Promise<ReadStep> {
    return new IntrinsicPromise<ReadStep>((resolve) => {
        if(deadline.expired) {
            resolve(TIMEOUT_STEP);
            return;
        }
        deadline.waiter = resolve;
        void readOneChunk(reader, resolve);
    });
}

/** Append a chunk; returns `true` once the cap is reached. Never retains a view of an oversized chunk. */
function appendChunk(buffer: ChunkBuffer, value: unknown, maxBytes: number): boolean {
    if(!(value instanceof Uint8Array) || value.byteLength === 0) {
        return false;
    }
    const room = maxBytes - buffer.total;
    if(value.byteLength <= room) {
        buffer.chunks[buffer.chunks.length] = value;
        buffer.total += value.byteLength;
        return false;
    }
    if(room > 0) {
        buffer.chunks[buffer.chunks.length] = value.slice(0, room);
        buffer.total += room;
    }
    return true;
}

async function pumpReader(reader: StreamReaderLike, deadline: Deadline, buffer: ChunkBuffer, maxBytes: number): Promise<ReadOutcome> {
    for(;;) {
        // eslint-disable-next-line no-await-in-loop -- stream reads are inherently sequential; each chunk must arrive before the next is requested
        const step = await nextReadStep(reader, deadline);
        if(step.kind !== 'chunk') {
            return step.kind;
        }
        if(appendChunk(buffer, step.value, maxBytes)) {
            return 'cap';
        }
    }
}

/**
 * Decode the buffered bytes as UTF-8, cutting back to a whole codepoint so a
 * half-decoded character never becomes U+FFFD.
 */
function decodeChunks(buffer: ChunkBuffer): string {
    const merged = new Uint8Array(buffer.total);
    let offset = 0;
    // eslint-disable-next-line @typescript-eslint/prefer-for-of -- index loop on purpose: for-of goes through the page-replaceable Array.prototype[Symbol.iterator]
    for(let i = 0; i < buffer.chunks.length; i++) {
        const chunk = buffer.chunks[i];
        if(chunk !== undefined) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
    }
    const end = findCleanCutPoint(merged, merged.length);
    return utf8Decoder.decode(merged.subarray(0, end));
}

/**
 * Read at most `maxBytes` from `reader` within CAPTURE_TIMEOUT_MS and decode
 * as UTF-8. Bounded on every exit: on reaching the cap, on timeout and on a
 * read error the reader is cancelled — fire-and-forget, never awaited (a tee
 * peer can keep `cancel()` pending forever) — then released. The decoded
 * string can still exceed `maxBytes` of UTF-8 (invalid bytes decode to
 * 3-byte U+FFFD); callers bound the stored string with
 * {@link boundStoredBody}.
 */
async function streamCapBody(reader: StreamReaderLike, maxBytes: number, timers: TimerFns | undefined): Promise<StreamRead> {
    const deadline = startDeadline(timers);
    const buffer: ChunkBuffer = { chunks: [], total: 0 };
    let outcome: ReadOutcome = 'error';
    try {
        outcome = await pumpReader(reader, deadline, buffer, maxBytes);
    } finally {
        deadline.clear();
        if(outcome !== 'done') {
            cancelReaderQuietly(reader);
        }
        releaseReaderQuietly(reader);
    }
    return { value: decodeChunks(buffer), truncated: outcome !== 'done', outcome };
}

function noteReadOutcome(sink: CaptureErrorSink, stage: 'request-body' | 'response-body', read: StreamRead): void {
    if(read.outcome === 'timeout') {
        noteCaptureError(sink, stage, 'timed out');
    } else if(read.outcome === 'error') {
        noteCaptureError(sink, stage, 'threw');
    }
}

// ─── clone body streams (request and response) ──────────────────────────

/** A reader over `stream` built from the captured native reader methods; `undefined` if unavailable. */
function openNativeReader(natives: FetchNatives, stream: object): StreamReaderLike | undefined {
    const { readerRead: read, readerCancel: cancel, readerReleaseLock: release } = natives;
    if(read === undefined || cancel === undefined || release === undefined) {
        return undefined;
    }
    const reader = callNative(natives.streamGetReader, stream);
    if(!isObjectLike(reader)) {
        return undefined;
    }
    return {
        read:        () => reflectApply(read, reader, []),
        cancel:      () => reflectApply(cancel, reader, []),
        releaseLock: () => reflectApply(release, reader, []),
    };
}

function cancelStreamQuietly(natives: FetchNatives, stream: object): void {
    swallowSettlement(callNative(natives.streamCancel, stream));
}

/**
 * Read one of OUR clone body streams (capped + timed) through the captured
 * reader natives. If no reader can be opened the stream is cancelled so the
 * tee stops buffering for it. Never rejects; `undefined` when nothing was read.
 */
async function readCloneStream(natives: FetchNatives, sink: CaptureErrorSink, stage: 'request-body' | 'response-body', stream: object): Promise<StreamRead | undefined> {
    try {
        const reader = openNativeReader(natives, stream);
        if(reader === undefined) {
            noteCaptureError(sink, stage, 'no readable stream');
            cancelStreamQuietly(natives, stream);
            return undefined;
        }
        const read = await streamCapBody(reader, MAX_BODY_BYTES, natives.timers);
        noteReadOutcome(sink, stage, read);
        return read;
    } catch{
        noteCaptureError(sink, stage, 'threw');
        return undefined;
    }
}

/** Read the request clone's body stream and store it (redacted, bounded). Never rejects. */
async function readRequestStream(natives: FetchNatives, call: FetchCall, stream: object): Promise<void> {
    const read = await readCloneStream(natives, call, 'request-body', stream);
    if(read === undefined) {
        return;
    }
    const stored = storeRequestBody({ value: read.value, truncated: read.truncated, placeholder: false }, call.contentType);
    call.requestBody = stored.value;
    if(stored.truncated) {
        call.requestTruncated = true;
    }
}

/** After the inner call returned: start reading the request clone (if one was taken). */
function startRequestBodyRead(natives: FetchNatives, call: FetchCall): void {
    const stream = call.requestStream;
    if(stream === undefined) {
        return;
    }
    call.requestStream = undefined;
    call.pendingRequestBody = readRequestStream(natives, call, stream);
}

/** The clone will never be read (sync throw, or an inner wrapper captured): cancel our branch now. */
function cancelRequestClone(natives: FetchNatives, call: FetchCall): void {
    const stream = call.requestStream;
    if(stream === undefined) {
        return;
    }
    call.requestStream = undefined;
    cancelStreamQuietly(natives, stream);
}

async function awaitRequestBody(call: FetchCall): Promise<void> {
    const pending = call.pendingRequestBody;
    if(pending !== undefined) {
        call.pendingRequestBody = undefined;
        await pending;
    }
}

// ─── response ─────────────────────────────────────────────────────────────

interface ResponsePart {
    status?:      number
    headers?:     Record<string, string>
    contentType?: string
    body?:        string
    truncated?:   boolean
}

/**
 * Status and headers of a native Response, through the captured getters and
 * `Headers.forEach`. An unobservable content type stays `undefined` (unknown:
 * the body is then redacted conservatively).
 */
function readResponseHeaders(natives: FetchNatives, call: FetchCall, response: object, part: ResponsePart): void {
    if(natives.responseHeaders === undefined || natives.headersForEach === undefined) {
        noteCaptureError(call, 'response-headers', 'natives unavailable');
        return;
    }
    const read = readNativeHeaders(natives, callNative(natives.responseHeaders, response));
    if(read === undefined) {
        noteCaptureError(call, 'response-headers', 'threw');
        return;
    }
    const type = ownDataValue(read.headers, 'content-type');
    if(typeof type === 'string') {
        part.contentType = type;
    }
    part.headers = redactHeaders(read.headers);
}

/** Read the response clone's body stream into `part` (redacted, bounded). Never rejects. */
async function readResponseStream(natives: FetchNatives, call: FetchCall, stream: object, part: ResponsePart): Promise<void> {
    const read = await readCloneStream(natives, call, 'response-body', stream);
    if(read === undefined) {
        return;
    }
    const stored = storeResponseBody(read, part.contentType);
    part.body = stored.value;
    if(stored.truncated) {
        part.truncated = true;
    }
}

/**
 * Clone the response SYNCHRONOUSLY with the captured native `clone` (in the
 * fulfilment reaction, before the page's own continuation can consume the
 * body), then read the clone independently of the request-body read. A null
 * body yields no response body and no error. Never rejects.
 */
function startResponseBodyRead(natives: FetchNatives, call: FetchCall, response: object, part: ResponsePart): Promise<void> | undefined {
    const stream = takeClonedBody(natives, call, 'response-body', natives.response, response);
    return stream === undefined ? undefined : readResponseStream(natives, call, stream, part);
}

// ─── entries and dispatch ─────────────────────────────────────────────────

function requestEntry(call: FetchCall): CapturedNetworkRequest {
    const entry: CapturedNetworkRequest = { t: call.start, type: 'fetch', method: call.method, url: call.url };
    if(call.requestHeaders !== undefined) {
        entry.requestHeaders = call.requestHeaders;
    }
    if(call.requestBody !== undefined) {
        entry.requestBody = call.requestBody;
    }
    if(call.requestTruncated === true) {
        entry.requestTruncated = true;
    }
    return entry;
}

function applyResponsePart(entry: CapturedNetworkRequest, part: ResponsePart): void {
    if(part.status !== undefined) {
        entry.status = part.status;
    }
    if(part.headers !== undefined) {
        entry.responseHeaders = part.headers;
    }
    if(part.body !== undefined) {
        entry.responseBody = part.body;
    }
    if(part.truncated === true) {
        entry.responseTruncated = true;
    }
}

function tryDispatch(entry: CapturedNetworkRequest): boolean {
    try {
        return dispatchCaptured('network', entry);
    } catch{
        return false;
    }
}

/**
 * Dispatch a network entry, never throwing. If the full entry cannot be
 * delivered (e.g. `postMessage` throws a DataCloneError), retry once with a
 * slim entry (no headers/bodies) whose `captureError` leads with
 * `dispatch: threw`, so the request still appears and the failure is visible.
 */
function emitNetworkEntry(entry: CapturedNetworkRequest, errors: readonly string[]): void {
    const captureError = formatCaptureErrors(errors);
    if(captureError !== undefined) {
        entry.captureError = captureError;
    }
    if(tryDispatch(entry)) {
        return;
    }
    const slimErrors: CaptureErrorSink = { errors: [] };
    noteCaptureError(slimErrors, 'dispatch', 'threw');
    // eslint-disable-next-line unicorn/no-for-loop, @typescript-eslint/prefer-for-of -- index loop on purpose: spread and for-of go through the page-replaceable Array.prototype[Symbol.iterator]
    for(let i = 0; i < errors.length; i++) {
        const text = errors[i];
        if(text !== undefined) {
            slimErrors.errors[slimErrors.errors.length] = text;
        }
    }
    const slim: CapturedNetworkRequest = {
        t:            entry.t,
        type:         entry.type,
        method:       entry.method,
        url:          entry.url,
        captureError: formatCaptureErrors(slimErrors.errors),
    };
    if(entry.durationMs !== undefined) {
        slim.durationMs = entry.durationMs;
    }
    if(entry.status !== undefined) {
        slim.status = entry.status;
    }
    if(entry.error !== undefined) {
        slim.error = entry.error;
    }
    tryDispatch(slim);
}

/** Last resort when an entry could not even be assembled. */
function emitLastResort(call: FetchCall): void {
    fenceCapture(() => {
        noteCaptureError(call, 'capture', 'threw');
        emitNetworkEntry({ t: call.start, type: 'fetch', method: call.method, url: call.url }, call.errors);
    });
}

/** Join the request-body read and the response-body read, then dispatch. Never rejects. */
async function finishSuccess(natives: FetchNatives, call: FetchCall, part: ResponsePart, bodyRead: Promise<void> | undefined): Promise<void> {
    try {
        await awaitRequestBody(call);
        if(bodyRead !== undefined) {
            await bodyRead;
        }
        const entry = requestEntry(call);
        applyResponsePart(entry, part);
        entry.durationMs = natives.now() - call.start;
        emitNetworkEntry(entry, call.errors);
    } catch{
        emitLastResort(call);
    }
}

async function finishRejected(call: FetchCall, error: string, durationMs: number): Promise<void> {
    try {
        await awaitRequestBody(call);
        const entry = requestEntry(call);
        entry.durationMs = durationMs;
        entry.error = error;
        emitNetworkEntry(entry, call.errors);
    } catch{
        emitLastResort(call);
    }
}

async function finishWithoutResponse(call: FetchCall): Promise<void> {
    try {
        await awaitRequestBody(call);
        emitNetworkEntry(requestEntry(call), call.errors);
    } catch{
        emitLastResort(call);
    }
}

/**
 * The `name` an error would print with: the first `name` property found on the
 * reason or at most {@link MAX_ERROR_NAME_DEPTH} prototypes up, used only when
 * it is a string DATA property (an accessor there means "unknown": its getter
 * is never run).
 */
function findDataName(reason: object): string | undefined {
    let owner: unknown = reason;
    for(let depth = 0; depth <= MAX_ERROR_NAME_DEPTH && isObjectLike(owner); depth++) {
        const desc = getOwnDescriptor(owner, 'name');
        if(desc !== undefined) {
            return isDataDescriptor(desc) && typeof desc.value === 'string' ? desc.value : undefined;
        }
        owner = getPrototype(owner);
    }
    return undefined;
}

function formatError(name: string | undefined, message: string): string {
    return capText(name === undefined || name === '' ? message : `${name}: ${message}`, MAX_ERROR_CHARS);
}

/** A native DOMException (e.g. AbortError) described through the captured getters; `undefined` for anything else. */
function describeNativeException(natives: FetchNatives, reason: object): string | undefined {
    const message = callNative(natives.exceptionMessage, reason);
    if(typeof message !== 'string') {
        return undefined;
    }
    const name = callNative(natives.exceptionName, reason);
    return formatError(typeof name === 'string' ? name : undefined, message);
}

/**
 * The request's own `error` text, built without running page code: never
 * `toString`, never a getter. A string reason is used directly; a native
 * DOMException through the captured getters; an object with an OWN DATA
 * `message` string as `name: message` (name per {@link findDataName}).
 * Anything else is {@link NON_ERROR_REJECTION}. Capped at
 * {@link MAX_ERROR_CHARS}. Never throws.
 */
function describeError(natives: FetchNatives, reason: unknown): string {
    try {
        if(typeof reason === 'string') {
            return capText(reason, MAX_ERROR_CHARS);
        }
        if(!isObjectLike(reason)) {
            return NON_ERROR_REJECTION;
        }
        const native = describeNativeException(natives, reason);
        if(native !== undefined) {
            return native;
        }
        const message = ownDataValue(reason, 'message');
        return typeof message === 'string' ? formatError(findDataName(reason), message) : NON_ERROR_REJECTION;
    } catch{
        return NON_ERROR_REJECTION;
    }
}

/**
 * Fulfilment reaction. The value is brand-checked with the captured
 * `Response.prototype.status` getter; anything that is not a native Response
 * is left completely untouched (entry carries `response: not a native
 * Response`). For a native Response: status and headers are read, and the
 * body is cloned synchronously; the entry is finished asynchronously.
 */
function captureResponse(natives: FetchNatives, call: FetchCall, response: unknown): void {
    const part: ResponsePart = {};
    const status = callNative(natives.responseStatus, response);
    if(typeof status !== 'number' || !isObjectLike(response)) {
        noteCaptureError(call, 'response', natives.responseStatus === undefined ? 'natives unavailable' : 'not a native Response');
        void finishSuccess(natives, call, part, undefined);
        return;
    }
    part.status = status;
    readResponseHeaders(natives, call, response, part);
    const bodyRead = startResponseBodyRead(natives, call, response, part);
    void finishSuccess(natives, call, part, bodyRead);
}

function captureRejection(natives: FetchNatives, call: FetchCall, reason: unknown): void {
    void finishRejected(call, unloadingError(describeError(natives, reason)), natives.now() - call.start);
}

function captureSyncThrow(natives: FetchNatives, call: FetchCall, error: unknown): void {
    cancelRequestClone(natives, call);
    void finishRejected(call, describeError(natives, error), natives.now() - call.start);
}

/**
 * True when `value` is shaped like an undecorated promise of the target realm:
 * prototype exactly `Promise.prototype` and no own keys. (A Proxy here sees its
 * `getPrototypeOf` / `ownKeys` traps.) The brand check itself is the captured
 * `then` call that follows.
 */
function isUndecoratedPromiseShape(value: unknown, proto: object): boolean {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    try {
        return getPrototype(value) === proto && reflectOwnKeys(value).length === 0;
    } catch{
        return false;
    }
}

/**
 * For an undecorated native promise: the promise derived with the captured
 * native `then(onOk, onErr)` (two-argument form, so a failure in `onOk` never
 * reaches `onErr`; `onOk` returns the same value and `onErr` rethrows the same
 * reason). A derived promise rather than a side branch: a side branch with a
 * rejection handler would mark the page's promise handled and suppress its
 * `unhandledrejection`. Returns {@link NOT_NATIVE} for anything else; `.then`
 * is never read off the page's object.
 */
function deriveFromNativePromise(natives: FetchNatives, call: FetchCall, result: unknown): unknown {
    const { promiseThen: then, promiseProto: proto } = natives;
    if(then === undefined || proto === undefined || !isUndecoratedPromiseShape(result, proto)) {
        return NOT_NATIVE;
    }
    const onFulfilled = (response: unknown): unknown => {
        fenceCapture(() => {
            captureResponse(natives, call, response);
        });
        return response;
    };
    const onRejected = (reason: unknown): never => {
        fenceCapture(() => {
            captureRejection(natives, call, reason);
        });
        throw reason;
    };
    return callNative(then, result, [onFulfilled, onRejected]);
}

/**
 * What the wrapper returns: the derived promise for an undecorated native
 * promise, otherwise the ORIGINAL object untouched (with an entry carrying
 * `response: non-native promise`). NEVER throws.
 */
function settleInnerResult(natives: FetchNatives, call: FetchCall, result: unknown): unknown {
    try {
        startRequestBodyRead(natives, call);
        const derived = deriveFromNativePromise(natives, call, result);
        if(derived !== NOT_NATIVE) {
            return derived;
        }
        const nativesMissing = natives.promiseThen === undefined || natives.promiseProto === undefined;
        noteCaptureError(call, 'response', nativesMissing ? 'natives unavailable' : 'non-native promise');
        void finishWithoutResponse(call);
    } catch{
        // Capture must never change what the page gets back.
    }
    return result;
}

/**
 * Fingerprint-resistant placeholder for the fetch toString override. Bot-
 * detectors (DataDome, PerimeterX, Cloudflare) commonly test:
 *   - `fetch.toString().includes('[native code]')`
 *   - `fetch.name === 'fetch'`
 *   - `fetch.length === 1`
 *   - `Object.getOwnPropertyDescriptor(window,'fetch')` being a plain
 *     writable/enumerable/configurable DATA property (native `window.fetch`
 *     has no accessor)
 *
 * We satisfy the first three by overriding `name`, `length` and `toString` on
 * the wrapper (an arrow function, so it also has no `prototype` like native);
 * the descriptor shape is satisfied by installing the wrapper as a data
 * property exactly like native — see `installFetchShim`.
 */
const FETCH_NATIVE_TOSTRING = 'function fetch() {\n    [native code]\n}';

/**
 * Apply fingerprint-resistance properties to a wrapped method so that
 * bot-detectors see `[native code]` in `toString()` and the correct name.
 * Uses non-enumerable, configurable descriptors to stay close to native.
 * When `length` is given it overrides the wrapper's arity (native `fetch`
 * reports 1; a rest-args wrapper would report 0).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- widest callable type needed so callers pass any function without a cast
function disguiseWrapper(fn: (...args: any[]) => unknown, name: string, nativeToString: string, length?: number): void {
    Object.defineProperty(fn, 'name', { value: name, configurable: true });
    if(length !== undefined) {
        Object.defineProperty(fn, 'length', { value: length, configurable: true });
    }
    Object.defineProperty(fn, 'toString', {
        value:        () => nativeToString,
        configurable: true,
        writable:     true,
    });
}

/** Native `fetch.length`. */
const FETCH_NATIVE_LENGTH = 1;

/**
 * One in-progress synchronous `Reflect.apply(inner, …)` by one of our
 * wrappers. Frames form a stack through `parent` (the nearest enclosing
 * wrapper of ours, if any).
 */
interface FetchFrame {
    /** Set when another wrapper of ours was entered synchronously inside this frame's inner call. */
    capturedByInner: boolean
    parent:          FetchFrame | undefined
}

/** Per-install state shared by every wrapper this shim instance creates. */
interface FetchShimState {
    target:   FetchTarget
    natives:  FetchNatives
    /**
     * Top of the stack of our wrappers' in-progress inner calls. The
     * INNERMOST wrapper reached captures: a wrapper entered while a frame is
     * open marks that frame `capturedByInner`, and the enclosing wrapper then
     * discards its own capture. So a page wrapper that synchronously forwards
     * to an earlier wrapper of ours yields ONE entry, from the wrapper closest
     * to the real fetch (it sees the arguments actually sent and, sitting on
     * native fetch, the native promise — e.g. under zone.js, whose layer
     * returns a ZoneAwarePromise). Limits:
     *   - a page wrapper that forwards to an inner wrapper of ours
     *     asynchronously (after its own synchronous body returned) yields two
     *     entries, one from each wrapper;
     *   - a page wrapper that synchronously issues a DIFFERENT fetch through an
     *     inner wrapper of ours and forwards the main call elsewhere or later
     *     loses the outer wrapper's entry for the main call;
     *   - when no inner wrapper of ours is reached and the page's fetch returns
     *     a non-native promise (e.g. the shim was injected after a
     *     Promise-replacing library wrapped fetch), the entry has no response
     *     fields and carries `response: non-native promise`.
     */
    frame:    FetchFrame | undefined
    /** Every wrapper this instance created; the poll never wraps one of these again. */
    wrappers: WeakSet<FetchFn>
}

/** Open a frame for a wrapper's inner call, marking the enclosing wrapper's frame (if any) as superseded. */
function enterFetchFrame(state: FetchShimState): FetchFrame {
    const parent = state.frame;
    if(parent !== undefined) {
        parent.capturedByInner = true;
    }
    const frame: FetchFrame = { capturedByInner: false, parent };
    state.frame = frame;
    return frame;
}

/** An inner wrapper of ours captured this request: drop ours (cancel the clone, emit nothing). */
function discardCapture(natives: FetchNatives, call: FetchCall): void {
    fenceCapture(() => {
        cancelRequestClone(natives, call);
    });
}

/** `inner` threw synchronously: record an error entry (or discard, if an inner wrapper captured). Never throws. */
function afterInnerThrew(natives: FetchNatives, call: FetchCall, frame: FetchFrame, error: unknown): void {
    if(frame.capturedByInner) {
        discardCapture(natives, call);
        return;
    }
    fenceCapture(() => {
        captureSyncThrow(natives, call, error);
    });
}

/**
 * Build a capture-wrapping fetch around `inner`. Extracted so the H-05 re-wrap
 * detector can wrap the page's reassigned `fetch` after install, reusing the
 * same capture path.
 *
 * Transparency contract (the page must not be able to tell we are here):
 *   - The caller's arguments are forwarded as-is (same objects, same count)
 *     via rest args + `Reflect.apply(inner, target, args)`; `this` is the
 *     host (window), preserving page wrappers that depend on it.
 *   - The result is what {@link settleInnerResult} decides: a derived promise
 *     that settles exactly as `inner`'s did, or `inner`'s own object.
 *   - The whole capture setup ({@link beginFetchCall}, including its own error
 *     noting) is one outer try/catch whose handler only disables capture for
 *     this call (`call` is `undefined`); `inner` is then called exactly once
 *     with the original receiver and arguments. Everything after the inner
 *     call is fenced too. A synchronous throw from `inner` propagates
 *     unchanged (same object) after recording an error entry.
 *   - When another wrapper of ours was reached inside `inner` (see
 *     {@link FetchShimState.frame}), this wrapper's capture is discarded and
 *     `inner`'s result (or synchronous throw) is passed through untouched.
 */
function wrapFetch(state: FetchShimState, inner: FetchFn): FetchFn {
    const natives = state.natives;
    const wrapped = (...args: unknown[]): unknown => {
        const call = beginFetchCall(natives, args);
        const frame = enterFetchFrame(state);
        let result: unknown;
        try {
            result = reflectApply(inner, state.target, args);
        } catch (error) {
            if(call !== undefined) {
                afterInnerThrew(natives, call, frame, error);
            }
            throw error;
        } finally {
            state.frame = frame.parent;
        }
        if(call === undefined) {
            return result;
        }
        if(frame.capturedByInner) {
            discardCapture(natives, call);
            return result;
        }
        return settleInnerResult(natives, call, result);
    };
    // H2: disguise the wrapper so fingerprint checks see [native code].
    disguiseWrapper(wrapped, 'fetch', FETCH_NATIVE_TOSTRING, FETCH_NATIVE_LENGTH);
    state.wrappers.add(wrapped);
    return wrapped;
}

/**
 * Run capture work so that nothing it does can escape into the page. The
 * capture helpers are already total by construction; this is the belt to
 * their braces.
 */
function fenceCapture(work: () => void): void {
    try {
        work();
    } catch{
        // Capture is best-effort and must never alter the page's behaviour.
    }
}

/**
 * Minimal `setInterval`/`clearInterval` shape so the polling re-wrap loop can
 * be installed in any environment that exposes timer-like globals (DOM,
 * jsdom, Node.js, Bun). Both `setInterval` and `clearInterval` are
 * standardized on `globalThis` in every runtime we target, so we look them up
 * off the host at install.
 */
interface TimerHostShape {
    setInterval?:   unknown
    clearInterval?: unknown
}

/**
 * What the H-05 poll sees when it looks at `target.fetch` without invoking any
 * page code: the current function value iff the own property is still a
 * WRITABLE DATA property holding a function; `undefined` for an accessor, a
 * non-writable data property, a missing own property or a non-function value
 * (all of which the poll leaves alone).
 */
function readWritableFetch(target: FetchTarget): FetchFn | undefined {
    try {
        const desc = getOwnDescriptor(target, 'fetch');
        if(desc === undefined || !isDataDescriptor(desc) || desc.writable !== true || typeof desc.value !== 'function') {
            return undefined;
        }
        return desc.value as FetchFn;
    } catch{
        // Exotic target (Proxy trap that throws): nothing to compare, nothing to fix.
        return undefined;
    }
}

/** One H-05 tick: wrap a newly assigned foreign `fetch` once, and remember writes that do not stick. */
function rewrapIfReassigned(state: FetchShimState, rejected: WeakSet<FetchFn>): void {
    const current = readWritableFetch(state.target);
    if(current === undefined || state.wrappers.has(current) || rejected.has(current)) {
        return;
    }
    const rewrapped = wrapFetch(state, current);
    try {
        state.target.fetch = rewrapped;
    } catch{
        // Frozen / exotic target; handled by the read-back below.
    }
    if(readWritableFetch(state.target) !== rewrapped) {
        rejected.add(current);
    }
}

/**
 * H-05: install the periodic re-wrap detector. Returns a teardown that clears
 * the interval handle.
 *
 * Background. On heavy-AJAX sites (GitHub, MDN, Bluesky, Next.js apps) the
 * page reassigns `window.fetch` during bootstrap to add its own
 * instrumentation / cache layer (`window.fetch = pageWrapper`). That is a
 * plain assignment to a writable data property (exactly what native
 * `window.fetch` is, and what `installFetchShim` installs), so it always
 * succeeds — in strict mode too — but it replaces our wrapper. Without
 * detection, every later request bypasses the shim and `read_network_requests`
 * returns zero entries.
 *
 * Fix: every {@link FETCH_REWRAP_POLL_MS}, look at the own property descriptor
 * of `target.fetch` (a descriptor lookup, so no page getter ever runs). Only
 * when it is still a writable data property holding a function that is NOT one
 * of our own wrappers do we wrap that function and write the wrapper back with
 * a plain assignment, then read back to check it stuck.
 *
 * Leave-alone rules (the page owns the slot; we only observe):
 *   - accessor property, non-writable data property, missing own property,
 *     non-function value: do nothing;
 *   - the value is a wrapper this shim instance created (e.g. the page
 *     restored an earlier one of ours): do nothing;
 *   - the write did not stick (a Proxy/exotic host swallowed it, or another
 *     layer re-replaced it): remember that foreign value — every one, not
 *     just the last — and never try to wrap it again, so there is no
 *     repeated wrapping and no unbounded wrapper nesting.
 *
 * Cost. One descriptor lookup per tick; when the page has reassigned, one
 * closure allocation and one property write.
 */
function installFetchRewrapPoll(state: FetchShimState): () => void {
    // boundary cast: timer globals live on the host window at runtime but FetchTarget intentionally omits them; we only want the timer slots if they happen to be present.
    const host = state.target as unknown as TimerHostShape;
    const setIntervalFn = host.setInterval;
    const clearIntervalFn = host.clearInterval;
    if(typeof setIntervalFn !== 'function' || typeof clearIntervalFn !== 'function') {
        return noop;
    }
    const rejected = new WeakSet<FetchFn>();
    const tick = (): void => {
        fenceCapture(() => {
            rewrapIfReassigned(state, rejected);
        });
    };
    const handle: unknown = Reflect.apply(setIntervalFn, host, [tick, FETCH_REWRAP_POLL_MS]);
    return () => {
        Reflect.apply(clearIntervalFn, host, [handle]);
    };
}

function installPollSafely(state: FetchShimState): () => void {
    try {
        return installFetchRewrapPoll(state);
    } catch{
        return noop;
    }
}

/**
 * Install the wrapper. Only when `fetch` is an own, writable, configurable
 * DATA property holding a function (native `window.fetch` is exactly that);
 * anything else means "do not install".
 */
function installFetchShimOnto(target: FetchTarget): () => void {
    if(ownDataValue(target, INSTALL_MARKER_FETCH) === true) {
        return noop;
    }
    const desc = Object.getOwnPropertyDescriptor(target, 'fetch');
    if(desc === undefined || !isDataDescriptor(desc) || desc.writable !== true || desc.configurable !== true || typeof desc.value !== 'function') {
        return noop;
    }
    const original = desc.value as FetchFn;
    const enumerable = desc.enumerable === true;
    const state: FetchShimState = { target, natives: captureFetchNatives(target), frame: undefined, wrappers: new WeakSet() };
    Object.defineProperty(target, INSTALL_MARKER_FETCH, { value: true, configurable: true });
    // Install as a plain DATA property with exactly the descriptor native
    // `window.fetch` has: `{ value, writable: true, enumerable: true,
    // configurable: true }` (no accessor — native has none).
    //
    // Why not an accessor: any library that probes or polyfills `fetch`
    // through the prototype chain would hit OUR setter instead of creating
    // an own property. The `cross-fetch` ponyfill does
    // `function F(){ this.fetch = false } F.prototype = window; new F()`;
    // with an accessor that assignment invokes our setter and sets
    // `window.fetch = false`, after which its whatwg-fetch polyfill
    // installs itself as the real `window.fetch`. With a native-shaped data
    // property the assignment merely creates an own property on the instance.
    //
    // Page code that does `window.fetch = pageWrapper` (even in strict mode)
    // works as it does natively; H-05 (`installFetchRewrapPoll`) then re-wraps
    // the page's function so capture continues.
    try {
        Object.defineProperty(target, 'fetch', { value: wrapFetch(state, original), writable: true, configurable: true, enumerable });
    } catch{
        Reflect.deleteProperty(target, INSTALL_MARKER_FETCH);
        return noop;
    }
    const teardownPoll = installPollSafely(state);
    return () => {
        fenceCapture(teardownPoll);
        fenceCapture(() => {
            // Restore the original as a plain data property (as it was).
            Object.defineProperty(target, 'fetch', { value: original, writable: true, configurable: true, enumerable });
            Reflect.deleteProperty(target, INSTALL_MARKER_FETCH);
        });
    };
}

/** Fenced install: a throwing or exotic `fetch` slot means no install, never an exception into the page-world bundle. */
function installFetchShim(target: FetchTarget): () => void {
    try {
        return installFetchShimOnto(target);
    } catch{
        return noop;
    }
}

// ─────────────────────────── XMLHttpRequest ──────────────────────────────

/**
 * Result of best-effort XHR body extraction. `value` is the captured
 * (possibly truncated) body, or `null` for explicit null bodies, or
 * `undefined` when no body was supplied. `truncated` is `true` only when a
 * readable string body was cut to fit MAX_BODY_BYTES. `placeholder` marks our
 * own `[unread body: …]` text (never redacted, never truncated).
 */
interface BodyExtraction {
    value:        string | null | undefined
    truncated:    boolean
    placeholder?: boolean
}

interface XhrPrivateState {
    method:                 string
    url:                    string
    requestHeaders:         Record<string, string>
    requestBody:            string | null | undefined
    requestBodyPlaceholder: boolean
    requestTruncated:       boolean
    start:                  number
    captured:               boolean
    /**
     * H5: reference to the `loadend` handler attached by the most recent
     * `patchedSend`. Stored here so `patchedOpen` can remove it before
     * creating a fresh state — prevents stale listeners from firing when
     * a caller catches a `send()` error and retries via `.open()` + `.send()`.
     */
    loadendHandler:         (() => void) | undefined
    /**
     * The `abort` / `timeout` listener attached by the same `patchedSend`
     * (removed with it); it records which of the two ended the request.
     */
    endHandler:             ((event?: unknown) => void) | undefined
    /** `'abort'` or `'timeout'` when that event fired before `loadend`. */
    endedBy:                string | undefined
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
        if(prevState !== undefined) {
            removeXhrListeners(this, prevState);
        }
        const method = typeof args[0] === 'string' ? args[0] : 'GET';
        const url = redactUrl(parseXhrUrl(args[1]));
        const state: XhrPrivateState = {
            method:                 method.toUpperCase(),
            url,
            requestHeaders:         {},
            requestBody:            undefined,
            requestBodyPlaceholder: false,
            requestTruncated:       false,
            start:                  0,
            captured:               false,
            loadendHandler:         undefined,
            endHandler:             undefined,
            endedBy:                undefined,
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
            state.requestBodyPlaceholder = extracted.placeholder === true;
            state.requestTruncated = extracted.truncated;
            attachXhrListeners(this, state);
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
/**
 * Attach the request's `loadend` listener (it records the entry) and its
 * `abort` / `timeout` listener (it notes which ended the request; both fire
 * before `loadend`). H5: both are stored on `state` so `patchedOpen` can
 * remove them on a later `open()` before they ever fire (e.g. when
 * originalSend threw and the caller retries via `.open()` + `.send()`).
 */
function attachXhrListeners(xhr: XhrInstance, state: XhrPrivateState): void {
    const finish = makeXhrFinishHandler(xhr, state);
    const noteEnd = (event?: unknown): void => {
        const type = (event as { type?: unknown } | undefined)?.type;
        state.endedBy = typeof type === 'string' ? type : undefined;
    };
    state.loadendHandler = finish;
    state.endHandler = noteEnd;
    try {
        xhr.addEventListener('abort', noteEnd);
        xhr.addEventListener('timeout', noteEnd);
        xhr.addEventListener('loadend', finish);
    } catch{
        // Some test stubs may not have addEventListener — fall through.
    }
}

/** H5: remove the listeners a previous `send()` attached ({@link attachXhrListeners}). */
function removeXhrListeners(xhr: XhrInstance, state: XhrPrivateState): void {
    if(typeof xhr.removeEventListener !== 'function') {
        return;
    }
    try {
        if(state.loadendHandler !== undefined) {
            xhr.removeEventListener('loadend', state.loadendHandler);
        }
        if(state.endHandler !== undefined) {
            xhr.removeEventListener('abort', state.endHandler);
            xhr.removeEventListener('timeout', state.endHandler);
        }
    } catch{
        // best-effort: some environments don't implement removeEventListener
    }
}

/** `error` of an XHR the page aborted; the `AbortError` name is what `isPageAbortError` reads. */
const XHR_ABORT_ERROR = 'AbortError: the request was aborted';

/** `error` of an XHR that timed out. */
const XHR_TIMEOUT_ERROR = 'TimeoutError: the request timed out';

/** `error` of an XHR that ended with status 0 otherwise (network error, CORS refusal). */
const XHR_NETWORK_ERROR = 'network error';

/** An XHR's `error` when it ended with status 0, by the event that ended it. */
function xhrEndError(endedBy: string | undefined): string {
    if(endedBy === 'abort') {
        return XHR_ABORT_ERROR;
    }
    return endedBy === 'timeout' ? XHR_TIMEOUT_ERROR : XHR_NETWORK_ERROR;
}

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
    return { value: `[unread body: ${ctor}]`, truncated: false, placeholder: true };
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
        entry.requestBody = maybeRedactBody(state.requestBody, entry.requestHeaders, state.requestBodyPlaceholder);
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
        const maybeRedacted = maybeRedactBody(value, entry.responseHeaders, false);
        entry.responseBody = typeof maybeRedacted === 'string' ? maybeRedacted : value;
        if(truncated) {
            entry.responseTruncated = true;
        }
    }
    if(typeof xhr.status === 'number' && xhr.status === 0) {
        entry.error = unloadingError(xhrEndError(state.endedBy));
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
 * Cap a JS string at MAX_BODY_BYTES UTF-8 bytes, never breaking
 * mid-character. Optimized for the case where `text` is many MB: we avoid
 * encoding the full string just to measure it (TextEncoder allocates a new
 * Uint8Array of the byte size, so encoding 1 GB doubles the memory cost).
 *
 * Invariant: every UTF-16 code unit encodes to at least 1 UTF-8 byte. So
 * if `text.length > MAX_BODY_BYTES`, we know `utf8ByteLength(text) >
 * MAX_BODY_BYTES` and can skip the full measurement. We slice to
 * `MAX_BODY_BYTES` UTF-16 code units (each of which takes 1-3 bytes; surrogate
 * pairs are 2 code units encoding to 4 bytes = 2 bytes/code unit) before
 * calling `truncateToUtf8Bytes`, which bounds the encode buffer at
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
        // following truncateToUtf8Bytes call is preceded by a re-encode that
        // walks the cut point back past any UTF-8 continuation bytes, so
        // a half-surrogate encoded as a 3-byte replacement still gets
        // trimmed cleanly.
        const sliced = text.slice(0, MAX_BODY_BYTES);
        return { value: truncateToUtf8Bytes(sliced, MAX_BODY_BYTES), truncated: true };
    }
    if(utf8ByteLength(text) <= MAX_BODY_BYTES) {
        return { value: text, truncated: false };
    }
    return { value: truncateToUtf8Bytes(text, MAX_BODY_BYTES), truncated: true };
}

function noop(): void {
    // Intentional: returned when there's nothing to install (no fetch / XHR).
}
