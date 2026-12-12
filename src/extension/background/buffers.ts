/**
 * Per-tab ring buffers for shim-captured console / network entries.
 *
 * The content-script shim (`src/extension/shims/`) emits captured payloads via
 * `runtime.sendMessage` (or via the postMessage trampoline). The background
 * receives those payloads on `runtime.onMessage`, looks up the originating
 * tab from `MessageSender.tab.id`, and pushes the entry into the right
 * per-tab buffer.
 *
 * Each buffer is FIFO with a configurable cap (`Config.maxConsoleBufferPerTab`,
 * `Config.maxNetworkBufferPerTab`). Once the cap is reached, the oldest entry
 * is evicted to make room. Drains return a snapshot copy and (optionally)
 * clear the underlying buffer.
 *
 * The `read_console_messages` and `read_network_requests` tool handlers
 * call the `drainConsole` / `drainNetwork` exports here.
 *
 * ## Boundary policy
 *
 * Per `eslint-boundaries.config.mjs`, `ext-bg` may import from `ext-shims`
 * for the captured-entry types (and the wire constants like `POSTMESSAGE_MARKER`
 * if we ever needed them). We do *not* import from `errors`; this module
 * never throws domain errors — invalid messages are silently dropped to keep
 * the listener resilient to misbehaving page scripts.
 */

import {
    type CapturedConsoleMessage,
    type CapturedNetworkRequest,
    type CapturedPayload,
    isCapturedPayload
} from '../shims';
import { prune } from './storage';

/**
 * Capacity bounds. The defaults match `Config.maxConsoleBufferPerTab` /
 * `maxNetworkBufferPerTab`; callers should pass explicit caps from
 * `loadConfig()` rather than rely on these.
 */
export interface BufferCapacities {
    console: number
    network: number
}

export const DEFAULT_CAPACITIES: BufferCapacities = {
    console: 1000,
    // L-06: raised from 500 to 2000 — matches `Config.maxNetworkBufferPerTab`.
    // Production callers always pass an explicit cap from `loadConfig()` so
    // this default is only exercised by tests; keeping it in lockstep with
    // the config default avoids surprising-divergence in dev builds.
    network: 2000,
};

/**
 * Optional `drain*` filter. Empty by default.
 *
 * **`limit` semantics:** when supplied, the *newest* N entries are returned
 * (tail of the FIFO buffer), matching the documented "N most recent" contract.
 *
 * **`limit` + `clear` interaction:** when both are passed AND the limit
 * truncates the result (`limit < buf.length`), the implementation splices
 * off only the *returned* tail rather than dropping the whole buffer.
 * This preserves the un-returned older entries. Production callers currently
 * pass `limit` and `clear` in separate calls, but the API is sound for
 * combined use.
 */
export interface DrainOptions {
    /** If true, returned entries are removed from the buffer. */
    clear?: boolean
    /** Cap on the number of entries returned. Negative or undefined → no cap. */
    limit?: number
}

/**
 * Options accepted by the {@link BufferStore} constructor.
 */
interface BufferStoreOptions extends BufferCapacities {
    /**
     * Optional callback invoked synchronously after any mutation
     * (push, drain-with-clear, dropTab). Used by the background page to
     * schedule a debounced flush to `chrome.storage.local`. Kept cheap —
     * must never block or throw.
     */
    onMutate?: () => void
}

/**
 * Per-tab buffer container. Keep `BufferStore` instances scoped per
 * background-page instance; the page may be unloaded and reloaded by Safari,
 * which is fine — buffers are inherently best-effort and don't survive
 * page restarts without the Storage API integration.
 */
export class BufferStore {
    private readonly consoleByTab = new Map<number, CapturedConsoleMessage[]>();

    private readonly networkByTab = new Map<number, CapturedNetworkRequest[]>();

    private readonly capacities: BufferCapacities;

    private onMutate: (() => void) | undefined;

    /**
     * Identifies this store (one per background-page instance) in activity
     * cursors (`buildActivityLog` in `ext-drains`): a cursor taken by an
     * earlier instance predates every entry this one received.
     */
    public readonly epoch: string = crypto.randomUUID();

