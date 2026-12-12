/**
 * e2e tool suite — `read_console_messages` + `read_network_requests`
 * (the `ext-drains` module).
 *
 * Both tools drain a per-tab capture buffer the extension fills as the page
 * runs. The fixtures (`/console`, `/network`) emit known markers at load time,
 * so each test reads a tab whose ONE load produced them, polls until the
 * page-load side effects have landed in the buffer, then drains and asserts on
 * those markers.
 *
 * Reading does not empty a buffer, so the cases that only read share one
 * loaded page per fixture (`harness/shared-page.ts`). Kept on their own tab:
 * `clear:true` (it empties the buffer the others read), the `*.foo.com`
 * excludeHosts case (it adds requests to hosts other than the fixture's,
 * which the literal-host case requires to be absent), and the cross-domain
 * navigation case (it navigates). The shared /network page's `limit:1` case
 * adds one request to the fixture's own host; no other case's assertion
 * depends on its absence.
 *
 * Wire-shape facts these tests are built to (see
 * `src/extension/drains/handlers.ts`):
 *   - `read_console_messages` → `{ messages: Entry[], cleared: boolean }`,
 *     each entry `{ t, level, args: unknown[], url?, stack? }`. Params:
 *     `tabId` (req), `pattern`, `onlyErrors`, `limit`, `clear`.
 *   - `read_network_requests` → `{ requests: Entry[], cleared: boolean }`,
 *     each entry `{ t, type: 'fetch'|'xhr', method, url, status?, … }`.
 *     Params: `tabId` (req), `urlPattern`, `excludeHosts`, `limit`, `clear`.
 *   - `pattern` is a regex (the tool's `pattern` description). On Safari it
 *     is matched in an
 *     off-thread worker (`regex-worker.js`); a valid pattern must filter. The
 *     `not_supported` / `regex_worker` degradation exists for a runtime with
 *     no worker at all, which the shipped extension on Safari is not, so the
 *     pattern case requires success.
 *   - `limit: N` keeps the N MOST RECENT entries (both tools' `limit`
 *     descriptions).
 *   - Buffers PERSIST across navigation, including cross-domain (both tools'
 *     descriptions), and bleed between cases sharing a tab, so a case that
 *     changes a buffer in a way another case's assertion depends on opens
 *     its own tab via `withTab`.
 *   - `read_network_requests` is PAGE-INITIATED-ONLY: only the page's own
 *     `fetch`/`XHR` are captured — never the document/image subresource loads.
 *
 * The only page interaction is `navigate` + `javascript_tool` (read-backs,
 * and firing extra page requests) through the harness helpers.
 */

import { expect } from 'bun:test';
import {
    expectOk,
    pollUntil,
    readBackString
} from '../harness/assertions';
import {
    gatedDescribe,
    gatedIt,
    getBaseUrl,
    getClient,
    withTab
} from '../harness/context';
import { sharedPage } from '../harness/shared-page';

/** Per-call poll budget — generous for worker cold-launch + accept backoff. */
const POLL = { timeoutMs: 45_000, intervalMs: 500 } as const;

/** The console fixture's four load-time markers, keyed by expected level. */
const CONSOLE_MARKERS = [
    { marker: 'E2E_LOG marker', level: 'log' },
    { marker: 'E2E_INFO', level: 'info' },
    { marker: 'E2E_WARN', level: 'warn' },
    { marker: 'E2E_ERROR boom', level: 'error' },
] as const;

/** One drained console entry (narrow mirror of the handler's wire shape). */
interface ConsoleEntry {
    level: string
    args:  unknown[]
}

/** One drained network entry (narrow mirror of the handler's wire shape). */
interface NetworkEntry {
    type:             string
    method:           string
    url:              string
    status?:          number
    error?:           string
    responseHeaders?: Record<string, string>
    responseBody?:    string
}

/** A console-drain result payload. */
interface ConsoleResult {
    messages: ConsoleEntry[]
    cleared:  boolean
}

