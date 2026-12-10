/**
 * Unit tests for armTabLoadWait.
 *
 * Fake timers drive both timeouts; listener registration/removal is checked
 * through the mock listener sets so no resolution path leaks a listener.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { makeListenerSet, type MockTabChangeInfo } from '../../helpers/mock-browser';
import { armTabLoadWait, NO_LOAD_EVENT_TIMEOUT_MS, TAB_LOAD_TIMEOUT_MS } from '@/extension/tabs/wait-for-complete';

function makeApi() {
    return {
        tabs: {
            onUpdated: makeListenerSet<(tabId: number, changeInfo: MockTabChangeInfo) => void>(),
            onRemoved: makeListenerSet<(tabId: number) => void>(),
        },
    };
}

type Api = ReturnType<typeof makeApi>;

function listenerCount(api: Api): number {
    return api.tabs.onUpdated._size() + api.tabs.onRemoved._size();
}

/** Record when `promise` settles, without awaiting it. */
function track<T>(promise: Promise<T>): { settled: () => boolean } {
    let done = false;
    void promise.finally(() => {
        done = true;
    });
    return { settled: () => done };
}

describe('armTabLoadWait', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('listens from arming, so a load reported before wait() is not missed', async () => {
        const api = makeApi();
        const watch = armTabLoadWait(1, api);
        expect(listenerCount(api)).toBe(2);
        api.tabs.onUpdated._emit(1, { status: 'loading' });
        api.tabs.onUpdated._emit(1, { status: 'complete' });
        expect(await watch.wait()).toEqual({ ok: true });
        expect(listenerCount(api)).toBe(0);
    });

    it('resolves on `complete` after `loading`', async () => {
        const api = makeApi();
        const done = armTabLoadWait(1, api).wait();
        api.tabs.onUpdated._emit(1, { status: 'loading' });
        api.tabs.onUpdated._emit(1, { status: 'complete' });
        expect(await done).toEqual({ ok: true });
        expect(listenerCount(api)).toBe(0);
    });

    it('treats a URL change as the start of the navigation', async () => {
        const api = makeApi();
        const done = armTabLoadWait(1, api).wait();
        api.tabs.onUpdated._emit(1, { status: 'complete', url: 'https://b.example.org/' });
        expect(await done).toEqual({ ok: true });
    });

    it('ignores a `complete` that no start preceded (the old document\'s)', async () => {
        const api = makeApi();
        const done = armTabLoadWait(1, api).wait();
        const tracked = track(done);
        api.tabs.onUpdated._emit(1, { status: 'complete' });
        await Promise.resolve();
        expect(tracked.settled()).toBe(false);
        api.tabs.onUpdated._emit(1, { status: 'loading' });
        api.tabs.onUpdated._emit(1, { status: 'complete' });
        expect(await done).toEqual({ ok: true });
    });

    it('ignores other tabs', async () => {
        const api = makeApi();
        const done = armTabLoadWait(1, api).wait();
        api.tabs.onUpdated._emit(2, { status: 'loading' });
        api.tabs.onUpdated._emit(2, { status: 'complete' });
        api.tabs.onRemoved._emit(2);
        jest.advanceTimersByTime(NO_LOAD_EVENT_TIMEOUT_MS);
        expect(await done).toEqual({ ok: false, reason: 'no_load_event' });
        expect(listenerCount(api)).toBe(0);
    });

    it('reports no_load_event when no event of any kind arrives in the short window', async () => {
        const api = makeApi();
        const done = armTabLoadWait(1, api).wait();
        const tracked = track(done);
        jest.advanceTimersByTime(NO_LOAD_EVENT_TIMEOUT_MS - 1);
        await Promise.resolve();
        expect(tracked.settled()).toBe(false);
        jest.advanceTimersByTime(1);
        expect(await done).toEqual({ ok: false, reason: 'no_load_event' });
        expect(listenerCount(api)).toBe(0);
    });

    it('honours the timeout overrides', async () => {
        const api = makeApi();
        const done = armTabLoadWait(1, api).wait({ noEventTimeoutMs: 250, timeoutMs: 400 });
        jest.advanceTimersByTime(250);
        expect(await done).toEqual({ ok: false, reason: 'no_load_event' });

        const api2 = makeApi();
        const done2 = armTabLoadWait(1, api2).wait({ noEventTimeoutMs: 250, timeoutMs: 400 });
        api2.tabs.onUpdated._emit(1, { status: 'loading' });
        jest.advanceTimersByTime(400);
        expect(await done2).toEqual({ ok: false, reason: 'timeout' });
    });

    it('any event cancels no_load_event; an unfinished load times out', async () => {
        const api = makeApi();
        const done = armTabLoadWait(1, api).wait();
        const tracked = track(done);
        api.tabs.onUpdated._emit(1, { status: 'loading' });
        jest.advanceTimersByTime(TAB_LOAD_TIMEOUT_MS - 1);
        await Promise.resolve();
        expect(tracked.settled()).toBe(false);
        jest.advanceTimersByTime(1);
        expect(await done).toEqual({ ok: false, reason: 'timeout' });
        expect(listenerCount(api)).toBe(0);
    });

    it('reports tab_gone when the tab is removed, and settles only once', async () => {
        const api = makeApi();
        const done = armTabLoadWait(1, api).wait();
        api.tabs.onUpdated._emit(1, { status: 'loading' });
        api.tabs.onRemoved._emit(1);
        jest.advanceTimersByTime(TAB_LOAD_TIMEOUT_MS);
        expect(await done).toEqual({ ok: false, reason: 'tab_gone' });
        expect(listenerCount(api)).toBe(0);
    });

    it('cancel() removes the listeners', () => {
        const api = makeApi();
        armTabLoadWait(1, api).cancel();
        expect(listenerCount(api)).toBe(0);
    });
});
