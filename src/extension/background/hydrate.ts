/**
 * Startup hydration: loads the global ref high-water mark and restores the
 * BufferStore from `chrome.storage.local` after a background-page reload.
 *
 * Safari may unload the nonpersistent background page during idle periods and
 * reload it on the next incoming event. Without hydration, every reload would
 * start with empty state: the next `read_page` / `find` would number elements
 * from 1 again (reusing numbers handed out before the reload), and
 * console/network captures collected before the unload would be lost.
 *
 * `hydrateBackgroundState`:
 *   - `refHwm.load()` merges the persisted mark in (max-wins, so a mark that
 *     rose while hydration was in flight is never lowered), raised to the
 *     highest number found in the retired ref-map keys (upgrade seeding);
 *   - `refHwm.flush()` persists the mark when the seed raised it, and only
 *     once storage holds it are the retired ref-map keys removed (a failed
 *     write keeps them, so the next startup seeds again). The one exception
 *     is a write refused for quota: the mark write then removes the retired
 *     keys first and retries (see `makeRefHwmStorage`), since they may be
 *     what fills the quota;
 *   - `buffers.restoreSnapshot` restores the captured console and network
 *     buffers (direct bulk insert, no cap enforcement, no onMutate, so the
 *     debounced flusher is not scheduled for data just read from storage).
 */

import type { RefHwmStore } from '../dom';
import type { CapturedConsoleMessage, CapturedNetworkRequest } from '../shims';
import type { BufferStore } from './buffers';
import { RETIRED_REFMAP_STORAGE_KEYS, STORAGE_KEY_BUFFERS, type BackgroundStorage } from './storage';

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

// ─────────────────────────── public hydration entry point ────────────────────

/**
 * Load the ref high-water mark and hydrate `buffers` from persisted storage
 * snapshots.
 *
 * Must be called once at background-page startup, after
 * `refHwm.attachStorage`, before any tool requests are dispatched. A failed
 * read of the mark leaves the store unloaded: allocating tools then re-read
 * storage themselves, and refuse to number refs if that fails too.
 */
export async function hydrateBackgroundState(opts: {
    storage: BackgroundStorage
    refHwm:  RefHwmStore
    buffers: BufferStore
}): Promise<void> {
    const { storage, refHwm, buffers } = opts;

    // Load the mark (seeded from the retired ref maps), persist it if the
    // seed raised it, and only then reclaim the retired keys' quota.
    // `storage.remove` is a no-op when a key is absent.
    if(await refHwm.load() && await refHwm.flush()) {
        await Promise.all(RETIRED_REFMAP_STORAGE_KEYS.map(key => storage.remove(key)));
    }

    const bufferSnap = await storage.get(STORAGE_KEY_BUFFERS, parseBufferSnapshot);
    if(bufferSnap !== undefined) {
        buffers.restoreSnapshot(bufferSnap);
    }
}
