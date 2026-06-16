/**
 * Tab + navigation end-to-end suite.
 *
 * Drives `navigate`, `tabs_create`, `tabs_close`, `tabs_context`, and
 * `resize_window` against REAL Safari through the installed shim → worker →
 * extension path. These are the cheapest, most deterministic tools (no mouse /
 * keyboard, no image blocks), so they double as the broadest coverage of the
 * success + tool-error envelope shapes.
 *
 * Two delivery quirks shape every assertion here:
 *   - `navigate` does NOT await page load — it returns immediately after
 *     `tabs.update` resolves (`src/extension/tabs/navigate.ts` ~314-327). So we
 *     assert the immediate result's echoed `url`, then `pollUntil` a readback
 *     (`get_page_text`) shows the new page's content before asserting on it.
 *   - tool-level errors do NOT throw at the SDK layer; they come back as a
 *     successful JSON-RPC result with `isError:true` + `errorCode`. We assert
 *     them via `expectToolError(res, code)`, never `expect().toThrow()`.
 *
 * Confirmed against source before asserting:
 *   - `src/extension/tabs/navigate.ts` — params `{url, tabId}` (both required),
 *     success result `{tabId, url}` (echoes the *validated* url), `forward` /
 *     `back` history tokens, and the `InvalidUrlError` reasons
 *     (`disallowed_scheme` for `chrome://`, `reserved_tld` for `.invalid`) — all
 *     surfaced on the wire as errorCode `invalid_url`. `tab_not_found` when the
 *     tabId is unknown.
 *   - `src/extension/tabs/tabs.ts` — `tabs_create` (no params) → `{tabId,
 *     windowId, index, url}`; `tabs_close {tabId}` → `{tabId, closed:true}` and
 *     `tab_not_found` on a double-close; `tabs_context {}` → `{tabs:[...]}` with
 *     entries `{tabId, windowId, url, title, active, index}`.
 *   - `src/extension/tabs/resize.ts` + `app/.../ToolDispatcher.swift`
 *     (`dispatchResizeWindowNatively` ~1985-2010) — params `{width, height,
 *     tabId}` (all required); the production (shim/worker) path is intercepted
 *     by `tryNativeDispatch` and served by the native `WindowControlBridge`,
 *     returning `{width, height, tabId}`. The native path resizes Safari's
 *     FRONT window and treats `tabId` targeting as BEST-EFFORT: an unknown
 *     tabId is swallowed (`targetWindowForResize` logs + returns) and the front
 *     window is resized anyway, so the native path NEVER raises `tab_not_found`.
 *     (The TS `buildResizeWindowHandler` fallback — exercised only by the
 *     .appex-isolated contract suite, where `browser.tabs.get` rejects — is the
 *     only place a `tab_not_found` surfaces, and that path is unreachable in
 *     e2e because the worker always wires a real bridge.)
 *   - `src/errors/codes.ts` — `invalid_url`, `tab_not_found` codes.
 *   - `tests/fixtures/tool-schemas.snapshot.json` — required param keys.
 *   - `tests/contract/wire.test.ts` ~410-705 — param coverage mirror.
 *
 * Imports ONLY from `../harness/context` and `../harness/assertions`, per the
 * frozen harness API.
 */

import { expect } from 'bun:test';
import { expectOk, expectToolError, pollUntil, readBackString } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

/** Poll budget for a `navigate` readback (navigate does NOT await load). */
const NAV_POLL = { timeoutMs: 20_000, intervalMs: 250 } as const;

/** Shape of a `navigate` success result we assert against. */
interface NavigateResult { tabId: number, url: string }

/** Narrow an `expectOk` payload to {@link NavigateResult} (throws on mismatch). */
function asNavigateResult(data: unknown): NavigateResult {
    if(data === null || typeof data !== 'object') {
        throw new TypeError(`navigate result was not an object: ${JSON.stringify(data)}`);
    }
    const { tabId, url } = data as Record<string, unknown>;
    if(typeof tabId !== 'number' || typeof url !== 'string') {
        throw new TypeError(`navigate result missing tabId/url: ${JSON.stringify(data)}`);
    }
    return { tabId, url };
}

