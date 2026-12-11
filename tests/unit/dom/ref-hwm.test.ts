/**
 * Unit tests for the global ref high-water mark store
 * (`src/extension/dom/ref-hwm.ts`): one mark for every tab (A), committed to
 * storage before an allocating call's result is returned and never written
 * before the persisted mark is loaded (B), and allocating calls serialized
 * through one chain (C).
 *
 * Storage is a controllable in-memory stub; every wait is resolved by the
 * test itself (no wall-clock waits).
 */
import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import { ErrorCode, InternalError, RefStaleError } from '@/errors';
import {
    buildFindHandler,
    buildReadPageHandler,
    type PersistedRefHwm,
    REF_HWM_CALL_BUDGET_MS,
    REF_HWM_DEFAULT_LIMITS,
    REF_HWM_LOAD_WAIT_MS,
    REF_HWM_RUN_WAIT_MS,
    REF_HWM_TURN_MAX_MS,
    REF_HWM_WRITE_WAIT_MS,
    refHwm,
    type RefHwmClock,
    type RefHwmStorage,
    type RefHwmTimer
} from '@/extension/dom';
import { buildFormInputHandler } from '@/extension/input';
import { isNothingNumbered, type RefHwmCallLimits } from '@/shared';

isolateRefState();

interface Deferred<T> {
    promise: Promise<T>
    resolve: (value: T) => void
    reject:  (err: unknown) => void
}

function deferred<T>(): Deferred<T> {
    let settleWith!: (value: T) => void;
    let failWith!: (err: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
        settleWith = resolve;
        failWith = reject;
    });
    return { promise, resolve: settleWith, reject: failWith };
}

/** Let every queued microtask (and the ones they queue) run. */
async function settle(): Promise<void> {
    for(let i = 0; i < 20; i += 1) {
        await Promise.resolve();
    }
}

/** Storage stub: reads/writes answered from queues the test controls, or immediately. */
interface StubStorage extends RefHwmStorage {
    writes:     number[]
    stored:     PersistedRefHwm | undefined
    /** When set, the next write waits for this. */
    holdWrite?: Deferred<boolean>
    /** When set, every read waits for this. */
    holdRead?:  Deferred<PersistedRefHwm | undefined>
    failWrites: boolean
}

/** Storage whose reads fail (`read()` resolves `undefined`). */
function unreadableStorage(): StubStorage {
    const s = stubStorage();
    s.stored = undefined;
    return s;
}

function stubStorage(stored?: PersistedRefHwm): StubStorage {
    const s: StubStorage = {
        writes:     [],
        stored:     stored ?? { persisted: 0, seed: 0 },
        failWrites: false,
        read:       () => s.holdRead?.promise ?? Promise.resolve(s.stored),
        write:      (mark) => {
            s.writes.push(mark);
            const hold = s.holdWrite;
            s.holdWrite = undefined;
            const outcome = hold === undefined ? Promise.resolve(!s.failWrites) : hold.promise;
            return outcome.then((ok) => {
                if(ok) {
                    s.stored = { persisted: mark, seed: 0 };
                }
                return ok;
            });
        },
    };
    return s;
}

/** A timer that fires only when the test says so (no real timers in these tests). */
interface ManualTimer {
    timer:   RefHwmTimer
    /** Every wait asked for, in order. */
    waits:   number[]
    /** Fire every live wait of `ms` milliseconds. */
    fire:    (ms: number) => void
    /** How many waits of `ms` milliseconds are live (neither fired nor cancelled). */
    pending: (ms: number) => number
}

function manualTimer(): ManualTimer {
    const entries: { ms: number, fire: () => void, live: boolean }[] = [];
    const waits: number[] = [];
    return {
        waits,
        timer: (ms, fire) => {
            const entry = { ms, fire, live: true };
            entries.push(entry);
            waits.push(ms);
            return () => {
                entry.live = false;
            };
        },
        fire: (ms) => {
            for(const entry of entries) {
                if(entry.live && entry.ms === ms) {
                    entry.live = false;
                    entry.fire();
                }
            }
        },
        pending: ms => entries.filter(e => e.live && e.ms === ms).length,
    };
}

/** The reserve passed to `allocate` in these tests (find's match cap). */
const RESERVE = 20;

function attach(storage: RefHwmStorage, timer: RefHwmTimer = manualTimer().timer, now: RefHwmClock = () => 0): string[] {
    const warnings: string[] = [];
    refHwm.attachStorage(storage, {
        warn: (m) => {
            warnings.push(m);
        },
        timer,
        now,
    });
    return warnings;
}

