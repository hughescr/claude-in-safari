/**
 * Startup hydration: restores refMap and BufferStore from `chrome.storage.local`
 * after a background-page reload.
 *
 * Safari may unload the nonpersistent background page during idle periods and
 * reload it on the next incoming event. Without hydration, every reload would
 * start with empty state: `ref_id`s allocated in a prior session become stale
 * immediately, and console/network captures collected before the unload are
 * lost.
 *
 * `hydrateBackgroundState` reads the persisted snapshots from storage and
 * calls the hydration APIs on the live singletons:
 *   - `refMap.allocateAt` for each restored ref entry (reseeds `nextSeq`
 *     without triggering onMutate)
 *   - `buffers.restoreSnapshot` for the captured console and network buffers
 *     (direct bulk insert, no cap enforcement, no onMutate)
 *
 * Both paths intentionally bypass `onMutate` so the debounced flusher is not
 * immediately scheduled after reading data we just loaded from storage.
 *
 * ## Schema version
 *
 * The ref-map snapshot was bumped from v1 to v2 (`csc:refmap:v2`). The v2
 * format is hierarchical: `byTab → Record<mcpUuid, { entries, nextSeq }>`.
 * The entry timestamp field was renamed from `t` to `allocatedAt`.
 *
 * If v1 data is ever present at the v2 key (impossible by design since the key
 * itself changed), the parser will reject it as malformed and start fresh —
 * refs are ephemeral so no migration is needed.
 *
 * ## Startup cleanup
 *
 * After hydrating, the function optionally:
 *   1. Calls `refMap.sweepClosedTabs(liveIds)` to drop scopes for tabs
 *      that no longer exist (Safari may have restarted between bg-page loads).
 *   2. Calls `refMap.sweepExpired(Date.now())` to evict TTL-expired entries.
 *   3. Schedules a flusher write if either sweep mutated state.
 *   4. Removes the legacy `csc:refmap:v1` storage key (one-shot, best-effort).
 */

import type { RefEntry } from '../../shared';
import type { ExtendedRefMap } from '../dom';
import type { CapturedConsoleMessage, CapturedNetworkRequest } from '../shims';
import type { BufferStore } from './buffers';
import type { NavTombstone } from './lifecycle';
import { STORAGE_KEY_BUFFERS, STORAGE_KEY_REFMAP, STORAGE_KEY_REFMAP_V1, type BackgroundStorage } from './storage';

// ─────────────────────────── refMap schema (v2) ──────────────────────────────

/**
 * Validate and narrow a raw `RefEntry` deserialized from storage (v2 shape).
 * The field is `allocatedAt` (renamed from `t` in v1).
 * Returns `undefined` for any entry that doesn't match the expected shape.
 *
 * `generation` (N-05) is optional in storage for forward/backward compat:
 *   - Pre-N-05 snapshots have no field → restored as 0; the first `bumpGeneration`
 *     post-restore bumps to 1, which makes pre-N-05 ref ids correctly stale.
 *   - Post-N-05 snapshots carry the per-entry generation captured at allocation.
 */
function parseRefEntry(raw: unknown): RefEntry | undefined {
    if(typeof raw !== 'object' || raw === null) {
        return undefined;
    }
    const e = raw as Partial<RefEntry>;
    if(
        typeof e.refId !== 'string'
        || typeof e.selector !== 'string'
        || typeof e.allocatedAt !== 'number'
    ) {
        return undefined;
    }
    const generation = typeof e.generation === 'number' ? e.generation : 0;
    return { refId: e.refId, selector: e.selector, allocatedAt: e.allocatedAt, generation };
}

/** Parsed shape for a single MCP scope's ref entries within a snapshot. */
interface ParsedScopeState {
    entries:    [string, RefEntry][]
    nextSeq:    number
    /**
     * Per-scope generation counter (N-05). Optional in storage for forward
     * compat: pre-N-05 snapshots default to 0. The hydrator reseeds the
     * scope's counter to this value so post-restore `bumpGeneration` continues
     * monotonically.
     */
    generation: number
}

/**
 * Attempt to parse one scope-state entry from a raw per-MCP record.
 * Returns `undefined` if the shape is invalid.
 */
