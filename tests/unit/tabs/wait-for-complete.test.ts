/**
 * Unit tests for waitForTabComplete.
 *
 * Uses fake timers (jest.useFakeTimers) for the timeout path. All listener
 * registration/removal is verified via the mock API's _size() helper so we
 * confirm there are no leaks on any resolution path.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { waitForTabComplete } from '@/extension/tabs/wait-for-complete';

// ─────────────────────────── mock API builder ─────────────────────────────────

type MockOnUpdatedListener = (tabId: number, changeInfo: { status?: string }) => void;

type MockOnRemovedListener = (tabId: number) => void;

function makeMockListenerSet<T extends (...a: never[]) => unknown>() {
    const listeners = new Set<T>();
    return {
        addListener(cb: T) { listeners.add(cb); },
        removeListener(cb: T) { listeners.delete(cb); },
        _size: () => listeners.size,
        _emit(...args: unknown[]) {
            for(const cb of listeners) {
                (cb as unknown as (...a: unknown[]) => unknown)(...args);
            }
        },
    };
}

interface MockTabsApi {
    tabs: {
        get:       (tabId: number) => Promise<{ status?: string }>
        onUpdated: ReturnType<typeof makeMockListenerSet<MockOnUpdatedListener>>
        onRemoved: ReturnType<typeof makeMockListenerSet<MockOnRemovedListener>>
    }
    /** Directly emit onUpdated for a tab. */
    _updateTab(tabId: number, status: string): void
    /** Directly emit onRemoved for a tab. */
    _removeTab(tabId: number): void
}

function makeMockApi(options: {
    /** What tabs.get resolves with. Defaults to `{ status: 'loading' }`. */
    getResult?: { status?: string } | 'throw'
} = {}): MockTabsApi {
    const onUpdated = makeMockListenerSet<MockOnUpdatedListener>();
    const onRemoved = makeMockListenerSet<MockOnRemovedListener>();

    const getResult = options.getResult ?? { status: 'loading' };

    return {
        tabs: {
            get(_tabId) {
                if(getResult === 'throw') {
                    return Promise.reject(new Error('No tab with id'));
                }
                return Promise.resolve(getResult);
            },
            onUpdated,
            onRemoved,
        },
        _updateTab(tabId, status) {
            onUpdated._emit(tabId, { status });
        },
        _removeTab(tabId) {
            onRemoved._emit(tabId);
        },
    };
}

// ─────────────────────────── tests ───────────────────────────────────────────

