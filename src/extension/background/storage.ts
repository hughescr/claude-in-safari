/**
 * Typed storage adapter and debounced flusher for background-page persistence.
 *
 * The background page is non-persistent — Safari may unload it during idle
 * periods and reload it on the next event. This module provides:
 *
 *   - {@link BackgroundStorage} — a thin, error-swallowing wrapper over
 *     `browser.storage.local` so that startup can proceed even if the
 *     underlying store throws (corrupted data, permission changes).
 *
 *   - {@link DebouncedFlusher} — serializes writes behind a debounce window.
 *     Mutations are cheap (synchronous callback, no I/O); writes are batched and
 *     coalesced. Back-to-back `schedule()` calls within the window produce a
 *     single write; a `schedule()` that arrives while a write is in flight
 *     queues exactly one trailing write (burst protection).
 *
 *   - {@link prune} — drops oldest entries when a write would exceed the
 *     storage quota. Used by `BackgroundStorage.set`'s remove-then-retry-once
 *     path.
 *
 * ## Storage key naming convention
 *
 * All keys use the `csc:<topic>:v<N>` scheme. Incrementing `N` is the schema
 * migration path — the old key is left in place (Safari cleans up stale
 * extension data at uninstall time) and the new key starts fresh.
 */

/** Storage key for the ref-map snapshot. v2: hierarchical (tab → mcp → entries), field allocatedAt. */
export const STORAGE_KEY_REFMAP = 'csc:refmap:v2';
/**
 * Legacy ref-map storage key (v1: flat per-tab Map, field `t`).
 * Removed in the v2 schema bump. Cleaned up at hydration time so stale
 * storage quota is reclaimed on the first bg-page load after an upgrade.
 */
export const STORAGE_KEY_REFMAP_V1 = 'csc:refmap:v1';
/** Storage key for the capture-buffer snapshot. */
export const STORAGE_KEY_BUFFERS = 'csc:buffers:v1';

// ─────────────────────────── BackgroundStorage ────────────────────────────────

/**
 * Minimal slice of `browser.storage.local` / `chrome.storage.local` that
 * {@link BackgroundStorage} delegates to.
 */
export interface StorageLocalLike {
    get(keys: string | string[]): Promise<Record<string, unknown>>
    set(items: Record<string, unknown>): Promise<void>
    remove(keys: string | string[]): Promise<void>
}

/**
 * True when `err` is a `storage.local.set` quota rejection. The wording is
 * engine-specific, so match case-insensitively on "quota":
 *   - Chrome: `QUOTA_BYTES quota exceeded` / `QuotaExceededError`.
 *   - Safari: `Invalid call to browser.storage.local.set(). Exceeded storage quota.`
 * Safari may reject with a plain object carrying `message` rather than an
 * `Error` instance, so read `name` / `message` structurally.
 */
function isQuotaExceeded(err: unknown): boolean {
    if(typeof err !== 'object' || err === null) {
        return false;
    }
    const { name, message } = err as { name?: unknown, message?: unknown };
    const text = `${typeof name === 'string' ? name : ''} ${typeof message === 'string' ? message : ''}`;
    return /quota/i.test(text);
}

/**
 * Typed, error-swallowing wrapper over `browser.storage.local`.
 *
 * All methods catch errors internally and return `undefined` / no-op so callers
 * don't need try/catch on every storage access. A failed read on startup just
 * starts with empty state; a failed write is logged and the mutation is lost
 * (best-effort persistence, not transactional).
 */
export interface BackgroundStorage {
    /**
     * Read the value at `key` and pass it through `schema`.
     * Returns `undefined` on error or if `schema` returns `undefined`.
     */
    get<T>(key: string, schema: (raw: unknown) => T | undefined): Promise<T | undefined>

    /**
     * Write `value` to `key`. On a quota-exceeded rejection (Chrome or Safari
     * wording), prunes the value, removes the existing value at `key` (Safari
     * does not credit a replaced value against the quota, so a key sitting
     * near the quota could otherwise never be rewritten) and retries the write
     * once. If the retry also fails the key stays removed: stale oversized
     * data is worse than none. The remove happens only after a quota
     * rejection, never before an ordinary write, so a bg-page unload cannot
     * lose a snapshot that would have fit. Further errors are swallowed.
     */
    set(key: string, value: unknown): Promise<void>

    /** Remove `key`. Errors are swallowed. */
    remove(key: string): Promise<void>
}

/**
 * Maximum bytes target used by the default prune pass: 4 MB of Safari's 10 MB
 * `storage.local` quota (and within a legacy 5 MB quota), leaving headroom for
 * the other keys that share the quota. The buffers snapshot is built under this
 * budget (see `persistableBuffers`) so the first write normally fits.
 */