/** Join one entry's `args` the way the handler's pattern matcher does. */
function joinArgs(entry: ConsoleEntry): string {
    return entry.args.map(String).join(' ');
}

/** True when any entry's joined args contain `needle`. */
function anyEntryHas(entries: readonly ConsoleEntry[], needle: string): boolean {
    return entries.some(entry => joinArgs(entry).includes(needle));
}

/** Count entries whose joined args contain `needle`. */
function countEntriesWith(entries: readonly ConsoleEntry[], needle: string): number {
    return entries.filter(entry => joinArgs(entry).includes(needle)).length;
}

/** Narrow an `expectOk` payload to the console-drain result shape (fails on any other shape). */
function consoleResult(data: unknown): ConsoleResult {
    const d = data as { messages?: unknown, cleared?: unknown };
    if(!Array.isArray(d.messages) || typeof d.cleared !== 'boolean') {
        throw new TypeError(`read_console_messages result is not { messages[], cleared }: ${JSON.stringify(data)}`);
    }
    return { messages: d.messages as ConsoleEntry[], cleared: d.cleared };
}

/** Narrow an `expectOk` payload to the network-drain `requests` array (fails on any other shape). */
function networkRequests(data: unknown): NetworkEntry[] {
    const requests = (data as { requests?: unknown }).requests;
    if(!Array.isArray(requests)) {
        throw new TypeError(`read_network_requests result has no requests[]: ${JSON.stringify(data)}`);
    }
    return requests as NetworkEntry[];
}

/**
 * `pollUntil` wrapper that keeps the resolved type NON-nullable.
 *
 * `pollUntil` treats a falsy return as "keep polling" and only ever resolves
 * with a truthy value, but its generic `T` widens to include the `undefined`
 * sentinel the predicate returns while waiting. This wrapper pins `T` to the
 * value type and re-narrows after the (guaranteed-truthy) resolve, so callers
 * get `T` rather than `T | undefined`.
 */
async function pollFor<T>(predicate: () => Promise<T | undefined>): Promise<T> {
    const value = await pollUntil(predicate, POLL);
    if(value === undefined) {
        // Unreachable: pollUntil resolves only on a truthy value or throws.
        throw new Error('pollFor: predicate resolved undefined');
    }
    return value;
}

// ─── Drain helpers (module-level so the test bodies stay shallow) ─────────────

/** Drain the tab's console buffer (optionally filtered) and return the result. */
async function drainConsole(tabId: number, args: object = {}): Promise<ConsoleResult> {
    const res = await getClient().callTool('read_console_messages', { tabId, ...args });
    return consoleResult(expectOk(res));
}

/** Drain the tab's network buffer (optionally filtered) and return the entries. */
async function drainNetwork(tabId: number, args: object = {}): Promise<NetworkEntry[]> {
    const res = await getClient().callTool('read_network_requests', { tabId, ...args });
    return networkRequests(expectOk(res));
}

/**
 * Navigate `tabId` to `url`, then poll a read-back expression until the page is
 * ready. `navigate` returns once the page has loaded (or after its 10 s wait,
 * with `waitedForLoad: false`), and the poll covers that slow case and any
 * script that runs after load;
 * `readyExpr` must evaluate to the string "ready" when the page is done.
 */
async function navigateAndWait(tabId: number, url: string, readyExpr: string): Promise<void> {
    expectOk(await getClient().callTool('navigate', { url, tabId }));
    await pollUntil(() => readBackString(tabId, readyExpr), POLL);
}

/** Ready expression: the document has finished loading. */
const DOC_COMPLETE = 'document.readyState === "complete" ? "ready" : ""';
/** Ready expression: the /network fixture's two requests have both settled. */
const NET_DONE = 'window.__e2eNetDone === true ? "ready" : ""';

/** Poll the console drain until every CONSOLE_MARKER is buffered. */
function pollUntilConsoleReady(tabId: number): Promise<ConsoleEntry[]> {
    return pollFor(async () => {
        const { messages } = await drainConsole(tabId);
        const haveAll = CONSOLE_MARKERS.every(m => anyEntryHas(messages, m.marker));
        return haveAll ? messages : undefined;
    });
}

