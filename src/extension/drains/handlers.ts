/**
 * Tool handlers for the `ext-drains` module: `read_console_messages`,
 * `read_network_requests`.
 *
 * Both handlers drain a per-tab capture buffer maintained by `ext-bg`. The
 * `ext-bg` composition root constructs a `BufferStore` (from
 * `extension/background/buffers.ts`), wires `runtime.onMessage` to push into
 * it, and passes a {@link DrainSource} adapter into the production registry
 * so these handlers can read it back without an upward dependency on
 * `ext-bg`.
 *
 * Filtering rules (mirroring the upstream snapshot):
 *   - `read_console_messages.pattern` is a JS regex (string) matched against
 *     the joined `args.map(String).join(' ')` of each entry.
 *   - `read_console_messages.onlyErrors` short-circuits to entries with
 *     `level === 'error'`.
 *   - `read_network_requests.urlPattern` is a substring (NOT regex) matched
 *     against `entry.url`.
 *   - `limit` defaults to 100 for `read_console_messages` and 250 for
 *     `read_network_requests` (L-06: bumped from 100 to outpace ad-heavy
 *     sites where the original default saturated on tracker noise alone).
 *   - `clear=true` discards all matching entries from the underlying buffer
 *     after the snapshot is returned.
 *
 * The handlers are intentionally non-throwing for empty / non-existent tabs:
 * an unattributed tab simply yields `messages: []` — that's the same shape
 * Chrome's connector returns when no logs exist.
 */

import { InvalidParamsError } from '../../errors';
import { isObject } from '../../utils';

/**
 * Captured console entry — narrow shape matching `CapturedConsoleMessage`
 * from `ext-shims`. We re-declare locally so this module doesn't need an
 * upward dependency on `ext-shims`; the wire shape is fixed by P5 and changes
 * to it would touch both files anyway.
 */
export interface DrainConsoleEntry {
    t:      number
    level:  string
    args:   unknown[]
    url?:   string
    stack?: string
}

/**
 * Captured network entry — same compact mirror of `CapturedNetworkRequest`.
 *
 * `requestTruncated` mirrors `responseTruncated` (review pass #13 fix #3).
 * Both flag whether the corresponding body string was cut to fit
 * MAX_BODY_BYTES; readers can distinguish a body that legitimately ends at
 * the cap from one that overflowed.
 */
export interface DrainNetworkEntry {
    t:                  number
    durationMs?:        number
    type:               string
    method:             string
    url:                string
    requestHeaders?:    Record<string, string>
    requestBody?:       string | null
    requestTruncated?:  boolean
    status?:            number
    responseHeaders?:   Record<string, string>
    responseBody?:      string
    responseTruncated?: boolean
    error?:             string
}

/**
 * Adapter the composition root supplies. Each method drains the underlying
 * `BufferStore` and (when `clear=true`) removes the returned entries.
 */
export interface DrainSource {
    drainConsole: (tabId: number, options: { clear?: boolean }) => DrainConsoleEntry[]
    drainNetwork: (tabId: number, options: { clear?: boolean }) => DrainNetworkEntry[]
}

/** Default per-call limit for `read_console_messages`. */
const DEFAULT_CONSOLE_LIMIT = 100;

/**
 * L-06: raised from 100 to 250 for the **network** path only. Ad-heavy sites
 * (search results, news, social feeds) generate dozens of analytics/tracker
 * requests per page-load alongside the actual API calls the model is trying to
 * debug. The original 100-limit default frequently saturated before any
 * meaningful payload reached the caller. 250 is generous enough to clear the
 * typical ad-tech noise floor without inviting unbounded envelope sizes;
 * combined with the new `excludeHosts` parameter callers can dial
 * signal-to-noise themselves.
 *
 * Console drain (`read_console_messages`) is unchanged at 100 — console
 * volume on typical pages is closer to 5-20 lines per page-load, not the
 * hundreds of network entries that motivated the network bump.
 */
const DEFAULT_NETWORK_LIMIT = 250;