// ─────────────────────────── A: one global mark ──────────────────────────────

describe('refHwm — one global mark', () => {
    it('starts at 0 and observe is max-wins', () => {
        expect(refHwm.get()).toBe(0);
        refHwm.observe(12);
        refHwm.observe(4);
        expect(refHwm.get()).toBe(12);
    });

    it('ignores non-finite and negative counters', () => {
        refHwm.observe(5);
        for(const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
            refHwm.observe(bad);
        }
        expect(refHwm.get()).toBe(5);
    });

    it('allocate folds the counter in and returns the result', async () => {
        const result = await refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 3, tag: 'x' }));
        expect(result).toEqual({ counter: 3, tag: 'x' });
        expect(refHwm.get()).toBe(3);
    });
});

/**
 * A fake tab model: each tab holds a page registry (per document) whose new
 * numbers start above max(its counter, hwm), and answers find / form_input
 * injections like the real injected functions do.
 */
function fakeTabs(): { browser: ReturnType<typeof createMockBrowserApi>, close: (tabId: number) => void, navigate: (tabId: number) => void } {
    const registries = new Map<number, { counter: number, live: Set<number> }>();
    const registryOf = (tabId: number): { counter: number, live: Set<number> } => {
        let r = registries.get(tabId);
        if(r === undefined) {
            r = { counter: 0, live: new Set() };
            registries.set(tabId, r);
        }
        return r;
    };
    const browser = createMockBrowserApi({
        executeScriptStub: (details: { target: { tabId: number }, args: unknown[] }) => {
            const reg = registryOf(details.target.tabId);
            const args = details.args[0] as Record<string, unknown>;
            if('query' in args) {
                reg.counter = Math.max(reg.counter, args.hwm as number) + 1;
                reg.live.add(reg.counter);
                return [{ result: { matches: [{ refId: `ref_${reg.counter.toString()}`, tagName: 'A', text: '', role: 'link', attributes: {} }], total: 1, counter: reg.counter } }];
            }
            const n = args.ref as number;
            return reg.live.has(n)
                ? [{ result: { applied: true, value: 'x', counter: reg.counter } }]
                : [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: reg.counter } }];
        },
    });
    return {
        browser,
        close:    (tabId) => { registries.delete(tabId); },
        navigate: (tabId) => { registries.delete(tabId); },
    };
}

async function issue(find: ReturnType<typeof buildFindHandler>, tabId: number): Promise<string> {
    const result = await find({ query: 'link', tabId });
    return result.matches[0]?.refId ?? '';
}