function parseScopeState(rawState: unknown): ParsedScopeState | undefined {
    if(typeof rawState !== 'object' || rawState === null) {
        return undefined;
    }
    const state = rawState as Record<string, unknown>;
    const nextSeq = typeof state.nextSeq === 'number' ? state.nextSeq : 1;
    const generation = typeof state.generation === 'number' ? state.generation : 0;
    if(!Array.isArray(state.entries)) {
        return undefined;
    }
    const entries: [string, RefEntry][] = [];
    for(const pair of state.entries as unknown[]) {
        if(!Array.isArray(pair) || pair.length < 2) {
            continue;
        }
        const refId = pair[0] as unknown;
        if(typeof refId !== 'string') {
            continue;
        }
        const entry = parseRefEntry(pair[1] as unknown);
        if(entry === undefined) {
            continue;
        }
        entries.push([refId, entry]);
    }
    return { entries, nextSeq, generation };
}

/** Parsed shape returned by `parseRefMapSnapshot`. */
interface ParsedRefMapSnapshot {
    /** Ordered array of [tabId, scopeMap] pairs — preserves insertion order. */
    byTab: [number, Record<string /* mcpUuid */, ParsedScopeState>][]
}

/** Parse the per-MCP record for one tab. Skips unknown mcpUuid keys. */
function parseMcpByTab(rawByMcp: Record<string, unknown>): Record<string, ParsedScopeState> {
    const byMcp: Record<string, ParsedScopeState> = {};
    for(const [mcpUuid, rawScope] of Object.entries(rawByMcp)) {
        if(mcpUuid === '') {
            continue;
        }
        const scopeState = parseScopeState(rawScope);
        if(scopeState !== undefined) {
            byMcp[mcpUuid] = scopeState;
        }
    }
    return byMcp;
}

/**
 * Validate and narrow a raw refMap v2 snapshot from storage.
 * Returns `undefined` for any top-level shape mismatch; inner per-tab / per-MCP
 * entries that fail validation are silently skipped (partial-restore tolerance).
 *
 * `byTab` must be an **array of [tabId, scopes] pairs** (the v2 format bump
 * in Phase 3 changed from a plain object to an array to preserve insertion
 * order through JSON round-trips — plain objects with integer-like keys are
 * iterated in numeric order by the JS spec, breaking FIFO pruning).
 */
function parseRefMapSnapshot(raw: unknown): ParsedRefMapSnapshot | undefined {
    if(typeof raw !== 'object' || raw === null) {
        return undefined;
    }
    const snap = raw as Record<string, unknown>;
    if(!Array.isArray(snap.byTab)) {
        return undefined;
    }
    const byTab: [number, Record<string, ParsedScopeState>][] = [];
    for(const pair of snap.byTab as unknown[]) {
        if(!Array.isArray(pair) || pair.length < 2) {
            continue;
        }
        const typedPair = pair as [unknown, unknown];
        if(typeof typedPair[0] !== 'number') {
            continue;
        }
        const tabId = typedPair[0];
        if(!Number.isInteger(tabId) || tabId < 0) {
            continue;
        }
        const rawByMcp: unknown = typedPair[1];
        if(typeof rawByMcp !== 'object' || rawByMcp === null || Array.isArray(rawByMcp)) {
            continue;
        }
        const byMcp = parseMcpByTab(rawByMcp as Record<string, unknown>);
        if(Object.keys(byMcp).length > 0) {
            byTab.push([tabId, byMcp]);
        }
    }
    return { byTab };
}

// ─────────────────────────── buffer snapshot schema ──────────────────────────

function isConsoleMessage(raw: unknown): raw is CapturedConsoleMessage {
    if(typeof raw !== 'object' || raw === null) {
        return false;
    }
    const e = raw as Partial<CapturedConsoleMessage>;
    return typeof e.t === 'number' && typeof e.level === 'string' && Array.isArray(e.args);
}

function isNetworkRequest(raw: unknown): raw is CapturedNetworkRequest {
    if(typeof raw !== 'object' || raw === null) {
        return false;
    }
    const e = raw as Partial<CapturedNetworkRequest>;
    return typeof e.t === 'number' && typeof e.method === 'string' && typeof e.url === 'string';
}

/** Parsed buffer snapshot shape returned by `parseBufferSnapshot`. */
interface ParsedBufferSnapshot {
    console: Record<number, CapturedConsoleMessage[]>
    network: Record<number, CapturedNetworkRequest[]>
}

