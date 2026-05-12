/**
 * Direct unit tests for the per-tab ref-map outer-map cap (Fix-up #12)
 * and the storage-adapter extensions added in T12 (onMutate, wireOnMutate,
 * allocateAt, snapshot).
 *
 * The validation regex tests live in `tests/unit/shared/ref-map.test.ts`. This
 * file exercises the storage layer: per-tab cap (P6) and the outer-tab cap
 * (Fix-up #12) that prevents a model bug looping `tabId++` from accreting
 * unbounded `TabState` entries.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { MAX_REF_MAP_TABS, refMap, resetRefMapForTesting } from '@/extension/dom';

describe('refMap outer-tab cap (Fix-up #12)', () => {
    afterEach(() => {
        resetRefMapForTesting();
    });

    it('FIFO-evicts the oldest tab when allocate would exceed MAX_REF_MAP_TABS', () => {
        // Allocate against MAX_REF_MAP_TABS distinct tabs; each gets its own
        // entry in the outer map.
        for(let i = 1; i <= MAX_REF_MAP_TABS; i++) {
            refMap.allocate(i, '#first');
        }
        // The first tab is still resolvable.
        const firstAllocation = refMap.allocate(1, '#again');
        expect(refMap.resolve(1, firstAllocation.refId)).toBeDefined();

        // Reset and re-create the saturated state so the FIFO order is
        // deterministic for the eviction assertion below.
        resetRefMapForTesting();
        for(let i = 1; i <= MAX_REF_MAP_TABS; i++) {
            refMap.allocate(i, '#first');
        }
        // Allocating against tab `MAX_REF_MAP_TABS + 1` triggers eviction —
        // tab 1 (the FIFO head) gets dropped.
        const newEntry = refMap.allocate(MAX_REF_MAP_TABS + 1, '#newcomer');
        expect(refMap.resolve(MAX_REF_MAP_TABS + 1, newEntry.refId)).toBeDefined();
        // Tab 1's prior allocations are gone after eviction.
        expect(refMap.size(1)).toBe(0);
        // Other tabs are intact.
        expect(refMap.size(2)).toBeGreaterThan(0);
        expect(refMap.size(MAX_REF_MAP_TABS)).toBeGreaterThan(0);
    });

    it('does NOT evict when allocate touches a tab that already has state', () => {
        // Saturate the outer map.
        for(let i = 1; i <= MAX_REF_MAP_TABS; i++) {
            refMap.allocate(i, '#first');
        }
        // Allocating a SECOND ref for tab 1 should NOT trigger eviction —
        // the outer-tab cap counts distinct tabs, not allocations.
        const second = refMap.allocate(1, '#second');
        expect(refMap.resolve(1, second.refId)).toBeDefined();
        // Every tab is still resident.
        for(let i = 1; i <= MAX_REF_MAP_TABS; i++) {
            expect(refMap.size(i)).toBeGreaterThan(0);
        }
    });
});

// ─────────────────────────── onMutate / wireOnMutate (T12) ───────────────────

describe('refMap onMutate', () => {
    afterEach(() => {
        // Clear onMutate and refMap state between tests.
        refMap.wireOnMutate(() => { /* no-op */ });
        resetRefMapForTesting();
    });

    it('fires onMutate after allocate()', () => {
        let calls = 0;
        refMap.wireOnMutate(() => {
            calls += 1;
        });
        refMap.allocate(1, '#btn');
        expect(calls).toBe(1);
    });

    it('fires onMutate on every allocate()', () => {
        let calls = 0;
        refMap.wireOnMutate(() => {
            calls += 1;
        });
        for(const selector of ['#a', '#b', '#c']) {
            refMap.allocate(1, selector);
        }
        expect(calls).toBe(3);
    });

    it('fires onMutate after clearTab() when tab had state', () => {
        refMap.allocate(1, '#x');
        let calls = 0;
        refMap.wireOnMutate(() => {
            calls += 1;
        });
        refMap.clearTab(1);
        expect(calls).toBe(1);
    });

    it('does NOT fire onMutate after clearTab() when tab had no state', () => {
        let calls = 0;
        refMap.wireOnMutate(() => {
            calls += 1;
        });
        refMap.clearTab(99); // no state for tab 99
        expect(calls).toBe(0);
    });

    it('does NOT fire onMutate after allocateAt()', () => {
        let calls = 0;
        refMap.wireOnMutate(() => {
            calls += 1;
        });
        refMap.allocateAt(1, 'ref_1', '#btn', Date.now());
        expect(calls).toBe(0);
    });

    it('wireOnMutate replaces the previous callback', () => {
        let firstCalls = 0;
        let secondCalls = 0;
        refMap.wireOnMutate(() => {
            firstCalls += 1;
        });
        refMap.wireOnMutate(() => {
            secondCalls += 1;
        });
        refMap.allocate(1, '#x');
        expect(firstCalls).toBe(0);
        expect(secondCalls).toBe(1);
    });
});

