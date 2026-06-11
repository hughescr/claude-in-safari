import { describe, expect, it } from 'bun:test';
import {
    type DroppableBufferStore,
    type LifecycleHost,
    makeNavTombstone,
    wireTabLifecycleListeners
} from '@/extension/background/lifecycle';

interface RecorderRefMap {
    clearTab(tabId: number): void
    /** Test introspection: tab ids the listener clear-called us for. */
    cleared: number[]
}

interface RecorderBuffers extends DroppableBufferStore {
    dropped: number[]
}

interface RecorderGifState {
    fn:      (tabId: number) => void
    dropped: number[]
}

function makeRefMap(): RecorderRefMap {
    const cleared: number[] = [];
    return {
        cleared,
        clearTab(tabId: number) { cleared.push(tabId); },
    };
}

function makeBuffers(): RecorderBuffers {
    const dropped: number[] = [];
    return {
        dropped,
        dropTab(tabId: number) { dropped.push(tabId); },
    };
}

function makeGifState(): RecorderGifState {
    const dropped: number[] = [];
    return {
        dropped,
        fn: (tabId: number) => { dropped.push(tabId); },
    };
}

interface Listeners {
    onRemoved: ((tabId: number) => void)[]
    onUpdated: ((tabId: number, changeInfo: { url?: string }, tab?: unknown) => void)[]
}

function makeHost(listeners: Listeners): LifecycleHost {
    return {
        tabs: {
            onRemoved: {
                addListener: (cb) => { listeners.onRemoved.push(cb); },
            },
            onUpdated: {
                addListener: (cb) => { listeners.onUpdated.push(cb); },
            },
        },
    };
}

describe('wireTabLifecycleListeners', () => {
    it('clears ref-map and buffer on tabs.onRemoved', () => {
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ refMap, buffers, host: makeHost(listeners) });

        expect(listeners.onRemoved).toHaveLength(1);
        // Simulate a tab being closed.
        listeners.onRemoved[0]?.(42);

        expect(refMap.cleared).toEqual([42]);
        expect(buffers.dropped).toEqual([42]);
    });

    it('drops gif-creator state on tabs.onRemoved when wired', () => {
        // Fix-up #12: a tab close on a tab that was actively recording must
        // also release the gif-creator slot, otherwise its frames buffer
        // (worst case 6000 frames * ~500 KB) and capture timer linger in
        // memory until the service worker restarts.
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const gifState = makeGifState();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({
            refMap,
            buffers,
            dropGifState: gifState.fn,
            host:         makeHost(listeners),
        });

        listeners.onRemoved[0]?.(42);

        expect(gifState.dropped).toEqual([42]);
    });

    it('drops gif-creator state on tabs.onUpdated when URL changes', () => {
        // The new page is a different recording context — a `start_recording`
        // running against the previous URL would otherwise keep capturing
        // frames into the prior session's buffer.
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const gifState = makeGifState();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({
            refMap,
            buffers,
            dropGifState: gifState.fn,
            host:         makeHost(listeners),
        });

        listeners.onUpdated[0]?.(7, { url: 'https://example.test/page' });

        expect(gifState.dropped).toEqual([7]);
    });

    it('does NOT drop gif-creator state on tabs.onUpdated events without a url change', () => {
        // Same shape as the existing ref-map test below: tabs.onUpdated is
        // chatty, status-only events must NOT trigger gif-state teardown.
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const gifState = makeGifState();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({
            refMap,
            buffers,
            dropGifState: gifState.fn,
            host:         makeHost(listeners),
        });

        listeners.onUpdated[0]?.(7, {});
        listeners.onUpdated[0]?.(7, { url: undefined });

        expect(gifState.dropped).toEqual([]);
    });

    it('clears ref-map (not buffers) on tabs.onUpdated when URL changes', () => {
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ refMap, buffers, host: makeHost(listeners) });

        listeners.onUpdated[0]?.(7, { url: 'https://example.test/page' });

        expect(refMap.cleared).toEqual([7]);
        // Capture buffers survive a navigation — that's deliberate; the model
        // may still want to read console / network entries from the page that
        // immediately preceded the new commit.
        expect(buffers.dropped).toEqual([]);
    });

    it('ignores tabs.onUpdated events that do not carry a url change', () => {
        // `tabs.onUpdated` is chatty: it fires multiple times per navigation
        // with `status='loading'` / `status='complete'` and no `url` set, plus
        // for unrelated changes like `title` or `favIconUrl`. None of those
        // replace the DOM, so we must NOT clear the ref-map for them.
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ refMap, buffers, host: makeHost(listeners) });

        listeners.onUpdated[0]?.(7, {});
        listeners.onUpdated[0]?.(7, { url: undefined });

        expect(refMap.cleared).toEqual([]);
        expect(buffers.dropped).toEqual([]);
    });

    it('prefers `browser.tabs.onRemoved` over the chrome / root fallbacks', () => {
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const browserListeners: Listeners = { onRemoved: [], onUpdated: [] };
        const chromeListeners: Listeners = { onRemoved: [], onUpdated: [] };
        const host: LifecycleHost = {
            browser: makeHost(browserListeners),
            chrome:  makeHost(chromeListeners),
        };
        wireTabLifecycleListeners({ refMap, buffers, host });

        // Only the `browser` host received the listener.
        expect(browserListeners.onRemoved).toHaveLength(1);
        expect(chromeListeners.onRemoved).toHaveLength(0);
    });

    it('falls back to chrome host when browser host is absent', () => {
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const chromeListeners: Listeners = { onRemoved: [], onUpdated: [] };
        const host: LifecycleHost = {
            chrome: makeHost(chromeListeners),
        };
        wireTabLifecycleListeners({ refMap, buffers, host });

        expect(chromeListeners.onRemoved).toHaveLength(1);
        chromeListeners.onRemoved[0]?.(99);
        expect(refMap.cleared).toEqual([99]);
        expect(buffers.dropped).toEqual([99]);
    });

    it('no-ops silently when no tabs API surface is present', () => {
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        // No throw expected.
        wireTabLifecycleListeners({ refMap, buffers, host: {} });
        expect(refMap.cleared).toEqual([]);
        expect(buffers.dropped).toEqual([]);
    });

    it('records tabId in navTombstone on tabs.onRemoved', () => {
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const tombstone = makeNavTombstone();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ refMap, buffers, navTombstone: tombstone, host: makeHost(listeners) });

        listeners.onRemoved[0]?.(55);

        expect(tombstone.has(55)).toBe(true);
        // The tombstone records but does not block the normal clearTab call.
        expect(refMap.cleared).toEqual([55]);
    });

    it('records tabId in navTombstone on tabs.onUpdated with url change', () => {
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const tombstone = makeNavTombstone();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ refMap, buffers, navTombstone: tombstone, host: makeHost(listeners) });

        listeners.onUpdated[0]?.(77, { url: 'https://example.test/new' });

        expect(tombstone.has(77)).toBe(true);
        expect(refMap.cleared).toEqual([77]);
    });

    it('does NOT record tabId in navTombstone on tabs.onUpdated without url change', () => {
        const refMap = makeRefMap();
        const buffers = makeBuffers();
        const tombstone = makeNavTombstone();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ refMap, buffers, navTombstone: tombstone, host: makeHost(listeners) });

        listeners.onUpdated[0]?.(77, {});

        expect(tombstone.has(77)).toBe(false);
        expect(refMap.cleared).toEqual([]);
    });
});
