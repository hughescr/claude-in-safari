/**
 * Per-tab, per-MCP-session ref-map singleton.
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
 * ## Multi-MCP scoping (Phase 1)
 *
 * Refs are now keyed by `(tabId, mcpUuid)` to prevent cross-MCP collisions.
 * Each MCP server gets its own independent `McpScopeState` per tab. A
 * `find` call from MCP A does not affect refs visible to MCP B on the same tab.
 *
 * ## Eviction policy
 *
 * - **Per-tab outer cap** (default 64 tabs, `MAX_REF_MAP_TABS`). When a new
 *   tab would exceed the outer cap, the oldest tab's entire state (all MCP
 *   scopes) is FIFO-evicted.
 * - **Per-MCP cap per tab** (default 16 MCP scopes, `MAX_REF_MAP_MCPS_PER_TAB`).
 *   When a new MCP scope would exceed the per-tab MCP cap, the oldest scope
 *   (insertion order) is FIFO-evicted.
 * - **Per-scope ref cap** (default 4096). When an allocation would push a
 *   scope over the per-scope cap, the oldest ref for that scope is evicted.
 * - **TTL eviction** (`sweepExpired`): refs older than `REFMAP_TTL_MS` are
 *   dropped. Intended to be called from an alarm every 10 minutes.
 * - **Startup sweep** (`sweepClosedTabs`): drops scopes for tabs that no
 *   longer exist (Safari may have been restarted between bg-page loads).
 */

import type { RefEntry, RefMap } from '../../shared';

const DEFAULT_MAX_REFS_PER_SCOPE = 4096;

/**
 * Hard cap on the number of distinct tabs that may have ref-map state
 * resident at once. See module doc-comment for rationale.
 */
export const MAX_REF_MAP_TABS = 64;

/**
 * Hard cap on the number of distinct MCP scopes per tab. When this is
 * exceeded the oldest scope (insertion order) is FIFO-evicted.
 */
export const MAX_REF_MAP_MCPS_PER_TAB = 16;

/**
 * TTL for ref entries. Refs older than this (in ms) are swept by
 * `sweepExpired`. Default: 1 hour.
 */
export const REFMAP_TTL_MS = 3_600_000;

/**
 * State for a single (tabId, mcpUuid) scope.
 */
interface McpScopeState {
    /** Insertion-ordered ref entries; allows FIFO eviction via Map iteration. */
    entries: Map<string, RefEntry>
    /** Monotonically increasing counter for `ref_N` allocations within this scope. */
    nextSeq: number
    /**
     * Generation counter (N-05 / H-BC). Bumped by `bumpGeneration` at the
     * start of each fresh `read_page` / `find` walker pass. Every new entry
     * captures the current value at allocation time; resolvers reject refs
     * whose generation is less than the scope's current generation, even if
     * the wire id is still present in the map.
     *
     * Starts at 0; first walker pass bumps to 1.
     */
    generation: number
}

/**
 * Serializable per-scope snapshot shape (used for storage serialization).
 * v2.1 adds the `generation` field (N-05 / H-BC). Snapshots written before
 * the bump (no `generation`) are restored as generation 0; the first
 * `read_page` / `find` after restore bumps to 1, making any pre-restore
 * ref ids correctly stale.
 */
interface ScopedRefEntry {
    refId:       string
    selector:    string
    allocatedAt: number
    generation:  number
}

/**
 * Per-MCP scope snapshot for one tab.
 *
 * `generation` field added in v2.1 (N-05). Older snapshots without the field
 * are restored with `generation: 0` (see `hydrate.ts`).
 */
type SnapshotScopeMap = Record<string /* mcpUuid */, { entries: [string, ScopedRefEntry][], nextSeq: number, generation: number }>;

/**
 * Serializable refMap snapshot shape. Used by the storage flusher and hydrator.
 *
 * Layout: byTab → ordered array of [tabId, byMcp] pairs → entries[]
 *
 * `byTab` is an **array of [tabId, scopes] pairs** (not a plain object) so
 * that JSON serialization preserves insertion order. Safari tab IDs are
 * positive integers; plain-object keys with integer-like names are iterated
 * in ascending numeric order by the JS spec, which would break FIFO pruning.
 * An array has no such reordering — `JSON.stringify` / `JSON.parse` preserve
 * element order exactly.
 */
export interface RefMapSnapshot {
    byTab:   [number, SnapshotScopeMap][]
    savedAt: number
}

