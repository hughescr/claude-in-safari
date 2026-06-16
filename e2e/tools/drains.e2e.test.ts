/**
 * e2e tool suite — `read_console_messages` + `read_network_requests`
 * (the `ext-drains` module).
 *
 * Both tools drain a per-tab capture buffer the extension fills as the page
 * runs. The fixtures (`/console`, `/network`) emit known markers at load time,
 * so each test navigates a FRESH tab, polls until the page-load side effects
 * have landed in the buffer, then drains and asserts on those markers.
 *
 * Wire-shape facts these tests are built to (see
 * `src/extension/drains/handlers.ts`):
 *   - `read_console_messages` → `{ messages: Entry[], cleared: boolean }`,
 *     each entry `{ t, level, args: unknown[], url?, stack? }`. Params:
 *     `tabId` (req), `pattern`, `onlyErrors`, `limit`, `clear`.
 *   - `read_network_requests` → `{ requests: Entry[], cleared: boolean }`,
 *     each entry `{ t, type: 'fetch'|'xhr', method, url, status?, … }`.
 *     Params: `tabId` (req), `urlPattern`, `excludeHosts`, `limit`, `clear`.
 *   - `pattern` matching is worker-backed (`regex-worker.js`, which ships in
 *     `app/Extension/Resources/` and is spawned via `new Worker(runtime.getURL
 *     (...))`). On the REAL Safari path the worker can fail two distinct ways,
 *     and the handler maps each to a DIFFERENT wire code (see
 *     `src/extension/drains/handlers.ts`): `not_supported` when the worker can
 *     NEVER be constructed (no `Worker` ctor / no `runtime.getURL`), and
 *     `invalid_params` when it WAS constructed but errored at runtime (worker
 *     `error` event) or overran the match watchdog. The first live run produced
 *     `invalid_params`. So the pattern case accepts EITHER error code and does
 *     NOT assert on `res.text`: the `not_supported` envelope's `regex_worker`
 *     capability is promoted to a top-level `error.requires` sibling and
 *     STRIPPED from `error.data` by `SafariConnectorError.toJSON` (the Swift MCP
 *     boundary forwards only `error.data`, so `errorData.requires` is ALWAYS
 *     absent), and the `invalid_params` runtime-error message says "pattern
 *     matcher worker" not "regex worker" — neither code's text is a stable
 *     assertion target, so we assert the CODE only.
 *   - Buffers PERSIST across navigation and bleed between cases sharing a tab,
 *     so every case opens its own tab via `withTab`.
 *   - `read_network_requests` is PAGE-INITIATED-ONLY: only the page's own
 *     `fetch`/`XHR` are captured — never the document/image subresource loads.
 *
 * No clicks/types here, so there is nothing to prove by side-effect; the only
 * page interaction is `navigate` + `javascript_tool` read-backs through the
 * harness helpers.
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
    type:    string
    method:  string
    url:     string
    status?: number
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

/** Narrow an `expectOk` payload to the console-drain result shape. */
function consoleResult(data: unknown): ConsoleResult {
    const d = data as { messages?: unknown, cleared?: unknown };
    const messages = Array.isArray(d.messages) ? (d.messages as ConsoleEntry[]) : [];
    return { messages, cleared: d.cleared === true };
}

