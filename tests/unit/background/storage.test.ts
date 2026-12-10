/**
 * Unit tests for the background storage adapter and debounced flusher.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { createMockStorageLocal } from '../../helpers/mock-browser';
import {
    type BackgroundStorage,
    DEFAULT_MAX_BYTES,
    DebouncedFlusher,
    makeBackgroundStorage,
    prune,
    RETIRED_REFMAP_STORAGE_KEYS,
    STORAGE_KEY_BUFFERS,
    STORAGE_KEY_REF_HWM,
    type StorageLocalLike
} from '@/extension/background/storage';

// ─────────────────────────── Storage key constants ───────────────────────────

describe('storage key constants', () => {
    it('STORAGE_KEY_REF_HWM is versioned', () => {
        expect(STORAGE_KEY_REF_HWM).toBe('csc:refhwm:v1');
    });

    it('RETIRED_REFMAP_STORAGE_KEYS lists both former ref-map keys, none of the live ones', () => {
        expect([...RETIRED_REFMAP_STORAGE_KEYS]).toEqual(['csc:refmap:v1', 'csc:refmap:v2']);
        expect(RETIRED_REFMAP_STORAGE_KEYS).not.toContain(STORAGE_KEY_REF_HWM);
        expect(RETIRED_REFMAP_STORAGE_KEYS).not.toContain(STORAGE_KEY_BUFFERS);
    });

    it('STORAGE_KEY_BUFFERS is versioned', () => {
        expect(STORAGE_KEY_BUFFERS).toBe('csc:buffers:v1');
    });
});

// ─────────────────────────── BackgroundStorage ───────────────────────────────

describe('BackgroundStorage.get', () => {
    it('returns the value when key exists and schema passes', async () => {
        const local = createMockStorageLocal({ k: { x: 1 } });
        const storage = makeBackgroundStorage(local);
        const result = await storage.get('k', raw => raw as { x: number } | undefined);
        expect(result).toEqual({ x: 1 });
    });

    it('returns undefined when key is missing', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);
        const result = await storage.get('missing', raw => raw as string | undefined);
        expect(result).toBeUndefined();
    });

    it('returns undefined when schema returns undefined', async () => {
        const local = createMockStorageLocal({ k: 'bad-shape' });
        const storage = makeBackgroundStorage(local);
        const result = await storage.get<{ x: number }>('k', (raw) => {
            if(typeof raw !== 'object' || raw === null || !('x' in raw)) {
                return undefined;
            }
            return raw as { x: number };
        });
        expect(result).toBeUndefined();
    });

    it('returns undefined when underlying get throws', async () => {
        const local = createMockStorageLocal({});
        // Override get to reject.
        const overridden = {
            ...local,
            get: (_keys: string | string[]): Promise<Record<string, unknown>> =>
                Promise.reject(new Error('storage unavailable')),
        };
        const storage = makeBackgroundStorage(overridden);
        const result = await storage.get('k', raw => raw);
        expect(result).toBeUndefined();
    });
});

describe('BackgroundStorage.set', () => {
    it('writes the value to the store', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);
        await storage.set('key', { data: 42 });
        expect(local._dump()).toEqual({ key: { data: 42 } });
    });

    it('retries once after QuotaExceededError with pruned value', async () => {
        // The buffers-snapshot shape production writes (`{console, network, savedAt}`).
        const pad = 'p'.repeat(200);
        const bigPayload = {
            console: {},
            network: {
                '1': [
                    { t: 1, method: 'GET', url: `https://example.com/aaaa${pad}` },
                    { t: 2, method: 'POST', url: `https://example.com/bbbb${pad}` },
                    { t: 3, method: 'GET', url: `https://example.com/cccc${pad}` },
                    { t: 4, method: 'GET', url: `https://example.com/dddd${pad}` },
                ],
            },
            savedAt: Date.now(),
        };
        const local = createMockStorageLocal({});

        // Track how many times set is called and what was written on the retry.
        let callCount = 0;
        const writtenItems: Record<string, unknown>[] = [];
        const order: string[] = [];
        const origSet = local.set.bind(local);
        const origRemove = local.remove.bind(local);
        local.remove = (keys: string | string[]): Promise<void> => {
            order.push('remove');
            return origRemove(keys);
        };
        local.set = async (items: Record<string, unknown>): Promise<void> => {
            callCount += 1;
            order.push('set');
            writtenItems.push(items);
            if(callCount === 1) {
                // Fail the first attempt with a quota error.
                throw new Error('QUOTA_BYTES exceeded');
            }
            // Second attempt succeeds.
            return origSet(items);
        };

        const storage = makeBackgroundStorage(local);
        await storage.set('key', bigPayload);

        // Should have tried twice, freeing the old value in between.
        expect(callCount).toBe(2);
        expect(order).toEqual(['set', 'remove', 'set']);
        // The second attempt should have written a pruned (smaller) value.
        const retryPayload = writtenItems[1]!.key as { network: Record<string, { t: number }[]> }; // callCount asserted to be 2 above
        const retryEntries = retryPayload.network['1'] ?? [];
        // The retry budget is half the rejected size, so something was evicted,
        // and eviction is oldest-first.
        expect(retryEntries.length).toBeLessThan(bigPayload.network['1'].length);
        expect(retryEntries.length).toBeGreaterThan(0);
        expect(retryEntries.map(e => e.t)).toEqual([1, 2, 3, 4].slice(-retryEntries.length));
        expect(JSON.stringify(retryPayload).length).toBeLessThan(JSON.stringify(bigPayload).length / 2 + 1);
        // The stored value should be the retry payload.
        expect(local._dump()).toHaveProperty('key');
    });

    it('swallows non-quota errors', async () => {
        const local = createMockStorageLocal({});
        local._failNextSet(new Error('permission denied'));
        const storage = makeBackgroundStorage(local);
        // Should not throw.
        await storage.set('k', 'v');
        // Nothing was written.
        expect(local._dump()).toEqual({});
    });

    it('swallows second-attempt errors gracefully and leaves the key removed', async () => {
        const local = createMockStorageLocal({ k: 'stale oversized value' });
        const storage = makeBackgroundStorage(local);
        const bigPayload = {
            console: {},
            network: { '1': [{ t: 1, method: 'GET', url: 'a' }] },
        };
        // Make BOTH set attempts fail with quota errors.
        let callCount = 0;
        local.set = (_items: Record<string, unknown>): Promise<void> => {
            callCount += 1;
            const err = new Error('QUOTA_BYTES exceeded');
            return Promise.reject(err);
        };
        // Should not throw even when both writes fail.
        await storage.set('k', bigPayload);
        expect(callCount).toBe(2);
        expect(local._dump()).toEqual({});
    });
});

describe('BackgroundStorage.set quota detection', () => {
    /** ~5 MB buffers-shaped payload (> DEFAULT_MAX_BYTES) so prune must evict entries. */
    function oversizedPayload(): { console: Record<string, never>, network: Record<string, { t: number, url: string }[]> } {
        const url = 'x'.repeat(1_000_000);
        return {
            console: {},
            network: {
                '1': [1, 2, 3, 4, 5].map(t => ({ t, url })),
            },
        };
    }

    /** Run `set` against a store whose FIRST write rejects with `firstError`. */
    async function setWithFirstRejection(firstError: unknown): Promise<{
        writes: Record<string, unknown>[]
        stored: Record<string, unknown>
    }> {
        const local = createMockStorageLocal({});
        const origSet = local.set.bind(local);
        const writes: Record<string, unknown>[] = [];
        local.set = (items: Record<string, unknown>): Promise<void> => {
            writes.push(items);
            if(writes.length === 1) {
                // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- tests a non-Error rejection (plain object) on purpose
                return Promise.reject(firstError);
            }
            return origSet(items);
        };
        await makeBackgroundStorage(local).set('key', oversizedPayload());
        return { writes, stored: local._dump() };
    }

    /** Number of entries in the value written by the retry (the second write). */
    function retriedEntryCount(result: { writes: Record<string, unknown>[] }): number {
        const retried = result.writes[1]?.key as { network: Record<string, unknown[]> } | undefined;
        return retried?.network['1']?.length ?? -1;
    }

    it('prunes and retries on Safari quota wording (Error instance)', async () => {
        const result = await setWithFirstRejection(
            new Error('Invalid call to browser.storage.local.set(). Exceeded storage quota.')
        );
        expect(result.writes).toHaveLength(2);
        expect(retriedEntryCount(result)).toBeLessThan(5);
        expect(result.stored.key).toBe(result.writes[1]?.key);
    });

    it('prunes and retries on Safari quota wording (plain object rejection)', async () => {
        const result = await setWithFirstRejection({
            message: 'Invalid call to browser.storage.local.set(). Exceeded storage quota.',
        });
        expect(result.writes).toHaveLength(2);
        expect(retriedEntryCount(result)).toBeLessThan(5);
        expect(result.stored.key).toBe(result.writes[1]?.key);
    });

    it('prunes and retries on Chrome quota wording', async () => {
        const result = await setWithFirstRejection(new Error('QUOTA_BYTES quota exceeded'));
        expect(result.writes).toHaveLength(2);
        expect(retriedEntryCount(result)).toBeLessThan(5);
        expect(result.stored.key).toBe(result.writes[1]?.key);
    });

    it('prunes and retries on a QuotaExceededError-named rejection', async () => {
        const err = new Error('write failed');
        err.name = 'QuotaExceededError';
        const result = await setWithFirstRejection(err);
        expect(result.writes).toHaveLength(2);
        expect(retriedEntryCount(result)).toBeLessThan(5);
    });

    it('does not retry on a non-quota Error', async () => {
        const result = await setWithFirstRejection(new Error('permission denied'));
        expect(result.writes).toHaveLength(1);
        expect(result.stored).toEqual({});
    });

    it('does not retry on a non-quota plain-object or non-object rejection', async () => {
        const objResult = await setWithFirstRejection({ message: 'permission denied' });
        expect(objResult.writes).toHaveLength(1);
        const strResult = await setWithFirstRejection('permission denied');
        expect(strResult.writes).toHaveLength(1);
        const nullResult = await setWithFirstRejection(null);
        expect(nullResult.writes).toHaveLength(1);
    });
});