export const DEFAULT_MAX_BYTES = 4_000_000;

const utf8Encoder = new TextEncoder();

/** UTF-8 byte length of the JSON serialization of `value`. */
function jsonBytes(value: unknown): number {
    return utf8Encoder.encode(JSON.stringify(value)).byteLength;
}

export function makeBackgroundStorage(local: StorageLocalLike): BackgroundStorage {
    return {
        async get<T>(key: string, schema: (raw: unknown) => T | undefined): Promise<T | undefined> {
            try {
                const result = await local.get(key);
                return schema(result[key]);
            } catch{
                return undefined;
            }
        },

        async set(key: string, value: unknown): Promise<void> {
            try {
                await local.set({ [key]: value });
            } catch (err) {
                if(!isQuotaExceeded(err)) {
                    return;
                }
                // Prune, free the old value, and retry once. The retry budget
                // is half the size of the value that was just rejected (capped
                // at the default budget), so the retry always writes strictly
                // less than the write the quota refused, even when that write
                // was already within the default budget (other keys share the
                // quota).
                //
                // The old value must be removed first: Safari checks
                // `existing total + new item size > quota` without crediting
                // the value being replaced, so once a key holds a value near
                // the quota no `set` of that key can ever succeed.
                const rejectedBytes = jsonBytes(value);
                const pruned = prune({ payload: value, maxBytes: Math.min(DEFAULT_MAX_BYTES, Math.floor(rejectedBytes / 2)) });
                try {
                    await local.remove(key);
                    await local.set({ [key]: pruned });
                } catch{
                    // Give up — persistence is best-effort. If the remove
                    // succeeded the key stays absent: stale oversized data
                    // is worse than none.
                }
            }
        },

        async remove(key: string): Promise<void> {
            try {
                await local.remove(key);
            } catch{
                // Swallow.
            }
        },
    };
}

// ─────────────────────────── prune ────────────────────────────────────────────

/**
 * Per-tab entry shape required by `prune` (flat-shape buffers).
 * We only need the `capturedAt` timestamp (or `t` as used by the actual entry
 * shapes) for ordering; the rest is passed through opaquely.
 */
interface PrunableEntry {
    t?:          number
    capturedAt?: number
    [k: string]: unknown
}

/** `tabId → entries (oldest first)`, the per-tab bucket used by every flat shape. */
type EntriesByTab = Record<string, PrunableEntry[]>;

/**
 * Per-tab bucket shape for the nested (refMap v2) serialization format.
 * `byTab` is an **array of [tabId, scopes] pairs** to preserve insertion order
 * through the JSON round-trip. See `RefMapSnapshot.byTab` in ref-map.ts.
 */
interface NestedPrunablePayload {
    byTab:       [string | number, Record<string, { entries: unknown[], nextSeq: number }>][]
    [k: string]: unknown
}

/**
 * Prune oldest entries from a payload until its estimated UTF-8 JSON size is
 * within `maxBytes`.
 *
 * Handles three shapes:
 *   - **Flat** (`byTab`): `byTab → string → PrunableEntry[]`. Evicts the
 *     oldest entry globally (oldest `t` / `capturedAt` timestamp).
 *   - **Buffers** (`console` + `network`): `console|network → tabId → PrunableEntry[]`.
 *     Evicts the oldest entry across every tab and both channels.
 *   - **Nested** (refMap v2): `byTab → string → Record<mcpUuid, { entries, nextSeq }>`.
 *     Evicts entire MCP scopes (the smallest granularity available) from the
 *     tab with the most total entries until the payload fits.
 *
 * The flat and buffers shapes are sized once: each entry is serialized a single
 * time and eviction just subtracts that entry's size (the estimate never
 * undercounts, so the result is always within budget). A payload already within
 * budget is returned as-is.
 *
 * Returns the (potentially modified) payload without mutating the input. If
 * the payload doesn't have a recognizable shape, returns it unchanged.
 */
export function prune(opts: { payload: unknown, maxBytes?: number }): unknown {
    const { payload, maxBytes = DEFAULT_MAX_BYTES } = opts;

    if(typeof payload !== 'object' || payload === null) {
        return payload;
    }

    if(hasEntryGroups(payload, ['byTab'])) {
        return pruneEntryGroups(payload, ['byTab'], maxBytes);
    }

    if(hasEntryGroups(payload, ['console', 'network'])) {
        return pruneEntryGroups(payload, ['console', 'network'], maxBytes);
    }

    if(isNestedPrunablePayload(payload)) {
        return pruneNestedByTab(payload, maxBytes);
    }

    return payload;
}