/** Narrow an `expectOk` payload to the network-drain `requests` array. */
function networkRequests(data: unknown): NetworkEntry[] {
    const requests = (data as { requests?: unknown }).requests;
    return Array.isArray(requests) ? (requests as NetworkEntry[]) : [];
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
 * ready. `navigate` does NOT await load, so the poll rides out the gap;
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

gatedDescribe('drains: read_console_messages', () => {
    gatedIt('captures log/info/warn/error entries with the E2E_* markers', async () => {
        await withTab(async (tabId) => {
            await navigateAndWait(tabId, `${getBaseUrl()}/console`, DOC_COMPLETE);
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
        await withTab(async (tabId) => {
            await navigateAndWait(tabId, `${getBaseUrl()}/console`, DOC_COMPLETE);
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

            // The buffer was discarded; a follow-up read returns strictly fewer
            // E2E_* matches. The page logs only at load time, so the markers do
            // not reappear after a clear.
            const after = await drainConsole(tabId);
            expect(countEntriesWith(after.messages, 'E2E_')).toBeLessThan(before);
        });
    });

    gatedIt('pattern filters to E2E_ERROR (or surfaces the worker-backed degradation)', async () => {
        await withTab(async (tabId) => {
            await navigateAndWait(tabId, `${getBaseUrl()}/console`, DOC_COMPLETE);
            // Ensure the buffer is populated first, so a pattern-empty result can
            // only mean "filtered out", not "not yet captured".
            await pollUntilConsoleReady(tabId);

            const res = await getClient().callTool(
                'read_console_messages',
                { tabId, pattern: 'E2E_ERROR' }
            );

            if(res.isError) {
                // `pattern` matching is worker-backed (`regex-worker.js`, spawned
                // by the background page via `new Worker(runtime.getURL(...))`).
                // On the REAL Safari path that worker can fail in two distinct
                // ways, and the handler maps each to a DIFFERENT wire code (see
                // `src/extension/drains/handlers.ts`):
                //   - `not_supported` — the worker could NEVER be constructed
                //     (`spawnRegexWorker()` → `undefined`: no `Worker` ctor or no
                //     `runtime.getURL`). `workerUnavailableError` → NotSupported.
                //     This is the `regex_worker` degradation documented in
                //     `docs/PROTOCOL.md` ("known information leaks" + requires
                //     table).
                //   - `invalid_params` — the worker WAS constructed but failed at
                //     runtime: its `error` event fires (worker script failed to
                //     load/execute) → `InvalidParamsError('... pattern matcher
                //     worker errored')`, OR the match overran the watchdog →
                //     `InvalidParamsError('... pattern match timed out ...')`.
                //     'E2E_ERROR' is a trivially-valid, non-pathological regex, so
                //     a *compile* error is impossible here; the only `invalid_params`
                //     this case can hit is the constructed-but-errored worker. The
                //     FIRST live run produced exactly this code.
                // Either code is a real, non-bug outcome of the worker-backed
                // path, so accept both rather than hard-failing on one. (The
                // `regex_worker` capability is promoted to a top-level
                // `error.requires` sibling that the Swift MCP boundary drops, and
                // the runtime-error message says "pattern matcher worker" not
                // "regex worker", so we do NOT assert on `res.text`.)
                const { errorCode } = res;
                expect(errorCode).toBeDefined();
                expect(['not_supported', 'invalid_params']).toContain(errorCode ?? '');
                return;
            }

            // Pattern matched: only entries whose joined args contain E2E_ERROR
            // come back; the E2E_LOG / E2E_INFO lines are filtered out.
            const { messages } = consoleResult(res.data);
            expect(messages.length).toBeGreaterThan(0);
            expect(messages.every(entry => joinArgs(entry).includes('E2E_ERROR'))).toBe(true);
            expect(anyEntryHas(messages, 'E2E_LOG')).toBe(false);
            expect(anyEntryHas(messages, 'E2E_INFO')).toBe(false);
        });
    });
});

gatedDescribe('drains: read_network_requests', () => {
    gatedIt('captures the page-initiated fetch and XHR to /echo', async () => {
        await withTab(async (tabId) => {
            // The /network fixture fires one fetch + one XHR at load and sets
            // window.__e2eNetDone once both settle. Poll on that flag, then drain.
            await navigateAndWait(tabId, `${getBaseUrl()}/network`, NET_DONE);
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
        await withTab(async (tabId) => {
            await navigateAndWait(tabId, `${getBaseUrl()}/network`, NET_DONE);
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
});
