/**
 * Unit tests for the startup hydration function (`hydrateBackgroundState`).
 *
 * These tests verify that the stored global ref high-water mark is loaded
 * (max-wins, every stored shape, seeded from the retired ref maps, which are
 * removed only once the seeded mark is persisted), that the buffer snapshot is
 * restored with schema validation that skips malformed entries without
 * crashing, and that buffer hydration does NOT trigger onMutate.
 *
 * The mark is stored as `{ mark }` under `csc:refhwm:v1`; the parsing of the
 * earlier shapes and of the retired ref maps is covered in detail by
 * `ref-hwm-storage.test.ts`.
 */

import { describe, expect, it } from 'bun:test';
import { createMockStorageLocal, type MockStorageLocal } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import { BufferStore, persistableBuffers } from '@/extension/background/buffers';
import { hydrateBackgroundState } from '@/extension/background/hydrate';
import { makeRefHwmStorage } from '@/extension/background/ref-hwm-storage';
import {
    type BackgroundStorage,
    makeBackgroundStorage,
    RETIRED_REFMAP_STORAGE_KEYS,
    STORAGE_KEY_BUFFERS,
    STORAGE_KEY_REF_HWM
} from '@/extension/background/storage';
import { refHwm, resetRefHwmForTesting } from '@/extension/dom';

isolateRefState();

// ─────────────────────────── helpers ─────────────────────────────────────────

function makeStore(): BufferStore {
    return new BufferStore({ console: 1000, network: 500 });
}

/** Attach `local` to the ref store the way the composition root does; returns the warnings. */
function attach(local: MockStorageLocal): { storage: BackgroundStorage, warnings: string[] } {
    const storage = makeBackgroundStorage(local);
    const warnings: string[] = [];
    refHwm.attachStorage(makeRefHwmStorage(local), {
        warn:  (m) => { warnings.push(m); },
        // No real timers: no wait runs out here.
        timer: () => () => { /* never fires */ },
    });
    return { storage, warnings };
}

/** A retired v2 ref map holding refs up to `ref_<n>` and a scope counter `nextSeq`. */
function retiredRefMap(n: number, nextSeq: number): unknown {
    return {
        byTab: {
            '1': {
                A1B2C3D4E5F6: {
                    entries:    [[`ref_${n.toString()}`, { refId: `ref_${n.toString()}`, selector: 'div', allocatedAt: 1_733_000_000_000, generation: 1 }]],
                    nextSeq,
                    generation: 1,
                },
            },
        },
    };
}

// ─────────────────────────── ref high-water mark ─────────────────────────────

