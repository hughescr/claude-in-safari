/**
 * `navigate` tool handler.
 *
 * Maps to `browser.tabs.update(tabId, { url })`. Special URL values:
 *   - `"forward"` → `browser.tabs.goForward(tabId)`
 *   - `"back"`    → `browser.tabs.goBack(tabId)`
 *
 * URLs without a protocol get an `https://` prefix (e.g. `"example.com"` →
 * `"https://example.com"`). Relative paths starting with `/`, `./`, or `../`,
 * `#`, or `?` are passed through unchanged so the browser resolves them
 * against the tab's current document origin.
 *
 * `navigate` returns once the new document has loaded (`armTabLoadWait`,
 * armed before the navigation call), so the next call runs in the new page,
 * never in the old one: refs issued before the navigation are then
 * `ref_stale`. A fragment navigation within the current document loads
 * nothing and returns at once. A load still unfinished after 10 s, or a tab
 * closed mid-load, returns with `waitedForLoad: false`.
 */

import { InvalidParamsError, InvalidUrlError, TabNotFoundError } from '../../errors';
import { isObject } from '../../utils';
import { armTabLoadWait, type TabLoadEventsApi } from './wait-for-complete';

/**
 * Closed set of `reason` discriminators on {@link InvalidUrlError}. Kept as
 * a const-object so callers (most importantly the batch-abort logic) can
 * `switch` over them without resorting to string literals.
 *
 * The codes name *which check* failed during {@link validateNavigationUrl}.
 * `no_load_event` is set by the handler's load wait when no `tabs.onUpdated`
 * fires within the short-load-wait window (i.e. the URL parsed cleanly but
 * the browser silently refused to load it, typically because the host
 * resolves but the connection hangs — common for `chrome://`-style URLs
 * Safari intercepts but doesn't load).
 */
export const InvalidUrlReason = {
    /** `new URL(...)` threw. The string was syntactically invalid. */
    MalformedUrl:     'malformed_url',
    /** Scheme not in the allow-list (`http`, `https`, `about` (blank only), `data`, `file`). */
    DisallowedScheme: 'disallowed_scheme',
    /** Hostname ended in an RFC-6761 reserved TLD (`.invalid`, `.test`, `.example`, `.localhost`). */
    ReservedTld:      'reserved_tld',
    /** Hostname contained characters outside RFC-compliant range, or was empty. */
    InvalidHostname:  'invalid_hostname',
    /** IPv4 literal had an octet > 255 or was otherwise malformed. */
    InvalidIpLiteral: 'invalid_ip_literal',
    /** Set by the load wait: no `onUpdated` event within ~1.5 s of a URL navigation. */
    NoLoadEvent:      'no_load_event',
} as const;
// Pair the runtime const-object with a string-literal union type for static
// `switch`-discrimination. Same value/type-pairing idiom as `ErrorCode`.
// eslint-disable-next-line @typescript-eslint/no-redeclare -- value/type pairing is intentional
export type InvalidUrlReason = typeof InvalidUrlReason[keyof typeof InvalidUrlReason];

/**
 * Slice of `browser.tabs` the navigate handler depends on.
 *
 * `get` is used as a positive existence probe before the mutating call —
 * see {@link assertTabExists}. It mirrors the `resize_window` handler's
 * tab → window lookup pattern.
 */
export interface NavigateBrowserApi {
    tabs: TabLoadEventsApi['tabs'] & {
        get:       (tabId: number) => Promise<{ id?: number, url?: string } | null | undefined>
        update:    (tabId: number, props: { url: string }) => Promise<unknown>
        goForward: (tabId: number) => Promise<unknown>
        goBack:    (tabId: number) => Promise<unknown>
    }
}

interface NavigateParams {
    url:   string
    tabId: number
}

interface NavigateResult {
    tabId:          number
    url:            string
    /**
     * Present, and always `false`, when the new document did not finish
     * loading before `navigate` returned (the load timed out, or the tab was
     * closed meanwhile): the tab may still show the old page.
     */
    waitedForLoad?: false
}

