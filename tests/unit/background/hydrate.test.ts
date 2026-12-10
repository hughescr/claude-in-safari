/**
 * Unit tests for the startup hydration function (`hydrateBackgroundState`).
 *
 * These tests verify that stored refMap and buffer snapshots are correctly
 * restored onto the live singletons, that schema validation skips malformed
 * entries without crashing, and that hydration does NOT trigger onMutate on
 * either store.
 *
 * The refMap v2 snapshot format nests entries under (tabId, mcpUuid) via an
 * ordered array of pairs (not a plain object — see ref-map.ts):
 *   byTab: [[1, { 'mcp-a': { entries: [...], nextSeq: N } }]]
 * The ref-entry timestamp field is `allocatedAt` (renamed from `t` in v1).
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { createMockStorageLocal } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { BufferStore, persistableBuffers } from '@/extension/background/buffers';
import { hydrateBackgroundState } from '@/extension/background/hydrate';
import { makeNavTombstone } from '@/extension/background/lifecycle';
import { makeBackgroundStorage, STORAGE_KEY_BUFFERS, STORAGE_KEY_REFMAP, STORAGE_KEY_REFMAP_V1 } from '@/extension/background/storage';
import { refMap } from '@/extension/dom';

// Covers buffer-only hydration too: it also receives the live ref-map.
isolateRefMap();

const MCP_A = 'mcp-a';
const MCP_B = 'mcp-b';

// ─────────────────────────── helpers ─────────────────────────────────────────

function makeStore(): BufferStore {
    return new BufferStore({ console: 1000, network: 500 });
}

// ─────────────────────────── refMap hydration ────────────────────────────────

describe('hydrateBackgroundState — refMap', () => {
    it('restores ref entries from storage and resolves them', async () => {
        const snap = {
            byTab: [
                [1, {
                    [MCP_A]: {
                        entries: [
                            ['ref_3', { refId: 'ref_3', selector: '#btn', allocatedAt: 1000 }],
                        ],
                        nextSeq: 4,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        const entry = refMap.resolve(1, MCP_A, 'ref_3');
        expect(entry).toBeDefined();
        expect(entry?.selector).toBe('#btn');
        expect(entry?.allocatedAt).toBe(1000);
    });

    it('reseeds nextSeq so allocate() does not collide with restored ids', async () => {
        const snap = {
            byTab: [
                [1, {
                    [MCP_A]: {
                        entries: [
                            ['ref_5', { refId: 'ref_5', selector: '#x', allocatedAt: 1 }],
                        ],
                        nextSeq: 6,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        // The next allocation should be ref_6 (not ref_1).
        const next = refMap.allocate(1, MCP_A, '#new');
        expect(next.refId).toBe('ref_6');
    });

    it('restores entries for multiple tabs and multiple MCP scopes', async () => {
        const snap = {
            byTab: [
                [1, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#a', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
                [2, {
                    [MCP_B]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#b', allocatedAt: 2 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        expect(refMap.resolve(1, MCP_A, 'ref_1')?.selector).toBe('#a');
        expect(refMap.resolve(2, MCP_B, 'ref_1')?.selector).toBe('#b');
        // Cross-scope isolation: MCP_B cannot see MCP_A's ref on tab 1.
        expect(refMap.resolve(1, MCP_B, 'ref_1')).toBeUndefined();
    });

    it('does NOT fire onMutate during hydration', async () => {
        const snap = {
            byTab: [
                [1, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#x', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        let mutateCalls = 0;
        refMap.wireOnMutate(() => {
            mutateCalls += 1;
        });

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        expect(mutateCalls).toBe(0);
    });

    it('skips malformed ref entries and continues with valid ones', async () => {
        const snap = {
            byTab: [
                [1, {
                    [MCP_A]: {
                        entries: [
                            // valid
                            ['ref_1', { refId: 'ref_1', selector: '#ok', allocatedAt: 1 }],
                            // missing selector
                            ['ref_2', { refId: 'ref_2', allocatedAt: 2 }],
                            // pair too short
                            ['ref_3'],
                            // valid
                            ['ref_4', { refId: 'ref_4', selector: '#also-ok', allocatedAt: 4 }],
                        ],
                        nextSeq: 5,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        expect(refMap.resolve(1, MCP_A, 'ref_1')?.selector).toBe('#ok');
        expect(refMap.resolve(1, MCP_A, 'ref_2')).toBeUndefined();
        expect(refMap.resolve(1, MCP_A, 'ref_3')).toBeUndefined();
        expect(refMap.resolve(1, MCP_A, 'ref_4')?.selector).toBe('#also-ok');
    });

    it('no-ops gracefully when refMap key is missing from storage', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        // Nothing should be in the refMap.
        expect(refMap.size(1)).toBe(0);
    });

    it('no-ops gracefully when refMap snapshot is malformed', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: 'not-an-object' });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        expect(refMap.size(1)).toBe(0);
    });

    it('skips entries with non-numeric tabId and does not throw', async () => {
        // Use a tabId that parses as NaN when Number() is called on it.
        const snap = {
            byTab: [
                ['invalid', {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#x', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        // The invalid tab ID entry should not have been inserted.
        expect(refMap.size(1)).toBe(0);
    });

    it('calls sweepClosedTabs when host.tabs is provided', async () => {
        const snap = {
            byTab: [
                [1, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#x', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
                [99, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#y', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        // Only tab 1 is live; tab 99 is closed.
        const fakeTabsQuery = {
            async query(_info: Record<string, unknown>) {
                return [{ id: 1 }];
            },
        };

        await hydrateBackgroundState({
            storage,
            refMap,
            buffers: makeStore(),
            host:    { tabs: fakeTabsQuery },
            now:     () => 0,
        });

        expect(refMap.resolve(1, MCP_A, 'ref_1')?.selector).toBe('#x');
        expect(refMap.size(99)).toBe(0);
    });

    it('removes the legacy v1 ref-map key and leaves the v2 key untouched', async () => {
        // Pre-populate both keys in storage. Hydrate should remove v1 and leave v2 intact.
        const v2Snap = {
            byTab: [
                [1, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#a', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        // v1 shape is irrelevant for this test — we just need it present so we can assert deletion.
        const v1Junk = { byTab: { '1': [{ refId: 'ref_1', selector: '#old', t: 1 }] }, savedAt: 1 };
        const local = createMockStorageLocal({
            [STORAGE_KEY_REFMAP]:    v2Snap,
            [STORAGE_KEY_REFMAP_V1]: v1Junk,
        });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        // v2 data should be restored.
        expect(refMap.resolve(1, MCP_A, 'ref_1')?.selector).toBe('#a');

        // v1 key must be removed.
        const storeAfter = await local.get(STORAGE_KEY_REFMAP_V1);
        expect(storeAfter[STORAGE_KEY_REFMAP_V1]).toBeUndefined();

        // v2 key must still be present (we didn't remove it).
        const v2After = await local.get(STORAGE_KEY_REFMAP);
        expect(v2After[STORAGE_KEY_REFMAP]).toBeDefined();
    });

    it('rejects plain-object byTab (old format) without crashing', async () => {
        // A snapshot with byTab as a plain Record object (the pre-Phase-3 format)
        // must be silently rejected — parseRefMapSnapshot expects an array.
        const oldFormatSnap = {
            byTab: {
                '1': {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#x', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                },
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: oldFormatSnap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        // Nothing should be hydrated since the format is invalid.
        expect(refMap.size(1)).toBe(0);
    });

    it('skips tab entry where byMcp is an array instead of an object', async () => {
        // rawByMcp is an array — typeof [] === 'object' so the Array.isArray guard
        // is the only thing that prevents it from being passed to parseMcpByTab.
        const snap = {
            byTab: [
                [5, [['array', 'instead', 'of', 'object']]],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore(), now: () => 0 });

        // The array entry must be skipped cleanly; nothing should be hydrated.
        expect(refMap.size(5)).toBe(0);
    });
});

// ─────────────────────────── buffer hydration ────────────────────────────────

describe('hydrateBackgroundState — buffers', () => {
    it('restores console and network entries from storage', async () => {
        const snap = {
            console: {
                '1': [
                    { t: 100, level: 'log', args: ['hello'] },
                ],
            },
            network: {
                '1': [
                    { t: 200, method: 'GET', url: 'https://example.com' },
                ],
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        expect(buffers.sizes(1).console).toBe(1);
        expect(buffers.sizes(1).network).toBe(1);
        const consoleEntries = buffers.drainConsole(1);
        expect(consoleEntries[0]?.level).toBe('log');
        const networkEntries = buffers.drainNetwork(1);
        expect(networkEntries[0]?.url).toBe('https://example.com');
    });

    it('restores body-less network entries (the persisted shape) without inventing bodies', async () => {
        const snap = {
            console: {},
            network: {
                '1': [{
                    t:               1,
                    type:            'fetch' as const,
                    method:          'POST',
                    url:             'https://x.com/api',
                    status:          201,
                    requestHeaders:  { a: 'b' },
                    responseHeaders: { c: 'd' },
                }],
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const buffers = makeStore();

        await hydrateBackgroundState({ storage: makeBackgroundStorage(local), refMap, buffers });

        const [entry] = buffers.drainNetwork(1);
        expect(entry).toEqual(snap.network['1'][0]);
        expect(entry).not.toHaveProperty('requestBody');
        expect(entry).not.toHaveProperty('responseBody');
    });

    it('still restores legacy snapshots whose network entries carry bodies', async () => {
        const legacy = {
            t:                 1,
            type:              'xhr' as const,
            method:            'POST',
            url:               'https://x.com/api',
            requestBody:       '{"q":1}',
            requestTruncated:  true,
            responseBody:      'resp',
            responseTruncated: false,
        };
        const snap = { console: {}, network: { '1': [legacy] }, savedAt: Date.now() };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const buffers = makeStore();

        await hydrateBackgroundState({ storage: makeBackgroundStorage(local), refMap, buffers });

        expect(buffers.drainNetwork(1)).toEqual([legacy]);
    });

    it('round-trips a persisted snapshot: bodies gone from storage, present in memory', async () => {
        const live = makeStore();
        live.push(1, {
            kind:    'captured',
            channel: 'network',
            entry:   { t: 1, type: 'fetch', method: 'POST', url: 'https://x.com', requestBody: 'rq', responseBody: 'rs' },
        });
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);
        await storage.set(STORAGE_KEY_BUFFERS, persistableBuffers(live, 5));

        const stored = local._dump()[STORAGE_KEY_BUFFERS] as { network: Record<string, object[]> };
        expect(stored.network['1']?.[0]).not.toHaveProperty('requestBody');
        expect(stored.network['1']?.[0]).not.toHaveProperty('responseBody');
        expect(live.drainNetwork(1)[0]).toMatchObject({ requestBody: 'rq', responseBody: 'rs' });

        const restored = makeStore();
        await hydrateBackgroundState({ storage, refMap, buffers: restored });
        expect(restored.drainNetwork(1)).toEqual([{ t: 1, type: 'fetch', method: 'POST', url: 'https://x.com' }]);
    });

    it('keeps the optional captureError field on restored network entries', async () => {
        const snap = {
            console: {},
            network: { '1': [{ t: 1, method: 'GET', url: 'https://x.com', captureError: 'headers: boom' }] },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        expect(buffers.drainNetwork(1)[0]?.captureError).toBe('headers: boom');
    });

    it('does NOT fire onMutate during hydration', async () => {
        const snap = {
            console: { '1': [{ t: 1, level: 'log', args: [] }] },
            network: { '1': [{ t: 1, method: 'GET', url: 'https://x.com' }] },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const storage = makeBackgroundStorage(local);

        let mutateCalls = 0;
        const buffers = new BufferStore({
            console:  1000,
            network:  500,
            onMutate: () => {
                mutateCalls += 1;
            },
        });

        await hydrateBackgroundState({ storage, refMap, buffers });

        expect(mutateCalls).toBe(0);
    });

    it('skips malformed console entries silently', async () => {
        const snap = {
            console: {
                '1': [
                    { t: 1, level: 'log', args: ['ok'] },     // valid
                    { t: 2, level: 'log' },                    // missing args
                    { t: 3, args: [] },                        // missing level
                    { t: 4, level: 'warn', args: ['also ok'] }, // valid
                ],
            },
            network: {},
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        // Only the 2 valid entries should be restored.
        expect(buffers.sizes(1).console).toBe(2);
    });

    it('skips malformed network entries silently', async () => {
        const snap = {
            console: {},
            network: {
                '2': [
                    { t: 1, method: 'GET', url: 'https://ok.com' }, // valid
                    { t: 2, method: 'POST' },                        // missing url
                    { t: 3, url: 'https://x.com' },                  // missing method
                ],
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        expect(buffers.sizes(2).network).toBe(1);
    });

    it('restores entries for multiple tabs', async () => {
        const snap = {
            console: {
                '1': [{ t: 1, level: 'log', args: ['tab1'] }],
                '2': [{ t: 2, level: 'error', args: ['tab2'] }],
            },
            network: {},
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        expect(buffers.sizes(1).console).toBe(1);
        expect(buffers.sizes(2).console).toBe(1);
    });

    it('no-ops gracefully when buffer key is missing from storage', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        expect(buffers.sizes(1)).toEqual({ console: 0, network: 0 });
    });

    it('no-ops gracefully when buffer snapshot is malformed', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: 'bad' });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        expect(buffers.sizes(1)).toEqual({ console: 0, network: 0 });
    });

    it('rejects buffer snapshot where console is an array', async () => {
        // typeof [] === 'object' — the Array.isArray guard prevents an array from
        // being treated as a valid console record object.
        const snap = {
            console: [{ t: 1, level: 'log', args: ['oops'] }],
            network: {},
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        // Entire snapshot is rejected; nothing should be restored.
        expect(buffers.sizes(1)).toEqual({ console: 0, network: 0 });
    });

    it('rejects buffer snapshot where network is an array', async () => {
        // typeof [] === 'object' — the Array.isArray guard prevents an array from
        // being treated as a valid network record object.
        const snap = {
            console: {},
            network: [{ t: 1, method: 'GET', url: 'https://example.com' }],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: snap });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers });

        // Entire snapshot is rejected; nothing should be restored.
        expect(buffers.sizes(1)).toEqual({ console: 0, network: 0 });
    });
});

// ─────────────────────────── combined hydration ──────────────────────────────

describe('hydrateBackgroundState — combined', () => {
    it('hydrates both refMap and buffers in a single call', async () => {
        const refMapSnap = {
            byTab: [
                [3, {
                    [MCP_A]: {
                        entries: [['ref_2', { refId: 'ref_2', selector: '#nav', allocatedAt: 50 }]],
                        nextSeq: 3,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const bufferSnap = {
            console: { '3': [{ t: 50, level: 'log', args: ['msg'] }] },
            network: {},
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({
            [STORAGE_KEY_REFMAP]:  refMapSnap,
            [STORAGE_KEY_BUFFERS]: bufferSnap,
        });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refMap, buffers, now: () => 0 });

        // refMap: ref_2 on tab 3 for MCP_A should resolve.
        expect(refMap.resolve(3, MCP_A, 'ref_2')?.selector).toBe('#nav');
        // buffers: one console entry for tab 3.
        expect(buffers.sizes(3).console).toBe(1);
    });
});

// ─────────────────────── tabs.query hang timeout guard ───────────────────────
//
// Regression guard for the Safari 26 cold-launch bug: if `chrome.tabs.query`
// never calls its callback (because Safari's MV3 storage is Promise-native and
// the webextension-polyfill isn't expecting that), `sweepClosedTabsIfPossible`
// would stall indefinitely, blocking `hydrateBackgroundState` and therefore
// `hydrateReady`. The 3 s timeout inside `sweepClosedTabsIfPossible` ensures
// hydration always completes.
//
// Uses fake timers so the test doesn't actually wait 3 s.

describe('hydrateBackgroundState — sweepClosedTabs timeout', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('resolves even when tabs.query never settles (hung API simulation)', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        // Simulate a `tabs.query` implementation that hangs (returns a promise
        // that never resolves) — models the Safari 26 polyfill issue where the
        // native Promise-based API ignores the callback the polyfill passes.
        const neverResolving = new Promise<{ id?: number }[]>(() => { /* intentionally never resolves */ });
        const host = {
            tabs: {
                query: (_queryInfo: Record<string, unknown>) => neverResolving,
            },
        };

        // Start hydration — the tabs.query timeout is 3000 ms.
        const hydratePromise = hydrateBackgroundState({
            storage,
            refMap,
            buffers,
            host,
            now: () => 0,
        });

        // Track settlement without blocking — the promise is still pending at this
        // point because the storage.get awaits resolve first, then the hung
        // tabs.query blocks sweepClosedTabsIfPossible.
        let settled = false;
        void hydratePromise.then(() => {
            settled = true;
            return undefined;
        });

        // Flush microtasks so hydrateBackgroundState runs through the storage.get
        // awaits and reaches the suspended sweepClosedTabsIfPossible await.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Advance fake time past the tabs.query timeout (3000 ms). The setTimeout
        // callback inside sweepClosedTabsIfPossible fires synchronously, resolving
        // the race. Then flush microtasks so the continuation runs.
        jest.advanceTimersByTime(3001);
        // One more microtask flush so the Promise.race resolution propagates.
        await Promise.resolve();
        await Promise.resolve();
        await hydratePromise;

        expect(settled).toBe(true);
    });

    it('does NOT wipe refMap entries when tabs.query times out (skip-sweep fix)', async () => {
        // Bug fix: previously the timeout resolved `[]`, so sweepClosedTabs received
        // an empty live-id set and deleted every restored tab scope. The correct
        // behaviour is to skip the sweep entirely when the query did not complete —
        // a timed-out query gives no information about which tabs are actually closed.
        const refMapSnap = {
            byTab: [
                [7, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#x', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const bufferSnap = {
            console: { '7': [{ t: 50, level: 'log', args: ['restored'] }] },
            network: {},
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({
            [STORAGE_KEY_REFMAP]:  refMapSnap,
            [STORAGE_KEY_BUFFERS]: bufferSnap,
        });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        const neverResolving = new Promise<{ id?: number }[]>(() => { /* intentionally never resolves */ });
        const host = {
            tabs: { query: (_queryInfo: Record<string, unknown>) => neverResolving },
        };

        const hydratePromise = hydrateBackgroundState({
            storage,
            refMap,
            buffers,
            host,
            now: () => 0,
        });

        // Flush enough microtasks for storage.get to complete and for hydration
        // to reach the sweepClosedTabsIfPossible await, then advance past the
        // tabs.query timeout.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        jest.advanceTimersByTime(3001);
        await Promise.resolve();
        await Promise.resolve();
        await hydratePromise;

        // The sweep must have been SKIPPED (not applied with an empty set).
        // Tab 7's ref should still be present.
        expect(refMap.resolve(7, MCP_A, 'ref_1')?.selector).toBe('#x');

        // Buffer hydration (which runs after sweepClosedTabsIfPossible) must have
        // completed — console entry for tab 7 is restored.
        expect(buffers.sizes(7).console).toBe(1);
        const consoleEntries = buffers.drainConsole(7);
        expect(consoleEntries[0]?.args).toEqual(['restored']);
    });
});

// ─────────────────────────── navTombstone (navigation-before-hydration race) ──
//
// When the background page wakes up due to a navigation event, the lifecycle
// listener (`tabs.onUpdated` with a url change) fires clearTab synchronously —
// against the still-empty refMap. Then async hydration re-inserts the
// pre-navigation refs via `allocateAt`, defeating the clear.
//
// The navTombstone bridges these two phases: the lifecycle listener marks the
// tabId, and the hydrator skips any tabId present in the tombstone.

describe('hydrateBackgroundState — navTombstone (navigation-before-hydration race)', () => {
    it('skips restoring refs for a tab whose id is in the tombstone', async () => {
        const snap = {
            byTab: [
                [10, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#old', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
                [20, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#ok', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        const tombstone = makeNavTombstone();
        // Simulate: navigation event arrived for tab 10 before hydration ran.
        tombstone.add(10);

        await hydrateBackgroundState({
            storage,
            refMap,
            buffers:      makeStore(),
            navTombstone: tombstone,
            now:          () => 0,
        });

        // Tab 10 was tombstoned — its stale refs must NOT be restored.
        expect(refMap.resolve(10, MCP_A, 'ref_1')).toBeUndefined();

        // Tab 20 was not tombstoned — its refs must be restored normally.
        expect(refMap.resolve(20, MCP_A, 'ref_1')?.selector).toBe('#ok');
    });

    it('clears the tombstone after hydration completes', async () => {
        const snap = {
            byTab: [
                [5, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#x', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        const tombstone = makeNavTombstone();
        tombstone.add(5);
        expect(tombstone.has(5)).toBe(true);

        await hydrateBackgroundState({
            storage,
            refMap,
            buffers:      makeStore(),
            navTombstone: tombstone,
            now:          () => 0,
        });

        // Tombstone must be cleared after hydration so post-hydration lifecycle
        // events are not mistakenly suppressed.
        expect(tombstone.has(5)).toBe(false);
    });

    it('restores all tabs when tombstone is empty', async () => {
        const snap = {
            byTab: [
                [3, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#a', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
                [4, {
                    [MCP_A]: {
                        entries: [['ref_1', { refId: 'ref_1', selector: '#b', allocatedAt: 1 }]],
                        nextSeq: 2,
                    },
                }],
            ],
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        const tombstone = makeNavTombstone(); // no entries added

        await hydrateBackgroundState({
            storage,
            refMap,
            buffers:      makeStore(),
            navTombstone: tombstone,
            now:          () => 0,
        });

        expect(refMap.resolve(3, MCP_A, 'ref_1')?.selector).toBe('#a');
        expect(refMap.resolve(4, MCP_A, 'ref_1')?.selector).toBe('#b');
    });
});
