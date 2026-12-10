/**
 * Unit tests for the ref high-water-mark storage adapter
 * (`src/extension/background/ref-hwm-storage.ts`): every stored shape of
 * `csc:refhwm:v1`, the seed from the retired ref maps, failed reads told
 * apart from absent keys, and the quota recovery of the mark write.
 */
import { describe, expect, it } from 'bun:test';
import { createMockStorageLocal } from '../../helpers/mock-browser';
import { highestRefInRetiredMap, makeRefHwmStorage, parseStoredRefHwm } from '@/extension/background/ref-hwm-storage';
import { STORAGE_KEY_REF_HWM } from '@/extension/background/storage';

describe('parseStoredRefHwm', () => {
    it('reads the current { mark } shape', () => {
        expect(parseStoredRefHwm({ mark: 42 })).toBe(42);
    });

    it('takes the largest mark in the per-tab shape, with or without a floor', () => {
        expect(parseStoredRefHwm({ tabs: [[1, 12], [2, 40]] })).toBe(40);
        expect(parseStoredRefHwm({ tabs: [[1, 12]], floor: 90 })).toBe(90);
        // Tab ids are not marks.
        expect(parseStoredRefHwm({ tabs: [[700, 3]] })).toBe(3);
        expect(parseStoredRefHwm({ tabs: [[700, 3], [9000, 5]], floor: 4 })).toBe(5);
    });

    it('anything unparseable contributes 0', () => {
        for(const raw of [undefined, null, 'x', 7, [], { mark: -1 }, { mark: 1.5 }, { mark: '9' }, { tabs: 'no' }, { tabs: [['x', -2], 'y', null] }, { mark: Number.MAX_VALUE }]) {
            expect(parseStoredRefHwm(raw)).toBe(0);
        }
    });
});

describe('highestRefInRetiredMap', () => {
    it('finds ref_N values, ref_N keys and nextSeq / counter fields at any depth', () => {
        const v2 = {
            byTab: {
                '4': {
                    A1B2C3D4E5F6: {
                        entries:    [['ref_12', { refId: 'ref_12', selector: 'a', allocatedAt: 1_733_000_000_000, generation: 2 }]],
                        nextSeq:    13,
                        generation: 2,
                    },
                },
            },
        };
        expect(highestRefInRetiredMap(v2)).toBe(13);
        expect(highestRefInRetiredMap({ ref_77: { selector: 'x' } })).toBe(77);
        expect(highestRefInRetiredMap({ deep: [[[{ counter: 31 }]]] })).toBe(31);
    });

    it('ignores other numbers (timestamps, tab ids, generations) and non-ref strings', () => {
        expect(highestRefInRetiredMap({ allocatedAt: 1_733_000_000_000, '99': ['div', 'ref_x', 'xref_5', 'ref_5x'], generation: 400 })).toBe(0);
    });

    it('anything unparseable contributes 0', () => {
        for(const raw of [undefined, null, 'garbage', 12, true, { nextSeq: -4 }, { counter: 'nine' }, ['ref_99999999999999999999']]) {
            expect(highestRefInRetiredMap(raw)).toBe(0);
        }
    });

    it('is bounded on a huge or deeply nested value (no recursion)', () => {
        let nested: unknown = 'ref_5';
        for(let i = 0; i < 100_000; i += 1) {
            nested = [nested];
        }
        expect(highestRefInRetiredMap(nested)).toBe(5);
    });
});

describe('makeRefHwmStorage', () => {
    it('reads the persisted mark and the retired maps\' seed in one get', async () => {
        const local = createMockStorageLocal({
            [STORAGE_KEY_REF_HWM]: { tabs: [[1, 30]], floor: 8 },
            'csc:refmap:v1':       { '1': [['ref_44', 'div']] },
            'csc:refmap:v2':       { byTab: { '2': { X: { entries: [], nextSeq: 50 } } } },
        });
        let gets = 0;
        const get = local.get.bind(local);
        local.get = (keys) => {
            gets += 1;
            return get(keys);
        };
        const storage = makeRefHwmStorage(local);
        expect(await storage.read()).toEqual({ persisted: 30, seed: 50 });
        expect(gets).toBe(1);
    });

    it('an empty store reads as zeros (a fresh install), not as a failure', async () => {
        const local = createMockStorageLocal({});
        expect(await makeRefHwmStorage(local).read()).toEqual({ persisted: 0, seed: 0 });
    });

    it('a failed read is undefined', async () => {
        const local = createMockStorageLocal({});
        local.get = () => Promise.reject(new Error('wedged'));
        expect(await makeRefHwmStorage(local).read()).toBeUndefined();
    });

    it('writes { mark } and reports success', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_REF_HWM]: { tabs: [[1, 3]] }, 'csc:refmap:v2': { nextSeq: 2 } });
        const storage = makeRefHwmStorage(local);
        expect(await storage.write(9)).toBe(true);
        expect(local._dump()[STORAGE_KEY_REF_HWM]).toEqual({ mark: 9 });
        local._failNextSet(new Error('permission denied'));
        expect(await storage.write(10)).toBe(false);
        expect(local._dump()[STORAGE_KEY_REF_HWM]).toEqual({ mark: 9 });
        // A failure other than quota never touches the retired keys.
        expect('csc:refmap:v2' in local._dump()).toBe(true);
    });

    it('a quota rejection removes the retired ref maps (the mark covers them) and retries once', async () => {
        const big = 'ref_7 '.repeat(2000);
        const local = createMockStorageLocal({ 'csc:refmap:v1': { big }, 'csc:refmap:v2': { nextSeq: 8, big } });
        local._setQuotaBytes(JSON.stringify(local._dump()).length + 10);
        const storage = makeRefHwmStorage(local);
        expect(await storage.write(8)).toBe(true);
        expect(local._dump()).toEqual({ [STORAGE_KEY_REF_HWM]: { mark: 8 } });
    });

    it('never removes or prunes the mark key itself; a retry that still does not fit fails', async () => {
        const local = createMockStorageLocal({ [STORAGE_KEY_REF_HWM]: { mark: 4 }, other: 'x'.repeat(1000) });
        local._setQuotaBytes(JSON.stringify(local._dump()).length);
        const storage = makeRefHwmStorage(local);
        expect(await storage.write(123_456_789)).toBe(false);
        expect(local._dump()[STORAGE_KEY_REF_HWM]).toEqual({ mark: 4 });
        expect('other' in local._dump()).toBe(true);
    });
});