/**
 * Extension of {@link RefMap} with:
 *   - `snapshot` for storage serialization
 *   - `allocateAt` for hydration (restore a specific refId + reseed nextSeq)
 *   - `wireOnMutate` to attach the storage-flush callback after construction
 *   - `clearAll` for test isolation
 *   - `clearScope` for (tabId, mcpUuid) scoped invalidation
 *   - `sweepExpired` for TTL-based eviction
 *   - `sweepClosedTabs` for startup cleanup
 *
 * The wider interface is kept inside this file; callers that only need the
 * standard narrow {@link RefMap} operations don't see these extras.
 */
export interface ExtendedRefMap extends RefMap {
    /**
     * Allocate the next `ref_N` id for this (tabId, mcpUuid) scope.
     * Overrides the narrow {@link RefMap#allocate} signature; the extra
     * parameter is required in the multi-MCP world.
     */
    allocate(tabId: number, mcpUuid: string, selector: string): RefEntry

    /**
     * Allocate multiple refs for a (tabId, mcpUuid) scope in one call.
     * Equivalent to calling `allocate` for each selector.
     */
    allocateBatch(tabId: number, mcpUuid: string, selectors: string[]): RefEntry[]

    /**
     * Resolve a ref_id for a specific (tabId, mcpUuid) scope.
     * Overrides the narrow {@link RefMap#resolve} signature.
     */
    resolve(tabId: number, mcpUuid: string, refId: string): RefEntry | undefined

    /**
     * Drop all MCP scopes for a tab (e.g. on navigation, tabs.onRemoved).
     */
    clearTab(tabId: number): void

    /**
     * Drop one MCP's scope for a tab. Called by `find` before a fresh batch
     * allocation so the counter resets to 1 and stale refs are purged.
     */
    clearScope(tabId: number, mcpUuid: string): void

    /**
     * Serializable snapshot of all tabs' ref entries. Used by the storage
     * flusher's `getValue` getter. Not live — captures the state at call time.
     */
    snapshot(): RefMapSnapshot

    /**
     * Hydration-only entry point. Inserts a pre-existing `refId` / `selector`
     * pair for `(tabId, mcpUuid)` without generating a new sequence number.
     * Reseeds `nextSeq` so future `allocate()` calls produce IDs that don't
     * collide with the restored ones.
     *
     * Callers (the hydrator) must pass the original `allocatedAt` timestamp
     * preserved in the snapshot so FIFO eviction ordering is consistent with
     * the pre-unload state. `generation` is the per-entry generation captured
     * at original allocation time; the scope's `currentGeneration` is reseeded
     * upward (max of all restored entries' generations) so post-restore
     * `bumpGeneration` calls produce monotonically increasing values.
     */
    allocateAt(tabId: number, mcpUuid: string, refId: string, selector: string, allocatedAt: number, generation: number): void

    /**
     * Reseed the per-scope generation counter after hydration (N-05).
     * Called by the hydrator with the per-scope generation captured in the
     * snapshot so that post-restore `bumpGeneration` continues from where
     * the pre-unload scope left off. No-op if the value is less than or
     * equal to the current generation.
     */
    seedGeneration(tabId: number, mcpUuid: string, generation: number): void

    /**
     * Wire (or replace) the `onMutate` callback after construction. Used by
     * `index.ts` to break the circular dependency with the `DebouncedFlusher`.
     * Calling this replaces any callback from the constructor.
     */
    wireOnMutate(cb: () => void): void

    /**
     * TTL sweep: removes all ref entries whose `allocatedAt` is older than
     * `now - REFMAP_TTL_MS`. Called by the refmap-alarms module every 10
     * minutes.
     */
    sweepExpired(now: number): void

    /**
     * Startup sweep: removes all tab state for tabs that are no longer live.
     * Called once during `hydrateBackgroundState` after restoring persisted state.
     */
    sweepClosedTabs(liveTabIds: ReadonlySet<number>): void

    /** Test helper: drops all per-tab state. */
    clearAll(): void

    /** Test introspection: number of refs allocated for a (tabId, mcpUuid) scope. */
    size(tabId: number, mcpUuid?: string): number
}

class RefMapImpl implements ExtendedRefMap {
    private readonly byTab = new Map<number, Map<string, McpScopeState>>();

    private readonly maxPerScope: number;

    private readonly maxTabs: number;

    private readonly maxMcpsPerTab: number;

    private onMutate: (() => void) | undefined;

    public constructor(
        maxPerScope: number = DEFAULT_MAX_REFS_PER_SCOPE,
        maxTabs: number = MAX_REF_MAP_TABS,
        maxMcpsPerTab: number = MAX_REF_MAP_MCPS_PER_TAB
    ) {
        this.maxPerScope = maxPerScope;
        this.maxTabs = maxTabs;
        this.maxMcpsPerTab = maxMcpsPerTab;
    }

    public wireOnMutate(cb: () => void): void {
        this.onMutate = cb;
    }