const PROTOCOL_RE = /^[a-z][a-z0-9+.-]*:/i;
// Matches paths the browser will resolve relative to the tab's current document:
// absolute paths (`/foo`), relative paths (`./foo`, `../foo`), fragments (`#foo`),
// and query-only navigations (`?foo`).
const RELATIVE_PREFIX_RE = /^(?:[/#?]|\.\.?\/)/;

/**
 * Allow-list of URL schemes the navigate handler will dispatch. Anything
 * outside this set is rejected with `disallowed_scheme` rather than handed
 * to `browser.tabs.update` — `chrome://`, `safari-web-extension://`,
 * `javascript:`, and other esoteric schemes either silently no-op or
 * hang the tab until the mailbox timeout fires.
 *
 * `about` is in the set but the validator additionally constrains it to
 * `about:blank` only: every other `about:` form (e.g. `about:config`,
 * `about:newtab`) is platform-dependent and unsafe to expose.
 */
const ALLOWED_SCHEMES: ReadonlySet<string> = new Set([
    'http',
    'https',
    'about',
    'data',
    'file',
]);

/**
 * RFC-6761 reserved TLDs. The IETF guarantees these names never resolve in
 * the public DNS, so a hostname ending in one of them will time out at the
 * resolver and hang the navigation for the full mailbox window. Rejecting
 * them up front saves the round-trip.
 *
 * `.local` is intentionally NOT in this list — it's a legitimate mDNS
 * scope used by Bonjour / printers / local dev (`server.local`) and
 * absolutely resolves on a LAN.
 */
const RESERVED_TLDS: readonly string[] = ['.invalid', '.test', '.example', '.localhost'];

/**
 * RFC 3986 host character set. The host production allows unreserved
 * (`A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`), sub-delims (`!`, `$`, `&`,
 * `'`, `(`, `)`, `*`, `+`, `,`, `;`, `=`), percent-encoded triples
 * (`%XX`), and the bracketed-IPv6 form (`[...]`). Permitting all of
 * those at the regex level is noisier than it's worth; in practice
 * hostnames the model is going to send come from the much narrower
 * letters-digits-dots-hyphens-colons subset (the colon only for
 * `host:port`). We accept that subset PLUS the explicit brackets for
 * IPv6 literals; anything outside it (whitespace, control characters,
 * `<`, `>`, etc.) gets `invalid_hostname`.
 *
 * `URL.parse` would have already barfed on truly malformed hostnames,
 * but it accepts some surprising inputs (e.g. trailing-space hostnames
 * via punycode normalisation) — this regex is the second filter.
 */
const HOSTNAME_CHAR_RE = /^[a-z0-9.\-:[\]]+$/i;

/**
 * Plain dotted-quad IPv4 literal (no embedded port — strip that before
 * this check). The regex captures up to four 1-3 digit groups so we can
 * range-check each octet individually in {@link isValidIpv4Literal}.
 * A bare regex would have to use alternation to bound digits at 255,
 * which is much less readable than a procedural range check.
 */
const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isValidIpv4Literal(host: string): boolean {
    const match = IPV4_LITERAL_RE.exec(host);
    if(match === null) {
        return false;
    }
    for(let i = 1; i <= 4; i++) {
        const octet = Number.parseInt(match[i]!, 10);
        if(!Number.isInteger(octet) || octet < 0 || octet > 255) {
            return false;
        }
    }
    return true;
}

/**
 * Cheap heuristic for "this string looks like it's trying to be an IPv4
 * literal but isn't valid". Catches `999.999.999.999` (passes URL parser,
 * resolver later barfs) and friends. We treat "looks like an IP" as
 * "all label characters are digits".
 */
function looksLikeIpv4Attempt(host: string): boolean {
    return /^[\d.]+$/.test(host) && host.includes('.');
}

/**
 * Pre-flight URL validation. Returns the validated string (which the caller
 * passes through to `tabs.update`) or throws {@link InvalidUrlError} with a
 * `data.reason` drawn from {@link InvalidUrlReason}.
 *
 * The checks are intentionally cheap and run client-side BEFORE we touch the
 * browser API — that's the whole point of the H-03 fix. A bad URL inside a
 * `browser_batch` previously hung the mailbox for ~30 s per step; now it
 * fails sub-millisecond and the batch handler aborts the remaining steps.
 *
 * Input is the **post-`resolveUrl`** form (so a bare `example.com` has
 * already been promoted to `https://example.com`).
 */
// eslint-disable-next-line complexity -- security-sensitive URL allow-list; each branch is a distinct validation rule and restructuring would obscure the intent or risk merging unrelated checks
export function validateNavigationUrl(resolved: string): string {
    // Allow relative paths through unchanged — the browser resolves them
    // against the tab's current document origin and they cannot
    // independently "navigate to a bad place".
    if(RELATIVE_PREFIX_RE.test(resolved)) {
        return resolved;
    }

    let parsed: URL;
    try {
        parsed = new URL(resolved);
    } catch{
        throw new InvalidUrlError(
            `navigate: URL "${resolved}" is malformed`,
            { url: resolved, reason: InvalidUrlReason.MalformedUrl }
        );
    }

    // `URL.protocol` includes the trailing colon (`"https:"`); strip it
    // before the allow-list check so the entries stay readable.
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    if(!ALLOWED_SCHEMES.has(scheme)) {
        throw new InvalidUrlError(
            `navigate: scheme "${scheme}" is not allowed (must be one of: ${[...ALLOWED_SCHEMES].toSorted((a, b) => a.localeCompare(b)).join(', ')})`,
            { url: resolved, reason: InvalidUrlReason.DisallowedScheme, scheme }
        );
    }

    // `about:` is allow-listed at the scheme level for `about:blank` only.
    // Every other form (`about:config`, `about:newtab`) is platform-dependent.
    // `URL` parses `about:blank` with `pathname:"blank"` and `href:"about:blank"`.
    if(scheme === 'about' && parsed.href !== 'about:blank') {
        throw new InvalidUrlError(
            'navigate: only "about:blank" is permitted on the about: scheme',
            { url: resolved, reason: InvalidUrlReason.DisallowedScheme, scheme }
        );
    }

    // `data:` and `file:` skip host checks entirely — `data:` URIs have no
    // host, `file:` URIs may have an empty host (`file:///path`). Pass them
    // through after the scheme allow-list check above.
    if(scheme === 'data' || scheme === 'file' || scheme === 'about') {
        return resolved;
    }

    // http / https from here on — host must be present.
    const host = parsed.hostname;
    if(host === '') {
        throw new InvalidUrlError(
            `navigate: URL "${resolved}" has no hostname`,
            { url: resolved, reason: InvalidUrlReason.InvalidHostname }
        );
    }
    if(!HOSTNAME_CHAR_RE.test(host)) {
        throw new InvalidUrlError(
            `navigate: hostname "${host}" contains invalid characters`,
            { url: resolved, reason: InvalidUrlReason.InvalidHostname, hostname: host }
        );
    }

    // RFC-6761 reserved-TLD check. Case-insensitive suffix match against the
    // hostname (which is already lowercased by `URL` on the host portion).
    const lowerHost = host.toLowerCase();
    for(const tld of RESERVED_TLDS) {
        if(lowerHost === tld.slice(1) || lowerHost.endsWith(tld)) {
            throw new InvalidUrlError(
                `navigate: hostname "${host}" uses the reserved TLD "${tld}" (RFC 6761)`,
                { url: resolved, reason: InvalidUrlReason.ReservedTld, hostname: host, tld }
            );
        }
    }

    // IP-literal range check: if it looks like a dotted-quad IPv4 but isn't
    // valid, reject with `invalid_ip_literal`. Bracketed IPv6 forms
    // (`[::1]`) are passed through — `URL` already validates them.
    if(looksLikeIpv4Attempt(host) && !isValidIpv4Literal(host)) {
        throw new InvalidUrlError(
            `navigate: "${host}" is not a valid IPv4 literal`,
            { url: resolved, reason: InvalidUrlReason.InvalidIpLiteral, hostname: host }
        );
    }

    return resolved;
}

/**
 * Resolve a user-supplied URL string into the value `browser.tabs.update` will
 * accept. The special tokens `"forward"` and `"back"` are passed through
 * unchanged; the caller routes those to history APIs.
 */
export function resolveUrl(input: string): string {
    if(input === '') {
        return input;
    }
    if(PROTOCOL_RE.test(input)) {
        return input;
    }
    if(RELATIVE_PREFIX_RE.test(input)) {
        return input;
    }
    return `https://${input}`;
}

function parseParams(params: unknown): NavigateParams {
    if(!isObject(params)) {
        throw new InvalidParamsError('navigate: params must be an object');
    }
    const { url, tabId } = params;
    if(typeof url !== 'string' || url === '') {
        throw new InvalidParamsError('navigate: url must be a non-empty string', { received: url });
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('navigate: tabId must be an integer', { received: tabId });
    }
    return { url, tabId };
}

/**
 * Positive existence probe. Calls `browser.tabs.get(tabId)` BEFORE any
 * mutating navigation API and throws {@link TabNotFoundError} (→ wire
 * `tab_not_found`) if the tab is gone.
 *
 * This replaces the previous message-matching approach (`/no tab with id/i`
 * against the rejection of the mutating call). That regex is a Chrome-ism:
 * Safari rejects an unknown tabId with a DIFFERENT message (e.g. "Extension
 * does not have access to this frame"), which failed the regex and surfaced
 * as the non-recoverable `internal_error`. A positive existence check is
 * browser-message-agnostic, so the recoverable `tab_not_found` path the tool
 * description promises fires on both engines.
 *
 * A `get` that resolves to `undefined`/no-id (some polyfills resolve rather
 * than reject for an absent tab) is treated as "not found" too. A TOCTOU
 * window — the tab closing between this probe and the subsequent mutating
 * call — is accepted: worst case the mutate rejects untyped, which is the
 * same best-effort surface every other handler carries.
 */
async function assertTabExists(browser: NavigateBrowserApi, tabId: number): Promise<{ url?: string }> {
    let tab: { id?: number, url?: string } | null | undefined;
    try {
        tab = await browser.tabs.get(tabId);
    } catch{
        throw new TabNotFoundError(`navigate: tab ${tabId.toString()} not found`, { tabId });
    }
    if(tab === undefined || tab === null) {
        throw new TabNotFoundError(`navigate: tab ${tabId.toString()} not found`, { tabId });
    }
    return tab;
}

/**
 * True when navigating from `current` to `target` stays in the same document:
 * a fragment navigation (HTML "navigate to a fragment": the target has a
 * fragment and equals the current URL apart from fragments). No new document
 * loads, so there is nothing to wait for and the page's refs stay valid. An
 * unknown current URL counts only a bare `#…` target as same-document.
 */
export function isSameDocumentNavigation(target: string, current: string | undefined): boolean {
    if(target.startsWith('#')) {
        return true;
    }
    if(current === undefined) {
        return false;
    }
    let next: string;
    let now: string;
    try {
        next = new URL(target, current).href;
        now = new URL(current).href;
    } catch{
        return false;
    }
    return next.includes('#') && next.split('#')[0] === now.split('#')[0];
}

/**
 * Run `go` (the navigation call) with a load wait armed before it, and return
 * `result` once the new document has loaded. A load that timed out, or a tab
 * closed mid-load, adds `waitedForLoad: false`. A navigation that produced no
 * tab event at all is passed to `onNoLoad`, which returns the result or throws.
 */
async function navigateAndWait(
    browser:  NavigateBrowserApi,
    go:       () => Promise<unknown>,
    result:   NavigateResult,
    onNoLoad: () => NavigateResult
): Promise<NavigateResult> {
    const watch = armTabLoadWait(result.tabId, browser);
    try {
        await go();
    } catch (err) {
        watch.cancel();
        throw err;
    }
    const loaded = await watch.wait();
    if(loaded.ok) {
        return result;
    }
    return loaded.reason === 'no_load_event' ? onNoLoad() : { ...result, waitedForLoad: false };
}

export function buildNavigateHandler(browser: NavigateBrowserApi): (params: unknown) => Promise<NavigateResult> {
    return async (rawParams: unknown): Promise<NavigateResult> => {
        const { url, tabId } = parseParams(rawParams);
        if(url === 'forward' || url === 'back') {
            await assertTabExists(browser, tabId);
            const result = { tabId, url };
            const go = url === 'forward'
                ? () => browser.tabs.goForward(tabId)
                : () => browser.tabs.goBack(tabId);
            // A history step with no load event (a same-document entry, or no
            // entry to go to) loads nothing: the page is current as it is.
            return navigateAndWait(browser, go, result, () => result);
        }
        const resolved = resolveUrl(url);
        // H-03: Pre-validate the URL BEFORE handing it to `tabs.update`.
        // A bogus URL passed straight to Safari sat in "navigation queued"
        // until the 30 s mailbox timeout fired.
        const validated = validateNavigationUrl(resolved);
        const tab = await assertTabExists(browser, tabId);
        const result = { tabId, url: validated };
        if(isSameDocumentNavigation(validated, tab.url)) {
            await browser.tabs.update(tabId, { url: validated });
            return result;
        }
        return navigateAndWait(browser, () => browser.tabs.update(tabId, { url: validated }), result, () => {
            throw new InvalidUrlError(
                'navigate: tab did not begin loading within the short pre-check window; URL is likely invalid',
                { url: validated, reason: InvalidUrlReason.NoLoadEvent }
            );
        });
    };
}
