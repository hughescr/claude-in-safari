/**
 * Per-tab ref-map singleton.
 *
 * `read_page` and `find` allocate `ref_id` strings (e.g. `ref_1`, `ref_2`) and
 * pair them with a CSS selector that can re-locate the element on the page's
 * current DOM. Subsequent tools (`form_input`, `computer.scroll_to`, …) take a
 * `ref_id` and resolve it through this store.
 *
 * The store is module-scoped; tests should call {@link resetRefMapForTesting}
 * between cases. In production the background worker may be killed and
 * reloaded by Safari, which naturally clears all refs — that's acceptable
 * because every tool sequence starts with a fresh `read_page` anyway.
 *
 * ## Eviction policy (P6 + Fix-up #12)
 *
 * - **Per-tab cap** (default 4096) with FIFO eviction. The per-tab cap is
 *   generous because a single `read_page` on a complex page can produce ~1k
 *   refs and we want a couple of subsequent re-reads to coexist. When an
 *   allocation pushes over the cap, the oldest ref for that tab is evicted.
 * - **Outer-tab cap** (default 64) with FIFO tab eviction. Without this
 *   bound a model bug looping `tabId++` against synthetic / closed tab IDs
 *   could create unbounded `TabState` entries. 64 is generous: typical
 *   sessions touch a handful of tabs, and Safari recycles tab IDs anyway,
 *   so capping the working set has zero practical downside. When the outer
 *   cap is reached the oldest tab's state (insertion order) is dropped.
 */

import type { RefEntry, RefMap } from '../../shared';

const DEFAULT_MAX_REFS_PER_TAB = 4096;

/**
 * Hard cap on the number of distinct tabs that may have ref-map state
 * resident at once. See module doc-comment for rationale.
 */
export const MAX_REF_MAP_TABS = 64;

interface TabState {
    /** Insertion-ordered ref entries; allows FIFO eviction via Map iteration. */
    entries: Map<string, RefEntry>
    /** Monotonically increasing counter for `ref_N` allocations. */
    nextSeq: number
}

/**
 * Internal extension of {@link RefMap} with a `clear()` reset hook used by the
 * test helper. Kept inside this file so consumers only see the narrow `RefMap`
 * shape from `shared`.
 */
interface ResettableRefMap extends RefMap {
    clearAll(): void
}

class RefMapImpl implements ResettableRefMap {
    private readonly byTab = new Map<number, TabState>();

    private readonly maxPerTab: number;

    private readonly maxTabs: number;

    public constructor(
        maxPerTab: number = DEFAULT_MAX_REFS_PER_TAB,
        maxTabs: number = MAX_REF_MAP_TABS
    ) {
        this.maxPerTab = maxPerTab;
        this.maxTabs = maxTabs;
    }

    public allocate(tabId: number, selector: string): RefEntry {
        let state = this.byTab.get(tabId);
        if(state === undefined) {
            // Outer-tab FIFO eviction: when adding a new tab would exceed
            // the outer cap, drop the oldest tab's state. Map iteration is
            // insertion-ordered, so `keys().next().value` IS the oldest.
            // We don't try to be clever about "active" vs. "idle" tabs —
            // there's no per-tab usage signal in this layer, and the cap
            // is high enough that legitimate workflows won't hit it.
            while(this.byTab.size >= this.maxTabs) {
                const oldest = this.byTab.keys().next().value;
                if(oldest === undefined) {
                    break;
                }
                this.byTab.delete(oldest);
            }
            state = { entries: new Map(), nextSeq: 1 };
            this.byTab.set(tabId, state);
        }
        const refId = `ref_${state.nextSeq.toString()}`;
        state.nextSeq += 1;
        const entry: RefEntry = { refId, selector, t: Date.now() };
        state.entries.set(refId, entry);
        // FIFO eviction.
        while(state.entries.size > this.maxPerTab) {
            const oldestKey = state.entries.keys().next().value;
            if(oldestKey === undefined) {
                break;
            }
            state.entries.delete(oldestKey);
        }
        return entry;
    }

    public resolve(tabId: number, refId: string): RefEntry | undefined {
        return this.byTab.get(tabId)?.entries.get(refId);
    }

    public clearTab(tabId: number): void {
        this.byTab.delete(tabId);
    }

    public size(tabId: number): number {
        return this.byTab.get(tabId)?.entries.size ?? 0;
    }

    public clearAll(): void {
        this.byTab.clear();
    }
}

/** Module-level singleton used by all dom/input handlers. */
const singleton = new RefMapImpl();

/** Public accessor — typed to the narrow shared interface. */
export const refMap: RefMap = singleton;

/**
 * Test helper. Drops every per-tab state so tests can run in isolation.
 */
export function resetRefMapForTesting(): void {
    singleton.clearAll();
}
