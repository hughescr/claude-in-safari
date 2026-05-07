import { describe, expect, it } from 'bun:test';
import {
    attachShimListener,
    BufferStore,
    handleShimMessage,
    type RuntimeOnMessageLike,
    type SenderLike
} from '@/extension/background/buffers';
import {
    type CapturedConsoleMessage,
    type CapturedNetworkRequest,
    type CapturedPayload
} from '@/extension/shims';

function consolePayload(arg: string): CapturedPayload {
    const entry: CapturedConsoleMessage = { t: 1, level: 'log', args: [arg] };
    return { kind: 'captured', channel: 'console', entry };
}

function networkPayload(url: string): CapturedPayload {
    const entry: CapturedNetworkRequest = {
        t:      1,
        type:   'fetch',
        method: 'GET',
        url,
    };
    return { kind: 'captured', channel: 'network', entry };
}

describe('BufferStore', () => {
    it('pushes and drains console entries per tab', () => {
        const store = new BufferStore({ console: 100, network: 100 });
        for(const [tab, msg] of [[1, 'a'], [1, 'b'], [2, 'c']] as const) {
            store.push(tab, consolePayload(msg));
        }

        const tab1 = store.drainConsole(1);
        expect(tab1.map(e => e.args[0])).toEqual(['a', 'b']);
        const tab2 = store.drainConsole(2);
        expect(tab2.map(e => e.args[0])).toEqual(['c']);
        // Drains return a copy by default — no `clear` option means buffer is intact.
        expect(store.sizes(1).console).toBe(2);
    });

    it('drainConsole({ clear: true }) empties the buffer', () => {
        const store = new BufferStore();
        store.push(5, consolePayload('x'));
        const drained = store.drainConsole(5, { clear: true });
        expect(drained).toHaveLength(1);
        expect(store.sizes(5).console).toBe(0);
    });

    it('overflow drops oldest entries (FIFO)', () => {
        const store = new BufferStore({ console: 3, network: 100 });
        for(const i of [0, 1, 2, 3, 4]) {
            store.push(7, consolePayload(`${i}`));
        }
        const drained = store.drainConsole(7);
        expect(drained.map(e => e.args[0])).toEqual(['2', '3', '4']);
    });

    it('keeps console and network buffers independent', () => {
        const store = new BufferStore();
        const payloads = [consolePayload('c1'), networkPayload('https://x')];
        for(const p of payloads) {
            store.push(1, p);
        }
        expect(store.sizes(1)).toEqual({ console: 1, network: 1 });
        store.drainConsole(1, { clear: true });
        expect(store.sizes(1)).toEqual({ console: 0, network: 1 });
    });

    it('drainConsole with limit truncates the result', () => {
        const store = new BufferStore();
        for(const i of [0, 1, 2, 3]) {
            store.push(2, consolePayload(`m-${i}`));
        }
        const drained = store.drainConsole(2, { limit: 2 });
        expect(drained).toHaveLength(2);
        expect(drained.map(e => e.args[0])).toEqual(['m-0', 'm-1']);
    });

    // ─── partial-drain + clear: data-loss footgun (review pass #11) ───
    //
    // Older behavior: when `clear=true` AND `limit < buf.length`, the
    // returned slice was the prefix but the entire tab buffer was deleted
    // — silently losing the un-returned tail. The fix splices off only
    // the returned prefix.
    //
    // Currently unreachable in production code (callers pass `limit` and
    // `clear` separately) but the API is now sound either way.

    it('drainConsole({ limit, clear }) with partial drain preserves the un-returned tail', () => {
        const store = new BufferStore();
        for(const i of [0, 1, 2, 3, 4]) {
            store.push(3, consolePayload(`m-${i}`));
        }
        const drained = store.drainConsole(3, { limit: 2, clear: true });
        expect(drained.map(e => e.args[0])).toEqual(['m-0', 'm-1']);
        // The remaining 3 entries must still be in the buffer.
        expect(store.sizes(3).console).toBe(3);
        const remaining = store.drainConsole(3);
        expect(remaining.map(e => e.args[0])).toEqual(['m-2', 'm-3', 'm-4']);
    });

    it('drainConsole({ limit, clear }) with limit >= buf.length clears the whole buffer', () => {
        const store = new BufferStore();
        for(const i of [0, 1]) {
            store.push(4, consolePayload(`m-${i}`));
        }
        const drained = store.drainConsole(4, { limit: 50, clear: true });
        expect(drained).toHaveLength(2);
        expect(store.sizes(4).console).toBe(0);
    });

    it('drainNetwork({ limit, clear }) preserves un-returned network entries on partial drain', () => {
        const store = new BufferStore();
        for(const i of [0, 1, 2, 3]) {
            store.push(5, networkPayload(`https://x/${i.toString()}`));
        }
        const drained = store.drainNetwork(5, { limit: 1, clear: true });
        expect(drained).toHaveLength(1);
        expect(drained[0]?.url).toBe('https://x/0');
        expect(store.sizes(5).network).toBe(3);
        const remaining = store.drainNetwork(5);
        expect(remaining.map(e => e.url)).toEqual(['https://x/1', 'https://x/2', 'https://x/3']);
    });

    it('dropTab removes both buffers for the tab', () => {
        const store = new BufferStore();
        for(const p of [consolePayload('a'), networkPayload('https://x')]) {
            store.push(9, p);
        }
        store.dropTab(9);
        expect(store.sizes(9)).toEqual({ console: 0, network: 0 });
    });

    it('rejects negative or non-integer tab ids silently', () => {
        const store = new BufferStore();
        for(const id of [-1, 1.5]) {
            store.push(id, consolePayload('bad'));
        }
        expect(store.drainConsole(-1)).toEqual([]);
        expect(store.drainConsole(1.5)).toEqual([]);
    });

    it('falls back to default cap when given an invalid value', () => {
        const store = new BufferStore({ console: 0, network: -5 });
        // No throw; first push lands in the default-sized buffer.
        store.push(1, consolePayload('a'));
        expect(store.sizes(1).console).toBe(1);
    });
});

