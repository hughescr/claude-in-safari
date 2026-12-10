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
 *   - `resize_window` (its Safari note in `ToolRegistry.swift`) — params
 *     `{width, height, tabId}` (all required); the app resizes the window of
 *     `tabId` with AppleScript and returns `{windowId, tabId, width, height}`,
 *     `width`/`height` MEASURED after the resize. `tabId` must be the selected
 *     tab of its window (else `tab_mismatch`, nothing resized); an unknown
 *     tabId is `tab_not_found`. The tests check the measured size against
 *     the page's `window.outerWidth/outerHeight`; `windowId` is not asserted.
 *   - `src/errors/codes.ts` — `invalid_url`, `tab_not_found` codes.
 *   - `tests/fixtures/tool-schemas.snapshot.json` — required param keys.
 *   - `tests/contract/wire.test.ts` ~410-705 — param coverage mirror.
 *
 * Imports ONLY from `../harness/context` and `../harness/assertions`, per the
 * frozen harness API.
 */

import { expect } from 'bun:test';
import { expectOk, expectToolError, pollUntil, readBackNumber, readBackString } from '../harness/assertions';
import { closeTab, gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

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
    resizeWindowNotSelectedTest();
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
    gatedIt('tabs_create opens a real tab: its tabId + windowId appear in tabs_context', async () => {
        const client = getClient();
        const data = expectOk(await client.callTool('tabs_create', {})) as Record<string, unknown>;
        const { tabId, windowId } = data;
        if(typeof tabId !== 'number' || typeof windowId !== 'number') {
            throw new TypeError(`tabs_create returned no numeric tabId/windowId: ${JSON.stringify(data)}`);
        }
        try {
            const context = expectOk(await client.callTool('tabs_context', {})) as { tabs?: unknown };
            const entries = (context.tabs as unknown[]).filter(isContextEntry);
            const ours = entries.find(e => e.tabId === tabId);
            expect(ours?.windowId).toBe(windowId);
        } finally {
            // This test does not use withTab because the assertion target IS
            // the create result.
            await closeTab(tabId);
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

/** Allowed difference (px) between a requested / reported window size and the page's `outerWidth/outerHeight`. */
const WINDOW_SIZE_TOLERANCE_PX = 4;

/** Two window sizes small enough for any Mac screen, and different in both dimensions. */
const RESIZE_SIZES = [
    { width: 1100, height: 720 },
    { width: 900, height: 640 },
] as const;

/** The window size the page in `tabId` sees. */
async function outerSize(tabId: number): Promise<{ width: number, height: number }> {
    return {
        width:  await readBackNumber(tabId, 'window.outerWidth'),
        height: await readBackNumber(tabId, 'window.outerHeight'),
    };
}

/** True when `a` and `b` agree within {@link WINDOW_SIZE_TOLERANCE_PX} in both dimensions. */
function sameSize(a: { width: number, height: number }, b: { width: number, height: number }): boolean {
    return Math.abs(a.width - b.width) <= WINDOW_SIZE_TOLERANCE_PX
      && Math.abs(a.height - b.height) <= WINDOW_SIZE_TOLERANCE_PX;
}

/**
 * Resize the window of `tabId` to `want` and assert the effect: the reported
 * (measured) `width`/`height` are the requested size, and the page's
 * `window.outerWidth/outerHeight` match them. `windowId` is not asserted here.
 */
async function resizeAndCheck(tabId: number, want: { width: number, height: number }): Promise<void> {
    const data = expectOk(
        await getClient().callTool('resize_window', { ...want, tabId })
    ) as { width?: unknown, height?: unknown, tabId?: unknown };
    expect(data.tabId).toBe(tabId);
    const reported = { width: Number(data.width), height: Number(data.height) };
    expect(sameSize(reported, want), `reported ${JSON.stringify(reported)} vs requested ${JSON.stringify(want)}`).toBe(true);
    // The page sees the new size (it may arrive a moment after the call).
    await pollUntil(async () => sameSize(await outerSize(tabId), reported), NAV_POLL);
}

function resizeWindowHappyTest(): void {
    gatedIt('resize_window resizes the real window to each requested size', async () => {
        await withTab(async (tabId) => {
            // A unique URL, so this tab's window is the only one showing it.
            const url = `${getBaseUrl()}/basic?resize=${Date.now().toString()}`;
            await navigateTo(tabId, url, url.slice(getBaseUrl().length));
            await waitForPageText(tabId, 'Hello E2E');
            const original = await outerSize(tabId);
            try {
                for(const size of RESIZE_SIZES) {
                    await resizeAndCheck(tabId, size);
                }
            } finally {
                // Courtesy: put the user's window back to its size.
                await getClient().callTool('resize_window', { ...original, tabId });
            }
        });
    });
}

function resizeWindowUnknownTabTest(): void {
    gatedIt('resize_window with an unknown tabId is a tab_not_found error', async () => {
        // An unknown tabId is `tab_not_found`, as for `navigate` / `tabs_close`;
        // nothing is resized. width/height are valid so the call reaches the
        // tab lookup (param validation would otherwise mask it).
        const res = await getClient().callTool(
            'resize_window', { width: 1024, height: 768, tabId: 999_999 }
        );
        expectToolError(res, 'tab_not_found');
    });
}

function resizeWindowNotSelectedTest(): void {
    gatedIt('resize_window for a tab that is not its window\'s selected tab is tab_mismatch and resizes nothing', async () => {
        // The Safari note: `tabId` must be the selected tab of its window;
        // otherwise the call fails with `tab_mismatch`
        // (`data.reason: tab_not_selected_in_window`) and resizes nothing.
        await withTab(async (backTab) => {
            await waitForPageText(backTab, 'Hello E2E');
            // The tab opened second is the selected one in the same window.
            await withTab(async (frontTab) => {
                await waitForPageText(frontTab, 'Hello E2E');
                const before = await outerSize(frontTab);
                const target = sameSize(before, RESIZE_SIZES[0]) ? RESIZE_SIZES[1] : RESIZE_SIZES[0];

                const res = await getClient().callTool('resize_window', { ...target, tabId: backTab });
                const errData = expectToolError(res, 'tab_mismatch') as { reason?: unknown };
                expect(errData.reason).toBe('tab_not_selected_in_window');
                expect(await outerSize(frontTab)).toEqual(before);
            }, `${getBaseUrl()}/basic?resize=front-${Date.now().toString()}`);
        }, `${getBaseUrl()}/basic?resize=back-${Date.now().toString()}`);
    });
}