/** Poll the network drain until both the fetch and the XHR are captured. */
function pollUntilNetworkReady(tabId: number): Promise<NetworkEntry[]> {
    return pollFor(async () => {
        const requests = await drainNetwork(tabId);
        const haveFetch = requests.some(r => r.url.includes('E2E_FETCH'));
        const haveXhr = requests.some(r => r.url.includes('E2E_XHR'));
        return haveFetch && haveXhr ? requests : undefined;
    });
}

/**
 * Extract the bare HOSTNAME (no port) from a URL string (e.g. "127.0.0.1").
 * Used to build a loopback-literal excludeHosts entry from the runtime base URL.
 *
 * MUST be `.hostname`, NOT `.host`: the `read_network_requests` contract
 * documents `excludeHosts` entries as literal *hostnames* (e.g.
 * `"doubleclick.net"`, never `"doubleclick.net:443"`), and the handler matches
 * against `new URL(entry.url).hostname` — port-stripped (`handlers.ts`
 * `extractHost`). `.host` would yield `"127.0.0.1:PORT"`, which the recorder's
 * port-stripped hostname (`"127.0.0.1"`) never equals, so the literal-host
 * exclusion would silently match nothing.
 */
function hostFromUrl(url: string): string {
    return new URL(url).hostname;
}

/** The fixture server's port (from the runtime base URL). */
function fixturePort(): string {
    return new URL(getBaseUrl()).port;
}

/**
 * Fire extra page-initiated `fetch`es to `urls` from the page itself (MAIN
 * world, so the page's capture shim records them). Failures (e.g. a host that
 * does not resolve) are swallowed by the page: the shim records a failed
 * request too, with its `error`.
 */
async function firePageFetches(tabId: number, urls: readonly string[]): Promise<void> {
    const calls = urls.map(url => `fetch(${JSON.stringify(url)}).catch(function () { return 0; })`).join(', ');
    expect(await readBackString(tabId, `(${calls}, "fired")`)).toBe('fired');
}

/**
 * True iff `url`'s `tag` query parameter is exactly `tag`. Exact, not a
 * substring: `E2E_SUB_A` must not match the apex request tagged `E2E_SUB_APEX`.
 */
function hasTag(url: string, tag: string): boolean {
    try {
        return new URL(url).searchParams.get('tag') === tag;
    } catch{
        return false;
    }
}

/** True iff any of `urls` is tagged exactly `tag` ({@link hasTag}). */
function anyTagged(urls: readonly string[], tag: string): boolean {
    return urls.some(url => hasTag(url, tag));
}

/** Poll the network drain until it holds an entry tagged (exactly) each of `tags`. */
function pollUntilRequestsWith(tabId: number, tags: readonly string[]): Promise<NetworkEntry[]> {
    return pollFor(async () => {
        const requests = await drainNetwork(tabId);
        const urls = requests.map(r => r.url);
        return tags.every(tag => anyTagged(urls, tag)) ? requests : undefined;
    });
}

/** The value of header `name` (case-insensitive), or `undefined`. */
function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    if(headers === undefined) {
        return undefined;
    }
    const key = Object.keys(headers).find(k => k.toLowerCase() === name);
    return key === undefined ? undefined : headers[key];
}

/** The /network fixture's fetch entry (fails when absent). */
function fetchEntryOf(entries: readonly NetworkEntry[]): NetworkEntry {
    const entry = entries.find(r => r.url.includes('E2E_FETCH'));
    if(entry === undefined) {
        throw new Error(`no E2E_FETCH entry in ${JSON.stringify(entries.map(r => r.url))}`);
    }
    return entry;
}