describe('refHwm — numbers are unique across tabs; refs resolve only in their own tab', () => {
    it('numbers continue across tabs: no two tabs are ever handed the same number', async () => {
        const tabs = fakeTabs();
        const find = buildFindHandler({ browser: tabs.browser, refHwm });
        const refs = [await issue(find, 1), await issue(find, 2), await issue(find, 1), await issue(find, 3)];
        expect(refs).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4']);
    });

    it('a ref sent with another tab\'s tabId is ref_stale, never another element', async () => {
        const tabs = fakeTabs();
        const find = buildFindHandler({ browser: tabs.browser, refHwm });
        const fill = buildFormInputHandler({ browser: tabs.browser, refHwm });
        const fromTab1 = await issue(find, 1);
        await issue(find, 2);
        const err = await fill({ ref: fromTab1, value: 'x', tabId: 2 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        // It still resolves in the tab that issued it.
        await expect(fill({ ref: fromTab1, value: 'x', tabId: 1 })).resolves.toMatchObject({ applied: true });
    });

    it('a ref from a closed tab is ref_stale in any tab', async () => {
        const tabs = fakeTabs();
        const find = buildFindHandler({ browser: tabs.browser, refHwm });
        const fill = buildFormInputHandler({ browser: tabs.browser, refHwm });
        const fromClosed = await issue(find, 9);
        tabs.close(9);
        await expect(fill({ ref: fromClosed, value: 'x', tabId: 1 })).rejects.toBeInstanceOf(RefStaleError);
    });

    it('a reused tab id cannot collide: the new tab numbers above every number the closed one issued', async () => {
        const tabs = fakeTabs();
        const find = buildFindHandler({ browser: tabs.browser, refHwm });
        const fill = buildFormInputHandler({ browser: tabs.browser, refHwm });
        const old = [await issue(find, 5), await issue(find, 5)];
        tabs.close(5);
        // Safari hands id 5 to a new tab: a fresh registry.
        const fresh = await issue(find, 5);
        expect(old).toEqual(['ref_1', 'ref_2']);
        expect(fresh).toBe('ref_3');
        await expect(fill({ ref: old[0], value: 'x', tabId: 5 })).rejects.toBeInstanceOf(RefStaleError);
    });

    it('after a navigation, old refs are stale and new numbers continue above the mark', async () => {
        const tabs = fakeTabs();
        const find = buildFindHandler({ browser: tabs.browser, refHwm });
        const fill = buildFormInputHandler({ browser: tabs.browser, refHwm });
        const before = await issue(find, 1);
        tabs.navigate(1);
        expect(await issue(find, 1)).toBe('ref_2');
        await expect(fill({ ref: before, value: 'x', tabId: 1 })).rejects.toBeInstanceOf(RefStaleError);
    });
});

// ─────────────────────────── B: committed before the reply ───────────────────

describe('refHwm — the mark is written before an allocating result is returned', () => {
    it('awaits the write of the new mark before the result resolves', async () => {
        const storage = stubStorage();
        attach(storage);
        storage.holdWrite = deferred<boolean>();
        const hold = storage.holdWrite;
        let resolved = false;
        const call = refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 7 })).then((r) => {
            resolved = true;
            return r;
        });
        await settle();
        expect(storage.writes).toEqual([7]);
        expect(resolved).toBe(false);
        hold.resolve(true);
        await expect(call).resolves.toEqual({ counter: 7 });
        expect(resolved).toBe(true);
    });

    it('does not write when the mark did not rise', async () => {
        const storage = stubStorage({ persisted: 9, seed: 0 });
        attach(storage);
        await refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm }));
        await refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 3 }));
        expect(storage.writes).toEqual([]);
        expect(refHwm.get()).toBe(9);
    });

    it('fails with internal_error, returning no refs, when the write fails; the next call writes and returns them', async () => {
        const storage = stubStorage();
        storage.failWrites = true;
        const warnings = attach(storage);
        const err = await refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 4 })).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).message).toBe('find: refs cannot be issued because extension storage did not save the ref counter; try again');
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('4');
        // The in-memory mark stays raised (the page keeps its numbers).
        expect(refHwm.get()).toBe(4);
        // The next allocation retries the write even if it raises nothing,
        // and returns the same numbers once it is stored.
        storage.failWrites = false;
        await expect(refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 4 }))).resolves.toEqual({ counter: 4 });
        expect(storage.writes).toEqual([4, 4]);
        expect(storage.stored?.persisted).toBe(4);
    });

    it('a write that throws counts as failed', async () => {
        const storage = stubStorage();
        storage.write = () => Promise.reject(new Error('boom'));
        const warnings = attach(storage);
        await expect(refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 2 }))).rejects.toBeInstanceOf(InternalError);
        expect(warnings).toHaveLength(1);
    });

    it('a write that throws synchronously counts as failed and does not wedge later writes', async () => {
        const storage = stubStorage();
        const realWrite = storage.write;
        storage.write = () => {
            throw new Error('sync boom');
        };
        const warnings = attach(storage);
        await expect(refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 2 }))).rejects.toBeInstanceOf(InternalError);
        expect(warnings).toHaveLength(1);
        // The write chain still works: a direct flush and the next call both write.
        storage.write = realWrite;
        expect(await refHwm.flush()).toBe(true);
        expect(storage.stored?.persisted).toBe(2);
        await expect(refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 1 }))).resolves.toEqual({ counter: 3 });
        expect(storage.writes).toEqual([2, 3]);
    });

    it('a write that never finishes fails the call after the bounded wait, and does not block later writes', async () => {
        const storage = stubStorage();
        const clock = manualTimer();
        const warnings = attach(storage, clock.timer);
        storage.holdWrite = deferred<boolean>();
        const hung = storage.holdWrite;
        const call = refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 5 })).catch((e: unknown) => e);
        await settle();
        expect(storage.writes).toEqual([5]);
        expect(clock.pending(REF_HWM_WRITE_WAIT_MS)).toBe(1);
        clock.fire(REF_HWM_WRITE_WAIT_MS);
        expect(await call).toBeInstanceOf(InternalError);
        expect(warnings).toHaveLength(1);
        // A consumer's rise is still written: the hung write holds nothing up.
        refHwm.observe(9);
        await settle();
        expect(storage.writes).toEqual([5, 9]);
        expect(storage.stored?.persisted).toBe(9);
        // And the next allocating call goes through.
        await expect(refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 1 }))).resolves.toEqual({ counter: 10 });
        // The hung write lands after all, after the higher ones: storage now
        // holds 5, so the current mark is written again.
        hung.resolve(true);
        await settle();
        expect(storage.writes).toEqual([5, 9, 10, 10]);
        expect(storage.stored?.persisted).toBe(10);
    });

    it('a timed-out write that later fails changes nothing', async () => {
        const storage = stubStorage();
        const clock = manualTimer();
        attach(storage, clock.timer);
        await refHwm.load();
        storage.holdWrite = deferred<boolean>();
        const hung = storage.holdWrite;
        refHwm.observe(3);
        await settle();
        clock.fire(REF_HWM_WRITE_WAIT_MS);
        await settle();
        hung.resolve(false);
        await settle();
        expect(storage.writes).toEqual([3]);
    });

    it('flushes queued while a write is in flight share one write of the latest mark', async () => {
        const storage = stubStorage();
        attach(storage);
        await refHwm.load();
        storage.holdWrite = deferred<boolean>();
        const hold = storage.holdWrite;
        refHwm.observe(2);
        await settle();
        refHwm.observe(3);
        refHwm.observe(4);
        const queued = [refHwm.flush(), refHwm.flush()];
        hold.resolve(true);
        expect(await Promise.all(queued)).toEqual([true, true]);
        expect(storage.writes).toEqual([2, 4]);
    });

    it('a consumer\'s rise is written without waiting for it', async () => {
        const storage = stubStorage();
        attach(storage);
        await refHwm.load();
        refHwm.observe(6);
        await settle();
        expect(storage.writes).toEqual([6]);
    });

    it('nothing is written before the persisted mark is loaded', async () => {
        const storage = stubStorage({ persisted: 500, seed: 0 });
        attach(storage);
        refHwm.observe(3);
        await settle();
        expect(await refHwm.flush()).toBe(false);
        expect(storage.writes).toEqual([]);
    });

    it('a write never lowers what storage holds, even when writes overlap', async () => {
        const storage = stubStorage();
        attach(storage);
        await refHwm.load();
        storage.holdWrite = deferred<boolean>();
        const hold = storage.holdWrite;
        refHwm.observe(5);
        await settle();
        refHwm.observe(8);
        await settle();
        // One write in flight (5); the second waits its turn and writes 8.
        expect(storage.writes).toEqual([5]);
        hold.resolve(true);
        await settle();
        expect(storage.writes).toEqual([5, 8]);
        expect(storage.stored?.persisted).toBe(8);
    });
});

