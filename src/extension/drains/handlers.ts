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
 *   - `limit` defaults to 100 for both.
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

const DEFAULT_LIMIT = 100;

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

function parseReadConsoleParams(raw: unknown): ReadConsoleParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_console_messages: params must be an object');
    }
    const { tabId, pattern, onlyErrors, limit, clear } = raw;
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('read_console_messages: tabId must be an integer', { received: tabId });
    }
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
    if(onlyErrors !== undefined && typeof onlyErrors !== 'boolean') {
        throw new InvalidParamsError('read_console_messages: onlyErrors must be a boolean', { received: onlyErrors });
    }
    if(limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)) {
        throw new InvalidParamsError('read_console_messages: limit must be a positive number', { received: limit });
    }
    if(clear !== undefined && typeof clear !== 'boolean') {
        throw new InvalidParamsError('read_console_messages: clear must be a boolean', { received: clear });
    }
    const out: ReadConsoleParams = {
        tabId,
        limit: typeof limit === 'number' ? Math.floor(limit) : DEFAULT_LIMIT,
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
            filtered = filtered.slice(0, parsed.limit);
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

interface ReadNetworkParams {
    tabId:       number
    urlPattern?: string
    limit:       number
    clear:       boolean
}

interface ReadNetworkResult {
    requests: DrainNetworkEntry[]
    cleared:  boolean
}

function parseReadNetworkParams(raw: unknown): ReadNetworkParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('read_network_requests: params must be an object');
    }
    const { tabId, urlPattern, limit, clear } = raw;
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
    const out: ReadNetworkParams = {
        tabId,
        limit: typeof limit === 'number' ? Math.floor(limit) : DEFAULT_LIMIT,
        clear: clear === true,
    };
    if(typeof urlPattern === 'string') {
        out.urlPattern = urlPattern;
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
        if(filtered.length > parsed.limit) {
            filtered = filtered.slice(0, parsed.limit);
        }
        if(parsed.clear) {
            source.drainNetwork(parsed.tabId, { clear: true });
        }
        return { requests: filtered, cleared: parsed.clear };
    };
}
