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
 * ## Schema validation
 *
 * The snapshot schema is validated leniently — unknown or malformed entries are
 * skipped. A partial restore is always better than no restore.
 */

import type { RefEntry } from '../../shared';
import type { ExtendedRefMap } from '../dom';
import type { CapturedConsoleMessage, CapturedNetworkRequest } from '../shims';
import type { BufferStore } from './buffers';
import { STORAGE_KEY_BUFFERS, STORAGE_KEY_REFMAP, type BackgroundStorage  } from './storage';

// ─────────────────────────── refMap schema ───────────────────────────────────

/**
 * Validate and narrow a raw `RefEntry` deserialized from storage.
 * Returns `undefined` for any entry that doesn't match the expected shape.
 */
function parseRefEntry(raw: unknown): RefEntry | undefined {
    if(typeof raw !== 'object' || raw === null) {
        return undefined;
    }
    const e = raw as Partial<RefEntry>;
    if(
        typeof e.refId !== 'string'
        || typeof e.selector !== 'string'
        || typeof e.t !== 'number'
    ) {
        return undefined;
    }
    return { refId: e.refId, selector: e.selector, t: e.t };
}

/** Parsed shape for a single tab's ref entries within a snapshot. */
interface ParsedTabState {
    entries: [string, RefEntry][]
    nextSeq: number
}

/**
 * Attempt to parse one tab-state entry from the raw `byTab` record.
 * Returns `undefined` if the shape is invalid.
 */
function parseTabState(rawState: unknown): ParsedTabState | undefined {
    if(typeof rawState !== 'object' || rawState === null) {
        return undefined;
    }
    const state = rawState as Record<string, unknown>;
    const nextSeq = typeof state.nextSeq === 'number' ? state.nextSeq : 1;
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
    return { entries, nextSeq };
}

/** Parsed shape returned by `parseRefMapSnapshot`. */
interface ParsedRefMapSnapshot {
    byTab: Record<number, ParsedTabState>
}

/**
 * Validate and narrow a raw refMap snapshot from storage.
 * Returns `undefined` for any top-level shape mismatch; inner per-tab entries
 * that fail validation are silently skipped (partial-restore tolerance).
 */
function parseRefMapSnapshot(raw: unknown): ParsedRefMapSnapshot | undefined {
    if(typeof raw !== 'object' || raw === null) {
        return undefined;
    }
    const snap = raw as Record<string, unknown>;
    if(typeof snap.byTab !== 'object' || snap.byTab === null) {
        return undefined;
    }
    const rawByTab = snap.byTab as Record<string, unknown>;
    const byTab: Record<number, ParsedTabState> = {};
    for(const [rawTabId, rawState] of Object.entries(rawByTab)) {
        const tabId = Number(rawTabId);
        if(!Number.isInteger(tabId) || tabId < 0) {
            continue;
        }
        const tabState = parseTabState(rawState);
        if(tabState === undefined) {
            continue;
        }
        byTab[tabId] = tabState;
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
    if(typeof snap.console !== 'object' || snap.console === null) {
        return undefined;
    }
    if(typeof snap.network !== 'object' || snap.network === null) {
        return undefined;
    }
    return {
        console: parseConsoleByTab(snap.console as Record<string, unknown>),
        network: parseNetworkByTab(snap.network as Record<string, unknown>),
    };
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
 */
export async function hydrateBackgroundState(opts: {
    storage: BackgroundStorage
    refMap:  ExtendedRefMap
    buffers: BufferStore
}): Promise<void> {
    const { storage, refMap, buffers } = opts;

    // Hydrate refMap.
    const refMapSnap = await storage.get(STORAGE_KEY_REFMAP, parseRefMapSnapshot);
    if(refMapSnap !== undefined) {
        for(const [rawTabId, tabState] of Object.entries(refMapSnap.byTab)) {
            const tabId = Number(rawTabId);
            if(!Number.isInteger(tabId) || tabId < 0) {
                continue;
            }
            for(const [refId, entry] of tabState.entries) {
                refMap.allocateAt(tabId, refId, entry.selector, entry.t);
            }
        }
    }

    // Hydrate buffers.
    const bufferSnap = await storage.get(STORAGE_KEY_BUFFERS, parseBufferSnapshot);
    if(bufferSnap !== undefined) {
        buffers.restoreSnapshot(bufferSnap);
    }
}