describe('refHwm — allocating calls never number from an unloaded mark', () => {
    it('waits for the load in flight (hydration) before running', async () => {
        const storage = stubStorage();
        storage.holdRead = deferred<PersistedRefHwm | undefined>();
        const read = storage.holdRead;
        attach(storage);
        void refHwm.load();
        let sent: number | undefined;
        const call = refHwm.allocate('find', RESERVE, (hwm) => {
            sent = hwm;
            return Promise.resolve({ counter: hwm + 1 });
        });
        await settle();
        expect(sent).toBeUndefined();
        read.resolve({ persisted: 40, seed: 0 });
        await call;
        expect(sent).toBe(40);
    });

    it('when hydration did not load the mark, reads storage directly first', async () => {
        const storage = stubStorage({ persisted: 0, seed: 0 });
        const realRead = storage.read;
        storage.read = () => Promise.resolve(undefined);
        attach(storage);
        expect(await refHwm.load()).toBe(false);
        // Storage recovers: the allocating call's own read succeeds.
        storage.read = realRead;
        storage.stored = { persisted: 70, seed: 90 };
        let sent: number | undefined;
        await refHwm.allocate('read_page', RESERVE, (hwm) => {
            sent = hwm;
            return Promise.resolve({ counter: hwm });
        });
        expect(sent).toBe(90);
        // The seed raised the mark above what storage held, so it was written.
        expect(storage.writes).toEqual([90]);
    });

    it('fails with internal_error, without running, when the mark cannot be read', async () => {
        const storage = unreadableStorage();
        attach(storage);
        let ran = false;
        const err = await refHwm.allocate('find', RESERVE, () => {
            ran = true;
            return Promise.resolve({ counter: 1 });
        }).catch((e: unknown) => e);
        expect(ran).toBe(false);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).code).toBe(ErrorCode.InternalError);
        expect((err as InternalError).message).toBe('find: refs cannot be issued because extension storage is unreadable; try again');
    });

    it('gives up on a read that never settles, after the bounded wait for each attempt', async () => {
        const storage = stubStorage();
        storage.holdRead = deferred<PersistedRefHwm | undefined>();
        const clock = manualTimer();
        attach(storage, clock.timer);
        void refHwm.load();
        const call = refHwm.allocate('read_page', RESERVE, () => Promise.resolve({ counter: 1 })).catch((e: unknown) => e);
        await settle();
        clock.fire(REF_HWM_LOAD_WAIT_MS);
        await settle();
        clock.fire(REF_HWM_LOAD_WAIT_MS);
        expect(await call).toBeInstanceOf(InternalError);
        // One bounded wait for hydration's read, one for the direct re-read.
        expect(clock.waits).toEqual([REF_HWM_LOAD_WAIT_MS, REF_HWM_LOAD_WAIT_MS]);
    });

    it('a read that throws counts as unreadable', async () => {
        const storage = stubStorage();
        storage.read = () => Promise.reject(new Error('wedged'));
        attach(storage);
        await expect(refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 1 }))).rejects.toBeInstanceOf(InternalError);
    });

    it('the find handler surfaces that error as its own result', async () => {
        attach(unreadableStorage());
        const browser = createMockBrowserApi();
        const err = await buildFindHandler({ browser, refHwm })({ query: 'q', tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InternalError);
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('consumers do not wait for the mark: they classify with what they have', async () => {
        const storage = stubStorage();
        storage.holdRead = deferred<PersistedRefHwm | undefined>();
        attach(storage);
        void refHwm.load();
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: 4 } }],
        });
        await expect(buildFormInputHandler({ browser, refHwm })({ ref: 'ref_2', value: 'x', tabId: 1 }))
            .rejects.toBeInstanceOf(RefStaleError);
    });
});