gatedDescribe('drains: read_console_messages on one /console page', () => {
    const page = sharedPage({ path: '/console?group=console', title: 'E2E Console' });

    gatedIt('captures log/info/warn/error entries with the E2E_* markers', async () => {
        await page.run(async (tabId) => {
            const entries = await pollUntilConsoleReady(tabId);

            // Each expected marker is present on an entry carrying the matching
            // level (log / info / warn / error).
            for(const { marker, level } of CONSOLE_MARKERS) {
                const hit = entries.find(entry => joinArgs(entry).includes(marker));
                expect(hit).toBeDefined();
                expect(hit?.level).toBe(level);
            }
        });
    });

    gatedIt('onlyErrors returns just the error entry (E2E_ERROR boom)', async () => {
        await page.run(async (tabId) => {
            // Wait for the full buffer first, then read with onlyErrors.
            await pollUntilConsoleReady(tabId);
            const { messages } = await drainConsole(tabId, { onlyErrors: true });

            // Every returned entry is level 'error', the error marker is present,
            // and the non-error markers do NOT leak through the filter.
            expect(messages.length).toBeGreaterThan(0);
            expect(messages.every(entry => entry.level === 'error')).toBe(true);
            expect(anyEntryHas(messages, 'E2E_ERROR boom')).toBe(true);
            expect(anyEntryHas(messages, 'E2E_LOG')).toBe(false);
            expect(anyEntryHas(messages, 'E2E_WARN')).toBe(false);
        });
    });

    gatedIt('limit:1 returns the most recent entry (E2E_ERROR boom, logged last)', async () => {
        await page.run(async (tabId) => {
            // Ensure the full buffer is populated before applying a limit, so a
            // one-entry result reflects the param effect, not capture timing.
            await pollUntilConsoleReady(tabId);

            const { messages } = await drainConsole(tabId, { limit: 1 });

            // The tail slice keeps the newest entry: the fixture logs
            // log → info → warn → error, so it is the error line.
            expect(messages).toHaveLength(1);
            expect(messages[0]?.level).toBe('error');
            expect(anyEntryHas(messages, 'E2E_ERROR boom')).toBe(true);
        });
    });

    gatedIt('pattern is a regex filter: keeps the matching entries and drops the rest', async () => {
        await page.run(async (tabId) => {
            // Ensure the buffer is populated first, so a pattern-empty result can
            // only mean "filtered out", not "not yet captured".
            await pollUntilConsoleReady(tabId);

            // An alternation, so only a regex match (not a substring match)
            // keeps both the warn and the error line.
            const { messages } = await drainConsole(tabId, { pattern: 'E2E_(WARN|ERROR)' });
            expect(messages.every(entry => /E2E_(?:WARN|ERROR)/.test(joinArgs(entry)))).toBe(true);
            expect(anyEntryHas(messages, 'E2E_WARN')).toBe(true);
            expect(anyEntryHas(messages, 'E2E_ERROR boom')).toBe(true);
            expect(anyEntryHas(messages, 'E2E_LOG')).toBe(false);
            expect(anyEntryHas(messages, 'E2E_INFO')).toBe(false);
        });
    });
});

gatedDescribe('drains: read_console_messages', () => {
    // Its own tab: it empties the buffer the shared /console page's cases read.
    gatedIt('clear:true reports cleared and a follow-up read drops the entries', async () => {
        await withTab(async (tabId) => {
            await navigateAndWait(tabId, `${getBaseUrl()}/console`, DOC_COMPLETE);
            await pollUntilConsoleReady(tabId);

            // Read WITH clear:true — the result reports cleared and carries the
            // snapshot that was discarded.
            const cleared = await drainConsole(tabId, { clear: true });
            expect(cleared.cleared).toBe(true);
            const before = countEntriesWith(cleared.messages, 'E2E_');
            expect(before).toBeGreaterThan(0);

            // The buffer was discarded, and the page logs only at load time:
            // nothing remains.
            const after = await drainConsole(tabId);
            expect(after.cleared).toBe(false);
            expect(after.messages).toEqual([]);
        });
    });
});