describe('BackgroundStorage.set on a wedged key (Safari quota accounting)', () => {
    const QUOTA = 10_000;

    /** Buffers-shaped value of `count` entries, each ~`urlLen` bytes of URL. */
    function buffersValue(count: number, urlLen: number): { console: Record<string, never>, network: Record<string, { t: number, url: string }[]> } {
        const url = 'x'.repeat(urlLen);
        return { console: {}, network: { '1': Array.from({ length: count }, (_, i) => ({ t: i + 1, url })) } };
    }

    /**
     * `StorageLocalLike` that rejects a `set` when `sum(existing values,
     * INCLUDING the key being replaced) + new value > quota` — Safari's
     * accounting — and records every call in order.
     */
    function makeSafariLikeLocal(initial: Record<string, unknown>): {
        local: StorageLocalLike
        calls: string[]
        dump:  () => Record<string, unknown>
    } {
        let store = { ...initial };
        const calls: string[] = [];
        const bytes = (v: unknown): number => JSON.stringify(v).length;
        const local: StorageLocalLike = {
            get: (keys) => {
                const list = typeof keys === 'string' ? [keys] : keys;
                return Promise.resolve(Object.fromEntries(list.filter(k => k in store).map(k => [k, store[k]])));
            },
            set: (items) => {
                calls.push('set');
                const existing = Object.values(store).reduce<number>((sum, v) => sum + bytes(v), 0);
                const incoming = Object.values(items).reduce<number>((sum, v) => sum + bytes(v), 0);
                if(existing + incoming > QUOTA) {
                    return Promise.reject(new Error('Invalid call to browser.storage.local.set(). Exceeded storage quota.'));
                }
                store = { ...store, ...items };
                return Promise.resolve();
            },
            remove: (keys) => {
                calls.push('remove');
                for(const k of typeof keys === 'string' ? [keys] : keys) {
                    delete store[k];
                }
                return Promise.resolve();
            },
        };
        return { local, calls, dump: () => ({ ...store }) };
    }

    it('recovers a key whose existing value sits near the quota', async () => {
        const wedged = buffersValue(9, 1000); // ~9.3 KB of the 10 KB quota
        const { local, calls, dump } = makeSafariLikeLocal({ key: wedged });
        const next = buffersValue(9, 1000); // fits the quota alone but not alongside the old value
        await makeBackgroundStorage(local).set('key', next);

        expect(calls).toEqual(['set', 'remove', 'set']);
        const stored = dump().key as typeof next;
        expect(stored).not.toEqual(wedged);
        const entries = stored.network['1'] ?? [];
        expect(entries.length).toBeGreaterThan(0);
        expect(entries.length).toBeLessThan(9);
        // Oldest-first eviction: survivors are the newest entries.
        expect(entries.map(e => e.t)).toEqual(Array.from({ length: 9 }, (_, i) => i + 1).slice(-entries.length));
        expect(JSON.stringify(stored).length).toBeLessThanOrEqual(QUOTA);
    });

    it('does not remove when the first write succeeds', async () => {
        const { local, calls, dump } = makeSafariLikeLocal({});
        const value = buffersValue(2, 100);
        await makeBackgroundStorage(local).set('key', value);
        expect(calls).toEqual(['set']);
        expect(dump().key).toEqual(value);
    });

    it('does not remove on a non-quota error', async () => {
        const old = buffersValue(2, 100);
        const { local, calls, dump } = makeSafariLikeLocal({ key: old });
        local.set = (_items): Promise<void> => {
            calls.push('set');
            return Promise.reject(new Error('permission denied'));
        };
        await makeBackgroundStorage(local).set('key', buffersValue(2, 100));
        expect(calls).toEqual(['set']);
        expect(dump().key).toEqual(old);
    });

    it('leaves the key absent when the retry also rejects', async () => {
        // Another key takes nearly all of the quota, so even the pruned value cannot fit.
        const other = 'y'.repeat(QUOTA - 500);
        const { local, calls, dump } = makeSafariLikeLocal({ key: buffersValue(1, 100), other });
        expect(await makeBackgroundStorage(local).set('key', buffersValue(9, 1000))).toBe(false);
        expect(calls).toEqual(['set', 'remove', 'set']);
        expect('key' in dump()).toBe(false);
        expect(dump().other).toBe(other);
    });

    it('reports whether the value was written', async () => {
        const fits = makeSafariLikeLocal({});
        expect(await makeBackgroundStorage(fits.local).set('key', buffersValue(2, 100))).toBe(true);
        const wedged = makeSafariLikeLocal({ key: buffersValue(9, 1000) });
        // Written in pruned form after the remove-then-retry.
        expect(await makeBackgroundStorage(wedged.local).set('key', buffersValue(9, 1000))).toBe(true);
        const refused = makeSafariLikeLocal({});
        refused.local.set = (): Promise<void> => Promise.reject(new Error('permission denied'));
        expect(await makeBackgroundStorage(refused.local).set('key', 'v')).toBe(false);
    });

    it('never removes or prunes the ref high-water mark on a quota rejection: the stale mark stays', async () => {
        const other = 'y'.repeat(QUOTA - 20);
        const { local, calls, dump } = makeSafariLikeLocal({ [STORAGE_KEY_REF_HWM]: { mark: 7 }, other });
        const written = await makeBackgroundStorage(local).set(STORAGE_KEY_REF_HWM, { mark: 123_456_789 });
        expect(written).toBe(false);
        expect(calls).toEqual(['set']);
        expect(dump()[STORAGE_KEY_REF_HWM]).toEqual({ mark: 7 });
    });
});