// ─────────────────────────── C: serialized allocations ───────────────────────

describe('refHwm — allocating calls run one at a time', () => {
    it('two overlapping calls whose injected functions resolve in reverse order never get the same hwm', async () => {
        const pending: { hwm: number, done: Deferred<unknown[]> }[] = [];
        const browser = createMockBrowserApi({
            executeScriptStub: (details: { args: unknown[] }) => {
                const done = deferred<unknown[]>();
                pending.push({ hwm: (details.args[0] as { hwm: number }).hwm, done });
                return done.promise;
            },
        });
        const find = buildFindHandler({ browser, refHwm });
        const findResult = (counter: number): unknown[] => [{ result: { matches: [], total: 0, counter } }];
        const first = find({ query: 'a', tabId: 1 });
        const second = find({ query: 'b', tabId: 2 });
        await settle();
        // Only the first injection has started; the second waits its turn.
        expect(pending).toHaveLength(1);
        // Even if the second page would answer first, it is not asked yet.
        pending[0]?.done.resolve(findResult(5));
        await first;
        await settle();
        expect(pending).toHaveLength(2);
        pending[1]?.done.resolve(findResult(6));
        await second;
        expect(pending.map(p => p.hwm)).toEqual([0, 5]);
    });

    it('a rejected call releases the chain', async () => {
        await expect(refHwm.allocate('find', RESERVE, () => Promise.reject(new Error('page boom')))).rejects.toThrow('page boom');
        // The next call runs, above the failed call's reserve.
        await expect(refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 1 }))).resolves.toEqual({ counter: RESERVE + 1 });
    });

    it('a call whose load fails releases the chain for the next one', async () => {
        const storage = unreadableStorage();
        attach(storage);
        await expect(refHwm.allocate('find', RESERVE, () => Promise.resolve({ counter: 1 }))).rejects.toBeInstanceOf(InternalError);
        storage.stored = { persisted: 3, seed: 0 };
        await expect(refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 1 }))).resolves.toEqual({ counter: 4 });
    });

    it('back-to-back calls (the app sends each browser_batch step as its own request) take their own turns, and a concurrent call interleaves without collision', async () => {
        const seen: number[] = [];
        let counter = 0;
        const browser = createMockBrowserApi({
            executeScriptStub: (details: { args: unknown[] }) => {
                const args = details.args[0] as { hwm: number, depth?: number };
                seen.push(args.hwm);
                counter = Math.max(counter, args.hwm) + 1;
                const n = counter;
                return 'depth' in args
                    ? [{ result: { root: { refId: `ref_${n.toString()}`, tagName: 'DIV', role: 'div', name: '', attributes: {}, children: [] }, truncated: false, url: '', title: '', counter: n } }]
                    : [{ result: { matches: [], total: 0, counter: n } }];
            },
        });
        const find = buildFindHandler({ browser, refHwm });
        const read = buildReadPageHandler({ browser, refHwm });
        const steps = async (): Promise<unknown[]> => [
            await find({ query: 'a', tabId: 1 }),
            await read({ tabId: 1 }),
            await find({ query: 'b', tabId: 1 }),
        ];
        const [stepResults] = await Promise.all([steps(), find({ query: 'c', tabId: 2 })]);
        expect(stepResults).toHaveLength(3);
        // Four allocations, four distinct marks, each the previous counter.
        expect(seen).toEqual([0, 1, 2, 3]);
        expect(refHwm.get()).toBe(4);
    });
});