gatedDescribe('drains: read_network_requests on one /network page', () => {
    // The /network fixture fires one fetch + one XHR at load and sets
    // window.__e2eNetDone once both settle: the page is ready on that flag.
    const page = sharedPage({ path: '/network?group=network', title: 'E2E Network', ready: 'window.__e2eNetDone === true' });

    gatedIt('captures the page-initiated fetch and XHR to /echo', async () => {
        await page.run(async (tabId) => {
            const requests = await pollUntilNetworkReady(tabId);

            const fetchEntry = requests.find(r => r.url.includes('E2E_FETCH'));
            const xhrEntry = requests.find(r => r.url.includes('E2E_XHR'));

            // Both captured, GET, 200, hitting the /echo route with the right tag.
            expect(fetchEntry).toBeDefined();
            expect(fetchEntry?.type).toBe('fetch');
            expect(fetchEntry?.method).toBe('GET');
            expect(fetchEntry?.url).toContain('/echo?tag=E2E_FETCH');
            expect(fetchEntry?.status).toBe(200);

            expect(xhrEntry).toBeDefined();
            expect(xhrEntry?.type).toBe('xhr');
            expect(xhrEntry?.method).toBe('GET');
            expect(xhrEntry?.url).toContain('/echo?tag=E2E_XHR');
            expect(xhrEntry?.status).toBe(200);
        });
    });

    gatedIt('urlPattern filters to only the matching fetch', async () => {
        await page.run(async (tabId) => {
            // Wait until both requests are buffered (un-filtered), so a filtered
            // result reflects the urlPattern and not capture timing.
            await pollUntilNetworkReady(tabId);

            const filtered = await drainNetwork(tabId, { urlPattern: 'E2E_FETCH' });

            // Only the fetch matches the substring; the XHR (E2E_XHR) is excluded.
            expect(filtered.length).toBeGreaterThan(0);
            expect(filtered.every(r => r.url.includes('E2E_FETCH'))).toBe(true);
            expect(filtered.some(r => r.url.includes('E2E_XHR'))).toBe(false);
        });
    });

    gatedIt('details enum: all has headers + body, headers drops the body, none drops both', async () => {
        // The Safari `details` param: "all" (default) returns responseHeaders
        // and responseBody, "headers" omits responseBody, "none" omits both.
        // The /echo route is same-origin, answers JSON with a Content-Type,
        // and echoes the request's tag in its body.
        await page.run(async (tabId) => {
            await pollUntilNetworkReady(tabId);

            // ── details:'all' ── the fetch's body carries the echoed marker,
            // and its headers include the content type.
            const all = fetchEntryOf(await drainNetwork(tabId, { details: 'all' }));
            expect(all.responseBody).toContain('E2E_FETCH');
            expect(headerValue(all.responseHeaders, 'content-type')).toContain('application/json');

            // ── details:'headers' ── headers kept, body dropped.
            const headers = fetchEntryOf(await drainNetwork(tabId, { details: 'headers' }));
            expect(headerValue(headers.responseHeaders, 'content-type')).toContain('application/json');
            expect(headers.responseBody).toBeUndefined();

            // ── details:'none' ── both dropped, on every entry.
            const noneEntries = await drainNetwork(tabId, { details: 'none' });
            fetchEntryOf(noneEntries);
            for(const entry of noneEntries) {
                expect(entry.responseHeaders).toBeUndefined();
                expect(entry.responseBody).toBeUndefined();
            }
        });
    });

    gatedIt('excludeHosts: bare-* sentinel drops all; literal-host drops loopback entries', async () => {
        // L-06 `excludeHosts` param: documented host-block list with bare-*
        // everything-wildcard support. Asserts two distinct filter arms:
        //   1. ["*"]          — matches every host, result must be empty.
        //   2. [<loopback>]   — literal loopback host, /echo entries excluded.
        await page.run(async (tabId) => {
            const captured = await pollUntilNetworkReady(tabId);
            expect(captured.length).toBeGreaterThan(0);

            // ── bare-* everything-wildcard ──
            const starFiltered = await drainNetwork(tabId, { excludeHosts: ['*'] });
            expect(starFiltered).toEqual([]);

            // ── literal loopback host ──
            const loopbackHost = hostFromUrl(getBaseUrl());
            const hostFiltered = await drainNetwork(tabId, { excludeHosts: [loopbackHost] });
            // All captured entries are requests TO the loopback fixture server,
            // so the literal-host filter must drop ALL of them too.
            expect(hostFiltered).toEqual([]);
        });
    });

    gatedIt('limit:1 returns the most recent request', async () => {
        // The `limit` description: `limit: N` returns the N most recent requests. The
        // fixture's own fetch + XHR settle in either order, so a third request
        // is made after both are captured: it is the newest.
        await page.run(async (tabId) => {
            await pollUntilNetworkReady(tabId);
            await firePageFetches(tabId, [`${getBaseUrl()}/echo?tag=E2E_LAST`]);
            await pollUntilRequestsWith(tabId, ['E2E_LAST']);

            const one = await drainNetwork(tabId, { limit: 1 });
            expect(one).toHaveLength(1);
            expect(one[0]?.url).toContain('/echo?tag=E2E_LAST');
        });
    });
});

