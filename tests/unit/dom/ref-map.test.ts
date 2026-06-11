/**
 * Direct unit tests for the per-tab, per-MCP ref-map: outer-map cap, onMutate
 * callbacks, allocateAt, and snapshot — updated for the multi-MCP (Phase 1) API.
 *
 * The validation regex tests live in `tests/unit/shared/ref-map.test.ts`. This
 * file exercises the storage layer: outer-tab cap, per-tab MCP cap, and the
 * storage APIs (onMutate, wireOnMutate, allocateAt, snapshot).
 *
 * Every `allocate(tabId, mcpUuid, selector)` and `resolve(tabId, mcpUuid, refId)`
 * call requires three arguments. `allocateAt` requires six (the last being
 * the per-entry `generation`, added in N-05 / H-BC).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { MAX_REF_MAP_TABS, refMap, resetRefMapForTesting } from '@/extension/dom';

const MCP_A = 'mcp-a';
const MCP_B = 'mcp-b';

describe('refMap outer-tab cap', () => {
    afterEach(() => {
        resetRefMapForTesting();
    });

    it('FIFO-evicts the oldest tab when allocate would exceed MAX_REF_MAP_TABS', () => {
        // Allocate against MAX_REF_MAP_TABS distinct tabs; each gets its own
        // entry in the outer map.
        for(let i = 1; i <= MAX_REF_MAP_TABS; i++) {
            refMap.allocate(i, MCP_A, '#first');
        }
        // The first tab is still resolvable.
        const firstAllocation = refMap.allocate(1, MCP_A, '#again');
        expect(refMap.resolve(1, MCP_A, firstAllocation.refId)).toBeDefined();

        // Reset and re-create the saturated state so the FIFO order is
        // deterministic for the eviction assertion below.
        resetRefMapForTesting();
        for(let i = 1; i <= MAX_REF_MAP_TABS; i++) {
            refMap.allocate(i, MCP_A, '#first');
        }
        // Allocating against tab `MAX_REF_MAP_TABS + 1` triggers eviction —
        // tab 1 (the FIFO head) gets dropped.
        const newEntry = refMap.allocate(MAX_REF_MAP_TABS + 1, MCP_A, '#newcomer');
        expect(refMap.resolve(MAX_REF_MAP_TABS + 1, MCP_A, newEntry.refId)).toBeDefined();
        // Tab 1's prior allocations are gone after eviction.
        expect(refMap.size(1)).toBe(0);
        // Other tabs are intact.
        expect(refMap.size(2)).toBeGreaterThan(0);
        expect(refMap.size(MAX_REF_MAP_TABS)).toBeGreaterThan(0);
    });

    it('does NOT evict when allocate touches a tab that already has state', () => {
        // Saturate the outer map.
        for(let i = 1; i <= MAX_REF_MAP_TABS; i++) {
            refMap.allocate(i, MCP_A, '#first');
        }
        // Allocating a SECOND ref for tab 1 should NOT trigger eviction —
        // the outer-tab cap counts distinct tabs, not allocations.
        const second = refMap.allocate(1, MCP_A, '#second');
        expect(refMap.resolve(1, MCP_A, second.refId)).toBeDefined();
        // Every tab is still resident.
        for(let i = 1; i <= MAX_REF_MAP_TABS; i++) {
            expect(refMap.size(i)).toBeGreaterThan(0);
        }
    });
});

// ─────────────────────────── onMutate / wireOnMutate ─────────────────────────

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
        refMap.allocate(1, MCP_A, '#btn');
        expect(calls).toBe(1);
    });

    it('fires onMutate on every allocate()', () => {
        let calls = 0;
        refMap.wireOnMutate(() => {
            calls += 1;
        });
        for(const selector of ['#a', '#b', '#c']) {
            refMap.allocate(1, MCP_A, selector);
        }
        expect(calls).toBe(3);
    });

    it('fires onMutate after clearTab() when tab had state', () => {
        refMap.allocate(1, MCP_A, '#x');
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
        refMap.allocateAt(1, MCP_A, 'ref_1', '#btn', Date.now(), 0);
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
        refMap.allocate(1, MCP_A, '#x');
        expect(firstCalls).toBe(0);
        expect(secondCalls).toBe(1);
    });
});

// ─────────────────────────── allocateAt ──────────────────────────────────────

describe('refMap.allocateAt', () => {
    afterEach(() => {
        resetRefMapForTesting();
    });

    it('inserts the entry and resolves via resolve()', () => {
        const t = Date.now();
        refMap.allocateAt(1, MCP_A, 'ref_5', '#specific', t, 0);
        const entry = refMap.resolve(1, MCP_A, 'ref_5');
        expect(entry).toBeDefined();
        expect(entry?.refId).toBe('ref_5');
        expect(entry?.selector).toBe('#specific');
        expect(entry?.allocatedAt).toBe(t);
    });

    it('reseeds nextSeq so future allocate() ids do not collide', () => {
        refMap.allocateAt(1, MCP_A, 'ref_10', '#a', Date.now(), 0);
        const fresh = refMap.allocate(1, MCP_A, '#b');
        // nextSeq should have been set to 11 after allocateAt('ref_10').
        expect(fresh.refId).toBe('ref_11');
    });

    it('does not reseed nextSeq below the current counter', () => {
        // Advance past ref_3 via normal allocation.
        for(const sel of ['#a', '#b', '#c', '#d']) {
            refMap.allocate(1, MCP_A, sel);
        }
        // allocateAt with a lower ref number should not regress nextSeq.
        refMap.allocateAt(1, MCP_A, 'ref_2', '#old', Date.now(), 0);
        const next = refMap.allocate(1, MCP_A, '#e');
        // nextSeq should still be 5 (not regressed to 3).
        expect(next.refId).toBe('ref_5');
    });

    it('handles non-standard refId formats without crashing', () => {
        // Non-ref_N format: nextSeq should remain unchanged.
        expect(() => {
            refMap.allocateAt(1, MCP_A, 'custom-id', '#x', Date.now(), 0);
        }).not.toThrow();
        const entry = refMap.resolve(1, MCP_A, 'custom-id');
        expect(entry).toBeDefined();
    });

    it('entries from different MCPs do not interfere with each other', () => {
        refMap.allocateAt(1, MCP_A, 'ref_3', '#a', Date.now(), 0);
        refMap.allocateAt(1, MCP_B, 'ref_3', '#b', Date.now(), 0);
        expect(refMap.resolve(1, MCP_A, 'ref_3')?.selector).toBe('#a');
        expect(refMap.resolve(1, MCP_B, 'ref_3')?.selector).toBe('#b');
    });

    it('restores the per-entry generation and reseeds the scope counter', () => {
        // N-05 / H-BC: allocateAt preserves the per-entry generation captured
        // pre-unload, and advances the scope's current generation up to the
        // max restored value so post-hydration bumpGeneration is monotonic.
        refMap.allocateAt(1, MCP_A, 'ref_4', '#a', Date.now(), 7);
        expect(refMap.resolve(1, MCP_A, 'ref_4')?.generation).toBe(7);
        // A subsequent bump must continue ABOVE the restored generation.
        expect(refMap.bumpGeneration(1, MCP_A)).toBe(8);
    });
});

// ─────────────────────────── snapshot ────────────────────────────────────────

describe('refMap.snapshot', () => {
    afterEach(() => {
        resetRefMapForTesting();
    });

    it('returns empty byTab when no refs allocated', () => {
        const snap = refMap.snapshot();
        expect(snap.byTab).toHaveLength(0);
        expect(snap.savedAt).toBeGreaterThan(0);
    });

    it('includes all allocated tabs, MCP scopes, and entries', () => {
        const e1 = refMap.allocate(1, MCP_A, '#btn');
        const e2 = refMap.allocate(1, MCP_A, '#link');
        const e3 = refMap.allocate(2, MCP_B, '#img');
        const snap = refMap.snapshot();
        // byTab is an array of [tabId, scopes] pairs.
        expect(snap.byTab).toHaveLength(2);

        const tab1Entry = snap.byTab.find(([id]) => id === 1);
        expect(tab1Entry).toBeDefined();
        const tab1 = tab1Entry![1];
        const scopeA = tab1[MCP_A]!; // toBeDefined() asserted below
        expect(scopeA).toBeDefined();
        expect(scopeA.entries).toHaveLength(2);
        const refIds = scopeA.entries.map(([id]) => id);
        expect(refIds).toContain(e1.refId);
        expect(refIds).toContain(e2.refId);

        const tab2Entry = snap.byTab.find(([id]) => id === 2);
        expect(tab2Entry).toBeDefined();
        const tab2 = tab2Entry![1];
        const scopeB = tab2[MCP_B]!; // toBeDefined() asserted below
        expect(scopeB).toBeDefined();
        expect(scopeB.entries).toHaveLength(1);
        expect(scopeB.entries[0]?.[0]).toBe(e3.refId);
    });

    it('is a copy — mutating snapshot does not affect live map', () => {
        refMap.allocate(1, MCP_A, '#x');
        const snap = refMap.snapshot();
        // Push a fake entry into the snapshot's entries array.
        const tab1Entry = snap.byTab.find(([id]) => id === 1);
        tab1Entry?.[1][MCP_A]?.entries.push([
            'ref_fake',
            { refId: 'ref_fake', selector: '#fake', allocatedAt: 0, generation: 0 },
        ]);
        // The live map should still have only one entry.
        expect(refMap.size(1, MCP_A)).toBe(1);
    });

    it('snapshot reflects allocateAt entries', () => {
        const t = 12_345;
        refMap.allocateAt(1, MCP_A, 'ref_7', '#form', t, 0);
        const snap = refMap.snapshot();
        const tab1Entry = snap.byTab.find(([id]) => id === 1);
        const scopeA = tab1Entry?.[1][MCP_A];
        expect(scopeA).toBeDefined();
        const pair = scopeA?.entries.find(([id]) => id === 'ref_7');
        expect(pair).toBeDefined();
        expect(pair?.[1].selector).toBe('#form');
        expect(pair?.[1].allocatedAt).toBe(t);
    });

    it('nextSeq in snapshot reflects current allocation counter', () => {
        refMap.allocate(1, MCP_A, '#a');
        refMap.allocate(1, MCP_A, '#b');
        const snap = refMap.snapshot();
        // After two allocations nextSeq should be 3.
        const tab1Entry = snap.byTab.find(([id]) => id === 1);
        expect(tab1Entry?.[1][MCP_A]?.nextSeq).toBe(3);
    });

    it('snapshot preserves insertion order for tabs with non-numeric order', () => {
        // Insert tabs in non-numeric order: 5 first, then 1, then 10.
        // The snapshot byTab array must reflect this insertion order, not
        // numeric order (which would be 1, 5, 10).
        refMap.allocate(5, MCP_A, '#tab5');
        refMap.allocate(1, MCP_A, '#tab1');
        refMap.allocate(10, MCP_A, '#tab10');
        const snap = refMap.snapshot();
        const tabIds = snap.byTab.map(([id]) => id);
        expect(tabIds).toEqual([5, 1, 10]);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-05: concurrent ref allocation pressure (cluster 1)
//
// The E2E failure mode that motivated M-05 was concurrent `find` /
// `read_page` calls under interleaving MCP scopes producing
// indistinguishable wire ids. Now that refs are per-(tabId, mcpUuid)
// scoped and the cross-world bridge looks elements up via the ISOLATED
// registry, two concurrent allocators inside the same scope produce
// monotonically increasing ids and two concurrent allocators across
// scopes produce independent counters. These tests pin both invariants
// so a future regression that re-merges scopes is caught here.
// ─────────────────────────────────────────────────────────────────────────────

describe('refMap concurrent allocation (M-05)', () => {
    afterEach(() => {
        resetRefMapForTesting();
    });

    it('parallel allocate calls within one (tab, mcp) scope produce unique monotonic ids', () => {
        // `RefMapImpl.allocate` is synchronous from the JS engine's POV —
        // there's no Promise involved, so a true OS-level race is
        // impossible. But the contract still needs to be pinned: every
        // call MUST mint a unique id, and the sequence MUST be strictly
        // increasing. Pre-cluster-1 a single counter shared across MCPs
        // would have made this contract awkward to express; post-Phase-1
        // it's straightforward.
        const ids = new Set<string>();
        for(let i = 0; i < 100; i++) {
            const entry = refMap.allocate(1, MCP_A, `inj_${i.toString()}`);
            ids.add(entry.refId);
        }
        expect(ids.size).toBe(100);
        // First and last id are deterministic given the empty-scope start.
        expect(refMap.allocate(1, MCP_A, 'inj_last').refId).toBe('ref_101');
    });

    it('parallel allocations across two MCP scopes on the same tab produce independent counters', () => {
        // Pre-Phase-1 the counter was global per-tab; MCP A and MCP B
        // saw an interleaved sequence and couldn't safely coexist.
        // Post-Phase-1 the counter is per-(tab, mcp), so the two scopes
        // independently start at `ref_1`. This is the foundational
        // invariant the cross-world bridge relies on — without scope
        // isolation, MCP A's `ref_5` could resolve to MCP B's element
        // and trigger a security-relevant action.
        const aEntries: string[] = [];
        const bEntries: string[] = [];
        for(let i = 0; i < 10; i++) {
            aEntries.push(refMap.allocate(1, MCP_A, `inj_a_${i.toString()}`).refId);
            bEntries.push(refMap.allocate(1, MCP_B, `inj_b_${i.toString()}`).refId);
        }
        // Both scopes started fresh at ref_1 and counted up independently.
        expect(aEntries).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4', 'ref_5', 'ref_6', 'ref_7', 'ref_8', 'ref_9', 'ref_10']);
        expect(bEntries).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4', 'ref_5', 'ref_6', 'ref_7', 'ref_8', 'ref_9', 'ref_10']);
        // The crucial isolation invariant: even though both scopes
        // happen to share id strings (both started at `ref_1`), each
        // scope resolves only to its own selector. A's `ref_1` →
        // `inj_a_0`; B's `ref_1` → `inj_b_0`. The id is scoped, not
        // global.
        expect(refMap.resolve(1, MCP_A, 'ref_1')?.selector).toBe('inj_a_0');
        expect(refMap.resolve(1, MCP_B, 'ref_1')?.selector).toBe('inj_b_0');
        // Cross-scope leak guard: looking up an id in a scope where it
        // was NEVER allocated (e.g. `ref_999` which neither MCP minted)
        // must return undefined — the cross-world bridge will map that
        // to `RefUnknownError`.
        expect(refMap.resolve(1, MCP_A, 'ref_999')).toBeUndefined();
        expect(refMap.resolve(1, MCP_B, 'ref_999')).toBeUndefined();
    });

    it('allocateBatch and allocate produce non-overlapping ids in the same scope', () => {
        // `find` uses allocateBatch (one onMutate fire per call);
        // `read_page` uses allocate. A scope hit by both must never see
        // a duplicate id — the counter is single-threaded JS, but the
        // contract is the part that matters under E2E pressure.
        const batch = refMap.allocateBatch(1, MCP_A, ['inj_b1', 'inj_b2', 'inj_b3']);
        const single = refMap.allocate(1, MCP_A, 'inj_s');
        const all = [...batch.map(e => e.refId), single.refId];
        expect(new Set(all).size).toBe(all.length);
        // Ordering: batch first, then single → ref_1..3, then ref_4.
        expect(all).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4']);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// N-05 / H-BC: background-side generation mirror
//
// Option (b) from the plan: the background RefMap maintains its own per-scope
// generation counter, bumped once per `read_page` / `find` walker pass by the
// handler. Every ref allocated after the bump captures the new generation.
// This keeps `RefEntry.generation` populated so the snapshot/hydration path
// round-trips it and a future server-side staleness check has the data it
// needs. The authoritative staleness rejection still happens in the ISOLATED
// world (`probeRefInjected` etc.), which has its own independent counter.
// ─────────────────────────────────────────────────────────────────────────────
describe('refMap.bumpGeneration (N-05 / H-BC)', () => {
    afterEach(() => {
        resetRefMapForTesting();
    });

    it('starts a fresh scope at generation 0 and bumps to 1 on first call', () => {
        // A scope created by bumpGeneration starts at 0; the bump returns 1.
        expect(refMap.bumpGeneration(1, MCP_A)).toBe(1);
    });

    it('refs allocated before any bump capture generation 0', () => {
        const entry = refMap.allocate(1, MCP_A, 'inj_0');
        expect(entry.generation).toBe(0);
    });

    it('refs allocated after a bump capture the bumped generation', () => {
        refMap.bumpGeneration(1, MCP_A);
        const a = refMap.allocate(1, MCP_A, 'inj_0');
        expect(a.generation).toBe(1);
        refMap.bumpGeneration(1, MCP_A);
        const b = refMap.allocate(1, MCP_A, 'inj_1');
        expect(b.generation).toBe(2);
    });

    it('two consecutive read_page passes allocate refs with different generations', () => {
        // Simulates the handler flow: bump → allocate (pass 1), bump →
        // allocate (pass 2). The two passes' refs carry distinct generations
        // — which is exactly what lets a downstream resolver tell them apart.
        refMap.bumpGeneration(1, MCP_A);
        const pass1 = refMap.allocate(1, MCP_A, 'inj_p1');
        refMap.bumpGeneration(1, MCP_A);
        const pass2 = refMap.allocate(1, MCP_A, 'inj_p2');
        expect(pass1.generation).toBe(1);
        expect(pass2.generation).toBe(2);
        expect(pass2.generation).toBeGreaterThan(pass1.generation);
    });

    it('allocateBatch stamps every entry with the current scope generation', () => {
        refMap.bumpGeneration(1, MCP_A);
        refMap.bumpGeneration(1, MCP_A); // generation now 2
        const batch = refMap.allocateBatch(1, MCP_A, ['inj_a', 'inj_b', 'inj_c']);
        expect(batch.map(e => e.generation)).toEqual([2, 2, 2]);
    });

    it('generation counters are independent per (tab, mcp) scope', () => {
        refMap.bumpGeneration(1, MCP_A);
        refMap.bumpGeneration(1, MCP_A); // tab1/A → 2
        refMap.bumpGeneration(1, MCP_B); // tab1/B → 1
        expect(refMap.allocate(1, MCP_A, 'inj_a').generation).toBe(2);
        expect(refMap.allocate(1, MCP_B, 'inj_b').generation).toBe(1);
    });

    it('snapshot round-trips both per-entry and per-scope generation', () => {
        refMap.bumpGeneration(1, MCP_A); // generation 1
        const entry = refMap.allocate(1, MCP_A, 'inj_0');
        expect(entry.generation).toBe(1);
        const snap = refMap.snapshot();
        const tab1 = snap.byTab.find(([id]) => id === 1)?.[1][MCP_A];
        expect(tab1?.generation).toBe(1);
        expect(tab1?.entries[0]?.[1].generation).toBe(1);
    });
});