    /** Entries received so far, in all tabs ({@link position}). */
    private received = 0;

    /** Each received entry's number ({@link arrivalOf}); restored entries have none. */
    private readonly arrivals = new WeakMap<object, number>();

    public constructor(opts: BufferStoreOptions = DEFAULT_CAPACITIES) {
        this.capacities = {
            console: clampCap(opts.console, DEFAULT_CAPACITIES.console),
            network: clampCap(opts.network, DEFAULT_CAPACITIES.network),
        };
        this.onMutate = opts.onMutate;
    }

    /**
     * How many entries this store has received, in all tabs and both
     * channels. Eviction, clearing and `dropTab` do not lower it.
     */
    public position(): number {
        return this.received;
    }

    /**
     * The number a buffered entry got when it was received: 1 for the first,
     * then one more for each ({@link position} right after it arrived).
     * `undefined` for an entry restored from storage ({@link restoreSnapshot})
     * or never pushed. Entries in a tab's buffer are in arrival order, the
     * restored ones first.
     */
    public arrivalOf(entry: object): number | undefined {
        return this.arrivals.get(entry);
    }

    /**
     * Wire (or replace) the `onMutate` callback after construction. Used by
     * `index.ts` to break the circular dependency between `BufferStore` and
     * the `DebouncedFlusher` that needs a reference to `buffers.snapshot()`.
     *
     * Calling this replaces any `onMutate` supplied in the constructor.
     */
    public wireOnMutate(cb: () => void): void {
        this.onMutate = cb;
    }

    /** Push a captured payload into the right buffer. Silently no-ops on bad data. */
    public push(tabId: number, payload: CapturedPayload): void {
        if(!Number.isInteger(tabId) || tabId < 0) {
            return;
        }
        if(!this.pushIntoBuffer(tabId, payload)) {
            return;
        }
        this.received += 1;
        this.arrivals.set(payload.entry, this.received);
        this.onMutate?.();
    }

    private pushIntoBuffer(tabId: number, payload: CapturedPayload): boolean {
        if(payload.channel === 'console') {
            const entry = payload.entry as CapturedConsoleMessage;
            if(!isConsoleEntry(entry)) {
                return false;
            }
            pushBounded(this.consoleByTab, tabId, entry, this.capacities.console);
            return true;
        }
        // channel === 'network' (the only other discriminant in CapturedPayload).
        const entry = payload.entry as CapturedNetworkRequest;
        if(!isNetworkEntry(entry)) {
            return false;
        }
        pushBounded(this.networkByTab, tabId, entry, this.capacities.network);
        return true;
    }

    /** Snapshot the console buffer for a tab. Returns `[]` if the tab has none. */
    public drainConsole(tabId: number, options: DrainOptions = {}): CapturedConsoleMessage[] {
        const result = drainBuffer(this.consoleByTab, tabId, options);
        if(options.clear === true && result.length > 0) {
            this.onMutate?.();
        }
        return result;
    }

    public drainNetwork(tabId: number, options: DrainOptions = {}): CapturedNetworkRequest[] {
        const result = drainBuffer(this.networkByTab, tabId, options);
        if(options.clear === true && result.length > 0) {
            this.onMutate?.();
        }
        return result;
    }

    /** Drop all buffered state for `tabId`. Used by the background's `tabs.onRemoved` hook. */
    public dropTab(tabId: number): void {
        const had = this.consoleByTab.has(tabId) || this.networkByTab.has(tabId);
        this.consoleByTab.delete(tabId);
        this.networkByTab.delete(tabId);
        if(had) {
            this.onMutate?.();
        }
    }

    /**
     * Serializable snapshot of the entire store. Used by the storage flusher
     * to persist the current state. The snapshot captures all tabs' buffers
     * at the moment of the call; it is not live.
     */
    public snapshot(): { console: Record<number, CapturedConsoleMessage[]>, network: Record<number, CapturedNetworkRequest[]> } {
        const consoleSnap: Record<number, CapturedConsoleMessage[]> = {};
        for(const [tabId, entries] of this.consoleByTab) {
            consoleSnap[tabId] = [...entries];
        }
        const networkSnap: Record<number, CapturedNetworkRequest[]> = {};
        for(const [tabId, entries] of this.networkByTab) {
            networkSnap[tabId] = [...entries];
        }
        return { console: consoleSnap, network: networkSnap };
    }

