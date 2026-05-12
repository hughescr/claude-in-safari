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
 * P6 wires `read_console_messages` and `read_network_requests` to call the
 * `drainConsole` / `drainNetwork` exports here.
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
    network: 500,
};

/**
 * Optional `drain*` filter. Empty by default.
 *
 * **`limit` + `clear` interaction:** when both are passed AND the limit
 * truncates the result (`limit < buf.length`), the implementation splices
 * off only the *returned* slice rather than dropping the whole buffer.
 * This preserves un-returned entries instead of silently losing them — the
 * older behavior would `delete` the entire tab buffer even though only a
 * prefix was returned to the caller. Production callers currently pass
 * `limit` and `clear` in separate calls, but the API is now sound for
 * combined use.
 */
export interface DrainOptions {
    /** If true, returned entries are removed from the buffer. */
    clear?: boolean
    /** Cap on the number of entries returned. Negative or undefined → no cap. */
    limit?: number
}

/**
 * Per-tab buffer container. Keep `BufferStore` instances scoped per
 * service-worker instance; the worker may be killed and reloaded by Safari,
 * which is fine — buffers are inherently best-effort and don't survive
 * worker restarts.
 */
export class BufferStore {
    private readonly consoleByTab = new Map<number, CapturedConsoleMessage[]>();

    private readonly networkByTab = new Map<number, CapturedNetworkRequest[]>();

    private readonly capacities: BufferCapacities;

    public constructor(capacities: BufferCapacities = DEFAULT_CAPACITIES) {
        this.capacities = {
            console: clampCap(capacities.console, DEFAULT_CAPACITIES.console),
            network: clampCap(capacities.network, DEFAULT_CAPACITIES.network),
        };
    }

    /** Push a captured payload into the right buffer. Silently no-ops on bad data. */
    public push(tabId: number, payload: CapturedPayload): void {
        if(!Number.isInteger(tabId) || tabId < 0) {
            return;
        }
        if(payload.channel === 'console') {
            const entry = payload.entry as CapturedConsoleMessage;
            if(!isConsoleEntry(entry)) {
                return;
            }
            pushBounded(this.consoleByTab, tabId, entry, this.capacities.console);
        } else if(payload.channel === 'network') {
            const entry = payload.entry as CapturedNetworkRequest;
            if(!isNetworkEntry(entry)) {
                return;
            }
            pushBounded(this.networkByTab, tabId, entry, this.capacities.network);
        }
    }

    /** Snapshot the console buffer for a tab. Returns `[]` if the tab has none. */
    public drainConsole(tabId: number, options: DrainOptions = {}): CapturedConsoleMessage[] {
        return drainBuffer(this.consoleByTab, tabId, options);
    }

    public drainNetwork(tabId: number, options: DrainOptions = {}): CapturedNetworkRequest[] {
        return drainBuffer(this.networkByTab, tabId, options);
    }

    /** Drop all buffered state for `tabId`. Used by the background's `tabs.onRemoved` hook. */
    public dropTab(tabId: number): void {
        this.consoleByTab.delete(tabId);
        this.networkByTab.delete(tabId);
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
        // [DIAG runtime.onMessage] buffers.ts:181 — sanity-check: tool_requests must NOT arrive here
        console.log('[DIAG runtime.onMessage] fired, message:', (JSON.stringify(message) ?? '(unserializable)').slice(0, 200));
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
 * Footgun protection: when `clear=true` AND `limit < buf.length` (a partial
 * drain that would otherwise discard the un-returned tail), we splice the
 * buffer rather than `delete`-ing the whole entry. The older behavior
 * silently lost the un-returned entries; callers passing `{ clear: true,
 * limit: N }` together expected only the returned prefix to be removed.
 *
 * The combination is currently unreachable in production — `read_console_messages`
 * and `read_network_requests` pass `limit` and `clear` in separate calls —
 * but the API is now consistent regardless.
 */
function drainBuffer<T>(map: Map<number, T[]>, tabId: number, options: DrainOptions): T[] {
    const buf = map.get(tabId);
    if(buf === undefined || buf.length === 0) {
        return [];
    }
    const limit = options.limit !== undefined && options.limit > 0 ? options.limit : undefined;
    const out = limit === undefined ? [...buf] : buf.slice(0, limit);
    if(options.clear === true) {
        if(limit !== undefined && limit < buf.length) {
            // Partial drain with clear: splice off only the returned
            // prefix and keep the un-returned tail.
            buf.splice(0, out.length);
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