// ─────────────────────────── D: bounded turns and reserves ───────────────────

describe('refHwm — a hung or failed injected call cannot block or duplicate', () => {
    it('a call that never settles fails with internal_error after the bound and releases the chain', async () => {
        const storage = stubStorage();
        const clock = manualTimer();
        attach(storage, clock.timer);
        const hung = deferred<{ counter: number }>();
        const first = refHwm.allocate('read_page', 1000, () => hung.promise).catch((e: unknown) => e);
        await settle();
        expect(clock.pending(REF_HWM_RUN_WAIT_MS)).toBe(1);
        clock.fire(REF_HWM_RUN_WAIT_MS);
        const err = await first;
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).code).toBe(ErrorCode.InternalError);
        expect((err as InternalError).message).toBe('read_page: the page did not respond in time; try again');
        // The next call runs, numbering above everything the late call could issue.
        let sent: number | undefined;
        await refHwm.allocate('find', RESERVE, (hwm) => {
            sent = hwm;
            return Promise.resolve({ counter: hwm + 1 });
        });
        expect(sent).toBe(1000);
    });

    it('the reserve is stored before the next call runs', async () => {
        const storage = stubStorage();
        const clock = manualTimer();
        attach(storage, clock.timer);
        const first = refHwm.allocate('find', RESERVE, () => new Promise<{ counter: number }>(() => { /* hung tab */ })).catch((e: unknown) => e);
        await settle();
        storage.holdWrite = deferred<boolean>();
        const reserveWrite = storage.holdWrite;
        clock.fire(REF_HWM_RUN_WAIT_MS);
        let sent: number | undefined;
        const second = refHwm.allocate('find', RESERVE, (hwm) => {
            sent = hwm;
            return Promise.resolve({ counter: hwm + 1 });
        });
        await settle();
        expect(storage.writes).toEqual([RESERVE]);
        expect(sent).toBeUndefined();
        reserveWrite.resolve(true);
        expect(await first).toBeInstanceOf(InternalError);
        await second;
        expect(sent).toBe(RESERVE);
        expect(storage.stored?.persisted).toBe(RESERVE + 1);
    });

    it('a late result is folded in (max wins): numbers newer turns issued in its tab change nothing', async () => {
        const storage = stubStorage({ persisted: 7, seed: 0 });
        const clock = manualTimer();
        attach(storage, clock.timer);
        const hung = deferred<{ counter: number }>();
        const first = refHwm.allocate('find', RESERVE, () => hung.promise).catch((e: unknown) => e);
        await settle();
        clock.fire(REF_HWM_RUN_WAIT_MS);
        await first;
        expect(refHwm.get()).toBe(7 + RESERVE);
        // A newer turn in the same tab numbers above the reserve (28..30).
        await refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 3 }));
        expect(refHwm.get()).toBe(7 + RESERVE + 3);
        const writes = [...storage.writes];
        // The late call reports the page's counter, which is above its own
        // hwm + reserve only because of the newer turn's numbers (it could
        // number nothing above 27 itself): already covered, nothing changes.
        hung.resolve({ counter: 7 + RESERVE + 3 });
        await settle();
        expect(refHwm.get()).toBe(7 + RESERVE + 3);
        expect(storage.writes).toEqual(writes);
    });

    it('a late result above the mark is folded in and written (a page holding numbers the mark lost)', async () => {
        // The background restarted after a page numbered up to 500 but
        // before the mark covering them was stored: storage holds 7.
        const storage = stubStorage({ persisted: 7, seed: 0 });
        const clock = manualTimer();
        attach(storage, clock.timer);
        const hung = deferred<{ counter: number }>();
        const call = refHwm.allocate('find', RESERVE, () => hung.promise).catch((e: unknown) => e);
        await settle();
        clock.fire(REF_HWM_RUN_WAIT_MS);
        await call;
        expect(refHwm.get()).toBe(7 + RESERVE);
        // That page's counter (500) is above the call's ceiling (27), so the
        // call numbered nothing; its late result still carries the counter.
        hung.resolve({ counter: 500 });
        await settle();
        expect(refHwm.get()).toBe(500);
        expect(storage.stored?.persisted).toBe(500);
    });

    it('a rejected call raises the mark by its reserve and stores it before the next call (numbers the page issued before failing)', async () => {
        const storage = stubStorage({ persisted: 3, seed: 0 });
        attach(storage);
        await expect(refHwm.allocate('find', RESERVE, () => Promise.reject(new Error('page boom')))).rejects.toThrow('page boom');
        expect(refHwm.get()).toBe(3 + RESERVE);
        expect(storage.writes).toEqual([3 + RESERVE]);
        await expect(refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 1 }))).resolves.toEqual({ counter: 3 + RESERVE + 1 });
    });

    it('a failed reserve write keeps refs back until a later write stores the raised mark', async () => {
        const storage = stubStorage();
        attach(storage);
        storage.failWrites = true;
        await expect(refHwm.allocate('find', RESERVE, () => Promise.reject(new Error('page boom')))).rejects.toThrow('page boom');
        // Storage still fails: the next call's refs are not returned.
        await expect(refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 1 }))).rejects.toBeInstanceOf(InternalError);
        storage.failWrites = false;
        await expect(refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm }))).resolves.toEqual({ counter: RESERVE + 1 });
        expect(storage.stored?.persisted).toBe(RESERVE + 1);
    });

    it('find and read_page pass their reserves: the next call numbers above what a hung call could issue', async () => {
        const storage = stubStorage();
        const clock = manualTimer();
        attach(storage, clock.timer);
        const seen: { hwm: number, maxRefs?: number }[] = [];
        let hang = true;
        const browser = createMockBrowserApi({
            executeScriptStub: (details: { args: unknown[] }) => {
                const args = details.args[0] as { hwm: number, maxRefs?: number };
                seen.push(args);
                return hang
                    ? new Promise<unknown[]>(() => { /* hung tab */ })
                    : Promise.resolve([{ result: { matches: [], total: 0, counter: args.hwm } }]);
            },
        });
        const find = buildFindHandler({ browser, refHwm });
        const read = buildReadPageHandler({ browser, refHwm });

        const hungRead = read({ tabId: 1 }).catch((e: unknown) => e);
        await settle();
        clock.fire(REF_HWM_RUN_WAIT_MS);
        expect(await hungRead).toBeInstanceOf(InternalError);
        const hungFind = find({ query: 'q', tabId: 1 }).catch((e: unknown) => e);
        await settle();
        clock.fire(REF_HWM_RUN_WAIT_MS);
        expect(await hungFind).toBeInstanceOf(InternalError);
        hang = false;
        await find({ query: 'q', tabId: 2 });

        const readCap = seen[0]?.maxRefs ?? 0;
        // read_page's reserve is its walk's hard ref cap; find's is its match cap (20).
        expect(readCap).toBeGreaterThan(100_000);
        expect(seen.map(s => s.hwm)).toEqual([0, readCap, readCap + 20]);
    });
});