/**
 * Cap on the model-supplied `pattern` string length for
 * `read_console_messages`.
 *
 * **What this does NOT do:** this is *not* a ReDoS mitigation. Catastrophic
 * backtracking can be expressed in tiny patterns — `(a+)+$` is 8 chars and
 * exponential. Any defender who claims a 200-char cap "blocks ReDoS" is
 * mistaken; an attacker has more than enough room.
 *
 * **What this does do:** it is a *common-case bound* / rate-limiter on
 * `RegExp` compilation work. The MV3 service worker is single-threaded and
 * JS regexes have no built-in execution timeout, so an *accidentally* huge
 * pattern (e.g. a multi-kilobyte string the model pasted from a log file)
 * could spend appreciable time just inside `new RegExp(...)`. 200 chars is
 * well above any legitimate logfile-grep pattern; rejecting longer inputs
 * keeps the synchronous compile work bounded in the common case without
 * pretending to defend against an adversary.
 *
 * **Actual ReDoS mitigation depends on the JS regex engine's own internal
 * limits.** Modern engines (V8/JavaScriptCore) include heuristic backtrack
 * limits that abort some pathological matches, but these are not contractual
 * and do not cover all patterns. A real defense would be either:
 *   - a non-backtracking engine such as RE2 (e.g. RE2-WASM) that gives
 *     linear-time matching by construction, or
 *   - a corpus-length cap (limit how much joined text any single `re.test`
 *     call sees) so that even an exponential pattern has a bounded input.
 * Both are deferred future work; today the cap is honest about being a
 * common-case bound, not a security guarantee.
 */
const MAX_PATTERN_LENGTH = 200;

// ─────────────────── read_console_messages ───────────────────

interface ReadConsoleParams {
    tabId:       number
    pattern?:    string
    onlyErrors?: boolean
    limit:       number
    clear:       boolean
}

interface ReadConsoleResult {
    messages: DrainConsoleEntry[]
    cleared:  boolean
}

/** Validate the pattern field and throw on malformed or oversized values. */
function validatePattern(pattern: unknown): void {
    if(pattern !== undefined && typeof pattern !== 'string') {
        throw new InvalidParamsError('read_console_messages: pattern must be a string', { received: pattern });
    }
    if(typeof pattern === 'string' && pattern.length > MAX_PATTERN_LENGTH) {
        throw new InvalidParamsError(
            `read_console_messages: pattern exceeds maximum length (${MAX_PATTERN_LENGTH.toString()} chars). `
            + 'This cap bounds common-case regex-compile work in the single-threaded service worker; '
            + 'it is not a ReDoS defense (small patterns can still backtrack catastrophically).',
            { length: pattern.length, max: MAX_PATTERN_LENGTH }
        );
    }
}

/** Validate optional read_console_messages fields; throw on invalid values. */
function validateConsoleOptionals(onlyErrors: unknown, limit: unknown, clear: unknown): void {
    if(onlyErrors !== undefined && typeof onlyErrors !== 'boolean') {
        throw new InvalidParamsError('read_console_messages: onlyErrors must be a boolean', { received: onlyErrors });
    }
    if(limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)) {
        throw new InvalidParamsError('read_console_messages: limit must be a positive number', { received: limit });
    }
    if(clear !== undefined && typeof clear !== 'boolean') {
        throw new InvalidParamsError('read_console_messages: clear must be a boolean', { received: clear });
    }
}

function parseReadConsoleParams(raw: unknown): ReadConsoleParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_console_messages: params must be an object');
    }
    const { tabId, pattern, onlyErrors, limit, clear } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('read_console_messages: tabId must be an integer', { received: tabId });
    }
    validatePattern(pattern);
    validateConsoleOptionals(onlyErrors, limit, clear);
    const out: ReadConsoleParams = {
        tabId,
        limit: typeof limit === 'number' ? Math.floor(limit) : DEFAULT_CONSOLE_LIMIT,
        clear: clear === true,
    };
    if(typeof pattern === 'string') {
        out.pattern = pattern;
    }
    if(typeof onlyErrors === 'boolean') {
        out.onlyErrors = onlyErrors;
    }
    return out;
}

function compilePattern(pattern: string | undefined): RegExp | undefined {
    if(pattern === undefined) {
        return undefined;
    }
    try {
        return new RegExp(pattern);
    } catch (err) {
        throw new InvalidParamsError(
            `read_console_messages: pattern is not a valid regex: ${(err as Error).message}`,
            { pattern }
        );
    }
}

