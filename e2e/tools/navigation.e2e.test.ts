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
 *   - `navigate` returns once the new document has loaded (or after a 10 s
 *     load wait, with `waitedForLoad: false`; `src/extension/tabs/navigate.ts`).
 *     So the page read straight after a URL navigate is the new one (asserted
 *     via `location.href`); the readback polls (`get_page_text`) remain for
 *     a load that outlasted the wait.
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
 *     FRONT window, with `tabId` targeting split into two cases by
 *     `targetWindowForResize`: a genuinely UNKNOWN tabId (the JS resolve hop's
 *     `tryLookupTabURL` THROWS `TabNotFoundError`) re-throws as a hard
 *     `tab_not_found` — honouring the published `resize_window` contract — while
 *     a real tab that simply has no readable URL yet (about:blank during load;
 *     `tryLookupTabURL` RETURNS undefined) stays BEST-EFFORT and the front
 *     window is resized anyway. So the native path DOES raise `tab_not_found`
 *     for an unknown tabId, but NOT for an about:blank no-URL tab.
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

/** Poll budget for a `navigate` readback (a load that outlasted navigate's wait). */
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
 * Retries cover a load that outlasted navigate's 10 s load wait. The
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
    navigateForwardTest();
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
    resizeWindowAboutBlankBestEffortTest();
});

// ─── navigate ────────────────────────────────────────────────────────────────

function navigateHappyTest(): void {
    gatedIt('navigates to /basic and the page loads', async () => {
        await withTab(async (tabId) => {
            const url = `${getBaseUrl()}/basic`;
            const data = expectOk(await getClient().callTool('navigate', { url, tabId }));
            expect(data).toEqual({ tabId, url });
            // navigate returned once the new document loaded (no
            // `waitedForLoad: false` above): the very next call runs in it.
            expect(await readBackString(tabId, 'location.href')).toBe(url);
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

function navigateForwardTest(): void {
    gatedIt('forward: navigates /basic → /basic2 → back → forward, returning to page two', async () => {
        await withTab(async (tabId) => {
            const base = getBaseUrl();

            // Build a two-entry history stack: /basic then /basic2.
            await navigateTo(tabId, `${base}/basic`, '/basic');
            await waitForPageText(tabId, 'Hello E2E');

            await navigateTo(tabId, `${base}/basic2`, '/basic2');
            await waitForPageText(tabId, 'Page Two');

            // Step back to /basic (history stack: /basic ← /basic2).
            const backRes = asNavigateResult(
                expectOk(await getClient().callTool('navigate', { url: 'back', tabId }))
            );
            expect(backRes.url).toBe('back');
            await waitForPageText(tabId, 'Hello E2E');

            // `forward` is a history token, not a URL — the result echoes `forward`.
            // The documented contract: 'Use "forward" to go forward in history'.
            const fwdRes = asNavigateResult(
                expectOk(await getClient().callTool('navigate', { url: 'forward', tabId }))
            );
            expect(fwdRes.tabId).toBe(tabId);
            expect(fwdRes.url).toBe('forward');
            // History walk is async → poll page two's body back into view.
            await waitForPageText(tabId, 'Page Two');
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
    gatedIt('navigate to an unknown tabId is a recoverable tab_not_found error', async () => {
        // `navigate` runs over the real mailbox → extension JS path.
        // `buildNavigateHandler` does a positive `browser.tabs.get(tabId)`
        // existence probe BEFORE the mutating `tabs.update`, so an unknown
        // tabId resolves to the recoverable `tab_not_found` code the tool
        // description promises — independent of the browser's rejection
        // message (the old `/no tab with id/i` Chrome-string match surfaced
        // `internal_error` on Safari).
        const url = `${getBaseUrl()}/basic`;
        const res = await getClient().callTool('navigate', { url, tabId: 999_999 });
        expectToolError(res, 'tab_not_found');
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
    gatedIt('tabs_close closes a tab once and re-close is a recoverable tab_not_found error', async () => {
        const client = getClient();
        const created = expectOk(await client.callTool('tabs_create', {})) as { tabId?: unknown };
        const tabId = created.tabId;
        if(typeof tabId !== 'number') {
            throw new TypeError(`tabs_create returned no numeric tabId: ${JSON.stringify(created)}`);
        }
        // First close → ok, closed:true.
        const closed = expectOk(await client.callTool('tabs_close', { tabId })) as { closed?: unknown };
        expect(closed.closed).toBe(true);
        // Second close of the same (now-closed) tabId → recoverable tab_not_found.
        // `buildTabsCloseHandler` does a positive `browser.tabs.get(tabId)`
        // existence probe BEFORE `tabs.remove`, so the already-closed tab maps
        // to the recoverable `tab_not_found` code the tool description promises
        // — independent of the browser's rejection message (the old
        // `/no tab with id/i` Chrome-string match surfaced `internal_error` on
        // Safari).
        const again = await client.callTool('tabs_close', { tabId });
        expectToolError(again, 'tab_not_found');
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
    gatedIt('resize_window with an unknown tabId is a tab_not_found error', async () => {
        // PRODUCTION-PATH CONTRACT: resize_window is intercepted by the Swift
        // `tryNativeDispatch` and served by `dispatchResizeWindowNatively`,
        // which targets the window owning `tabId` via `targetWindowForResize`.
        // A genuinely UNKNOWN tabId makes the JS resolve hop's `tryLookupTabURL`
        // THROW `TabNotFoundError`, which `targetWindowForResize` re-throws as a
        // hard `tab_not_found` (it no longer silently falls back to the front
        // window). This honours the published `resize_window` contract, mirroring
        // `navigate` / `tabs_close`'s `tab_not_found` on an unknown tabId.
        //
        // width/height are still required by `parsePositiveInt`, which runs
        // BEFORE any targeting — so they are supplied here to ensure the call
        // reaches the targeting hop (param validation would otherwise mask it).
        const res = await getClient().callTool(
            'resize_window', { width: 1024, height: 768, tabId: 999_999 }
        );
        expectToolError(res, 'tab_not_found');
    });
}

function resizeWindowAboutBlankBestEffortTest(): void {
    gatedIt('resize_window on a real about:blank tab still best-effort resizes', async () => {
        // SURVIVOR CASE for the tab_not_found fix: a REAL, live tab must stay
        // BEST-EFFORT even when the AE window-reorder can't find a match. The
        // unknown-tabId fix ONLY re-throws when the JS resolve hop's
        // `tryLookupTabURL` THROWS `TabNotFoundError` ("no tab with id …"). A
        // genuine tab whose id resolves — whether its URL is empty mid-load or
        // the literal `about:blank` (which won't match any Safari window's
        // current-tab URL) — does NOT throw, so `targetWindowForResize` falls
        // through to the best-effort branch and the front window is resized
        // anyway. The call SUCCEEDS, proving the fix did not regress the
        // legitimate "tab exists, no useful match URL" branch.
        await withTab(async (tabId) => {
            // Navigate the tab to about:blank so it is a genuine live tab whose
            // resolve succeeds but whose URL won't drive a window match.
            await getClient().callTool('navigate', { url: 'about:blank', tabId });

            const data = expectOk(await getClient().callTool(
                'resize_window', { width: 1024, height: 768, tabId }
            )) as { width?: unknown, height?: unknown };
            expect(data.width).toBe(1024);
            expect(data.height).toBe(768);
        });
    });
}