// ─────────────────────────── E: the per-call time budget ─────────────────────

describe('refHwm — a call queued too long fails at once instead of overrunning the app timeout', () => {
    /** The slack a call may spend waiting for its turn (and the mark's load) and still run. */
    const SLACK = REF_HWM_CALL_BUDGET_MS - REF_HWM_TURN_MAX_MS;

    it('the budget, and so every reply, is inside the app\'s 30 s request timeout', () => {
        expect(REF_HWM_TURN_MAX_MS).toBe(REF_HWM_RUN_WAIT_MS + 2 * REF_HWM_WRITE_WAIT_MS);
        // Plus the background's at most 5 s hydration wait before dispatch.
        expect(REF_HWM_CALL_BUDGET_MS + 5000).toBeLessThan(30_000);
        expect(SLACK).toBe(6000);
    });

    /** A store whose clock is `clock.t`, a hung first call holding the chain, and a second call queued behind it at t = 0. */
    async function queuedBehindHungCall(): Promise<{ clock: { t: number }, timer: ManualTimer, second: Promise<unknown>, ran: () => boolean }> {
        const clock = { t: 0 };
        const timer = manualTimer();
        attach(stubStorage(), timer.timer, () => clock.t);
        const first = refHwm.allocate('read_page', RESERVE, () => new Promise<{ counter: number }>(() => { /* hung tab */ })).catch((e: unknown) => e);
        let ran = false;
        const second = refHwm.allocate('find', RESERVE, (hwm) => {
            ran = true;
            return Promise.resolve({ counter: hwm + 1 });
        }).catch((e: unknown) => e);
        await settle();
        return { clock, timer, second: first.then(() => second), ran: () => ran };
    }

    it('fails with internal_error, marked nothingNumbered, without running or raising the mark, once it waited more than the slack', async () => {
        const { clock, timer, second, ran } = await queuedBehindHungCall();
        clock.t = SLACK + 1;
        timer.fire(REF_HWM_RUN_WAIT_MS);
        const err = await second;
        expect(ran()).toBe(false);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).message).toBe('find: earlier find / read_page calls kept this call waiting too long for it to finish in time, so it did not run; try again');
        expect((err as InternalError).data).toEqual({ reason: 'queue-timeout', waitedMs: SLACK + 1, budgetMs: REF_HWM_CALL_BUDGET_MS });
        expect(isNothingNumbered(err)).toBe(true);
        // Only the hung call's reserve was taken.
        expect(refHwm.get()).toBe(RESERVE);
        // The chain is released: a fresh call runs.
        await expect(refHwm.allocate('find', RESERVE, hwm => Promise.resolve({ counter: hwm + 1 }))).resolves.toEqual({ counter: RESERVE + 1 });
    });

    it('still runs when it waited exactly the slack: what is left covers its injected call and mark write', async () => {
        const { clock, timer, second, ran } = await queuedBehindHungCall();
        clock.t = SLACK;
        timer.fire(REF_HWM_RUN_WAIT_MS);
        expect(await second).toEqual({ counter: RESERVE + 1 });
        expect(ran()).toBe(true);
    });

    it('time spent waiting for the mark to load counts against the budget', async () => {
        const clock = { t: 0 };
        const storage = stubStorage();
        storage.holdRead = deferred<PersistedRefHwm | undefined>();
        const read = storage.holdRead;
        attach(storage, manualTimer().timer, () => clock.t);
        void refHwm.load();
        let ran = false;
        const call = refHwm.allocate('find', RESERVE, (hwm) => {
            ran = true;
            return Promise.resolve({ counter: hwm + 1 });
        }).catch((e: unknown) => e);
        await settle();
        clock.t = SLACK + 1;
        read.resolve({ persisted: 0, seed: 0 });
        expect(await call).toBeInstanceOf(InternalError);
        expect(ran).toBe(false);
    });
});