export function buildReadConsoleMessagesHandler(
    source: DrainSource
): (params: unknown, ctx: unknown) => Promise<ReadConsoleResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<ReadConsoleResult> => {
        const parsed = parseReadConsoleParams(rawParams);
        const re = compilePattern(parsed.pattern);
        // Always drain a non-clearing snapshot first so we can apply filters in
        // memory; only mutate the underlying buffer if `clear=true` AND the
        // caller actually wanted the snapshot. Doing it in two steps is simpler
        // than threading the filter into the BufferStore.
        const all = source.drainConsole(parsed.tabId, {});
        let filtered = all;
        if(parsed.onlyErrors === true) {
            filtered = filtered.filter(e => e.level === 'error');
        }
        if(re !== undefined) {
            filtered = filtered.filter(e => re.test(e.args.map(String).join(' ')));
        }
        if(filtered.length > parsed.limit) {
            filtered = filtered.slice(-parsed.limit);
        }
        if(parsed.clear) {
            // Discard the entire underlying buffer. We can't selectively remove
            // only the filtered subset because BufferStore is positional, and
            // the upstream Chrome connector clears the whole buffer too.
            source.drainConsole(parsed.tabId, { clear: true });
        }
        return { messages: filtered, cleared: parsed.clear };
    };
}

// ─────────────────── read_network_requests ───────────────────

/**
 * L-AB: payload-shaping for `read_network_requests` responses. Each captured
 * entry may carry full `responseHeaders` + `responseBody`, which on real-world
 * pages (Linear, Cloudflare dashboards, etc.) inflates the envelope to
 * hundreds of KB even after `excludeHosts` filtering. `details` lets the
 * caller trade payload completeness for envelope size:
 *
 *   - `"all"` (default) — emit the entry untouched. Backward-compatible.
 *   - `"headers"`       — drop `responseBody`, keep `responseHeaders`.
 *   - `"none"`          — drop both `responseHeaders` AND `responseBody`.
 *
 * Request-side fields (`requestHeaders`, `requestBody`) are unaffected: they
 * are typically small (auth headers + a JSON payload the caller already
 * knows) and the model usually needs them to correlate the entry with the
 * call it just made. The response-side fields are the giants.
 *
 * Choosing the type alias instead of a union literal lets the same string
 * literal flow through `parseReadNetworkParams` and the projection helper
 * without a second type definition. Module-local: the wire shape is opaque
 * (`params: unknown` on the envelope), so no consumer outside this file
 * needs the type.
 */
type ReadNetworkDetails = 'none' | 'headers' | 'all';

interface ReadNetworkParams {
    tabId:         number
    urlPattern?:   string
    /**
     * L-06: optional host-block list. Each entry is a literal hostname
     * (`"foo.com"`), the everything-wildcard `"*"`, or a left-anchored
     * wildcard (`"*.foo.com"`). A request is excluded when its URL's
     * hostname matches **any** entry. Wildcards only support the bare-`*`
     * everything form or a single leading `*.` segment — multi-segment
     * globs and regexes are intentionally out of scope to keep the match
     * cost O(N×K) with K small.
     *
     * Empty array / undefined → no filtering. Compose with `urlPattern`:
     * both apply (intersection — entry passes only if `urlPattern` matches
     * AND `excludeHosts` does NOT match).
     */
    excludeHosts?: readonly string[]
    /**
     * L-AB: response payload projection (see {@link ReadNetworkDetails}).
     * Defaults to `"all"` if omitted to preserve the historical envelope
     * shape for callers that haven't opted in.
     */
    details:       ReadNetworkDetails
    limit:         number
    clear:         boolean
}

interface ReadNetworkResult {
    requests: DrainNetworkEntry[]
    cleared:  boolean
}

/**
 * L-06: hard cap on the number of entries in the `excludeHosts` list. Without
 * a cap an adversarial caller could pass millions of patterns and burn
 * service-worker CPU per drain. 64 is well above any legitimate use case
 * (the typical "kill ads + analytics" list is ~10–20 hostnames).
 */
const MAX_EXCLUDE_HOSTS = 64;

/**
 * L-06: hard cap on each `excludeHosts` entry's length. Same reasoning as
 * MAX_EXCLUDE_HOSTS — bounds the per-entry cost of `matchHost`.
 */
const MAX_EXCLUDE_HOST_LENGTH = 253;

/**
 * L-06: hoisted out of `parseReadNetworkParams` to keep that function below
 * the project's cognitive-complexity cap. Validates the `excludeHosts` param
 * end-to-end: must be an array (or absent), each entry must be a non-empty
 * string ≤ {@link MAX_EXCLUDE_HOST_LENGTH} chars, total entries
 * ≤ {@link MAX_EXCLUDE_HOSTS}. Returns the validated array (or `undefined`
 * for absent input).
 */
