import { describe, expect, it } from 'bun:test';
import {
    attachShimListener,
    BufferStore,
    handleShimMessage,
    persistableBuffers,
    type RuntimeOnMessageLike,
    type SenderLike,
    UNLOAD_CANCEL_WINDOW_MS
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

    it('drainConsole with limit truncates the result to the NEWEST entries', () => {
        const store = new BufferStore();
        for(const i of [0, 1, 2, 3]) {
            store.push(2, consolePayload(`m-${i}`));
        }
        const drained = store.drainConsole(2, { limit: 2 });
        expect(drained).toHaveLength(2);
        expect(drained.map(e => e.args[0])).toEqual(['m-2', 'm-3']);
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

    it('drainConsole({ limit, clear }) with partial drain returns the NEWEST and preserves the un-returned head', () => {
        const store = new BufferStore();
        for(const i of [0, 1, 2, 3, 4]) {
            store.push(3, consolePayload(`m-${i}`));
        }
        const drained = store.drainConsole(3, { limit: 2, clear: true });
        // newest 2 are returned
        expect(drained.map(e => e.args[0])).toEqual(['m-3', 'm-4']);
        // The remaining 3 older entries must still be in the buffer.
        expect(store.sizes(3).console).toBe(3);
        const remaining = store.drainConsole(3);
        expect(remaining.map(e => e.args[0])).toEqual(['m-0', 'm-1', 'm-2']);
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

    // ─── splice(-0) footgun guard (review pass #15 fix #3) ───────────────
    //
    // `buf.splice(-0)` collapses to `buf.splice(0)` in JavaScript because
    // -0 === 0. If `out.length === 0` (e.g. a future caller passes `limit:0`)
    // the partial-drain path would wipe the entire buffer. The fix adds an
    // early-return guard before the splice so an empty result never mutates
    // the underlying buffer.

    it('drainConsole({ limit: 0, clear: true }) returns empty without clearing the buffer', () => {
        const store = new BufferStore();
        for(const i of [0, 1, 2]) {
            store.push(6, consolePayload(`m-${i}`));
        }
        // Passing limit: 0 produces an empty result. Without the guard,
        // `buf.splice(-0)` == `buf.splice(0)` would wipe all 3 entries.
        const drained = store.drainConsole(6, { limit: 0, clear: true });
        expect(drained).toHaveLength(0);
        // Buffer must be untouched.
        expect(store.sizes(6).console).toBe(3);
    });

    it('drainNetwork({ limit, clear }) returns the NEWEST and preserves un-returned older entries on partial drain', () => {
        const store = new BufferStore();
        for(const i of [0, 1, 2, 3]) {
            store.push(5, networkPayload(`https://x/${i.toString()}`));
        }
        const drained = store.drainNetwork(5, { limit: 1, clear: true });
        expect(drained).toHaveLength(1);
        // newest 1 is returned
        expect(drained[0]?.url).toBe('https://x/3');
        expect(store.sizes(5).network).toBe(3);
        const remaining = store.drainNetwork(5);
        expect(remaining.map(e => e.url)).toEqual(['https://x/0', 'https://x/1', 'https://x/2']);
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

    it('numbers every accepted entry as it arrives, in all tabs; refused and restored entries get no number', () => {
        const store = new BufferStore();
        for(const [tabId, payload] of [[1, consolePayload('a')], [2, networkPayload('https://x')], [-1, consolePayload('refused tab')]] as const) {
            store.push(tabId, payload);
        }
        expect(store.position()).toBe(2);
        const [first] = store.drainConsole(1);
        const [second] = store.drainNetwork(2);
        expect(first === undefined ? undefined : store.arrivalOf(first)).toBe(1);
        expect(second === undefined ? undefined : store.arrivalOf(second)).toBe(2);
        const restored = new BufferStore();
        restored.restoreSnapshot(store.persistedSnapshot());
        const [again] = restored.drainConsole(1);
        expect(again === undefined ? 'missing' : restored.arrivalOf(again)).toBeUndefined();
        expect(restored.position()).toBe(0);
        expect(restored.epoch).not.toBe(store.epoch);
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

// ─── requests cancelled by the page unloading ─────────────────────────────────
//
// Measured in Safari 27.2 (macOS 27.2): a page's pending request fails (fetch
// `TypeError: Load failed`, XHR `network error` with status 0) when the
// navigation starts, its entry reaches the background, and the page is hidden
// (trusted `pagehide`, the content script's notice) 1 to 26 ms later, or as
// late as the next page's server takes to answer (1.5 s measured with a slow
// one). Times below are the page's / background's `Date.now()`.

describe('BufferStore.markUnloadCancelled / the page-hidden notice', () => {
    const TAB = 7;
    const HIDDEN_AT = 1_000_000;

    function request(fields: Partial<CapturedNetworkRequest>): CapturedPayload {
        const entry: CapturedNetworkRequest = { t: HIDDEN_AT - 500, durationMs: 498, type: 'fetch', method: 'GET', url: '/hang', ...fields };
        return { kind: 'captured', channel: 'network', entry };
    }

    /** Push `payloads` into `TAB`'s buffers, in order, as the content script relays them. */
    function receive(store: BufferStore, ...payloads: CapturedPayload[]): void {
        for(const payload of payloads) {
            store.push(TAB, payload);
        }
    }

    function errors(store: BufferStore): (string | undefined)[] {
        return store.drainNetwork(TAB).map(e => e.error);
    }

    function hide(store: BufferStore, at = HIDDEN_AT): boolean {
        return handleShimMessage(store, { kind: 'page-hidden' }, { tab: { id: TAB } }, () => at);
    }

    it('re-records a failure that arrived just before the notice (the measured order) as cancelled by the unloading', () => {
        const store = new BufferStore();
        receive(
            store,
            request({ error: 'TypeError: Load failed', durationMs: 1198 }),
            request({ type: 'xhr', status: 0, error: 'network error' })
        );
        expect(hide(store, HIDDEN_AT + 700)).toBe(true);
        expect(errors(store)).toEqual([
            'AbortError: the page was unloading: TypeError: Load failed',
            'AbortError: the page was unloading: network error',
        ]);
    });

    it('re-records a failure whose entry arrives only after the notice, as it is received', () => {
        const store = new BufferStore();
        hide(store);
        store.push(TAB, request({ error: 'TypeError: Load failed' }));
        expect(errors(store)).toEqual(['AbortError: the page was unloading: TypeError: Load failed']);
    });

    it('keeps a failure that ended after the page was hidden (a page shown since, or the next one)', () => {
        const store = new BufferStore();
        hide(store);
        store.push(TAB, request({ t: HIDDEN_AT + 100, durationMs: 5, error: 'TypeError: Load failed' }));
        hide(store, HIDDEN_AT + 50);
        expect(errors(store)).toEqual(['TypeError: Load failed']);
    });

    it('forgets the hidden time with the tab', () => {
        const store = new BufferStore();
        hide(store);
        store.dropTab(TAB);
        store.push(TAB, request({ error: 'TypeError: Load failed' }));
        expect(errors(store)).toEqual(['TypeError: Load failed']);
    });

    it('keeps the arrival number, so an activity cursor taken before still covers the entry', () => {
        const store = new BufferStore();
        store.push(TAB, request({ error: 'TypeError: Load failed' }));
        const [before] = store.drainNetwork(TAB);
        hide(store);
        const [after] = store.drainNetwork(TAB);
        expect(after).toBe(before);
        expect(after === undefined ? undefined : store.arrivalOf(after)).toBe(1);
    });

    it(`counts a failure that ended exactly ${UNLOAD_CANCEL_WINDOW_MS} ms before the page was hidden, not one a millisecond earlier`, () => {
        const store = new BufferStore();
        receive(
            store,
            request({ t: HIDDEN_AT - UNLOAD_CANCEL_WINDOW_MS - 10, durationMs: 10, error: 'TypeError: Load failed' }),
            request({ t: HIDDEN_AT - UNLOAD_CANCEL_WINDOW_MS - 11, durationMs: 10, error: 'TypeError: Load failed' })
        );
        hide(store);
        expect(errors(store)).toEqual(['AbortError: the page was unloading: TypeError: Load failed', 'TypeError: Load failed']);
    });

    it('keeps a response, the page\'s own abort and a timeout as they are', () => {
        const store = new BufferStore();
        receive(
            store,
            request({ status: 404 }),
            request({ status: 200 }),
            request({ error: 'AbortError: The operation was aborted.' }),
            request({ error: 'TimeoutError: The operation timed out.' }),
            request({ type: 'xhr', status: 0, error: 'TimeoutError: the request timed out' })
        );
        hide(store);
        expect(errors(store)).toEqual([
            undefined,
            undefined,
            'AbortError: The operation was aborted.',
            'TimeoutError: The operation timed out.',
            'TimeoutError: the request timed out',
        ]);
    });

    it('re-records an entry once: a second notice leaves it as it is', () => {
        const store = new BufferStore();
        store.push(TAB, request({ error: 'TypeError: Load failed' }));
        hide(store);
        hide(store);
        expect(errors(store)).toEqual(['AbortError: the page was unloading: TypeError: Load failed']);
    });

    it('touches only the notifying tab, and only entries it received (not ones restored from storage)', () => {
        const store = new BufferStore();
        store.restoreSnapshot({ console: {}, network: { [TAB]: [request({ error: 'TypeError: Load failed' }).entry as CapturedNetworkRequest] } });
        store.push(TAB + 1, request({ error: 'TypeError: Load failed' }));
        hide(store);
        expect(errors(store)).toEqual(['TypeError: Load failed']);
        expect(store.drainNetwork(TAB + 1).map(e => e.error)).toEqual(['TypeError: Load failed']);
    });

    it('drops a notice with no sender tab (a page script cannot send one through the leaked browser.runtime)', () => {
        const store = new BufferStore();
        store.push(TAB, request({ error: 'TypeError: Load failed' }));
        expect(handleShimMessage(store, { kind: 'page-hidden' }, {}, () => HIDDEN_AT)).toBe(true);
        expect(errors(store)).toEqual(['TypeError: Load failed']);
    });

    it('cuts the re-recorded error at 256 characters, never inside a surrogate pair', () => {
        const store = new BufferStore();
        const prefix = 'AbortError: the page was unloading: ';
        const own = `${'x'.repeat(255 - prefix.length)}😀tail`;
        store.push(TAB, request({ error: own }));
        hide(store);
        expect(errors(store)).toEqual([`${prefix}${'x'.repeat(255 - prefix.length)}`]);
    });

    it('calls onMutate only when it re-recorded something', () => {
        let mutations = 0;
        const counted = (): BufferStore => new BufferStore({
            console:  10,
            network:  10,
            onMutate: () => {
                mutations += 1;
            },
        });
        const quiet = counted();
        quiet.push(TAB, request({ status: 404 }));
        mutations = 0;
        hide(quiet);
        expect(mutations).toBe(0);
        const failed = counted();
        failed.push(TAB, request({ error: 'TypeError: Load failed' }));
        mutations = 0;
        hide(failed);
        expect(mutations).toBe(1);
    });
});

function makeStoreWithCounter(
    cap = 100
): { store: BufferStore, count: () => number, reset: () => void } {
    let calls = 0;
    const store = new BufferStore({
        console:  cap,
        network:  cap,
        onMutate: () => {
            calls += 1;
        },
    });
    return {
        store,
        count: () => calls,
        reset: () => {
            calls = 0;
        },
    };
}

describe('BufferStore onMutate callback', () => {
    it('fires onMutate after push with a valid console payload', () => {
        const { store, count } = makeStoreWithCounter();
        store.push(1, consolePayload('a'));
        expect(count()).toBe(1);
    });

    it('fires onMutate after push with a valid network payload', () => {
        const { store, count } = makeStoreWithCounter();
        store.push(1, networkPayload('https://x'));
        expect(count()).toBe(1);
    });

    it('does NOT fire onMutate for invalid tab id', () => {
        const { store, count } = makeStoreWithCounter();
        store.push(-1, consolePayload('a'));
        expect(count()).toBe(0);
    });

    it('does NOT fire onMutate for malformed payload', () => {
        const { store, count } = makeStoreWithCounter();
        const bad: CapturedPayload = {
            kind:    'captured',
            channel: 'console',
            entry:   {} as unknown as CapturedConsoleMessage,
        };
        store.push(1, bad);
        expect(count()).toBe(0);
    });

    it('fires onMutate after drainConsole({ clear: true }) with entries', () => {
        const { store, count, reset } = makeStoreWithCounter();
        store.push(1, consolePayload('a'));
        reset(); // reset after push
        store.drainConsole(1, { clear: true });
        expect(count()).toBe(1);
    });

    it('does NOT fire onMutate after drainConsole({ clear: true }) on empty buffer', () => {
        const { store, count } = makeStoreWithCounter();
        store.drainConsole(42, { clear: true });
        expect(count()).toBe(0);
    });

    it('fires onMutate after drainNetwork({ clear: true }) with entries', () => {
        const { store, count, reset } = makeStoreWithCounter();
        store.push(1, networkPayload('https://x'));
        reset();
        store.drainNetwork(1, { clear: true });
        expect(count()).toBe(1);
    });

    it('does NOT fire onMutate after drainNetwork({ clear: false })', () => {
        const { store, count, reset } = makeStoreWithCounter();
        store.push(1, networkPayload('https://x'));
        reset();
        store.drainNetwork(1, { clear: false });
        expect(count()).toBe(0);
    });

    it('fires onMutate after dropTab when state was present', () => {
        const { store, count, reset } = makeStoreWithCounter();
        store.push(1, consolePayload('a'));
        reset();
        store.dropTab(1);
        expect(count()).toBe(1);
    });

    it('does NOT fire onMutate after dropTab when tab was empty', () => {
        const { store, count } = makeStoreWithCounter();
        store.dropTab(99);
        expect(count()).toBe(0);
    });

    it('wireOnMutate replaces the constructor-supplied callback', () => {
        let constructorCalls = 0;
        let wireCalls = 0;
        const store = new BufferStore({
            console:  100,
            network:  100,
            onMutate: () => {
                constructorCalls += 1;
            },
        });
        store.wireOnMutate(() => {
            wireCalls += 1;
        });
        store.push(1, consolePayload('a'));
        expect(constructorCalls).toBe(0);
        expect(wireCalls).toBe(1);
    });
});

describe('BufferStore.snapshot', () => {
    it('returns empty snapshot for a new store', () => {
        const store = new BufferStore();
        const snap = store.snapshot();
        expect(snap.console).toEqual({});
        expect(snap.network).toEqual({});
    });

    it('snapshot includes all tabs and entries', () => {
        const store = new BufferStore();
        for(const payload of [consolePayload('a'), consolePayload('b')]) {
            store.push(1, payload);
        }
        store.push(2, networkPayload('https://x'));
        const snap = store.snapshot();
        expect(Object.keys(snap.console)).toEqual(['1']);
        expect(snap.console[1]).toHaveLength(2);
        expect(Object.keys(snap.network)).toEqual(['2']);
        expect(snap.network[2]).toHaveLength(1);
    });

    it('network entries keep the optional captureError field through push/drain/snapshot', () => {
        const store = new BufferStore();
        const entry: CapturedNetworkRequest = { t: 1, type: 'fetch', method: 'POST', url: 'https://x', captureError: 'request-clone: boom' };
        store.push(3, { kind: 'captured', channel: 'network', entry });
        expect(store.drainNetwork(3)[0]?.captureError).toBe('request-clone: boom');
        expect(store.snapshot().network[3]?.[0]?.captureError).toBe('request-clone: boom');
    });

    it('snapshot is a copy — mutations do not affect the live store', () => {
        const store = new BufferStore();
        store.push(1, consolePayload('original'));
        const snap = store.snapshot();
        // The snapshot returns typed arrays; add a bogus entry to the snapshot copy
        // and verify the live store is unaffected.
        // Mutate the snapshot array — the live store should be unaffected.
        snap.console[1]?.push({ t: 999, level: 'log', args: ['injected'] });
        expect(store.sizes(1).console).toBe(1);
    });
});

describe('BufferStore.persistedSnapshot / persistableBuffers', () => {
    const bodied: CapturedNetworkRequest = {
        t:                 5,
        type:              'fetch',
        method:            'POST',
        url:               'https://api.example.com/x',
        status:            200,
        requestHeaders:    { 'content-type': 'application/json' },
        requestBody:       '{"q":1}',
        requestTruncated:  true,
        responseHeaders:   { 'content-type': 'application/json' },
        responseBody:      'response-body-text',
        responseTruncated: true,
        captureError:      'headers: boom',
    };

    function storeWithBodies(): BufferStore {
        const store = new BufferStore();
        const noBody: CapturedNetworkRequest = { t: 6, type: 'fetch', method: 'GET', url: 'https://nobody', requestBody: null };
        for(const payload of [
            { kind: 'captured', channel: 'network', entry: { ...bodied } },
            { kind: 'captured', channel: 'network', entry: noBody },
            consolePayload('hello'),
        ] as CapturedPayload[]) {
            store.push(1, payload);
        }
        return store;
    }

    it('drops request/response bodies and their truncation flags, keeps everything else', () => {
        const persisted = storeWithBodies().persistedSnapshot().network[1] ?? [];
        expect(persisted[0]).toEqual({
            t:               5,
            type:            'fetch',
            method:          'POST',
            url:             'https://api.example.com/x',
            status:          200,
            requestHeaders:  { 'content-type': 'application/json' },
            responseHeaders: { 'content-type': 'application/json' },
            captureError:    'headers: boom',
        });
        // `null` means "no body was sent": a fact about the request, kept.
        expect(persisted[1]?.requestBody).toBeNull();
    });

    it('leaves the in-memory buffers (and snapshot()) with their bodies', () => {
        const store = storeWithBodies();
        store.persistedSnapshot();
        const live = store.drainNetwork(1);
        expect(live[0]).toEqual(bodied);
        expect(store.snapshot().network[1]?.[0]).toEqual(bodied);
    });

    it('persistableBuffers stamps savedAt and prunes oldest-first across tabs and channels to the budget', () => {
        const store = new BufferStore();
        const big = 'x'.repeat(500);
        for(const [tab, t] of [[1, 10], [2, 20], [1, 30], [2, 40]] as const) {
            store.push(tab, { kind: 'captured', channel: 'console', entry: { t, level: 'log', args: [big] } });
        }
        const full = JSON.stringify({ ...store.persistedSnapshot(), savedAt: 7 }).length;
        const value = persistableBuffers(store, 7, full - 1) as {
            console: Record<string, { t: number }[]>
            savedAt: number
        };
        expect(value.savedAt).toBe(7);
        expect(value.console['1']?.map(e => e.t)).toEqual([30]);
        expect(value.console['2']?.map(e => e.t)).toEqual([20, 40]);
        // Not mutated: the live store keeps all four.
        expect(store.sizes(1).console + store.sizes(2).console).toBe(4);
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