gatedDescribe('drains: read_network_requests', () => {
    // Its own tab: its requests to other hosts would break the shared /network
    // page's literal-host excludeHosts case, which needs every entry on the
    // fixture's host.
    gatedIt('excludeHosts "*.foo.com" form drops every subdomain but not the apex (case-insensitive)', async () => {
        // The documented left-anchored wildcard. The page fetches /echo on two
        // subdomains and on the apex of `e2e-sub.localhost` (served by the
        // fixture server when `*.localhost` resolves to loopback; recorded as
        // a failed request with its `error` when it does not — the entry's
        // hostname is what the filter matches either way).
        await withTab(async (tabId) => {
            await navigateAndWait(tabId, `${getBaseUrl()}/network`, NET_DONE);
            await pollUntilNetworkReady(tabId);
            const port = fixturePort();
            await firePageFetches(tabId, [
                `http://a.e2e-sub.localhost:${port}/echo?tag=E2E_SUB_A`,
                `http://b.c.e2e-sub.localhost:${port}/echo?tag=E2E_SUB_BC`,
                `http://e2e-sub.localhost:${port}/echo?tag=E2E_SUB_APEX`,
            ]);
            await pollUntilRequestsWith(tabId, ['E2E_SUB_A', 'E2E_SUB_BC', 'E2E_SUB_APEX']);

            const kept = await drainNetwork(tabId, { excludeHosts: ['*.E2E-SUB.localhost'] });
            const urls = kept.map(r => r.url);
            const keptTags = ['E2E_SUB_A', 'E2E_SUB_BC', 'E2E_SUB_APEX', 'E2E_FETCH', 'E2E_XHR']
                .map(tag => [tag, anyTagged(urls, tag)]);
            expect({ keptTags, urls }).toEqual({
                keptTags: [['E2E_SUB_A', false], ['E2E_SUB_BC', false], ['E2E_SUB_APEX', true], ['E2E_FETCH', true], ['E2E_XHR', true]],
                urls,
            });
        });
    });

    // Its own tab: it navigates.
    gatedIt('the buffer persists across a cross-domain navigation', async () => {
        // The tool description: entries from before a navigation (including
        // cross-domain) stay readable until cleared (or the tab closes).
        // 127.0.0.1 → localhost is a different host on the same fixture server.
        await withTab(async (tabId) => {
            await navigateAndWait(tabId, `${getBaseUrl()}/network`, NET_DONE);
            await pollUntilNetworkReady(tabId);

            const otherHost = `http://localhost:${fixturePort()}/basic`;
            await navigateAndWait(tabId, otherHost, 'location.hostname === "localhost" && document.title === "E2E Basic Page" ? "ready" : ""');

            const after = await drainNetwork(tabId);
            expect(after.some(r => r.url.includes('E2E_FETCH'))).toBe(true);
            expect(after.some(r => r.url.includes('E2E_XHR'))).toBe(true);
        });
    });
});