// ─────────────────────────── allocateAt (T12) ────────────────────────────────

describe('refMap.allocateAt', () => {
    afterEach(() => {
        resetRefMapForTesting();
    });

    it('inserts the entry and resolves via resolve()', () => {
        const t = Date.now();
        refMap.allocateAt(1, 'ref_5', '#specific', t);
        const entry = refMap.resolve(1, 'ref_5');
        expect(entry).toBeDefined();
        expect(entry?.refId).toBe('ref_5');
        expect(entry?.selector).toBe('#specific');
        expect(entry?.t).toBe(t);
    });

    it('reseeds nextSeq so future allocate() ids do not collide', () => {
        refMap.allocateAt(1, 'ref_10', '#a', Date.now());
        const fresh = refMap.allocate(1, '#b');
        // nextSeq should have been set to 11 after allocateAt('ref_10').
        expect(fresh.refId).toBe('ref_11');
    });

    it('does not reseed nextSeq below the current counter', () => {
        // Advance past ref_3 via normal allocation.
        for(const sel of ['#a', '#b', '#c', '#d']) {
            refMap.allocate(1, sel);
        }
        // allocateAt with a lower ref number should not regress nextSeq.
        refMap.allocateAt(1, 'ref_2', '#old', Date.now());
        const next = refMap.allocate(1, '#e');
        // nextSeq should still be 5 (not regressed to 3).
        expect(next.refId).toBe('ref_5');
    });

    it('handles non-standard refId formats without crashing', () => {
        // Non-ref_N format: nextSeq should remain unchanged.
        expect(() => {
            refMap.allocateAt(1, 'custom-id', '#x', Date.now());
        }).not.toThrow();
        const entry = refMap.resolve(1, 'custom-id');
        expect(entry).toBeDefined();
    });
});

// ─────────────────────────── snapshot (T12) ──────────────────────────────────

describe('refMap.snapshot', () => {
    afterEach(() => {
        resetRefMapForTesting();
    });

    it('returns empty byTab when no refs allocated', () => {
        const snap = refMap.snapshot();
        expect(Object.keys(snap.byTab)).toHaveLength(0);
        expect(snap.savedAt).toBeGreaterThan(0);
    });

    it('includes all allocated tabs and entries', () => {
        const e1 = refMap.allocate(1, '#btn');
        const e2 = refMap.allocate(1, '#link');
        const e3 = refMap.allocate(2, '#img');
        const snap = refMap.snapshot();
        expect(Object.keys(snap.byTab)).toHaveLength(2);
        const tab1 = snap.byTab[1];
        expect(tab1).toBeDefined();
        expect(tab1.entries).toHaveLength(2);
        const refIds = tab1.entries.map(([id]) => id);
        expect(refIds).toContain(e1.refId);
        expect(refIds).toContain(e2.refId);
        const tab2 = snap.byTab[2];
        expect(tab2).toBeDefined();
        expect(tab2.entries).toHaveLength(1);
        expect(tab2.entries[0][0]).toBe(e3.refId);
    });

    it('is a copy — mutating snapshot does not affect live map', () => {
        refMap.allocate(1, '#x');
        const snap = refMap.snapshot();
        // Push a fake entry into the snapshot's entries array.
        // snap.byTab is Record<number, T> so index access is typed as T, not T|undefined.
        snap.byTab[1].entries.push(['ref_fake', { refId: 'ref_fake', selector: '#fake', t: 0 }]);
        // The live map should still have only one entry.
        expect(refMap.size(1)).toBe(1);
    });

    it('snapshot reflects allocateAt entries', () => {
        const t = 12_345;
        refMap.allocateAt(1, 'ref_7', '#form', t);
        const snap = refMap.snapshot();
        // snap.byTab is Record<number, T>, so index access is typed as T.
        const { entries } = snap.byTab[1];
        expect(entries).toBeDefined();
        // entries is [refId, RefEntry][] — find the one with refId 'ref_7'.
        const pair = entries.find(([id]) => id === 'ref_7');
        expect(pair).toBeDefined();
        // pair[0] is the refId, pair[1] is the RefEntry.
        const selector = pair?.[1].selector;
        expect(selector).toBe('#form');
    });

    it('nextSeq in snapshot reflects current allocation counter', () => {
        refMap.allocate(1, '#a');
        refMap.allocate(1, '#b');
        const snap = refMap.snapshot();
        // After two allocations nextSeq should be 3.
        expect(snap.byTab[1].nextSeq).toBe(3);
    });
});
