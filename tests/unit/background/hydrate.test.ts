/**
 * Unit tests for the startup hydration function (`hydrateBackgroundState`).
 *
 * These tests verify that stored refMap and buffer snapshots are correctly
 * restored onto the live singletons, that schema validation skips malformed
 * entries without crashing, and that hydration does NOT trigger onMutate on
 * either store.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { createMockStorageLocal } from '../../helpers/mock-browser';
import { BufferStore } from '@/extension/background/buffers';
import { hydrateBackgroundState } from '@/extension/background/hydrate';
import { makeBackgroundStorage, STORAGE_KEY_BUFFERS, STORAGE_KEY_REFMAP } from '@/extension/background/storage';
import { refMap, resetRefMapForTesting } from '@/extension/dom';

// ─────────────────────────── helpers ─────────────────────────────────────────

function makeStore(): BufferStore {
    return new BufferStore({ console: 1000, network: 500 });
}

// ─────────────────────────── refMap hydration ────────────────────────────────

describe('hydrateBackgroundState — refMap', () => {
    afterEach(() => {
        refMap.wireOnMutate(() => { /* no-op */ });
        resetRefMapForTesting();
    });

    it('restores ref entries from storage and resolves them', async () => {
        const snap = {
            byTab: {
                '1': {
                    entries: [
                        ['ref_3', { refId: 'ref_3', selector: '#btn', t: 1000 }],
                    ],
                    nextSeq: 4,
                },
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore() });

        const entry = refMap.resolve(1, 'ref_3');
        expect(entry).toBeDefined();
        expect(entry?.selector).toBe('#btn');
        expect(entry?.t).toBe(1000);
    });

    it('reseeds nextSeq so allocate() does not collide with restored ids', async () => {
        const snap = {
            byTab: {
                '1': {
                    entries: [
                        ['ref_5', { refId: 'ref_5', selector: '#x', t: 1 }],
                    ],
                    nextSeq: 6,
                },
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore() });

        // The next allocation should be ref_6 (not ref_1).
        const next = refMap.allocate(1, '#new');
        expect(next.refId).toBe('ref_6');
    });

    it('restores entries for multiple tabs', async () => {
        const snap = {
            byTab: {
                '1': {
                    entries: [['ref_1', { refId: 'ref_1', selector: '#a', t: 1 }]],
                    nextSeq: 2,
                },
                '2': {
                    entries: [['ref_1', { refId: 'ref_1', selector: '#b', t: 2 }]],
                    nextSeq: 2,
                },
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore() });

        expect(refMap.resolve(1, 'ref_1')?.selector).toBe('#a');
        expect(refMap.resolve(2, 'ref_1')?.selector).toBe('#b');
    });

    it('does NOT fire onMutate during hydration', async () => {
        const snap = {
            byTab: {
                '1': {
                    entries: [['ref_1', { refId: 'ref_1', selector: '#x', t: 1 }]],
                    nextSeq: 2,
                },
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        let mutateCalls = 0;
        refMap.wireOnMutate(() => {
            mutateCalls += 1;
        });

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore() });

        expect(mutateCalls).toBe(0);
    });

    it('skips malformed ref entries and continues with valid ones', async () => {
        const snap = {
            byTab: {
                '1': {
                    entries: [
                        // valid
                        ['ref_1', { refId: 'ref_1', selector: '#ok', t: 1 }],
                        // missing selector
                        ['ref_2', { refId: 'ref_2', t: 2 }],
                        // pair too short
                        ['ref_3'],
                        // valid
                        ['ref_4', { refId: 'ref_4', selector: '#also-ok', t: 4 }],
                    ],
                    nextSeq: 5,
                },
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore() });

        expect(refMap.resolve(1, 'ref_1')?.selector).toBe('#ok');
        expect(refMap.resolve(1, 'ref_2')).toBeUndefined();
        expect(refMap.resolve(1, 'ref_3')).toBeUndefined();
        expect(refMap.resolve(1, 'ref_4')?.selector).toBe('#also-ok');
    });

    it('no-ops gracefully when refMap key is missing from storage', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore() });

        // Nothing should be in the refMap.
        expect(refMap.size(1)).toBe(0);
    });

    it('no-ops gracefully when refMap snapshot is malformed', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: 'not-an-object' });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore() });

        expect(refMap.size(1)).toBe(0);
    });

    it('skips entries with non-numeric tabId and does not throw', async () => {
        // Use a key that parses as NaN when Number() is called on it.
        const snap = {
            byTab: {
                invalid: {
                    entries: [['ref_1', { refId: 'ref_1', selector: '#x', t: 1 }]],
                    nextSeq: 2,
                },
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({ [STORAGE_KEY_REFMAP]: snap });
        const storage = makeBackgroundStorage(local);

        await hydrateBackgroundState({ storage, refMap, buffers: makeStore() });

        // The invalid tab ID entry should not have been inserted.
        expect(refMap.size(1)).toBe(0);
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
});

// ─────────────────────────── combined hydration ──────────────────────────────

describe('hydrateBackgroundState — combined', () => {
    afterEach(() => {
        refMap.wireOnMutate(() => { /* no-op */ });
        resetRefMapForTesting();
    });

    it('hydrates both refMap and buffers in a single call', async () => {
        const refMapSnap = {
            byTab: {
                '3': {
                    entries: [['ref_2', { refId: 'ref_2', selector: '#nav', t: 50 }]],
                    nextSeq: 3,
                },
            },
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

        await hydrateBackgroundState({ storage, refMap, buffers });

        // refMap: ref_2 on tab 3 should resolve.
        expect(refMap.resolve(3, 'ref_2')?.selector).toBe('#nav');
        // buffers: one console entry for tab 3.
        expect(buffers.sizes(3).console).toBe(1);
    });
});
