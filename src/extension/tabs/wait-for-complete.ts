/**
 * Utility: wait for a tab to finish loading after a navigation.
 *
 * `browser.tabs.update` / `goForward` / `goBack` resolve as soon as the
 * navigation is *queued*, not when the page finishes loading. Any subsequent
 * batch step that runs against the still-loading old page will observe stale
 * content. {@link waitForTabComplete} bridges the gap by listening for
 * `tabs.onUpdated` with `status === 'complete'`.
 *
 * Design notes:
 * - Before attaching the listener we probe `chrome.tabs.get` so that if the
 *   navigation already completed before we get here we resolve immediately
 *   (avoids a 10 s hang on fast navigations).
 * - All listeners are removed on every resolution path (no leaks).
 * - Timeout resolves with `{ ok: false, reason: 'timeout' }` — never throws —
 *   so the caller decides whether to abort or continue.
 */

/** Shape of `chrome.tabs.onUpdated` that this utility depends on. */
interface TabsOnUpdatedLike {
    addListener(cb: (tabId: number, changeInfo: { status?: string }) => void): void
    removeListener(cb: (tabId: number, changeInfo: { status?: string }) => void): void
}

/** Shape of `chrome.tabs.onRemoved` that this utility depends on. */
interface TabsOnRemovedLike {
    addListener(cb: (tabId: number) => void): void
    removeListener(cb: (tabId: number) => void): void
}

/** Shape of `chrome.tabs.get` that this utility depends on. */
type TabsGetLike = (tabId: number) => Promise<{ status?: string }>;

/** Injected browser API surface. Defaults to the global `chrome` object. */
export interface WaitForCompleteBrowserApi {
    tabs: {
        get:       TabsGetLike
        onUpdated: TabsOnUpdatedLike
        onRemoved: TabsOnRemovedLike
    }
}

export type WaitForCompleteResult
    = | { ok: true }
      | { ok: false, reason: 'timeout' | 'tab_gone' };

/**
 * Wait until the given tab reports `status === 'complete'`.
 *
 * @param tabId     - The tab to watch.
 * @param options   - Optional overrides.
 * @param options.timeoutMs - How long to wait before giving up (default 10 000 ms).
 * @param api       - Injected browser API; defaults to the ambient `chrome` global.
 */
export function waitForTabComplete(
    tabId:    number,
    options?: { timeoutMs?: number },
    api?:     WaitForCompleteBrowserApi
): Promise<WaitForCompleteResult> {
    // Resolve the browser API: prefer explicit injection, then the `chrome`
    // global that the rest of the extension uses (Safari polyfills `chrome`).
    // boundary cast: globalThis.chrome is untyped at module scope; the manifest
    // permissions make this shape concrete at runtime in Safari/Chrome.
    const chromeGlobal = (globalThis as { chrome?: WaitForCompleteBrowserApi }).chrome;
    // In unit tests callers always pass `api`; in production `chrome` is the
    // extension global. A missing `api` with no `chrome` global is a runtime
    // programming error — we let it fail naturally at `.tabs.get` time.
    const resolved: WaitForCompleteBrowserApi = api ?? chromeGlobal!;
    const timeoutMs = options?.timeoutMs ?? 10_000;

    return new Promise<WaitForCompleteResult>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        function cleanup(): void {
            resolved.tabs.onUpdated.removeListener(onUpdated);
            resolved.tabs.onRemoved.removeListener(onRemoved);
            if(timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
        }

        function settle(result: WaitForCompleteResult): void {
            if(settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve(result);
        }

        function onUpdated(updatedTabId: number, changeInfo: { status?: string }): void {
            if(updatedTabId === tabId && changeInfo.status === 'complete') {
                settle({ ok: true });
            }
        }

        function onRemoved(removedTabId: number): void {
            if(removedTabId === tabId) {
                settle({ ok: false, reason: 'tab_gone' });
            }
        }

        // RACE-FREE ordering: attach listeners BEFORE probing tabs.get.
        //
        // If we probed first (old order), a tab that finishes loading while
        // the async `tabs.get` call is in flight fires `onUpdated` before our
        // listener is registered — the event is lost and the caller hangs for
        // the full timeout. By attaching first, any `onUpdated` that arrives
        // during or after the get will be caught. When the probe resolves
        // `complete` the `settled` flag ensures we don't double-resolve.
        resolved.tabs.onUpdated.addListener(onUpdated);
        resolved.tabs.onRemoved.addListener(onRemoved);

        timer = setTimeout(() => {
            settle({ ok: false, reason: 'timeout' });
        }, timeoutMs);

        // Probe the current tab state. Three outcomes:
        //   1. status === 'complete': settle immediately (listener may also
        //      fire; `settled` flag prevents double-resolution).
        //   2. throws (tab gone): settle tab_gone.
        //   3. status !== 'complete': do nothing — wait for the listener.
        resolved.tabs.get(tabId).then(
            (tab) => {
                if(tab.status === 'complete') {
                    settle({ ok: true });
                }
                // Otherwise (still loading): listener will fire when done.
            },
            () => {
                // Tab may have been removed between the navigate call and now.
                settle({ ok: false, reason: 'tab_gone' });
            }
        );
    });
}
