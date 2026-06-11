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
interface WaitForCompleteBrowserApi {
    tabs: {
        get:       TabsGetLike
        onUpdated: TabsOnUpdatedLike
        onRemoved: TabsOnRemovedLike
    }
}

/**
 * Result of `waitForTabComplete`.
 *
 * - `{ ok: true }` — the tab reached `status === 'complete'`.
 * - `{ ok: false, reason: 'tab_gone' }` — the tab was removed mid-wait.
 * - `{ ok: false, reason: 'timeout' }` — `complete` did not fire within the
 *   long timeout window (default 10 s; used for slow networks where SOME
 *   activity was observed but the load never finished).
 * - `{ ok: false, code: 'invalid_url', reason: 'no_load_event' }` — no
 *   `tabs.onUpdated` event whatsoever fired within the short pre-check
 *   window (~1.5 s). Set by the H-03 path: a typo / unreachable scheme that
 *   slipped past the synchronous pre-validator (Safari accepts the URL
 *   format but never starts loading it). The matching `code` field — the
 *   canonical envelope discriminator — lets the batch-handler abort
 *   without sniffing the `reason` string.
 *
 * The `code` field uses the bare string `'invalid_url'` rather than
 * importing `ErrorCode.InvalidUrl` to avoid pulling `src/errors` into this
 * leaf-level utility (`src/extension/tabs/` sits below `errors` in the
 * boundary graph; importing the constant either direction risks a cycle).
 * The string literal MUST stay in lockstep with `ErrorCode.InvalidUrl` in
 * `src/errors/codes.ts`.
 */
type WaitForCompleteResult
    = | { ok: true }
      | { ok: false, reason: 'timeout' | 'tab_gone' }
      | { ok: false, code: 'invalid_url', reason: 'no_load_event' };

/**
 * Wait until the given tab reports `status === 'complete'`.
 *
 * Two-stage timeout (H-03):
 *
 * 1. **`noEventTimeoutMs`** (default 1 500 ms): if no `tabs.onUpdated`
 *    event of ANY kind fires within this window, resolve
 *    `{ok: false, code: 'invalid_url', reason: 'no_load_event'}`. Catches
 *    the H-03 failure mode — a URL that parsed cleanly (so the synchronous
 *    pre-validator in `navigate.ts` passed) but that Safari silently refuses
 *    to load (e.g. `chrome://bogus`). Pre-fix this hung for the full 10 s.
 *
 * 2. **`timeoutMs`** (default 10 000 ms): if the page produced at least one
 *    `tabs.onUpdated` event (`loading`, `complete`, title change, etc.) but
 *    `complete` never fired, resolve `{ok: false, reason: 'timeout'}`.
 *    Standard slow-network case.
 *
 * The two stages share a single `Promise` and listener set; the short timer
 * is cancelled the moment ANY `onUpdated` event arrives for the target tab,
 * even if the status isn't yet `complete`. That way a slow site that
 * dribbles out a `loading` event still gets the full 10 s budget rather
 * than being killed at 1.5 s.
 *
 * @param tabId     - The tab to watch.
 * @param options   - Optional overrides.
 * @param options.timeoutMs - Long timeout for stalled-but-active loads (default 10 000 ms).
 * @param options.noEventTimeoutMs - Short timeout for "no event of any kind" (default 1 500 ms).
 * @param api       - Injected browser API; defaults to the ambient `chrome` global.
 */
export function waitForTabComplete(
    tabId:    number,
    options?: { timeoutMs?: number, noEventTimeoutMs?: number },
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
    const noEventTimeoutMs = options?.noEventTimeoutMs ?? 1500;

    return new Promise<WaitForCompleteResult>((resolve) => {
        let settled = false;
        let longTimer: ReturnType<typeof setTimeout> | undefined;
        let noEventTimer: ReturnType<typeof setTimeout> | undefined;
        // Tracks whether ANY `onUpdated` event has fired for the target tab.
        // The short `noEventTimer` is cancelled on the first such event, even
        // if its status isn't `complete` — see the "two-stage timeout"
        // docstring above for why.
        let observedAnyEvent = false;

        function cleanup(): void {
            resolved.tabs.onUpdated.removeListener(onUpdated);
            resolved.tabs.onRemoved.removeListener(onRemoved);
            if(longTimer !== undefined) {
                clearTimeout(longTimer);
                longTimer = undefined;
            }
            if(noEventTimer !== undefined) {
                clearTimeout(noEventTimer);
                noEventTimer = undefined;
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
            if(updatedTabId !== tabId) {
                return;
            }
            // ANY event for the target tab is a sign that Safari is actually
            // processing the navigation — cancel the short "no event" timer
            // so the load gets the full 10 s budget.
            observedAnyEvent = true;
            if(noEventTimer !== undefined) {
                clearTimeout(noEventTimer);
                noEventTimer = undefined;
            }
            if(changeInfo.status === 'complete') {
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

        // Short "no event of any kind" timer — fires the invalid_url result
        // when Safari accepted the URL syntactically but never actually
        // started loading (the H-03 failure mode).
        noEventTimer = setTimeout(() => {
            // Defensive: if we somehow saw an event between the timer being
            // scheduled and it firing (extremely unlikely given the
            // cancellation in `onUpdated`, but cheap to check), skip the
            // invalid_url result and let the long timer take over.
            if(!observedAnyEvent) {
                settle({ ok: false, code: 'invalid_url', reason: 'no_load_event' });
            }
        }, noEventTimeoutMs);

        longTimer = setTimeout(() => {
            settle({ ok: false, reason: 'timeout' });
        }, timeoutMs);

        // Probe the current tab state. Three outcomes:
        //   1. status === 'complete': settle immediately (listener may also
        //      fire; `settled` flag prevents double-resolution).
        //   2. throws (tab gone): settle tab_gone.
        //   3. status !== 'complete': do nothing — wait for the listener.
        // Probe current tab state. Two-arg .then is intentional: the reject
        // arm (tab_gone) must NOT chain into the resolve arm. The entire
        // chain is fire-and-forget; settled flag prevents double-resolution.
        // eslint-disable-next-line promise/prefer-catch -- two-arg form keeps reject arm isolated from resolve arm
        void resolved.tabs.get(tabId).then(
            (tab) => {
                if(tab.status === 'complete') {
                    settle({ ok: true });
                }
                // Still loading: listener will fire. Explicit undefined return
                // satisfies promise/always-return for the fall-through path.
                return undefined;
            },
            () => {
                // Tab may have been removed between the navigate call and now.
                settle({ ok: false, reason: 'tab_gone' });
            }
        );
    });
}