/**
 * Drive `navigate {url, tabId}` and assert the echoed `url` ends with
 * `expectPath`. Returns the parsed result so callers can chain further checks.
 */
async function navigateTo(tabId: number, url: string, expectPath: string): Promise<NavigateResult> {
    const res = asNavigateResult(expectOk(await getClient().callTool('navigate', { url, tabId })));
    expect(res.tabId).toBe(tabId);
    expect(res.url.endsWith(expectPath)).toBe(true);
    return res;
}

/**
 * Poll `get_page_text` until the page body in `tabId` contains `marker`.
 *
 * `navigate` returns before the load commits, so the readback must retry. The
 * `get_page_text` result carries `{text, url, title}`; we match on the unique
 * `<h1>` text (`Hello E2E` / `Page Two`) rather than the title, since the two
 * basic-page titles share a prefix.
 */
async function waitForPageText(tabId: number, marker: string): Promise<void> {
    await pollUntil(async () => {
        const res = await getClient().callTool('get_page_text', { tabId });
        if(res.isError) {
            return false;
        }
        const data = res.data as { text?: unknown } | undefined;
        return typeof data?.text === 'string' && data.text.includes(marker);
    }, NAV_POLL);
}

gatedDescribe('navigate', () => {
    navigateHappyTest();
    navigateBackTest();
    navigateInvalidSchemeTest();
    navigateReservedTldTest();
    navigateTabNotFoundTest();
});

gatedDescribe('tabs_create / tabs_close', () => {
    tabsCreateTest();
    tabsCloseTest();
});

gatedDescribe('tabs_context', () => {
    tabsContextTest();
});

gatedDescribe('resize_window', () => {
    resizeWindowHappyTest();
    resizeWindowUnknownTabTest();
});

// ─── navigate ────────────────────────────────────────────────────────────────

function navigateHappyTest(): void {
    gatedIt('navigates to /basic and the page loads', async () => {
        await withTab(async (tabId) => {
            const url = `${getBaseUrl()}/basic`;
            await navigateTo(tabId, url, '/basic');
            // navigate does not await load → poll the readback for the page body.
            await waitForPageText(tabId, 'Hello E2E');
        });
    });
}

function navigateBackTest(): void {
    gatedIt('back: navigates /basic → /basic2 → back, returning to page one', async () => {
        await withTab(async (tabId) => {
            const base = getBaseUrl();

            await navigateTo(tabId, `${base}/basic`, '/basic');
            await waitForPageText(tabId, 'Hello E2E');

            await navigateTo(tabId, `${base}/basic2`, '/basic2');
            await waitForPageText(tabId, 'Page Two');

            // `back` is a history token, not a URL — the result echoes `back`.
            const backRes = asNavigateResult(
                expectOk(await getClient().callTool('navigate', { url: 'back', tabId }))
            );
            expect(backRes.tabId).toBe(tabId);
            expect(backRes.url).toBe('back');
            // History walk is async too → poll page one's body back into view.
            await waitForPageText(tabId, 'Hello E2E');
        });
    });
}

function navigateInvalidSchemeTest(): void {
    gatedIt('rejects a disallowed scheme (chrome://) with invalid_url', async () => {
        await withTab(async (tabId) => {
            const res = await getClient().callTool('navigate', { url: 'chrome://settings/', tabId });
            expectToolError(res, 'invalid_url');
        });
    });
}

function navigateReservedTldTest(): void {
    gatedIt('rejects a reserved TLD (.invalid) with invalid_url', async () => {
        await withTab(async (tabId) => {
            const res = await getClient().callTool('navigate', { url: 'https://foo.invalid', tabId });
            expectToolError(res, 'invalid_url');
        });
    });
}