    private getOrCreateScope(tabId: number, mcpUuid: string): McpScopeState {
        let byMcp = this.byTab.get(tabId);
        if(byMcp === undefined) {
            // Outer-tab FIFO eviction: when adding a new tab would exceed
            // the outer cap, drop the oldest tab's state.
            while(this.byTab.size >= this.maxTabs) {
                const oldest = this.byTab.keys().next().value;
                if(oldest === undefined) {
                    break;
                }
                this.byTab.delete(oldest);
            }
            byMcp = new Map();
            this.byTab.set(tabId, byMcp);
        }
        let scope = byMcp.get(mcpUuid);
        if(scope === undefined) {
            // Per-tab MCP FIFO eviction: when adding a new MCP scope would
            // exceed the per-tab cap, drop the oldest scope.
            while(byMcp.size >= this.maxMcpsPerTab) {
                const oldestMcp = byMcp.keys().next().value;
                if(oldestMcp === undefined) {
                    break;
                }
                byMcp.delete(oldestMcp);
            }
            scope = { entries: new Map(), nextSeq: 1, generation: 0 };
            byMcp.set(mcpUuid, scope);
        }
        return scope;
    }

    public bumpGeneration(tabId: number, mcpUuid: string): number {
        // Lazily create the scope so handlers can bump pre-allocation. Created
        // scopes start at generation 0; the bump produces 1 (the first walker
        // pass's generation).
        const scope = this.getOrCreateScope(tabId, mcpUuid);
        scope.generation += 1;
        // Note: bumpGeneration does NOT call onMutate. The persisted snapshot
        // tracks per-entry generation; without entries to persist the counter
        // alone has no effect on hydration. The next allocate()/allocateBatch
        // call will fire onMutate normally.
        return scope.generation;
    }

    public allocate(tabId: number, mcpUuid: string, selector: string): RefEntry {
        const scope = this.getOrCreateScope(tabId, mcpUuid);
        const refId = `ref_${scope.nextSeq.toString()}`;
        scope.nextSeq += 1;
        const entry: RefEntry = { refId, selector, allocatedAt: Date.now(), generation: scope.generation };
        scope.entries.set(refId, entry);
        // FIFO eviction within this scope.
        while(scope.entries.size > this.maxPerScope) {
            const oldestKey = scope.entries.keys().next().value;
            if(oldestKey === undefined) {
                break;
            }
            scope.entries.delete(oldestKey);
        }
        this.onMutate?.();
        return entry;
    }

    public allocateBatch(tabId: number, mcpUuid: string, selectors: string[]): RefEntry[] {
        if(selectors.length === 0) {
            return [];
        }
        // Allocate all entries without triggering onMutate per-element.
        // onMutate is triggered once after all allocations complete.
        const scope = this.getOrCreateScope(tabId, mcpUuid);
        const results: RefEntry[] = [];
        const now = Date.now();
        for(const selector of selectors) {
            const refId = `ref_${scope.nextSeq.toString()}`;
            scope.nextSeq += 1;
            const entry: RefEntry = { refId, selector, allocatedAt: now, generation: scope.generation };
            scope.entries.set(refId, entry);
            // FIFO eviction within this scope.
            while(scope.entries.size > this.maxPerScope) {
                const oldestKey = scope.entries.keys().next().value;
                if(oldestKey === undefined) {
                    break;
                }
                scope.entries.delete(oldestKey);
            }
            results.push(entry);
        }
        // One mutation notification for the entire batch.
        this.onMutate?.();
        return results;
    }

    public allocateAt(tabId: number, mcpUuid: string, refId: string, selector: string, allocatedAt: number, generation: number): void {
        let byMcp = this.byTab.get(tabId);
        if(byMcp === undefined) {
            byMcp = new Map();
            this.byTab.set(tabId, byMcp);
        }
        let scope = byMcp.get(mcpUuid);
        if(scope === undefined) {
            scope = { entries: new Map(), nextSeq: 1, generation: 0 };
            byMcp.set(mcpUuid, scope);
        }
        const entry: RefEntry = { refId, selector, allocatedAt, generation };
        scope.entries.set(refId, entry);
        // Reseed nextSeq so future allocate() calls don't collide with restored IDs.
        const match = /^ref_(\d+)$/.exec(refId);
        if(match !== null) {
            const n = Number(match[1]);
            if(n >= scope.nextSeq) {
                scope.nextSeq = n + 1;
            }
        }
        // Reseed the scope's currentGeneration upward to match the highest
        // restored per-entry generation. Without this, a subsequent
        // bumpGeneration could regress backward, causing already-stale refs
        // from a long-gone walker pass to appear fresh again.
        if(generation > scope.generation) {
            scope.generation = generation;
        }
        // Note: allocateAt does NOT call onMutate — hydration is a bulk restore
        // and the flusher's restoreSnapshot path bypasses onMutate to avoid
        // an immediate re-flush of data just read from storage.
    }

