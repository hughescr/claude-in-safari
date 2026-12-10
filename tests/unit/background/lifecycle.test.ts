import { describe, expect, it } from 'bun:test';
import {
    type DroppableBufferStore,
    type LifecycleHost,
    wireTabLifecycleListeners
} from '@/extension/background/lifecycle';

/** A `dropTab` recorder standing in for the buffers. */
interface DropRecorder extends DroppableBufferStore {
    /** Test introspection: tab ids the listener drop-called us for. */
    dropped: number[]
}

interface RecorderGifState {
    fn:      (tabId: number) => void
    dropped: number[]
}

function makeBuffers(): DropRecorder {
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
    it('drops the buffers on tabs.onRemoved', () => {
        const buffers = makeBuffers();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ buffers, host: makeHost(listeners) });

        expect(listeners.onRemoved).toHaveLength(1);
        // Simulate a tab being closed.
        listeners.onRemoved[0]?.(42);

        expect(buffers.dropped).toEqual([42]);
    });

    it('drops gif-creator state on tabs.onRemoved when wired', () => {
        // A tab close on a tab that was actively recording must also release
        // the gif-creator slot, otherwise its frames buffer (worst case 6000
        // frames * ~500 KB) and capture timer linger in memory until the
        // service worker restarts.
        const buffers = makeBuffers();
        const gifState = makeGifState();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({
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
        const buffers = makeBuffers();
        const gifState = makeGifState();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({
            buffers,
            dropGifState: gifState.fn,
            host:         makeHost(listeners),
        });

        listeners.onUpdated[0]?.(7, { url: 'https://example.test/page' });

        expect(gifState.dropped).toEqual([7]);
    });

    it('keeps the buffers on tabs.onUpdated when URL changes', () => {
        // Capture buffers survive a navigation — the model may still want to
        // read console / network entries from the page that immediately
        // preceded the new commit.
        const buffers = makeBuffers();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ buffers, host: makeHost(listeners) });

        listeners.onUpdated[0]?.(7, { url: 'https://example.test/page' });

        expect(buffers.dropped).toEqual([]);
    });

    it('ignores tabs.onUpdated events that do not carry a url change', () => {
        // `tabs.onUpdated` is chatty: it fires multiple times per navigation
        // with `status='loading'` / `status='complete'` and no `url` set, plus
        // for unrelated changes like `title` or `favIconUrl`.
        const buffers = makeBuffers();
        const gifState = makeGifState();
        const listeners: Listeners = { onRemoved: [], onUpdated: [] };
        wireTabLifecycleListeners({ buffers, dropGifState: gifState.fn, host: makeHost(listeners) });

        listeners.onUpdated[0]?.(7, {});
        listeners.onUpdated[0]?.(7, { url: undefined });

        expect(buffers.dropped).toEqual([]);
        expect(gifState.dropped).toEqual([]);
    });

    it('prefers `browser.tabs.onRemoved` over the chrome / root fallbacks', () => {
        const buffers = makeBuffers();
        const browserListeners: Listeners = { onRemoved: [], onUpdated: [] };
        const chromeListeners: Listeners = { onRemoved: [], onUpdated: [] };
        const host: LifecycleHost = {
            browser: makeHost(browserListeners),
            chrome:  makeHost(chromeListeners),
        };
        wireTabLifecycleListeners({ buffers, host });

        // Only the `browser` host received the listener.
        expect(browserListeners.onRemoved).toHaveLength(1);
        expect(chromeListeners.onRemoved).toHaveLength(0);
    });

    it('falls back to chrome host when browser host is absent', () => {
        const buffers = makeBuffers();
        const chromeListeners: Listeners = { onRemoved: [], onUpdated: [] };
        const host: LifecycleHost = {
            chrome: makeHost(chromeListeners),
        };
        wireTabLifecycleListeners({ buffers, host });

        expect(chromeListeners.onRemoved).toHaveLength(1);
        chromeListeners.onRemoved[0]?.(99);
        expect(buffers.dropped).toEqual([99]);
    });

    it('no-ops silently when no tabs API surface is present', () => {
        const buffers = makeBuffers();
        // No throw expected.
        wireTabLifecycleListeners({ buffers, host: {} });
        expect(buffers.dropped).toEqual([]);
    });
});
