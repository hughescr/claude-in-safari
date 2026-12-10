/**
 * Utility: wait for the document a navigation loads.
 *
 * `browser.tabs.update` / `goForward` / `goBack` resolve as soon as the
 * navigation is *queued*. Until the new document commits, the tab still holds
 * the OLD one, and every content-script call (`read_page`, `find`, a `computer`
 * ref action, …) runs there: it reads the old page, and refs issued there still
 * resolve. `navigate` therefore returns only once the new document has loaded.
 *
 * {@link armTabLoadWait} is armed BEFORE the navigation call, so no event of
 * the new navigation can be missed, and settles on the first `tabs.onUpdated`
 * `status: 'complete'` that follows a sign that the navigation started (a
 * `status: 'loading'` or a `url` change). A `complete` without such a sign is
 * ignored: it can only belong to the old document (one that was still loading
 * when the navigation was issued), never to the new one. The tab's current
 * status is deliberately NOT probed: right after the navigation call it still
 * describes the old document, whose `complete` would end the wait before the
 * new document exists.
 *
 * All listeners and timers are removed on every resolution path (no leaks).
 * The wait never throws; the caller decides what each outcome means.
 */

/** What `tabs.onUpdated` reports, as far as this utility reads it. */
interface TabChangeInfo {
    status?: string
    url?:    string
}

/** Shape of `tabs.onUpdated` that this utility depends on. */
interface TabsOnUpdatedLike {
    addListener(cb: (tabId: number, changeInfo: TabChangeInfo) => void): void
    removeListener(cb: (tabId: number, changeInfo: TabChangeInfo) => void): void
}

/** Shape of `tabs.onRemoved` that this utility depends on. */
interface TabsOnRemovedLike {
    addListener(cb: (tabId: number) => void): void
    removeListener(cb: (tabId: number) => void): void
}

/** The tab events {@link armTabLoadWait} listens to. */
export interface TabLoadEventsApi {
    tabs: {
        onUpdated: TabsOnUpdatedLike
        onRemoved: TabsOnRemovedLike
    }
}

/**
 * Outcome of a {@link TabLoadWait}.
 *
 * - `{ ok: true }` — the navigation's new document finished loading.
 * - `tab_gone` — the tab was removed mid-wait.
 * - `timeout` — events showed activity, but the new document did not finish
 *   loading within the long window ({@link TAB_LOAD_TIMEOUT_MS}).
 * - `no_load_event` — no `tabs.onUpdated` event of any kind for the tab within
 *   the short window ({@link NO_LOAD_EVENT_TIMEOUT_MS}): the browser accepted
 *   the call but started no load (a URL that passed pre-validation but that
 *   Safari silently refuses, or a history step with nothing to load).
 */
type TabLoadResult
    = | { ok: true }
      | { ok: false, reason: 'timeout' | 'tab_gone' | 'no_load_event' };

/** Timeouts of one {@link TabLoadWait.wait}. */
interface TabLoadWaitOptions {
    /** Long timeout for an active but unfinished load (default {@link TAB_LOAD_TIMEOUT_MS}). */
    timeoutMs?:        number
    /** Short timeout when no event of any kind arrives (default {@link NO_LOAD_EVENT_TIMEOUT_MS}). */
    noEventTimeoutMs?: number
}

/** A load wait armed before its navigation call. */
export interface TabLoadWait {
    /**
     * Wait for the armed navigation's new document to finish loading. Events
     * since arming count, so an already finished load resolves at once; the
     * timers run from this call.
     */
    wait(options?: TabLoadWaitOptions): Promise<TabLoadResult>
    /** Remove the listeners without waiting (the navigation call failed). */
    cancel(): void
}

/** Default long timeout: a load that shows activity gets this long to finish. */
export const TAB_LOAD_TIMEOUT_MS = 10_000;

/** Default short timeout: with no `tabs.onUpdated` event at all by then, no load started. */
export const NO_LOAD_EVENT_TIMEOUT_MS = 1500;

/**
 * Start listening for `tabId`'s next document load. Call it immediately before
 * the navigation call, then {@link TabLoadWait.wait} once the call resolved,
 * or {@link TabLoadWait.cancel} if it rejected.
 */
export function armTabLoadWait(tabId: number, api: TabLoadEventsApi): TabLoadWait {
    let started = false;
    let sawEvent = false;
    let outcome: TabLoadResult | undefined;
    let notify: ((result: TabLoadResult) => void) | undefined;
    const timers: ReturnType<typeof setTimeout>[] = [];

    function onUpdated(updatedTabId: number, changeInfo: TabChangeInfo): void {
        if(updatedTabId !== tabId) {
            return;
        }
        sawEvent = true;
        if(changeInfo.status === 'loading' || changeInfo.url !== undefined) {
            started = true;
        }
        if(started && changeInfo.status === 'complete') {
            finish({ ok: true });
        }
    }

    function onRemoved(removedTabId: number): void {
        if(removedTabId === tabId) {
            finish({ ok: false, reason: 'tab_gone' });
        }
    }

    function finish(result: TabLoadResult): void {
        if(outcome !== undefined) {
            return;
        }
        outcome = result;
        api.tabs.onUpdated.removeListener(onUpdated);
        api.tabs.onRemoved.removeListener(onRemoved);
        for(const timer of timers) {
            clearTimeout(timer);
        }
        notify?.(result);
    }

    api.tabs.onUpdated.addListener(onUpdated);
    api.tabs.onRemoved.addListener(onRemoved);

    return {
        wait(options?: TabLoadWaitOptions): Promise<TabLoadResult> {
            return new Promise<TabLoadResult>((resolve) => {
                if(outcome !== undefined) {
                    resolve(outcome);
                    return;
                }
                notify = resolve;
                timers.push(
                    setTimeout(() => {
                        finish({ ok: false, reason: 'timeout' });
                    }, options?.timeoutMs ?? TAB_LOAD_TIMEOUT_MS),
                    setTimeout(() => {
                        if(!sawEvent) {
                            finish({ ok: false, reason: 'no_load_event' });
                        }
                    }, options?.noEventTimeoutMs ?? NO_LOAD_EVENT_TIMEOUT_MS)
                );
            });
        },
        cancel(): void {
            finish({ ok: false, reason: 'timeout' });
        },
    };
}