/**
 * Parse a raw console buffer record from storage.
 * Invalid tab IDs and malformed entries are silently skipped.
 */
function parseConsoleByTab(raw: Record<string, unknown>): Record<number, CapturedConsoleMessage[]> {
    const result: Record<number, CapturedConsoleMessage[]> = {};
    for(const [rawTabId, rawEntries] of Object.entries(raw)) {
        const tabId = Number(rawTabId);
        if(!Number.isInteger(tabId) || tabId < 0 || !Array.isArray(rawEntries)) {
            continue;
        }
        result[tabId] = (rawEntries as unknown[]).filter(isConsoleMessage);
    }
    return result;
}

/**
 * Parse a raw network buffer record from storage.
 * Invalid tab IDs and malformed entries are silently skipped.
 */
function parseNetworkByTab(raw: Record<string, unknown>): Record<number, CapturedNetworkRequest[]> {
    const result: Record<number, CapturedNetworkRequest[]> = {};
    for(const [rawTabId, rawEntries] of Object.entries(raw)) {
        const tabId = Number(rawTabId);
        if(!Number.isInteger(tabId) || tabId < 0 || !Array.isArray(rawEntries)) {
            continue;
        }
        result[tabId] = (rawEntries as unknown[]).filter(isNetworkRequest);
    }
    return result;
}

/**
 * Validate and narrow a raw buffer snapshot from storage.
 * Returns `undefined` for any top-level shape mismatch.
 */
function parseBufferSnapshot(raw: unknown): ParsedBufferSnapshot | undefined {
    if(typeof raw !== 'object' || raw === null) {
        return undefined;
    }
    const snap = raw as Record<string, unknown>;
    if(typeof snap.console !== 'object' || snap.console === null || Array.isArray(snap.console)) {
        return undefined;
    }
    if(typeof snap.network !== 'object' || snap.network === null || Array.isArray(snap.network)) {
        return undefined;
    }
    return {
        console: parseConsoleByTab(snap.console as Record<string, unknown>),
        network: parseNetworkByTab(snap.network as Record<string, unknown>),
    };
}

// ─────────────────────────── host type for tabs.query ────────────────────────

/**
 * Minimal slice of the tabs.query API used for startup sweepClosedTabs.
 * Injected via the `host` parameter so callers (tests) can stub it.
 */
interface TabsQueryLike {
    query(queryInfo: Record<string, unknown>): Promise<{ id?: number }[]>
}

// ─────────────────────────── public hydration entry point ────────────────────

/**
 * Hydrate `refMap` and `buffers` from persisted storage snapshots.
 *
 * Must be called once at background-page startup, before any tool requests are
 * dispatched. It is safe to call this even when storage is unavailable — the
 * function no-ops and returns immediately.
 *
 * Hydration does NOT trigger `onMutate` on either store so the debounced
 * flushers are not immediately scheduled after loading data from storage.
 *
 * After hydration the function optionally sweeps closed tabs (if `host.tabs`
 * is provided) and expired TTL entries. If either sweep produces mutations, the
 * `refMapFlusher?.schedule()` call ensures the cleaned state is persisted.
 */
/** Restore one tab's scoped refs from the parsed snapshot. */
function hydrateTabScopes(
    refMap: ExtendedRefMap,
    tabId: number,
    byMcp: Record<string, ParsedScopeState>
): void {
    for(const [mcpUuid, scopeState] of Object.entries(byMcp)) {
        for(const [refId, entry] of scopeState.entries) {
            refMap.allocateAt(tabId, mcpUuid, refId, entry.selector, entry.allocatedAt, entry.generation);
        }
        // Reseed the per-scope generation. allocateAt advances it up to the
        // max per-entry generation, but the scope may have bumped past all
        // remaining entries' generations after eviction — restore that too.
        refMap.seedGeneration(tabId, mcpUuid, scopeState.generation);
    }
}

/**
 * Maximum ms to wait for `tabs.query({})` before skipping the sweep.
 * Safari 26 may implement `chrome.tabs.query` as a Promise-returning API
 * whose callback is never invoked when called through the
 * webextension-polyfill. A bounded wait prevents this from stalling
 * `hydrateBackgroundState` (and therefore `hydrateReady`).
 */
const TABS_QUERY_TIMEOUT_MS = 3000;