describe('hydrateBackgroundState — the ref high-water mark', () => {
    it('loads the stored mark and writes nothing when storage already holds it', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_REF_HWM]: { mark: 40 } });
        const { storage } = attach(local);
        let writes = 0;
        const set = local.set.bind(local);
        local.set = (items) => {
            writes += 1;
            return set(items);
        };

        await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });

        expect(refHwm.get()).toBe(40);
        expect(writes).toBe(0);
    });

    it('accepts the per-tab shape with a floor, taking the max of every number in it', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_REF_HWM]: { tabs: [[1, 12], [2, 90]], floor: 40 } });
        const { storage } = attach(local);
        await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });
        expect(refHwm.get()).toBe(90);
    });

    it('accepts the per-tab shape without a floor', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_REF_HWM]: { tabs: [[1, 12], [2, 4]] } });
        const { storage } = attach(local);
        await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });
        expect(refHwm.get()).toBe(12);
    });

    it('is max-wins: a mark that rose in memory before hydration finished is not lowered, and is then persisted', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_REF_HWM]: { mark: 12 } });
        const { storage } = attach(local);
        // A consumer saw counter 30 while the mark was still unloaded: nothing
        // may be written before the stored mark is known.
        refHwm.observe(30);
        await Promise.resolve();
        expect(local._dump()[STORAGE_KEY_REF_HWM]).toEqual({ mark: 12 });

        await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });

        expect(refHwm.get()).toBe(30);
        expect(local._dump()[STORAGE_KEY_REF_HWM]).toEqual({ mark: 30 });
    });

    it('a missing or malformed value loads as 0', async () => {
        for(const stored of [{}, { [STORAGE_KEY_REF_HWM]: 'garbage' }, { [STORAGE_KEY_REF_HWM]: { mark: -3 } }]) {
            resetRefHwmForTesting();
            const local = createMockStorageLocal(stored);
            const { storage } = attach(local);
            await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });
            expect(refHwm.get()).toBe(0);
        }
    });

    it('seeds the mark from the retired ref maps, persists it, and only then removes them', async () => {
        const local = createMockStorageLocal({
            [STORAGE_KEY_REF_HWM]: { mark: 5 },
            'csc:refmap:v2':       retiredRefMap(88, 90),
            'csc:refmap:v1':       { '3': [['ref_120', 'div']] },
            [STORAGE_KEY_BUFFERS]: { console: {}, network: {} },
        });
        const { storage } = attach(local);

        await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });

        expect(refHwm.get()).toBe(120);
        const dump = local._dump();
        expect(dump[STORAGE_KEY_REF_HWM]).toEqual({ mark: 120 });
        for(const key of RETIRED_REFMAP_STORAGE_KEYS) {
            expect(key in dump).toBe(false);
        }
        expect(STORAGE_KEY_BUFFERS in dump).toBe(true);
    });

    it('keeps the retired ref maps when the seeded mark cannot be written (the next startup seeds again)', async () => {
        const local = createMockStorageLocal({ 'csc:refmap:v2': retiredRefMap(7, 8) });
        const { storage, warnings } = attach(local);
        local._failNextSet(new Error('permission denied'));

        await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });

        expect(refHwm.get()).toBe(8);
        expect('csc:refmap:v2' in local._dump()).toBe(true);
        expect(warnings).toHaveLength(1);
    });

    it('when the retired ref maps fill the quota, they are removed and the seeded mark is written (no deadlock)', async () => {
        const local = createMockStorageLocal({ 'csc:refmap:v2': retiredRefMap(7, 8), 'csc:refmap:v1': { pad: 'x'.repeat(4000) } });
        local._setQuotaBytes(JSON.stringify(local._dump()).length + 5);
        const { storage, warnings } = attach(local);

        await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });

        expect(refHwm.get()).toBe(8);
        const dump = local._dump();
        expect(dump[STORAGE_KEY_REF_HWM]).toEqual({ mark: 8 });
        for(const key of RETIRED_REFMAP_STORAGE_KEYS) {
            expect(key in dump).toBe(false);
        }
        expect(warnings).toHaveLength(0);
        // Allocating calls work: their writes fit now.
        await expect(refHwm.allocate('find', 20, hwm => Promise.resolve({ counter: hwm + 1 }))).resolves.toEqual({ counter: 9 });
    });

    it('a failed read leaves the mark unloaded and the retired keys in place, and still restores the buffers', async () => {
        const local = createMockStorageLocal({
            [STORAGE_KEY_REF_HWM]: { mark: 50 },
            'csc:refmap:v1':       { '1': [['ref_3', 'div']] },
            [STORAGE_KEY_BUFFERS]: { console: { '3': [{ t: 50, level: 'log', args: ['msg'] }] }, network: {} },
        });
        const { storage } = attach(local);
        const get = local.get.bind(local);
        local.get = keys => (Array.isArray(keys) ? Promise.reject(new Error('storage wedged')) : get(keys));
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refHwm, buffers });

        expect(refHwm.get()).toBe(0);
        // Nothing may be written over the unread mark.
        refHwm.observe(3);
        expect(await refHwm.flush()).toBe(false);
        expect(local._dump()[STORAGE_KEY_REF_HWM]).toEqual({ mark: 50 });
        expect('csc:refmap:v1' in local._dump()).toBe(true);
        expect(buffers.sizes(3).console).toBe(1);
    });

    it('simulated background-page restart: numbering continues above every number issued before', async () => {
        const local = createMockStorageLocal({});
        attach(local);
        // Page one: an allocating call issues up to 15 (in some tab); the mark
        // is written before its result returns.
        await refHwm.allocate('find', 20, () => Promise.resolve({ counter: 15 }));
        expect(local._dump()[STORAGE_KEY_REF_HWM]).toEqual({ mark: 15 });

        // Safari unloads the background page: the in-memory mark is gone.
        resetRefHwmForTesting();
        expect(refHwm.get()).toBe(0);

        // The page reloads, attaches storage and hydrates.
        const { storage } = attach(local);
        await hydrateBackgroundState({ storage, refHwm, buffers: makeStore() });

        // Every tab, new or old, numbers above 15.
        let sent = -1;
        await refHwm.allocate('read_page', 20, (hwm) => {
            sent = hwm;
            return Promise.resolve({ counter: hwm + 1 });
        });
        expect(sent).toBe(15);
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

        await hydrateBackgroundState({ storage, refHwm, buffers });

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

        await hydrateBackgroundState({ storage: makeBackgroundStorage(local), refHwm, buffers });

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

        await hydrateBackgroundState({ storage: makeBackgroundStorage(local), refHwm, buffers });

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
        await hydrateBackgroundState({ storage, refHwm, buffers: restored });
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

        await hydrateBackgroundState({ storage, refHwm, buffers });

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

        await hydrateBackgroundState({ storage, refHwm, buffers });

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

        await hydrateBackgroundState({ storage, refHwm, buffers });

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

        await hydrateBackgroundState({ storage, refHwm, buffers });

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

        await hydrateBackgroundState({ storage, refHwm, buffers });

        expect(buffers.sizes(1).console).toBe(1);
        expect(buffers.sizes(2).console).toBe(1);
    });

    it('no-ops gracefully when buffer key is missing from storage', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refHwm, buffers });

        expect(buffers.sizes(1)).toEqual({ console: 0, network: 0 });
    });

    it('no-ops gracefully when buffer snapshot is malformed', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_BUFFERS]: 'bad' });
        const storage = makeBackgroundStorage(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refHwm, buffers });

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

        await hydrateBackgroundState({ storage, refHwm, buffers });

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

        await hydrateBackgroundState({ storage, refHwm, buffers });

        // Entire snapshot is rejected; nothing should be restored.
        expect(buffers.sizes(1)).toEqual({ console: 0, network: 0 });
    });
});

// ─────────────────────────── combined hydration ──────────────────────────────

describe('hydrateBackgroundState — combined', () => {
    it('loads the mark and restores the buffers in a single call', async () => {
        const bufferSnap = {
            console: { '3': [{ t: 50, level: 'log', args: ['msg'] }] },
            network: {},
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({
            [STORAGE_KEY_REF_HWM]: { mark: 2 },
            [STORAGE_KEY_BUFFERS]: bufferSnap,
        });
        const { storage } = attach(local);
        const buffers = makeStore();

        await hydrateBackgroundState({ storage, refHwm, buffers });

        expect(refHwm.get()).toBe(2);
        expect(buffers.sizes(3).console).toBe(1);
    });
});