function parseExcludeHosts(raw: unknown): readonly string[] | undefined {
    if(raw === undefined) {
        return undefined;
    }
    if(!Array.isArray(raw)) {
        throw new InvalidParamsError(
            'read_network_requests: excludeHosts must be an array of strings',
            { received: raw }
        );
    }
    if(raw.length > MAX_EXCLUDE_HOSTS) {
        throw new InvalidParamsError(
            `read_network_requests: excludeHosts exceeds maximum length (${MAX_EXCLUDE_HOSTS.toString()} entries). `
            + 'Reduce the list and re-call; the cap bounds per-drain match cost.',
            { length: raw.length, max: MAX_EXCLUDE_HOSTS }
        );
    }
    for(const [idx, entry] of (raw as readonly unknown[]).entries()) {
        if(typeof entry !== 'string' || entry === '') {
            throw new InvalidParamsError(
                `read_network_requests: excludeHosts[${idx.toString()}] must be a non-empty string`,
                { index: idx, received: entry }
            );
        }
        if(entry.length > MAX_EXCLUDE_HOST_LENGTH) {
            throw new InvalidParamsError(
                `read_network_requests: excludeHosts[${idx.toString()}] exceeds maximum length (${MAX_EXCLUDE_HOST_LENGTH.toString()} chars)`,
                { index: idx, length: entry.length, max: MAX_EXCLUDE_HOST_LENGTH }
            );
        }
    }
    return raw as readonly string[];
}

/**
 * L-AB: validated `details` literal. Accepts `undefined` (→ default `"all"`),
 * one of the three literals, or throws `InvalidParamsError` for anything else.
 * Returning the resolved literal (never `undefined`) lets the caller assign
 * unconditionally without a second default lookup.
 */
function parseDetails(raw: unknown): ReadNetworkDetails {
    if(raw === undefined) {
        return 'all';
    }
    if(raw === 'none' || raw === 'headers' || raw === 'all') {
        return raw;
    }
    throw new InvalidParamsError(
        'read_network_requests: details must be "none", "headers", or "all"',
        { received: raw }
    );
}

function parseReadNetworkParams(raw: unknown): ReadNetworkParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_network_requests: params must be an object');
    }
    const { tabId, urlPattern, excludeHosts, details, limit, clear } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('read_network_requests: tabId must be an integer', { received: tabId });
    }
    if(urlPattern !== undefined && typeof urlPattern !== 'string') {
        throw new InvalidParamsError('read_network_requests: urlPattern must be a string', { received: urlPattern });
    }
    if(limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)) {
        throw new InvalidParamsError('read_network_requests: limit must be a positive number', { received: limit });
    }
    if(clear !== undefined && typeof clear !== 'boolean') {
        throw new InvalidParamsError('read_network_requests: clear must be a boolean', { received: clear });
    }
    const parsedExcludeHosts = parseExcludeHosts(excludeHosts);
    const parsedDetails = parseDetails(details);
    const out: ReadNetworkParams = {
        tabId,
        details: parsedDetails,
        limit:   typeof limit === 'number' ? Math.floor(limit) : DEFAULT_NETWORK_LIMIT,
        clear:   clear === true,
    };
    if(typeof urlPattern === 'string') {
        out.urlPattern = urlPattern;
    }
    if(parsedExcludeHosts !== undefined) {
        out.excludeHosts = parsedExcludeHosts;
    }
    return out;
}

/**
 * L-06: extract the hostname from a captured request URL. Returns `undefined`
 * for malformed URLs so the filter degrades to "include" rather than throwing.
 * Lowercased to match RFC 1035: hostnames are case-insensitive on the wire.
 */
function extractHost(url: string): string | undefined {
    try {
        return new URL(url).hostname.toLowerCase();
    } catch{
        return undefined;
    }
}

/**
 * L-06: match a hostname against a single `excludeHosts` pattern.
 *
 * Patterns are case-insensitive. Supported forms:
 *   - `"*"` — everything-wildcard: matches every (well-formed) host, including
 *     the empty string. Lets callers pass `excludeHosts: ["*"]` as a
 *     "drop all network entries" sentinel (M-EC: pass-2 E2E found the bare
 *     `*` was previously parsed as a literal hostname, so the filter was a
 *     no-op).
 *   - `"foo.com"` — exact match (only `host === "foo.com"`)
 *   - `"*.foo.com"` — single leading-wildcard, matches any subdomain
 *     (`"a.foo.com"`, `"b.c.foo.com"`) but NOT the apex (`"foo.com"`)
 *
 * Anything else (e.g. mid-string `*`, regex characters) is treated as a
 * literal string for compare — `matchHost` does NOT compile patterns to
 * regex, so wildcard semantics are precisely the three cases above.
 */