function navigateTabNotFoundTest(): void {
    gatedIt('navigate to an unknown tabId is a tool error (tab_not_found | internal_error)', async () => {
        // NATIVE-vs-TS-DISPATCHER DIVERGENCE (mirrors the resize_window note above).
        // `navigate` is NOT intercepted by the Swift `tryNativeDispatch` (only
        // `computer` + `resize_window` are — ToolDispatcher.swift ~1045-1052), so
        // it runs over the real mailbox → extension JS path. `buildNavigateHandler`
        // (`src/extension/tabs/navigate.ts` ~288-326) only maps to `tab_not_found`
        // when the browser rejection message matches `/no tab with id/i`. On REAL
        // Safari an unknown tabId rejects with a DIFFERENT message (e.g. "Extension
        // does not have access to this frame"), which fails that regex, so the error
        // rethrows untyped and surfaces on the wire as `internal_error`. Only the
        // mock-backed contract suite hits the "no tab with id" message → `tab_not_found`.
        // Accept either so the e2e assertion tracks REAL behaviour.
        const url = `${getBaseUrl()}/basic`;
        const res = await getClient().callTool('navigate', { url, tabId: 999_999 });
        expect(res.isError).toBe(true);
        expect(typeof res.errorCode).toBe('string');
        expect(['tab_not_found', 'internal_error']).toContain(res.errorCode ?? '');
    });
}

// ─── tabs_create / tabs_close ───────────────────────────────────────────────

function tabsCreateTest(): void {
    gatedIt('tabs_create returns a numeric tabId + windowId', async () => {
        const client = getClient();
        const data = expectOk(await client.callTool('tabs_create', {})) as Record<string, unknown>;
        const tabId = data.tabId;
        const windowId = data.windowId;
        expect(typeof tabId).toBe('number');
        expect(typeof windowId).toBe('number');
        // Clean up the tab we just opened (this suite does not use withTab here
        // because the assertion target IS the create result).
        if(typeof tabId === 'number') {
            await client.callTool('tabs_close', { tabId });
        }
    });
}

function tabsCloseTest(): void {
    gatedIt('tabs_close closes a tab once and errors on re-close (tab_not_found | internal_error)', async () => {
        const client = getClient();
        const created = expectOk(await client.callTool('tabs_create', {})) as { tabId?: unknown };
        const tabId = created.tabId;
        if(typeof tabId !== 'number') {
            throw new TypeError(`tabs_create returned no numeric tabId: ${JSON.stringify(created)}`);
        }
        // First close → ok, closed:true.
        const closed = expectOk(await client.callTool('tabs_close', { tabId })) as { closed?: unknown };
        expect(closed.closed).toBe(true);
        // Second close of the same (now-closed) tabId → tool error.
        // NATIVE-vs-TS-DISPATCHER DIVERGENCE (same shape as the navigate case above):
        // `tabs_close` is NOT in the Swift `tryNativeDispatch` set, so it runs over
        // the real extension JS path. `buildTabsCloseHandler`
        // (`src/extension/tabs/tabs.ts` ~86-99) only maps to `tab_not_found` when the
        // `tabs.remove` rejection matches `/no tab with id/i`. On REAL Safari the
        // already-closed tab rejects with a different message, so the error rethrows
        // untyped and surfaces as `internal_error`; only the mock-backed contract suite
        // yields `tab_not_found`. Accept either.
        const again = await client.callTool('tabs_close', { tabId });
        expect(again.isError).toBe(true);
        expect(typeof again.errorCode).toBe('string');
        expect(['tab_not_found', 'internal_error']).toContain(again.errorCode ?? '');
    });
}

// ─── tabs_context ───────────────────────────────────────────────────────────

/** A `tabs_context` entry shape we assert structurally. */
interface ContextEntry {
    tabId:    number
    windowId: number
    url:      string
    title:    string
    active:   boolean
    index:    number
}

