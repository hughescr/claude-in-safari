/**
 * Direct unit tests for the per-tab ref-map outer-map cap (Fix-up #12).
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
