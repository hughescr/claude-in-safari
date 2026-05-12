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
 * Serializable per-tab refMap snapshot shape. Used by the storage flusher
 * and the hydrator.
 */
export interface RefMapSnapshot {
    byTab:   Record<number, { entries: [string, RefEntry][], nextSeq: number }>
    savedAt: number
}

/**
 * Extension of {@link RefMap} with:
 *   - `snapshot` for storage serialization
 *   - `allocateAt` for hydration (restore a specific refId + reseed nextSeq)
 *   - `wireOnMutate` to attach the storage-flush callback after construction
 *   - `clearAll` for test isolation
 *
 * The wider interface is kept inside this file; callers that only need the
 * standard narrow {@link RefMap} operations don't see these extras.
 */
export interface ExtendedRefMap extends RefMap {
    /**
     * Serializable snapshot of all tabs' ref entries. Used by the storage
     * flusher's `getValue` getter. Not live — captures the state at call time.
     */
    snapshot(): RefMapSnapshot

    /**
     * Hydration-only entry point. Inserts a pre-existing `refId` / `selector`
     * pair for `tabId` without generating a new sequence number. Reseeds
     * `nextSeq` so future `allocate()` calls produce IDs that don't collide
     * with the restored ones.
     *
     * Callers (the hydrator) must pass the original `t` timestamp preserved
     * in the snapshot so FIFO eviction ordering is consistent with the
     * pre-unload state.
     */
    allocateAt(tabId: number, refId: string, selector: string, t: number): void

    /**
     * Wire (or replace) the `onMutate` callback after construction. Used by
     * `index.ts` to break the circular dependency with the `DebouncedFlusher`.
     * Calling this replaces any callback from the constructor.
     */
    wireOnMutate(cb: () => void): void

    /** Test helper: drops all per-tab state. */
    clearAll(): void
}

class RefMapImpl implements ExtendedRefMap {
    private readonly byTab = new Map<number, TabState>();

    private readonly maxPerTab: number;

    private readonly maxTabs: number;

    private onMutate: (() => void) | undefined;

    public constructor(
        maxPerTab: number = DEFAULT_MAX_REFS_PER_TAB,
        maxTabs: number = MAX_REF_MAP_TABS
    ) {
        this.maxPerTab = maxPerTab;
        this.maxTabs = maxTabs;
    }

    public wireOnMutate(cb: () => void): void {
        this.onMutate = cb;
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
        this.onMutate?.();
        return entry;
    }

    public allocateAt(tabId: number, refId: string, selector: string, t: number): void {
        let state = this.byTab.get(tabId);
        if(state === undefined) {
            state = { entries: new Map(), nextSeq: 1 };
            this.byTab.set(tabId, state);
        }
        const entry: RefEntry = { refId, selector, t };
        state.entries.set(refId, entry);
        // Reseed nextSeq so future allocate() calls don't collide with restored IDs.
        // Extract the numeric suffix from `ref_N` and advance nextSeq past it.
        const match = /^ref_(\d+)$/.exec(refId);
        if(match !== null) {
            const n = Number(match[1]);
            if(n >= state.nextSeq) {
                state.nextSeq = n + 1;
            }
        }
        // Note: allocateAt does NOT call onMutate — hydration is a bulk restore
        // and the flusher's restoreSnapshot path bypasses onMutate to avoid
        // an immediate re-flush of data just read from storage.
    }

    public resolve(tabId: number, refId: string): RefEntry | undefined {
        return this.byTab.get(tabId)?.entries.get(refId);
    }

    public clearTab(tabId: number): void {
        const had = this.byTab.has(tabId);
        this.byTab.delete(tabId);
        if(had) {
            this.onMutate?.();
        }
    }

    public snapshot(): RefMapSnapshot {
        const byTab: RefMapSnapshot['byTab'] = {};
        for(const [tabId, state] of this.byTab) {
            byTab[tabId] = {
                entries: [...state.entries],
                nextSeq: state.nextSeq,
            };
        }
        return { byTab, savedAt: Date.now() };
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

/**
 * Public accessor — typed to {@link ExtendedRefMap} so `index.ts` can call
 * `wireOnMutate` and the hydrator can call `allocateAt`.
 */
export const refMap: ExtendedRefMap = singleton;

/**
 * Test helper. Drops every per-tab state so tests can run in isolation.
 */
export function resetRefMapForTesting(): void {
    singleton.clearAll();
}