/**
 * True when every `groupKeys` field of `value` is a plain (non-array) object
 * whose values are all arrays — i.e. an {@link EntriesByTab}.
 */
function hasEntryGroups(value: object, groupKeys: readonly string[]): value is Record<string, EntriesByTab> {
    const obj = value as Record<string, unknown>;
    return groupKeys.every((key) => {
        const group = obj[key];
        return typeof group === 'object'
          && group !== null
          && !Array.isArray(group)
          && Object.values(group).every(v => Array.isArray(v));
    });
}

function isNestedPrunablePayload(value: unknown): value is NestedPrunablePayload {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const obj = value as Record<string, unknown>;
    // Nested shape: byTab is an array of [tabId, scopes] pairs where each
    // second element is a non-null, non-array object (the per-MCP scope map).
    if(!Array.isArray(obj.byTab)) {
        return false;
    }
    return (obj.byTab as unknown[]).every(
        pair =>
            Array.isArray(pair)
            && pair.length >= 2
            && typeof pair[1] === 'object'
            && pair[1] !== null
            && !Array.isArray(pair[1])
    );
}

/**
 * One tab's entries during an eviction pass. `sizes[i]` is the serialized size
 * of `entries[i]`, computed once; `head` indexes the oldest surviving entry, so
 * evicting is an index bump rather than an O(n) `shift()`.
 */
interface EvictionLane {
    group:   string
    tabId:   string
    entries: PrunableEntry[]
    sizes:   number[]
    head:    number
}

function laneHeadTime(lane: EvictionLane): number {
    const entry = lane.entries[lane.head];
    return entry?.t ?? entry?.capturedAt ?? 0;
}

/**
 * The lane whose oldest surviving entry is globally oldest. Ties go to the lane
 * with more surviving entries. `undefined` when every lane is exhausted.
 */
function findOldestLane(lanes: readonly EvictionLane[]): EvictionLane | undefined {
    let oldest: EvictionLane | undefined;
    let oldestTime = Infinity;
    let oldestLeft = 0;
    for(const lane of lanes) {
        const left = lane.entries.length - lane.head;
        if(left === 0) {
            continue;
        }
        const t = laneHeadTime(lane);
        if(t < oldestTime || (t === oldestTime && left > oldestLeft)) {
            oldest = lane;
            oldestTime = t;
            oldestLeft = left;
        }
    }
    return oldest;
}

/**
 * Prune a payload made of one or more `group → tabId → entries[]` records
 * (`byTab`, or `console` + `network`), evicting the globally oldest entries
 * until the estimated size is within `maxBytes`.
 *
 * Size estimate = size of the payload with every entry array emptied, plus
 * `size + 1` (the comma) per entry. Eviction subtracts only the entry's own
 * size, so the estimate is never below the real size of what remains: removed
 * brackets, keys and commas are not credited back.
 */
function pruneEntryGroups(payload: Record<string, EntriesByTab>, groupKeys: readonly string[], maxBytes: number): unknown {
    const lanes: EvictionLane[] = [];
    const skeleton: Record<string, unknown> = { ...payload };
    let total = 0;
    for(const group of groupKeys) {
        const emptied: Record<string, never[]> = {};
        for(const [tabId, entries] of Object.entries(payload[group] ?? {})) {
            const sizes = entries.map(entry => jsonBytes(entry));
            total += sizes.reduce((sum, size) => sum + size + 1, 0);
            lanes.push({ group, tabId, entries, sizes, head: 0 });
            emptied[tabId] = [];
        }
        skeleton[group] = emptied;
    }
    total += jsonBytes(skeleton);

    let evicted = false;
    while(total > maxBytes) {
        const lane = findOldestLane(lanes);
        if(lane === undefined) {
            break;
        }
        total -= lane.sizes[lane.head] ?? 0;
        lane.head += 1;
        evicted = true;
    }
    if(!evicted) {
        return payload;
    }

    const result: Record<string, unknown> = { ...payload };
    for(const group of groupKeys) {
        result[group] = {};
    }
    for(const lane of lanes) {
        if(lane.head < lane.entries.length) {
            (result[lane.group] as EntriesByTab)[lane.tabId] = lane.entries.slice(lane.head);
        }
    }
    return result;
}