    /**
     * The snapshot that is written to `storage.local`: identical to
     * {@link snapshot} except that network entries carry no request/response
     * bodies (see {@link withoutBodies}). The in-memory buffers keep their
     * bodies; only the persisted copy drops them, so a bg-page restart restores
     * body-less entries.
     */
    public persistedSnapshot(): { console: Record<number, CapturedConsoleMessage[]>, network: Record<number, CapturedNetworkRequest[]> } {
        const snap = this.snapshot();
        for(const [tabId, entries] of this.networkByTab) {
            snap.network[tabId] = entries.map(entry => withoutBodies(entry));
        }
        return snap;
    }

    /**
     * Hydration entry point. Bulk-restores a persisted buffer snapshot without
     * firing `onMutate`, so the flusher's startup restore doesn't trigger an
     * immediate re-flush of data just read from storage.
     *
     * Entries are inserted directly; the per-tab cap is NOT enforced here
     * because the snapshot was already produced by a capped store. Calling
     * `restoreSnapshot` replaces any existing buffers for the given tabs.
     */
    public restoreSnapshot(snap: {
        console: Record<number, CapturedConsoleMessage[]>
        network: Record<number, CapturedNetworkRequest[]>
    }): void {
        for(const [rawTabId, entries] of Object.entries(snap.console)) {
            const tabId = Number(rawTabId);
            if(Number.isInteger(tabId) && tabId >= 0) {
                this.consoleByTab.set(tabId, [...entries]);
            }
        }
        for(const [rawTabId, entries] of Object.entries(snap.network)) {
            const tabId = Number(rawTabId);
            if(Number.isInteger(tabId) && tabId >= 0) {
                this.networkByTab.set(tabId, [...entries]);
            }
        }
        // Intentionally does NOT call onMutate — hydration is not a mutation
        // that should schedule a redundant flush.
    }

    /** Test introspection: number of entries currently buffered for a tab. */
    public sizes(tabId: number): { console: number, network: number } {
        return {
            console: this.consoleByTab.get(tabId)?.length ?? 0,
            network: this.networkByTab.get(tabId)?.length ?? 0,
        };
    }
}

/**
 * Copy of `entry` without its request/response bodies, for persistence. A
 * string `requestBody` and both `*Truncated` flags (which only describe a body
 * that is no longer there) are dropped; `requestBody: null` ("no body was
 * sent") is kept, being a fact about the request rather than a body. This is
 * the same "body not available" shape `read_network_requests` already emits for
 * `details: "headers"` / `"none"`, so no new field is introduced.
 */
function withoutBodies(entry: CapturedNetworkRequest): CapturedNetworkRequest {
    const out = { ...entry };
    delete out.responseBody;
    delete out.responseTruncated;
    delete out.requestTruncated;
    if(typeof out.requestBody === 'string') {
        delete out.requestBody;
    }
    return out;
}

/**
 * The value `index.ts` persists under `STORAGE_KEY_BUFFERS`: the body-less
 * {@link BufferStore.persistedSnapshot} stamped with `savedAt`, then pruned
 * (oldest first, across tabs and channels) to `maxBytes` so the write fits the
 * storage quota on the first attempt.
 */
export function persistableBuffers(store: BufferStore, savedAt: number, maxBytes?: number): unknown {
    return prune({ payload: { ...store.persistedSnapshot(), savedAt }, maxBytes });
}

/**
 * Slice of `runtime.MessageSender` we read. We only need the originating
 * `tab.id`; treating it loosely lets the listener accept synthesized senders
 * from tests without a polyfill.
 */
export interface SenderLike {
    tab?: { id?: number }
}

/**
 * Wire-shape-tolerant message handler. Returns `true` if the inbound message
 * was a shim payload (so the caller can short-circuit other dispatch paths),
 * `false` otherwise.
 */