describe('BackgroundStorage.remove', () => {
    it('removes an existing key', async () => {
        const local = createMockStorageLocal({ k: 'v' });
        const storage = makeBackgroundStorage(local);
        await storage.remove('k');
        expect(local._dump()).toEqual({});
    });

    it('swallows errors on remove', async () => {
        const local = createMockStorageLocal({});
        const overridden = {
            ...local,
            remove: (_keys: string | string[]): Promise<void> =>
                Promise.reject(new Error('storage unavailable')),
        };
        const storage = makeBackgroundStorage(overridden);
        // Should not throw — verify by checking no state was written.
        await storage.remove('k');
        expect(local._dump()).toEqual({});
    });
});

// ─────────────────────────── prune ───────────────────────────────────────────

describe('prune', () => {
    it('returns payloads of an unrecognised shape unchanged', () => {
        const raw = { some: 'data' };
        expect(prune({ payload: raw })).toBe(raw);
    });

    it('returns null unchanged', () => {
        expect(prune({ payload: null })).toBeNull();
    });

    it('returns undefined unchanged', () => {
        expect(prune({ payload: undefined })).toBeUndefined();
    });

    // ─────────────────────────── buffers ({console, network}) path ───────────

    /** Console + network entries over two tabs, timestamps interleaved so eviction order crosses tabs and channels. */
    function buffersPayload(): {
        console: Record<string, { t: number, level: string, args: string[] }[]>
        network: Record<string, { t: number, method: string, url: string }[]>
        savedAt: number
    } {
        const pad = 'p'.repeat(1000);
        return {
            console: {
                '1': [{ t: 10, level: 'log', args: [pad] }, { t: 50, level: 'log', args: [pad] }],
                '2': [{ t: 30, level: 'log', args: [pad] }],
            },
            network: {
                '1': [{ t: 20, method: 'GET', url: `https://a/${pad}` }, { t: 60, method: 'GET', url: `https://a/${pad}` }],
                '2': [{ t: 40, method: 'GET', url: `https://b/${pad}` }],
            },
            savedAt: 99,
        };
    }

    it('buffers: returns an under-budget payload as-is', () => {
        const payload = buffersPayload();
        expect(prune({ payload, maxBytes: DEFAULT_MAX_BYTES })).toBe(payload);
    });

    it('buffers: evicts oldest-first across tabs and channels until within budget', () => {
        const payload = buffersPayload();
        const full = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
        // Room for roughly three of the six ~1 KB entries.
        const maxBytes = Math.floor(full / 2) + 100;
        const result = prune({ payload, maxBytes }) as ReturnType<typeof buffersPayload>;

        expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(maxBytes);
        const survivors = [
            ...Object.values(result.console).flat(),
            ...Object.values(result.network).flat(),
        ].map(e => e.t).toSorted((a, b) => a - b);
        // Whatever survives is a suffix of the global timeline (10,20,30,40,50,60).
        expect(survivors).toEqual([10, 20, 30, 40, 50, 60].slice(-survivors.length));
        expect(survivors.length).toBeGreaterThan(0);
        expect(survivors.length).toBeLessThan(6);
        expect(result.savedAt).toBe(99);
    });

    it('buffers: drops a tab key once all its entries are evicted and does not mutate the input', () => {
        const payload = buffersPayload();
        const before = JSON.stringify(payload);
        const full = JSON.stringify(payload).length;
        // Shrinking by ~four 1 KB entries evicts t=10, 20, 30, 40, which
        // empties tab 2 on both channels.
        const result = prune({ payload, maxBytes: full - 4 * 1000 }) as ReturnType<typeof buffersPayload>;
        expect(result.console['2']).toBeUndefined();
        expect(result.network['2']).toBeUndefined();
        expect(JSON.stringify(payload)).toBe(before);
    });

    it('buffers: serializes each entry once, not the whole payload per eviction', () => {
        const entries = Array.from({ length: 200 }, (_, i) => ({ t: i, method: 'GET', url: `https://x/${i}` }));
        const payload = { console: {}, network: { '1': entries }, savedAt: 1 };
        const spy = jest.spyOn(JSON, 'stringify');
        try {
            const result = prune({ payload, maxBytes: 500 }) as { network: Record<string, unknown[]> };
            expect((result.network['1'] ?? []).length).toBeLessThan(200);
            // One call per entry plus one for the emptied skeleton.
            expect(spy.mock.calls.length).toBe(201);
        } finally {
            spy.mockRestore();
        }
    });

    // ─────────────────────────── other shapes ────────────────────────────────

    it('returns the ref high-water-mark snapshot unchanged, even over budget', () => {
        const payload = { mark: 9 };
        expect(prune({ payload, maxBytes: 1 })).toBe(payload);
    });

    it('returns the deleted flat byTab and nested ref-map shapes unchanged, even over budget', () => {
        const flat = { byTab: { '1': [{ t: 1, url: 'https://example.com/aaaa' }, { t: 2, url: 'https://example.com/bbbb' }] } };
        expect(prune({ payload: flat, maxBytes: 1 })).toBe(flat);

        const nested = {
            byTab: [
                [1, { mcp: { entries: [['ref_1', { refId: 'ref_1', selector: '.a', allocatedAt: 1 }]], nextSeq: 2 } }],
            ],
        };
        expect(prune({ payload: nested, maxBytes: 1 })).toBe(nested);
    });
});