describe('ref mark: a call\'s own time limits (the page-diff snapshot\'s)', () => {
    const SNAPSHOT: RefHwmCallLimits = { budgetMs: 8000, runWaitMs: 5000, turnMaxMs: 5000 };

    /** A hung first call holding the chain, and a snapshot-limited call queued behind it at t = 0. */
    async function snapshotBehindHungCall(): Promise<{ clock: { t: number }, timer: ManualTimer, second: Promise<unknown>, ran: () => boolean }> {
        const clock = { t: 0 };
        const timer = manualTimer();
        attach(stubStorage(), timer.timer, () => clock.t);
        const first = refHwm.allocate('find', RESERVE, () => new Promise<{ counter: number }>(() => { /* hung tab */ })).catch((e: unknown) => e);
        let ran = false;
        const second = refHwm.allocate('read_page', RESERVE, (hwm) => {
            ran = true;
            return Promise.resolve({ counter: hwm + 1 });
        }, SNAPSHOT).catch((e: unknown) => e);
        await settle();
        return { clock, timer, second: first.then(() => second), ran: () => ran };
    }

    it('fails at once, numbering nothing, once its wait leaves less than its turn of its 8 s budget', async () => {
        const { clock, timer, second, ran } = await snapshotBehindHungCall();
        clock.t = 3001;
        timer.fire(REF_HWM_RUN_WAIT_MS);
        const err = await second;
        expect(ran()).toBe(false);
        expect(isNothingNumbered(err)).toBe(true);
        expect((err as InternalError).data).toEqual({ reason: 'queue-timeout', waitedMs: 3001, budgetMs: 8000 });
        expect(refHwm.get()).toBe(RESERVE);
    });

    it('runs when the turn still fits, and waits at most its own run wait for the page', async () => {
        const { clock, timer, second, ran } = await snapshotBehindHungCall();
        clock.t = 3000;
        timer.fire(REF_HWM_RUN_WAIT_MS);
        expect(await second).toEqual({ counter: RESERVE + 1 });
        expect(ran()).toBe(true);
        expect(timer.waits).toContain(5000);
    });

    it('a call without limits of its own keeps the default 24 s budget', () => {
        expect(REF_HWM_DEFAULT_LIMITS).toEqual({
            budgetMs:  REF_HWM_CALL_BUDGET_MS,
            runWaitMs: REF_HWM_RUN_WAIT_MS,
            turnMaxMs: REF_HWM_TURN_MAX_MS,
        });
    });
});