export function handleShimMessage(
    store: BufferStore,
    message: unknown,
    sender: SenderLike
): boolean {
    if(!isCapturedPayload(message)) {
        return false;
    }
    const tabId = sender.tab?.id;
    if(typeof tabId !== 'number') {
        // No tab attribution → drop. Background-internal traffic shouldn't
        // arrive on the captured-payload channel.
        return true;
    }
    store.push(tabId, message);
    return true;
}

/**
 * Slice of `runtime.onMessage` we attach to. Mirrors the polyfill's typing
 * loosely so the production wiring can pass `browser.runtime.onMessage`
 * directly.
 */
export interface RuntimeOnMessageLike {
    addListener: (
        callback: (message: unknown, sender: SenderLike, sendResponse: (response?: unknown) => void) => boolean | void
    ) => void
}

/**
 * Wire `handleShimMessage` to `runtime.onMessage`. Production wiring calls
 * this once at composition; tests can construct a `BufferStore` and call
 * `handleShimMessage` directly.
 */
export function attachShimListener(store: BufferStore, onMessage: RuntimeOnMessageLike): void {
    onMessage.addListener((message, sender) => {
        // Always return false (sync handling). The shim payloads are
        // fire-and-forget; we don't reply.
        handleShimMessage(store, message, sender);
        return false;
    });
}

// ─────────────────────────── helpers ─────────────────────────────────────

function clampCap(value: number, fallback: number): number {
    if(!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
        return fallback;
    }
    return value;
}

function pushBounded<T>(map: Map<number, T[]>, tabId: number, entry: T, cap: number): void {
    let buf = map.get(tabId);
    if(buf === undefined) {
        buf = [];
        map.set(tabId, buf);
    }
    buf.push(entry);
    while(buf.length > cap) {
        buf.shift();
    }
}

/**
 * Drain a tab buffer, optionally limited and/or clearing.
 *
 * When `limit` is supplied, the **newest** N entries are returned (i.e.
 * `buf.slice(-limit)` — the tail, not the head). This matches the
 * documented behaviour: "`limit: N` returns the N most recent entries".
 *
 * Footgun protection: when `clear=true` AND `limit < buf.length` (a partial
 * drain), we splice the buffer rather than `delete`-ing the whole entry.
 * Only the returned tail (newest entries) is removed; the older head is kept.
 *
 * The combination is currently unreachable in production — `read_console_messages`
 * and `read_network_requests` pass `limit` and `clear` in separate calls —
 * but the API is sound regardless.
 */
function drainBuffer<T>(map: Map<number, T[]>, tabId: number, options: DrainOptions): T[] {
    const buf = map.get(tabId);
    if(buf === undefined || buf.length === 0) {
        return [];
    }
    // Guard: `limit: 0` means "return nothing" — bail before building `out`.
    // Without this, `buf.slice(-0)` would return the full buffer (because
    // -0 === 0 in JS), and the subsequent `buf.splice(-out.length)` ==
    // `buf.splice(-0)` == `buf.splice(0)` would silently wipe all entries.
    if(options.limit === 0) {
        return [];
    }
    const limit = options.limit !== undefined && options.limit > 0 ? options.limit : undefined;
    const out = limit === undefined ? [...buf] : buf.slice(-limit);
    if(options.clear === true) {
        if(limit !== undefined && limit < buf.length) {
            // Partial drain with clear: splice off only the returned
            // tail (newest entries) and keep the un-returned head.
            buf.splice(-out.length);
        } else {
            // Full drain (limit absent OR limit >= buf.length): drop the
            // whole buffer entry. `delete` keeps the Map size honest so
            // an empty tab doesn't linger forever.
            map.delete(tabId);
        }
    }
    return out;
}

function isConsoleEntry(value: unknown): value is CapturedConsoleMessage {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const e = value as Partial<CapturedConsoleMessage>;
    return typeof e.t === 'number'
      && typeof e.level === 'string'
      && Array.isArray(e.args);
}

function isNetworkEntry(value: unknown): value is CapturedNetworkRequest {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const e = value as Partial<CapturedNetworkRequest>;
    return typeof e.t === 'number'
      && typeof e.method === 'string'
      && typeof e.url === 'string';
}
