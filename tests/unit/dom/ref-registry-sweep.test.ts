/**
 * The ref registry's dead-entry sweep (`refNumberFor` in
 * `installRefRegistry`): no cap on the table, but before a NEW number is
 * handed out, once `idToRef.size >= max(1024, 2 x size after the previous
 * sweep)`, every entry whose `WeakRef` no longer dereferences is deleted.
 * Alive entries stay, even when their element is disconnected.
 *
 * Work is counted, never timed: a fake `WeakRef` counts `deref()` calls (the
 * sweep is the only caller during `refNumberFor`) and lets the test decide
 * which elements are garbage-collected.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { installedRefRegistry, isolateRefState, NO_CEILING } from '../../helpers/ref-hwm';
import type { RefRegistryState } from '@/extension/dom/injected-ref-registry';

/** Elements the test has "garbage-collected". */
const collected = new Set<object>();
let derefCalls = 0;

class CountingWeakRef<T extends object> {
    private readonly target: T;

    public constructor(target: T) {
        this.target = target;
    }

    public deref(): T | undefined {
        derefCalls += 1;
        return collected.has(this.target) ? undefined : this.target;
    }
}

/** A stand-in element: the registry only keys on identity. */
class FakeElement {
    public isConnected = true;
}

function registry(): RefRegistryState {
    return installedRefRegistry();
}

/** Number `count` new elements, as one `find` / `read_page` would. */
function allocate(count: number): FakeElement[] {
    const page = Array.from({ length: count }, () => new FakeElement());
    const reg = registry();
    const before = reg.counter;
    for(const el of page) {
        reg.refNumberFor(el as unknown as Element, 0, NO_CEILING);
    }
    expect(reg.counter).toBe(before + count);
    return page;
}

const root = globalThis as Record<string, unknown>;
let savedWeakRef: unknown;

describe('ref registry sweep', () => {
    isolateRefState();

    beforeEach(() => {
        collected.clear();
        derefCalls = 0;
        savedWeakRef = root.WeakRef;
        root.WeakRef = CountingWeakRef;
    });

    afterEach(() => {
        root.WeakRef = savedWeakRef;
    });

    it('does not sweep below 1,024 entries', () => {
        for(const el of allocate(1023)) {
            collected.add(el);
        }
        expect(derefCalls).toBe(0);
        expect(registry().idToRef.size).toBe(1023);
    });

    it('drops dead entries once the table reaches 1,024, keeping live and disconnected ones', () => {
        const first = allocate(1024);
        // Collect all but two; one survivor is detached but still alive.
        const [kept, detached] = first;
        for(const el of first.slice(2)) {
            collected.add(el);
        }
        if(detached !== undefined) {
            detached.isConnected = false;
        }
        allocate(1);
        expect(derefCalls).toBe(1024);
        // The two survivors plus the new element.
        expect(registry().idToRef.size).toBe(3);
        expect(kept).toBeDefined();
        // Numbers are never reused after a sweep.
        expect(registry().counter).toBe(1025);
    });

    it('re-reporting an element allocates nothing and never sweeps', () => {
        const page = allocate(1024);
        const before = derefCalls;
        // Same elements again: all already numbered.
        const reg = registry();
        expect(page.map(el => reg.refNumberFor(el as unknown as Element, 0, NO_CEILING))).toEqual(page.map((_, i) => i + 1));
        expect(reg.counter).toBe(1024);
        expect(derefCalls).toBe(before);
    });

    it('waits for the table to double after a sweep that keeps everything alive', () => {
        allocate(1024);
        allocate(1);
        // First sweep: 1,024 derefs, nothing dead, size after sweep 1,024
        // (1,025 once the new element is in).
        expect(derefCalls).toBe(1024);
        // The next sweep is due only when the table holds 2 x 1,024 entries.
        allocate(1023);
        expect(registry().idToRef.size).toBe(2048);
        expect(derefCalls).toBe(1024);
        allocate(1);
        expect(derefCalls).toBe(1024 + 2048);
    });

    it('costs O(1) amortized per allocation on a large, churning table', () => {
        // 200 rounds of 100 new elements; each round's elements die before
        // the next. A sweep on every allocation would cost ~N^2 / 2 derefs.
        const rounds = 200;
        const perRound = 100;
        let previous: FakeElement[] = [];
        for(let i = 0; i < rounds; i += 1) {
            for(const el of previous) {
                collected.add(el);
            }
            previous = allocate(perRound);
        }
        const allocations = rounds * perRound;
        expect(registry().counter).toBe(allocations);
        expect(derefCalls).toBeLessThanOrEqual(3 * allocations);
        // Dead entries do not accumulate: the table stays below the sweep
        // threshold plus one round.
        expect(registry().idToRef.size).toBeLessThanOrEqual(1024 + perRound);
    });
});