describe('waitForTabComplete', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    // ── fast-path: already complete ──────────────────────────────────────────

    it('resolves { ok: true } immediately when tabs.get reports status complete', async () => {
        const api = makeMockApi({ getResult: { status: 'complete' } });
        // No need to emit any events — the get-probe should short-circuit.
        const result = await waitForTabComplete(1, undefined, api);
        expect(result).toEqual({ ok: true });
        // Listeners are registered first (race-free ordering) then removed by
        // cleanup() when the probe resolves complete. Net size must be 0.
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });

    // ── happy path: onUpdated fires complete ─────────────────────────────────

    it('resolves { ok: true } when onUpdated fires status complete for the right tab', async () => {
        const api = makeMockApi(); // tabs.get → loading

        const promise = waitForTabComplete(1, undefined, api);
        // Allow the async tabs.get probe to settle.
        await Promise.resolve();

        expect(api.tabs.onUpdated._size()).toBe(1);
        expect(api.tabs.onRemoved._size()).toBe(1);

        // Emit complete for tab 1.
        api._updateTab(1, 'complete');

        const result = await promise;
        expect(result).toEqual({ ok: true });

        // Listeners cleaned up.
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });

    it('does NOT resolve when onUpdated fires for a different tab', async () => {
        const api = makeMockApi();
        let settled = false;
        const promise = waitForTabComplete(1, undefined, api).then((r) => {
            settled = true;
            return r;
        });
        await Promise.resolve(); // let probe settle

        // Emit for tab 99 (not tab 1).
        api._updateTab(99, 'complete');
        await Promise.resolve();
        expect(settled).toBe(false);

        // Now emit for tab 1 to clean up.
        api._updateTab(1, 'complete');
        await promise;
        expect(settled).toBe(true);
    });

    it('does NOT resolve when onUpdated fires with a non-complete status', async () => {
        const api = makeMockApi();
        let settled = false;
        const promise = waitForTabComplete(1, undefined, api).then((r) => {
            settled = true;
            return r;
        });
        await Promise.resolve();

        api._updateTab(1, 'loading');
        await Promise.resolve();
        expect(settled).toBe(false);

        // Resolve it for cleanup.
        api._updateTab(1, 'complete');
        await promise;
    });

    // ── tab_gone path ────────────────────────────────────────────────────────

    it('resolves { ok: false, reason: tab_gone } when onRemoved fires for the tab', async () => {
        const api = makeMockApi();
        const promise = waitForTabComplete(1, undefined, api);
        await Promise.resolve(); // probe settles

        api._removeTab(1);

        const result = await promise;
        expect(result).toEqual({ ok: false, reason: 'tab_gone' });

        // Listeners cleaned up.
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });

    it('resolves { ok: false, reason: tab_gone } immediately when tabs.get throws', async () => {
        const api = makeMockApi({ getResult: 'throw' });
        const result = await waitForTabComplete(1, undefined, api);
        expect(result).toEqual({ ok: false, reason: 'tab_gone' });
        // Listeners are registered first then removed by cleanup() on settle.
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });

    // ── timeout path ─────────────────────────────────────────────────────────

    it('resolves { ok: false, reason: timeout } after the long timeout elapses (when an event fired earlier)', async () => {
        // Updated for H-03 two-stage timeout: simulate a slow-but-active load
        // by firing a `loading` event before the short no-event timer would
        // fire, then advance to the long timeout. Without the early `loading`
        // event the short timer would fire first and return `invalid_url`
        // instead of `timeout`.
        const api = makeMockApi();
        const promise = waitForTabComplete(1, { timeoutMs: 5000 }, api);
        await Promise.resolve(); // probe settles

        // Fire a non-complete `loading` event so the short no-event timer
        // is cancelled and we fall through to the long-timeout path.
        api._updateTab(1, 'loading');
        await Promise.resolve();

        // Advance fake timer past the long timeout.
        jest.advanceTimersByTime(5000);

        const result = await promise;
        expect(result).toEqual({ ok: false, reason: 'timeout' });

        // Listeners cleaned up.
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });

    it('uses the default 10 000 ms long timeout (when an event fired earlier)', async () => {
        // H-03: same as above — the short no-event timer defaults to 1500 ms,
        // so to exercise the 10 s long timeout we must fire at least one
        // `tabs.onUpdated` event to cancel the short timer.
        const api = makeMockApi();
        let settled = false;
        const promise = waitForTabComplete(1, undefined, api).then((r) => {
            settled = true;
            return r;
        });
        await Promise.resolve();

        // Fire a `loading` event so the short timer is cancelled.
        api._updateTab(1, 'loading');
        await Promise.resolve();

        // Not settled before long timeout.
        jest.advanceTimersByTime(9999);
        await Promise.resolve();
        expect(settled).toBe(false);

        // Settled at/after long timeout.
        jest.advanceTimersByTime(1);
        const result = await promise;
        expect(result).toEqual({ ok: false, reason: 'timeout' });
    });

    // ── H-03 short no-event timeout (invalid_url path) ───────────────────────

    it('resolves invalid_url/no_load_event when no onUpdated fires within the short window', async () => {
        // H-03: bogus URL handed to navigate parses cleanly (so the
        // synchronous pre-validator in navigate.ts didn't catch it) and
        // Safari silently refuses to load it — no `tabs.onUpdated` event
        // ever fires. Pre-fix this hung for 10 s; now it returns within
        // 1.5 s with `invalid_url/no_load_event`.
        const api = makeMockApi();
        const promise = waitForTabComplete(1, undefined, api);
        await Promise.resolve(); // probe settles (still 'loading', no fast-path)

        // Advance just past the default 1500 ms short-window threshold.
        jest.advanceTimersByTime(1500);

        const result = await promise;
        expect(result).toEqual({ ok: false, code: 'invalid_url', reason: 'no_load_event' });

        // Listeners cleaned up.
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });

    it('honours the noEventTimeoutMs override', async () => {
        const api = makeMockApi();
        const promise = waitForTabComplete(1, { noEventTimeoutMs: 250 }, api);
        await Promise.resolve();

        jest.advanceTimersByTime(250);

        const result = await promise;
        expect(result).toEqual({ ok: false, code: 'invalid_url', reason: 'no_load_event' });
    });

    it('does NOT fire the short invalid_url path when any onUpdated event arrives first', async () => {
        // Slow-network case: a `loading` event arrives within the short
        // window, the short timer is cancelled, we fall through to the
        // 10 s long timeout. This is the path the renamed
        // "resolves { ok: false, reason: timeout }" test above also covers,
        // but here we verify the short window's *cancellation* explicitly.
        const api = makeMockApi();
        const promise = waitForTabComplete(1, { timeoutMs: 5000, noEventTimeoutMs: 1500 }, api);
        await Promise.resolve();

        // Fire a non-complete event at t=500.
        jest.advanceTimersByTime(500);
        api._updateTab(1, 'loading');
        await Promise.resolve();

        // Advance past the original short window — must NOT settle.
        jest.advanceTimersByTime(2000); // t=2500, past the 1500 ms short window
        let settled = false;
        const racing = promise.then((r) => {
            settled = true;
            return r;
        });
        await Promise.resolve();
        expect(settled).toBe(false);

        // Advance to the long timeout.
        jest.advanceTimersByTime(2500); // t=5000, hits long timeout
        const result = await racing;
        expect(result).toEqual({ ok: false, reason: 'timeout' });
    });

    it('still resolves { ok: true } if onUpdated fires complete within the short window', async () => {
        // Fast load: the `complete` event itself arrives within the short
        // window. The short timer's cancellation is irrelevant — we settle
        // via the listener and never hit either timer.
        const api = makeMockApi();
        const promise = waitForTabComplete(1, { noEventTimeoutMs: 1500 }, api);
        await Promise.resolve();

        // Fire complete at t=200, well inside the 1500 ms window.
        jest.advanceTimersByTime(200);
        api._updateTab(1, 'complete');

        const result = await promise;
        expect(result).toEqual({ ok: true });

        // No leaks.
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });

    // ── no double-settle ─────────────────────────────────────────────────────

    it('only settles once even if both onRemoved and timeout fire', async () => {
        const api = makeMockApi();
        const promise = waitForTabComplete(1, { timeoutMs: 100 }, api);
        await Promise.resolve();

        api._removeTab(1);
        jest.advanceTimersByTime(100);

        const result = await promise;
        // First event wins (tab_gone).
        expect(result).toEqual({ ok: false, reason: 'tab_gone' });
    });

    // ── TOCTOU race: onUpdated fires while tabs.get is still in flight ────────
    //
    // Old ordering (probe-first): if the tab finishes loading while the async
    // `tabs.get` call is awaited, the `onUpdated` event is fired BEFORE the
    // listener is registered, so the event is lost and the call hangs until
    // timeout. The fix attaches listeners first; even if both the event and
    // the probe resolve `complete`, the `settled` flag prevents a second
    // resolution.

    it('resolves { ok: true } exactly once when onUpdated fires while tabs.get is still pending', async () => {
        // Build a mock where tabs.get does NOT resolve until after we manually
        // release it, simulating a slow IPC round-trip. Meanwhile we fire
        // `onUpdated` with status='complete' while get is still pending.
        let resolveGet!: (tab: { status?: string }) => void;
        const getPromise = new Promise<{ status?: string }>((resolve) => {
            resolveGet = resolve;
        });

        const onUpdated = makeMockListenerSet<MockOnUpdatedListener>();
        const onRemoved = makeMockListenerSet<MockOnRemovedListener>();

        const api: MockTabsApi = {
            tabs: {
                get: _tabId => getPromise,
                onUpdated,
                onRemoved,
            },
            _updateTab(tabId, status) { onUpdated._emit(tabId, { status }); },
            _removeTab(tabId)        { onRemoved._emit(tabId); },
        };

        let resolveCount = 0;
        const promise = waitForTabComplete(1, { timeoutMs: 5000 }, api).then((r) => {
            resolveCount += 1;
            return r;
        });

        // Listeners should already be registered synchronously.
        expect(api.tabs.onUpdated._size()).toBe(1);
        expect(api.tabs.onRemoved._size()).toBe(1);

        // Simulate the race: fire onUpdated BEFORE tabs.get resolves.
        api._updateTab(1, 'complete');
        // Allow the listener microtask to run.
        await Promise.resolve();

        // Promise should have settled via the listener.
        expect(resolveCount).toBe(1);

        // Now resolve the pending tabs.get with 'complete' — should not
        // trigger a second resolution.
        resolveGet({ status: 'complete' });
        await Promise.resolve();
        await Promise.resolve();

        expect(resolveCount).toBe(1);

        const result = await promise;
        expect(result).toEqual({ ok: true });

        // Listeners cleaned up.
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });

    it('resolves { ok: true } exactly once when tabs.get and onUpdated both resolve complete (probe wins)', async () => {
        // Variant: probe resolves first, then listener fires. Should still
        // settle exactly once.
        let resolveGet!: (tab: { status?: string }) => void;
        const getPromise = new Promise<{ status?: string }>((resolve) => {
            resolveGet = resolve;
        });

        const onUpdated = makeMockListenerSet<MockOnUpdatedListener>();
        const onRemoved = makeMockListenerSet<MockOnRemovedListener>();

        const api: MockTabsApi = {
            tabs: {
                get: _tabId => getPromise,
                onUpdated,
                onRemoved,
            },
            _updateTab(tabId, status) { onUpdated._emit(tabId, { status }); },
            _removeTab(tabId)        { onRemoved._emit(tabId); },
        };

        let resolveCount = 0;
        const promise = waitForTabComplete(1, { timeoutMs: 5000 }, api).then((r) => {
            resolveCount += 1;
            return r;
        });

        // Resolve the probe first.
        resolveGet({ status: 'complete' });
        await Promise.resolve();
        await Promise.resolve();

        expect(resolveCount).toBe(1);

        // Now fire the listener — must not double-resolve.
        api._updateTab(1, 'complete');
        await Promise.resolve();

        expect(resolveCount).toBe(1);

        const result = await promise;
        expect(result).toEqual({ ok: true });
        expect(api.tabs.onUpdated._size()).toBe(0);
        expect(api.tabs.onRemoved._size()).toBe(0);
    });
});