function pruneNestedByTab(payload: NestedPrunablePayload, maxBytes: number): unknown {
    // Deep-copy the nested structure so we don't mutate the original.
    // `byTab` is an array of [tabId, scopes] pairs — array order is the
    // canonical FIFO insertion order, preserved exactly through JSON
    // round-trips (unlike plain-object keys with integer-like names, which
    // JS enumerates in ascending numeric order per spec).
    const byTab: NestedPrunablePayload['byTab'] = payload.byTab.map(
        ([tabId, byMcp]) => [tabId, { ...byMcp }]
    );
    const copy: NestedPrunablePayload = { ...payload, byTab };

    while(JSON.stringify(copy).length > maxBytes) {
        // Evict by array iteration order — the first element is the
        // insertion-order-oldest tab. Within that tab, take the first MCP
        // scope key (per-MCP inner keys are Crockford base32, not integer-like,
        // so Object.keys preserves insertion order there).
        //
        // Deliberately NOT using allocatedAt timestamps: hydrated entries
        // can have skewed timestamps (e.g. an old persisted entry reloaded
        // after a bg-page restart appears old by clock but is the most-recently
        // inserted). Insertion order is a stable, timestamp-independent FIFO.
        const firstPair = byTab[0];
        if(firstPair === undefined) {
            break;
        }
        const evictScopes = firstPair[1];
        const evictMcpId = Object.keys(evictScopes)[0];
        if(evictMcpId === undefined) {
            break;
        }
        delete evictScopes[evictMcpId];
        if(Object.keys(evictScopes).length === 0) {
            byTab.shift();
        }
    }

    return copy;
}

// ─────────────────────────── DebouncedFlusher ─────────────────────────────────

const DEFAULT_DEBOUNCE_MS = 1500;

interface DebouncedFlusherOptions {
    /** Debounce window in milliseconds. Default: 1500. */
    debounceMs?: number
    /** Storage backend. If absent the flusher is a no-op (test environments). */
    storage?:    BackgroundStorage
}

/**
 * Coalesces write requests into batched `storage.set` calls with a debounce
 * window.
 *
 * ## Write lifecycle
 *
 * ```
 * schedule() → [debounce timer] → _flush() → storage.set
 *                                             ↑
 * schedule() while in-flight ──────────────── pending flag set → one more flush after
 * ```
 *
 * Writes are serialized via an internal promise chain so submission order is
 * preserved even if the underlying `storage.set` is async.
 */
export class DebouncedFlusher {
    private readonly key: string;

    private readonly getValue: () => unknown;

    private readonly debounceMs: number;

    private readonly storage: BackgroundStorage | undefined;

    /** Pending debounce timer id (from `setTimeout`). */
    private timerId: ReturnType<typeof setTimeout> | undefined;

    /** Chain of in-flight writes. New writes are appended as `.then()` callbacks. */
    private writeChain: Promise<void> = Promise.resolve();

    /** Set to true when a `schedule()` arrives while a write is in-flight. */
    private pendingWrite = false;

    /** True when a write is currently executing. */
    private writing = false;

    public constructor(
        key: string,
        getValue: () => unknown,
        opts: DebouncedFlusherOptions = {}
    ) {
        this.key = key;
        this.getValue = getValue;
        this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
        this.storage = opts.storage;
    }

    /**
     * Request a flush. Resets the debounce timer. If a write is already
     * in-flight, marks a trailing write (burst protection).
     */
    public schedule(): void {
        if(this.storage === undefined) {
            return;
        }
        if(this.writing) {
            // A write is running — queue exactly one trailing write.
            this.pendingWrite = true;
            return;
        }
        this.armTimer();
    }

    /**
     * Bypass the debounce window and write immediately. Awaits any in-flight
     * write before starting so submission order is preserved.
     */
    public commitNow(): Promise<void> {
        if(this.storage === undefined) {
            return Promise.resolve();
        }
        this.cancelTimer();
        this.pendingWrite = false;
        this.writeChain = this.writeChain.then(() => this.doWrite());
        return this.writeChain;
    }

    // ──────────────────────── private helpers ─────────────────────────────────

    private armTimer(): void {
        this.cancelTimer();
        this.timerId = setTimeout(() => {
            this.timerId = undefined;
            this.writeChain = this.writeChain.then(() => this.doWrite());
        }, this.debounceMs);
    }

    private cancelTimer(): void {
        if(this.timerId !== undefined) {
            clearTimeout(this.timerId);
            this.timerId = undefined;
        }
    }

    private async doWrite(): Promise<void> {
        if(this.storage === undefined) {
            return;
        }
        this.writing = true;
        const snapshot = this.getValue();
        try {
            await this.storage.set(this.key, snapshot);
        } finally {
            this.writing = false;
            if(this.pendingWrite) {
                this.pendingWrite = false;
                // Schedule a trailing write via the chain, not directly — keeps
                // the chain intact.
                this.writeChain = this.writeChain.then(() => this.doWrite());
            }
        }
    }
}