/** Sweep closed tabs using the live tabs.query result. */
async function sweepClosedTabsIfPossible(
    refMap: ExtendedRefMap,
    tabs: TabsQueryLike
): Promise<void> {
    try {
        // Race the query against a timeout so a hung tabs.query doesn't
        // stall hydrateBackgroundState indefinitely. The timeout resolves
        // `undefined` (not `[]`) so a timed-out query is distinguishable
        // from a successful query that returned zero tabs — the latter would
        // cause sweepClosedTabs to delete every restored entry.
        const liveTabs = await Promise.race([
            tabs.query({}),
            new Promise<undefined>((resolve) => {
                setTimeout(() => {
                    resolve(undefined);
                }, TABS_QUERY_TIMEOUT_MS);
            }),
        ]);
        // Skip the sweep entirely when the query did not complete in time.
        // A timed-out query gives us no information about which tabs are
        // actually closed; sweeping with an empty set would silently wipe
        // every restored ref-map scope, contradicting the comment above.
        if(liveTabs === undefined) {
            return;
        }
        const liveIds = new Set(
            liveTabs.map(t => t.id).filter((id): id is number => typeof id === 'number')
        );
        refMap.sweepClosedTabs(liveIds);
    } catch{
        // Best-effort: if tabs.query fails, skip the sweep.
    }
}

export async function hydrateBackgroundState(opts: {
    storage:        BackgroundStorage
    refMap:         ExtendedRefMap
    buffers:        BufferStore
    host?:          { tabs?: TabsQueryLike }
    refMapFlusher?: { schedule(): void }
    /** Override `Date.now()` for test isolation. Default: `Date.now`. */
    now?:           () => number
    /**
     * Optional tombstone populated by the lifecycle listeners
     * (`wireTabLifecycleListeners`). Any tabId recorded here was cleared by a
     * navigation or close event that arrived *between* bg-page startup and the
     * completion of this function. Hydration skips restoring refs for those
     * tabs so the lifecycle clear is not silently reversed.
     *
     * Cleared (tombstone.clear()) when hydration finishes so normal
     * post-hydration lifecycle events proceed unaffected.
     */
    navTombstone?:  NavTombstone
}): Promise<void> {
    const { storage, refMap, buffers, host, refMapFlusher, now = Date.now, navTombstone } = opts;

    // Hydrate refMap (v2 format). byTab is an ordered array of [tabId, scopes]
    // pairs; iterating it directly preserves FIFO insertion order.
    const refMapSnap = await storage.get(STORAGE_KEY_REFMAP, parseRefMapSnapshot);
    if(refMapSnap !== undefined) {
        for(const [tabId, byMcp] of refMapSnap.byTab) {
            // Skip tabs that navigated or closed between bg-page startup and
            // now. The lifecycle listener already ran clearTab against the
            // still-empty map; re-inserting those refs here would resurrect
            // stale `inj_<N>` keys that collide with keys minted by the new
            // page's fresh find/read_page calls. See NavTombstone in lifecycle.ts.
            if(navTombstone?.has(tabId) === true) {
                continue;
            }
            hydrateTabScopes(refMap, tabId, byMcp);
        }
    }

    // Startup cleanup: sweep closed tabs (if tabs API available) and expired entries.
    if(host?.tabs !== undefined) {
        await sweepClosedTabsIfPossible(refMap, host.tabs);
    }
    refMap.sweepExpired(now());

    // Schedule a flush to persist any sweep mutations.
    refMapFlusher?.schedule();

    // Hydrate buffers.
    const bufferSnap = await storage.get(STORAGE_KEY_BUFFERS, parseBufferSnapshot);
    if(bufferSnap !== undefined) {
        buffers.restoreSnapshot(bufferSnap);
    }

    // One-shot legacy cleanup: remove the v1 ref-map key (flat per-tab format,
    // superseded by v2 in the multi-MCP schema bump). Safe to call every time —
    // `storage.remove` is a no-op when the key is absent, and the v1 format
    // is never written by any live code path.
    await storage.remove(STORAGE_KEY_REFMAP_V1);

    // Release the tombstone entries. Hydration is complete; any subsequent
    // lifecycle events (nav, close) should proceed normally and are not in scope
    // for this startup-race guard.
    navTombstone?.clear();
}