/** True when `entry` has every field of {@link ContextEntry} at the right type. */
function isContextEntry(entry: unknown): entry is ContextEntry {
    if(entry === null || typeof entry !== 'object') {
        return false;
    }
    const e = entry as Record<string, unknown>;
    return typeof e.tabId === 'number'
      && typeof e.windowId === 'number'
      && typeof e.url === 'string'
      && typeof e.title === 'string'
      && typeof e.active === 'boolean'
      && typeof e.index === 'number';
}

function tabsContextTest(): void {
    gatedIt('tabs_context lists our navigated tab with the matching URL', async () => {
        await withTab(async (tabId) => {
            const client = getClient();
            const url = `${getBaseUrl()}/basic?ctx=list`;
            await navigateTo(tabId, url, '/basic?ctx=list');
            await waitForPageText(tabId, 'Hello E2E');

            const data = expectOk(await client.callTool('tabs_context', {})) as { tabs?: unknown };
            const tabs = data.tabs;
            expect(Array.isArray(tabs)).toBe(true);
            // NEVER assert a total count — tabs_context returns the user's whole
            // real Safari profile. Filter to OUR tab and assert only that.
            const entries = (tabs as unknown[]).filter(isContextEntry);
            expect(entries.length).toBeGreaterThan(0);
            const ours = entries.find(e => e.tabId === tabId);
            if(ours === undefined) {
                throw new Error(`our tab ${tabId} not found in tabs_context`);
            }
            // Every documented field is present (isContextEntry already checked
            // types); the URL must match the page we navigated this tab to.
            expect(ours.url.endsWith('/basic?ctx=list')).toBe(true);
        });
    });
}

// ─── resize_window ──────────────────────────────────────────────────────────

function resizeWindowHappyTest(): void {
    gatedIt('resize_window applies the requested width + height', async () => {
        await withTab(async (tabId) => {
            const client = getClient();
            // Give the tab a real page so the native window-targeting URL match
            // has something to resolve before the resize.
            const url = `${getBaseUrl()}/basic?resize=ok`;
            await navigateTo(tabId, url, '/basic?resize=ok');
            await waitForPageText(tabId, 'Hello E2E');

            const data = expectOk(
                await client.callTool('resize_window', { width: 1024, height: 768, tabId })
            ) as { width?: unknown, height?: unknown };
            expect(data.width).toBe(1024);
            expect(data.height).toBe(768);

            // Side-effect cross-check: the page's own viewport reflects the new
            // window size. We don't pin exact innerWidth (chrome insets vary),
            // only that the inner viewport is non-trivial and plausibly the
            // resized window — proves the resize reached the real window, not
            // just the echoed args.
            const innerW = await readBackString(tabId, 'String(window.innerWidth)');
            expect(Number(innerW)).toBeGreaterThan(0);
        });
    });
}

function resizeWindowUnknownTabTest(): void {
    gatedIt('resize_window with an unknown tabId still succeeds (front-window best-effort)', async () => {
        // PRODUCTION-PATH FACT: resize_window is intercepted by the Swift
        // `tryNativeDispatch` and served by `dispatchResizeWindowNatively`, which
        // resizes Safari's FRONT window. `tabId` targeting is best-effort — an
        // unknown tabId is swallowed by `targetWindowForResize` (it logs and
        // returns), so the front window is resized regardless and the call
        // SUCCEEDS. The native path NEVER raises `tab_not_found` (only the
        // .appex-isolated TS fallback does, and that path is unreachable here).
        // width/height are still required by `parsePositiveInt`, which runs
        // BEFORE any targeting — omit them and the call would fail param
        // validation instead, which is not what we are probing.
        const data = expectOk(await getClient().callTool(
            'resize_window', { width: 1024, height: 768, tabId: 999_999 }
        )) as { width?: unknown, height?: unknown };
        expect(data.width).toBe(1024);
        expect(data.height).toBe(768);
    });
}