// ─────────────────────────── DebouncedFlusher ────────────────────────────────

describe('DebouncedFlusher', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('no-ops when storage is undefined', async () => {
        const flusher = new DebouncedFlusher('k', () => 'v', {});
        flusher.schedule();
        jest.advanceTimersByTime(2000);
        // commitNow should resolve without error when no storage is provided.
        // Use a resolve counter to assert the promise completes.
        let resolved = false;
        await flusher.commitNow().then(() => {
            resolved = true;
            return resolved;
        });
        expect(resolved).toBe(true);
    });

    it('schedule() coalesces multiple calls into one write within debounce window', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);
        let callCount = 0;
        const origSet = local.set.bind(local);
        local.set = (items) => {
            callCount += 1;
            return origSet(items);
        };

        const value = 'v1';
        const flusher = new DebouncedFlusher('k', () => value, {
            debounceMs: 1000,
            storage,
        });

        flusher.schedule();
        flusher.schedule();
        flusher.schedule();

        // No write yet.
        expect(callCount).toBe(0);

        // Advance past debounce window.
        jest.advanceTimersByTime(1000);
        // Allow the async write to complete.
        await Promise.resolve();
        await Promise.resolve();

        expect(callCount).toBe(1);
    });

    it('schedule() resets the timer on each call', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);
        let callCount = 0;
        const origSet = local.set.bind(local);
        local.set = (items) => {
            callCount += 1;
            return origSet(items);
        };

        const flusher = new DebouncedFlusher('k', () => 'v', {
            debounceMs: 500,
            storage,
        });

        flusher.schedule();
        jest.advanceTimersByTime(300);
        flusher.schedule(); // resets timer
        jest.advanceTimersByTime(300);
        // Only 600ms total since last reset — not fired yet.
        expect(callCount).toBe(0);

        jest.advanceTimersByTime(200); // now 500ms since last reset
        await Promise.resolve();
        await Promise.resolve();
        expect(callCount).toBe(1);
    });

    it('commitNow() bypasses debounce and writes immediately', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);

        const flusher = new DebouncedFlusher('k', () => ({ x: 99 }), {
            debounceMs: 10_000,
            storage,
        });

        flusher.schedule();
        // Don't advance timer — use commitNow.
        await flusher.commitNow();

        expect(local._dump()).toEqual({ k: { x: 99 } });
    });

    it('commitNow() writes the current value and resolves after write completes', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);

        let value = 'first';
        const flusher = new DebouncedFlusher('k', () => value, {
            debounceMs: 10_000,
            storage,
        });

        value = 'second';
        await flusher.commitNow();

        expect(local._dump()).toEqual({ k: 'second' });
    });

    it('burst protection: schedule() while writing queues exactly one trailing write', async () => {
        const local = createMockStorageLocal({});
        let resolveWrite!: (written: boolean) => void;
        let callCount = 0;

        const controlledStorage: BackgroundStorage = {
            get: () => Promise.resolve(undefined),
            set: async (_key: string, _value: unknown): Promise<boolean> => {
                callCount += 1;
                // First write is held; subsequent writes resolve immediately.
                if(callCount === 1) {
                    return new Promise<boolean>((resolve) => {
                        resolveWrite = resolve;
                    });
                }
                await local.set({ [_key]: _value });
                return true;
            },
            remove: () => Promise.resolve(),
        };

        const flusher = new DebouncedFlusher('k', () => 'v', {
            debounceMs: 100,
            storage:    controlledStorage,
        });

        // Trigger the first write.
        flusher.schedule();
        jest.advanceTimersByTime(100);
        await Promise.resolve(); // let the timer callback and doWrite start

        // First write is now in-flight (held). Fire 5 schedule() calls.
        for(let i = 0; i < 5; i++) {
            flusher.schedule();
        }
        expect(callCount).toBe(1); // only first write happened

        // Complete the first write.
        resolveWrite(true);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Exactly one trailing write should have happened.
        expect(callCount).toBe(2);
    });

    it('writes the current getValue() snapshot at flush time', async () => {
        const local = createMockStorageLocal({});
        const storage = makeBackgroundStorage(local);

        let value = 'initial';
        const flusher = new DebouncedFlusher('k', () => value, {
            debounceMs: 100,
            storage,
        });

        flusher.schedule();
        value = 'updated-before-flush';
        jest.advanceTimersByTime(100);
        await Promise.resolve();
        await Promise.resolve();

        expect(local._dump()).toEqual({ k: 'updated-before-flush' });
    });
});