describe('handleShimMessage', () => {
    it('routes captured payloads to the buffer using sender.tab.id', () => {
        const store = new BufferStore();
        const sender: SenderLike = { tab: { id: 4 } };
        const accepted = handleShimMessage(store, consolePayload('hi'), sender);
        expect(accepted).toBe(true);
        expect(store.sizes(4).console).toBe(1);
    });

    it('drops payloads with no tab id', () => {
        const store = new BufferStore();
        const accepted = handleShimMessage(store, consolePayload('hi'), {});
        // The payload is well-shaped so we still claim it (returns true) so
        // that any peer dispatcher won't try to handle it again — but no
        // buffer write happens.
        expect(accepted).toBe(true);
        expect(store.sizes(0).console).toBe(0);
    });

    it('returns false for non-captured messages', () => {
        const store = new BufferStore();
        const accepted = handleShimMessage(store, { kind: 'something_else' }, { tab: { id: 1 } });
        expect(accepted).toBe(false);
    });

    it('rejects malformed entries inside an otherwise-valid payload', () => {
        const store = new BufferStore();
        const bad: CapturedPayload = {
            kind:    'captured',
            channel: 'console',
            // Missing required fields: store.push must drop it.
            entry:   {} as unknown as CapturedConsoleMessage,
        };
        const accepted = handleShimMessage(store, bad, { tab: { id: 1 } });
        expect(accepted).toBe(true);
        expect(store.sizes(1).console).toBe(0);
    });
});

describe('attachShimListener', () => {
    it('subscribes to runtime.onMessage and routes payloads on emit', () => {
        const store = new BufferStore();
        const handlers: ((msg: unknown, sender: SenderLike, sendResponse: (r?: unknown) => void) => boolean | void)[] = [];
        const onMessage: RuntimeOnMessageLike = {
            addListener: (cb) => {
                handlers.push(cb);
            },
        };
        attachShimListener(store, onMessage);
        expect(handlers).toHaveLength(1);

        // Simulate inbound traffic.
        handlers[0]?.(consolePayload('a'), { tab: { id: 11 } }, () => undefined);
        handlers[0]?.(networkPayload('https://x'), { tab: { id: 11 } }, () => undefined);

        expect(store.sizes(11)).toEqual({ console: 1, network: 1 });
    });
});
