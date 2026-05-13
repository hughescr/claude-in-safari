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
 *     storage quota. Used by `BackgroundStorage.set`'s retry-once path.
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
 * Error shape emitted by `chrome.storage.local.set` when the write would
 * exceed the per-extension quota.
 */
interface QuotaExceededError extends Error {
    message: string
}

function isQuotaExceeded(err: unknown): err is QuotaExceededError {
    if(!(err instanceof Error)) {
        return false;
    }
    // Chrome / Safari both surface this as a message containing "QUOTA_BYTES"
    // or "QuotaExceeded".
    return err.message.includes('QUOTA_BYTES') || err.message.includes('QuotaExceeded');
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
     * Write `value` to `key`. On `QuotaExceededError`, calls `prune` on the
     * value and retries once. Further errors are swallowed.
     */
    set(key: string, value: unknown): Promise<void>

    /** Remove `key`. Errors are swallowed. */
    remove(key: string): Promise<void>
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
                // Prune and retry once.
                const pruned = prune({ payload: value });
                try {
                    await local.set({ [key]: pruned });
                } catch{
                    // Give up — persistence is best-effort.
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
 * Maximum bytes target used by the default prune pass (4 MB of the 5 MB quota,
 * leaving headroom for concurrent writes from other keys).
 */
export const DEFAULT_MAX_BYTES = 4_000_000;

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

/**
 * Per-tab bucket shape for the flat (buffers) serialization format.
 * The `byTab` values are arrays of entries with timestamp fields.
 */
interface FlatPrunablePayload {
    byTab:       Record<string, PrunableEntry[]>
    [k: string]: unknown
}

/**
 * Per-tab bucket shape for the nested (refMap v2) serialization format.
 * The `byTab` values are `Record<mcpUuid, { entries, nextSeq }>` objects.
 */
interface NestedPrunablePayload {
    byTab:       Record<string, Record<string, { entries: unknown[], nextSeq: number }>>
    [k: string]: unknown
}

/**
 * Prune oldest entries from a `byTab`-shaped payload until it fits within
 * `maxBytes` (JSON-encoded size).
 *
 * Handles two shapes:
 *   - **Flat** (buffers): `byTab → string → PrunableEntry[]`. Evicts the
 *     oldest entry globally (oldest `t` / `capturedAt` timestamp).
 *   - **Nested** (refMap v2): `byTab → string → Record<mcpUuid, { entries, nextSeq }>`.
 *     Evicts entire MCP scopes (the smallest granularity available) from the
 *     tab with the most total entries until the payload fits.
 *
 * Returns the (potentially modified) payload. If the payload doesn't have
 * a recognizable `byTab` shape, returns it unchanged.
 */
export function prune(opts: { payload: unknown, maxBytes?: number }): unknown {
    const { payload, maxBytes = DEFAULT_MAX_BYTES } = opts;

    if(!hasByTab(payload)) {
        return payload;
    }

    if(isFlatPrunablePayload(payload)) {
        return pruneFlatByTab(payload, maxBytes);
    }

    if(isNestedPrunablePayload(payload)) {
        return pruneNestedByTab(payload, maxBytes);
    }

    return payload;
}

function hasByTab(value: unknown): boolean {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const byTab = (value as { byTab?: unknown }).byTab;
    return byTab !== undefined && typeof byTab === 'object' && byTab !== null;
}

function isFlatPrunablePayload(value: unknown): value is FlatPrunablePayload {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const obj = value as Record<string, unknown>;
    if(typeof obj.byTab !== 'object' || obj.byTab === null) {
        return false;
    }
    // Flat shape: every value in byTab is an array.
    return Object.values(obj.byTab as Record<string, unknown>).every(v => Array.isArray(v));
}

function isNestedPrunablePayload(value: unknown): value is NestedPrunablePayload {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const obj = value as Record<string, unknown>;
    if(typeof obj.byTab !== 'object' || obj.byTab === null) {
        return false;
    }
    // Nested shape: every value in byTab is a non-null object (not an array).
    return Object.values(obj.byTab as Record<string, unknown>).every(
        v => typeof v === 'object' && v !== null && !Array.isArray(v)
    );
}

function pruneFlatByTab(payload: FlatPrunablePayload, maxBytes: number): unknown {
    const byTab: Record<string, PrunableEntry[]> = {};
    for(const [tabId, entries] of Object.entries(payload.byTab)) {
        byTab[tabId] = [...entries];
    }
    const copy: FlatPrunablePayload = { ...payload, byTab };

    while(JSON.stringify(copy).length > maxBytes) {
        const oldestTabId = findOldestFlatTabId(byTab);
        if(oldestTabId === undefined) {
            break;
        }
        byTab[oldestTabId]?.shift();
        if((byTab[oldestTabId]?.length ?? 0) === 0) {
            delete byTab[oldestTabId];
        }
    }

    return copy;
}

function findOldestFlatTabId(byTab: Record<string, PrunableEntry[]>): string | undefined {
    let oldestTabId: string | undefined;
    let oldestTime = Infinity;

    for(const [tabId, entries] of Object.entries(byTab)) {
        if(entries.length === 0) {
            continue;
        }
        const entry = entries[0];
        if(entry === undefined) {
            continue;
        }
        const t = entry.t ?? entry.capturedAt ?? 0;
        const currentOldestLen = oldestTabId === undefined ? 0 : (byTab[oldestTabId]?.length ?? 0);
        if(t < oldestTime || (t === oldestTime && currentOldestLen < entries.length)) {
            oldestTime = t;
            oldestTabId = tabId;
        }
    }

    return oldestTabId;
}

function pruneNestedByTab(payload: NestedPrunablePayload, maxBytes: number): unknown {
    // Deep-copy the nested structure so we don't mutate the original.
    const byTab: Record<string, Record<string, { entries: unknown[], nextSeq: number }>> = {};
    for(const [tabId, byMcp] of Object.entries(payload.byTab)) {
        byTab[tabId] = { ...byMcp };
    }
    const copy: NestedPrunablePayload = { ...payload, byTab };

    while(JSON.stringify(copy).length > maxBytes) {
        // Evict by iteration order (FIFO by Map insertion order).
        //
        // JavaScript `Object.entries` iterates string-keyed properties in
        // insertion order. The first (tabId, mcpId) pair encountered is the
        // insertion-order-oldest scope — evict it.
        //
        // Deliberately NOT using allocatedAt timestamps: hydrated entries
        // can have skewed timestamps (e.g. an old persisted entry reloaded
        // after a bg-page restart appears old by clock but is the most-recently
        // inserted). Insertion order is a stable, timestamp-independent FIFO.
        // Find the insertion-order-oldest (tabId, mcpId) pair by taking the
        // first key of the first entry. `Object.entries` and `Object.keys` both
        // iterate in insertion order per the ECMAScript spec for string keys.
        const firstTabEntry = Object.entries(byTab)[0];
        const evictTabId: string | undefined = firstTabEntry?.[0];
        const firstMcpKey = evictTabId === undefined
            ? undefined
            : Object.keys(byTab[evictTabId] ?? {})[0];
        const evictMcpId: string | undefined = firstMcpKey;
        if(evictTabId === undefined || evictMcpId === undefined) {
            break;
        }
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete byTab[evictTabId]?.[evictMcpId];
        if(Object.keys(byTab[evictTabId] ?? {}).length === 0) {
            // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
            delete byTab[evictTabId];
        }
    }

    return copy;
}

// ─────────────────────────── DebouncedFlusher ─────────────────────────────────

const DEFAULT_DEBOUNCE_MS = 1500;

export interface DebouncedFlusherOptions {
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