function matchHost(host: string, pattern: string): boolean {
    const p = pattern.toLowerCase();
    // M-EC: bare-`*` matches everything. Must be checked BEFORE the
    // `startsWith('*.')` branch so the lone `*` doesn't fall through to the
    // exact-match arm (where it'd never match a real hostname).
    if(p === '*') {
        return true;
    }
    if(p.startsWith('*.')) {
        const suffix = p.slice(2);
        // Subdomain match: host must end with `.<suffix>` AND have at least
        // one label before it (i.e. not equal to the suffix on its own).
        return host !== suffix && host.endsWith(`.${suffix}`);
    }
    return host === p;
}

/**
 * L-06: returns `true` iff `url`'s hostname matches any entry in
 * `excludeHosts`. Used to drop requests from known-noisy hosts (analytics,
 * ads, telemetry) so the caller's envelope shows the signal they care about.
 *
 * M-EC: when the pattern list contains the everything-wildcard `"*"`, we
 * exclude the entry even if `extractHost` could not parse a hostname — the
 * caller's intent is "drop every captured request", and slipping malformed
 * URLs through would partially defeat that. For all other patterns we keep
 * the historical "no host → not excluded" behavior so a single bad URL can't
 * silently drop entries the caller wanted to keep.
 */
function isExcludedHost(url: string, excludeHosts: readonly string[]): boolean {
    const host = extractHost(url);
    if(host === undefined) {
        // Only the bare-`*` everything-wildcard reaches malformed-URL entries.
        return excludeHosts.some(p => p.toLowerCase() === '*');
    }
    for(const pattern of excludeHosts) {
        if(matchHost(host, pattern)) {
            return true;
        }
    }
    return false;
}

/**
 * L-AB: project a `DrainNetworkEntry` per the caller's `details` choice.
 * Returns the entry unchanged for `"all"` (the hot path / default) so we
 * don't churn allocations on backward-compatible calls.
 *
 * For `"none"` / `"headers"` we shallow-copy and delete the response-side
 * fields. The copy avoids mutating the underlying buffer (the BufferStore
 * is positional; clobbering its entries would corrupt future drains for
 * the same tab when `clear` is left false).
 */
function projectByDetails(entry: DrainNetworkEntry, details: ReadNetworkDetails): DrainNetworkEntry {
    if(details === 'all') {
        return entry;
    }
    const out: DrainNetworkEntry = { ...entry };
    // `"none"` and `"headers"` both drop the body.
    delete out.responseBody;
    delete out.responseTruncated;
    if(details === 'none') {
        delete out.responseHeaders;
    }
    return out;
}

export function buildReadNetworkRequestsHandler(
    source: DrainSource
): (params: unknown, ctx: unknown) => Promise<ReadNetworkResult> {
    return async (rawParams: unknown, _ctx: unknown): Promise<ReadNetworkResult> => {
        const parsed = parseReadNetworkParams(rawParams);
        const all = source.drainNetwork(parsed.tabId, {});
        let filtered = all;
        if(parsed.urlPattern !== undefined) {
            const needle = parsed.urlPattern;
            filtered = filtered.filter(e => e.url.includes(needle));
        }
        // L-06: drop requests whose hostname matches any `excludeHosts` entry.
        // Run BEFORE the limit slice so the limit budget is spent on entries
        // the caller actually wants — otherwise on an ad-heavy page the FIFO
        // tail could be 90% trackers and the caller's API call would never
        // appear within the limit.
        if(parsed.excludeHosts !== undefined && parsed.excludeHosts.length > 0) {
            const list = parsed.excludeHosts;
            filtered = filtered.filter(e => !isExcludedHost(e.url, list));
        }
        if(filtered.length > parsed.limit) {
            filtered = filtered.slice(-parsed.limit);
        }
        // L-AB: project AFTER filter + limit so we only allocate copies for the
        // entries we're actually returning. Skipped on the default `"all"` path.
        if(parsed.details !== 'all') {
            filtered = filtered.map(e => projectByDetails(e, parsed.details));
        }
        if(parsed.clear) {
            source.drainNetwork(parsed.tabId, { clear: true });
        }
        return { requests: filtered, cleared: parsed.clear };
    };
}