    public seedGeneration(tabId: number, mcpUuid: string, generation: number): void {
        // Used by the hydrator to restore the per-scope current generation
        // (which may exceed the max per-entry generation if a bumpGeneration
        // happened after eviction of the older-gen entries that triggered it).
        let byMcp = this.byTab.get(tabId);
        if(byMcp === undefined) {
            byMcp = new Map();
            this.byTab.set(tabId, byMcp);
        }
        let scope = byMcp.get(mcpUuid);
        if(scope === undefined) {
            scope = { entries: new Map(), nextSeq: 1, generation: 0 };
            byMcp.set(mcpUuid, scope);
        }
        if(generation > scope.generation) {
            scope.generation = generation;
        }
        // No onMutate — same rationale as allocateAt.
    }

    public resolve(tabId: number, mcpUuid: string, refId: string): RefEntry | undefined {
        return this.byTab.get(tabId)?.get(mcpUuid)?.entries.get(refId);
    }

    public clearTab(tabId: number): void {
        const had = this.byTab.has(tabId);
        this.byTab.delete(tabId);
        if(had) {
            this.onMutate?.();
        }
    }

    public clearScope(tabId: number, mcpUuid: string): void {
        const byMcp = this.byTab.get(tabId);
        if(byMcp === undefined) {
            return;
        }
        const had = byMcp.has(mcpUuid);
        byMcp.delete(mcpUuid);
        if(byMcp.size === 0) {
            this.byTab.delete(tabId);
        }
        if(had) {
            this.onMutate?.();
        }
    }

    /** Sweep expired entries from one MCP scope. Returns true if any were removed. */
    private sweepScopeExpired(scope: McpScopeState, cutoff: number): boolean {
        let removed = false;
        for(const [refId, entry] of scope.entries) {
            if(entry.allocatedAt < cutoff) {
                scope.entries.delete(refId);
                removed = true;
            }
        }
        return removed;
    }

    public sweepExpired(now: number): void {
        const cutoff = now - REFMAP_TTL_MS;
        let mutated = false;
        for(const [tabId, byMcp] of this.byTab) {
            for(const [mcpUuid, scope] of byMcp) {
                if(this.sweepScopeExpired(scope, cutoff)) {
                    mutated = true;
                }
                if(scope.entries.size === 0) {
                    byMcp.delete(mcpUuid);
                }
            }
            if(byMcp.size === 0) {
                this.byTab.delete(tabId);
            }
        }
        if(mutated) {
            this.onMutate?.();
        }
    }

    public sweepClosedTabs(liveTabIds: ReadonlySet<number>): void {
        let mutated = false;
        for(const tabId of this.byTab.keys()) {
            if(!liveTabIds.has(tabId)) {
                this.byTab.delete(tabId);
                mutated = true;
            }
        }
        if(mutated) {
            this.onMutate?.();
        }
    }

    public snapshot(): RefMapSnapshot {
        // Produce an array of [tabId, scopes] pairs to preserve insertion order
        // through the JSON round-trip. Plain objects with integer-like string
        // keys are iterated in ascending numeric order by the JS spec, so a
        // Record<number, …> would destroy FIFO insertion order. An array has no
        // such reordering: element order is preserved by JSON.stringify/parse.
        const byTab: RefMapSnapshot['byTab'] = [];
        for(const [tabId, byMcp] of this.byTab) {
            const byMcpSnap: SnapshotScopeMap = {};
            for(const [mcpUuid, scope] of byMcp) {
                byMcpSnap[mcpUuid] = {
                    entries: [...scope.entries].map(([refId, entry]) => [
                        refId,
                        {
                            refId:       entry.refId,
                            selector:    entry.selector,
                            allocatedAt: entry.allocatedAt,
                            generation:  entry.generation,
                        },
                    ]),
                    nextSeq:    scope.nextSeq,
                    generation: scope.generation,
                };
            }
            byTab.push([tabId, byMcpSnap]);
        }
        return { byTab, savedAt: Date.now() };
    }

    public size(tabId: number, mcpUuid?: string): number {
        const byMcp = this.byTab.get(tabId);
        if(byMcp === undefined) {
            return 0;
        }
        if(mcpUuid !== undefined) {
            return byMcp.get(mcpUuid)?.entries.size ?? 0;
        }
        // Sum across all MCP scopes for this tab.
        let total = 0;
        for(const scope of byMcp.values()) {
            total += scope.entries.size;
        }
        return total;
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
