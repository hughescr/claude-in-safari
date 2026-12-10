/**
 * Background page entry point.
 *
 * Manifest V3 background pages run this file at load time. The work here
 * must be:
 *   1. Side-effect-free at the top level beyond constructing the bridge —
 *      Safari may unload idle pages and reload them; heavy import-time work
 *      magnifies that cost.
 *   2. Resilient to repeated reloads: bridge state is recreated from scratch
 *      every time, never persisted in the page's globals.
 *
 * ## Non-persistent background page lifecycle
 *
 * The manifest emits `persistent: false` (explicit). Safari may unload the bg
 * page after idle periods.
 *
 * ## Message dispatch paths
 *
 * Tool requests from the host arrive via `port.onMessage` on the
 * `connectNative` port. Empirical testing confirms that
 * `SFSafariApplication.dispatchMessage` delivers payloads via `port.onMessage`
 * on a `chrome.runtime.connectNative` port, wrapped as
 * `{ name, userInfo }`. Every message travels as fragments (see
 * `src/shared/fragment.ts`): `NativePort` unwraps each `userInfo` fragment,
 * reassembles, and decodes the envelope. Responses go back as fragments via
 * `port.postMessage`, which `SafariWebExtensionHandler.beginRequest` in the
 * .appex forwards to the mailbox one fragment at a time.
 *
 * NOTE (open question): empirical testing was done with the bg page loaded.
 * Whether `dispatchMessage` wakes an UNLOADED bg page (the nonpersistent
 * case) is not yet confirmed. If tool calls work when bg is loaded but fail
 * when bg is idle (unloaded), a separate wake strategy will be needed.
 *
 * Per-tool handlers are wired in `buildProductionRegistry` (see
 * `dispatch.ts`); this file only composes the registry and bridge.
 */

import { loadConfig } from '../../config';
import { type AlarmsLike, type BridgeStatus, installBridgeAlarms, makeRecoverAlarmTrigger } from '../bridge';
import { dropTabFromGifState } from '../capture';
import { refMap } from '../dom';
import type { DrainSource } from '../drains';
import { attachShimListener, BufferStore, persistableBuffers, type RuntimeOnMessageLike } from './buffers';
import { setupBridge } from './connect';
import { buildProductionRegistry, dispatch, type GreetedSet, type ProductionBrowserApi } from './dispatch';
import { hydrateBackgroundState } from './hydrate';
import { type InjectBrowserApi, wirePageWorldInjection } from './inject-page-world';
import { type LifecycleHost, makeNavTombstone, wireTabLifecycleListeners } from './lifecycle';
import { installPageWorldShim } from './page-world-fn';
import { installRefMapAlarms, type RefMapAlarmsLike } from './refmap-alarms';
import { DebouncedFlusher, makeBackgroundStorage, STORAGE_KEY_BUFFERS, STORAGE_KEY_REFMAP, type StorageLocalLike } from './storage';
import { type ToolbarActionBrowserApi, wireToolbarAction } from './toolbar-action';

// ─────────────────────────── storage.session type ────────────────────────────

/** Minimal slice of `chrome.storage.session` that the greeted-set uses. */
interface StorageSessionLike {
    get(keys: string | string[]): Promise<Record<string, unknown>>
    set(items: Record<string, unknown>): Promise<void>
}

// ─────────────────────────── browser API resolution ──────────────────────────

/**
 * Resolve the production browser-API surface. We use the WebExtensions
 * polyfill if present (`globalThis.browser`) and fall back to raw `chrome`.
 * In the test/Node environment neither is available, in which case the
 * production registry never sees real calls — but the dispatcher still works
 * because `buildProductionRegistry` is gated on the existence of the bindings.
 */
function resolveBrowserApi(): ProductionBrowserApi | undefined {
    const root = globalThis as { browser?: unknown, chrome?: unknown };
    const candidate = root.browser ?? root.chrome;
    if(candidate === undefined) {
        return undefined;
    }
    // boundary cast: candidate is `globalThis.browser` / `globalThis.chrome`, untyped at runtime; the manifest declares the permissions that make this shape concrete in Safari
    return candidate as ProductionBrowserApi;
}

// ─────────────────────────── top-level construction ──────────────────────────
// All of the following runs synchronously at page load. Safari wakes the bg
// page for events whose listeners were registered at the top level on a
// previous load; we must register those listeners before any await so the
// engine sees them.

/**
 * Per-tab capture buffers. The `read_console_messages` and
 * `read_network_requests` tools drain these via the `DrainSource` adapter
 * passed into `buildProductionRegistry`.
 *
 * The buffer store is constructed eagerly (cheap, just two empty Maps) so
 * the `runtime.onMessage` listener has somewhere to push captured payloads
 * even before the first tool request arrives.
 */
const config = loadConfig();

// Resolve the storage API surface. Mirrors the alarms resolution pattern.
// In the Node/test environment neither `browser` nor `chrome` is available —
// guard and keep `storageCandidate` undefined so flushers are no-ops.
const storageLocalHost = globalThis as {
    browser?: { storage?: { local?: StorageLocalLike } }
    chrome?:  { storage?: { local?: StorageLocalLike } }
};
const storageCandidate = storageLocalHost.browser?.storage?.local ?? storageLocalHost.chrome?.storage?.local;

const backgroundStorage = storageCandidate === undefined
    ? undefined
    : makeBackgroundStorage(storageCandidate);

/**
 * Per-tab capture buffers. `onMutate` is wired below after the flusher
 * is constructed to avoid the circular-reference problem.
 */
const buffers = new BufferStore({
    console: config.maxConsoleBufferPerTab,
    network: config.maxNetworkBufferPerTab,
});

/**
 * Debounced flusher that writes the buffers snapshot to storage when the
 * BufferStore is mutated. Only created when storage is available.
 */
const bufferFlusher = backgroundStorage === undefined
    ? undefined
    : new DebouncedFlusher(
        STORAGE_KEY_BUFFERS,
        () => persistableBuffers(buffers, Date.now()),
        { storage: backgroundStorage }
    );

// Wire the onMutate callback now that both objects are initialized.
if(bufferFlusher !== undefined) {
    buffers.wireOnMutate(() => {
        bufferFlusher.schedule();
    });
}

/**
 * Debounced flusher that writes the refMap snapshot to storage when the
 * refMap is mutated (allocation, clearTab). Only created when storage is
 * available. `allocateAt` (used only by the hydrator) does NOT trigger
 * onMutate, so hydration doesn't re-flush data just read from storage.
 */
const refMapFlusher = backgroundStorage === undefined
    ? undefined
    : new DebouncedFlusher(
        STORAGE_KEY_REFMAP,
        () => refMap.snapshot(),
        { storage: backgroundStorage }
    );

if(refMapFlusher !== undefined) {
    refMap.wireOnMutate(() => {
        refMapFlusher.schedule();
    });
}

// ─────────────────────────── startup hydration ───────────────────────────────
// Restore refMap and buffers from the previous session's persisted snapshots.
// Kicked off as a fire-and-forget promise — bridge.connect() must register its
// listeners synchronously (Safari's nonpersistent page wakeup requirement), so
// we do not await hydration before connecting. Listener *registration* is
// synchronous; handler *execution* is gated on hydrateReady (see below).

// Tombstone shared between `wireTabLifecycleListeners` and `hydrateBackgroundState`
// to handle the navigation-before-hydration race. Any tabId cleared by a lifecycle
// event between bg-page startup and the end of `hydrateBackgroundState` is recorded
// here so the hydrator can skip re-inserting stale refs for that tab.
const navTombstone = makeNavTombstone();

// Resolve the tabs.query surface for the startup sweepClosedTabs sweep.
const tabsHostCandidate = (globalThis as {
    browser?: { tabs?: { query?: (q: Record<string, unknown>) => Promise<{ id?: number }[]> } }
    chrome?:  { tabs?: { query?: (q: Record<string, unknown>) => Promise<{ id?: number }[]> } }
}).browser?.tabs ?? (globalThis as { chrome?: { tabs?: { query?: (q: Record<string, unknown>) => Promise<{ id?: number }[]> } } }).chrome?.tabs;

const hydrateTabsHost = tabsHostCandidate?.query === undefined
    ? undefined
    : { tabs: { query: tabsHostCandidate.query.bind(tabsHostCandidate) } };

// Capture the hydration promise so alarm handlers can gate on it. When
// storage is unavailable, hydration is a no-op — use an immediately-resolved
// promise so the alarm handler sweeps without waiting.
const hydratePromise: Promise<void> = backgroundStorage === undefined
    ? Promise.resolve()
    : hydrateBackgroundState({
        storage: backgroundStorage,
        refMap,
        buffers,
        host:    hydrateTabsHost,
        refMapFlusher,
        navTombstone,
    });

/**
 * Hydration gate for tool_request handlers.
 *
 * ## Safety guarantee: bounded wait
 *
 * `hydrateReady` resolves as soon as the FIRST of these events occurs:
 *   1. `hydratePromise` resolves normally (hydration finished).
 *   2. `hydratePromise` rejects (storage broken; start with empty state).
 *   3. `HYDRATE_TIMEOUT_MS` elapses (defensive time-box).
 *
 * Case 3 guards against Safari-specific hangs in `chrome.storage.local.*`
 * callbacks or `chrome.tabs.query({})` — both of which Safari 26 may
 * implement as Promise-returning APIs whose callbacks are never invoked
 * when called through the webextension-polyfill. If hydration stalls, we
 * proceed with whatever state was already applied rather than deadlocking
 * the MCP server for the full 30 s request timeout.
 *
 * Once the race resolves, every subsequent `await hydrateReady` in
 * handleToolRequest costs one microtask — essentially free.
 *
 * eslint-disable-next-line unicorn/prefer-top-level-await -- must not block
 * synchronous listener registration below (Safari nonpersistent SW requirement)
 */
/** Maximum ms to wait for hydration before unblocking dispatch anyway. */
const HYDRATE_TIMEOUT_MS = 5000;

const hydrateReady: Promise<void> = Promise.race([
    hydratePromise.catch(() => { /* treat rejection as ready — see JSDoc above */ }),
    new Promise<void>((resolve) => {
        setTimeout(resolve, HYDRATE_TIMEOUT_MS);
    }),
]);

// Backstop for the alarms-absent path: if alarmsCandidate is undefined (test
// env or unsupported Safari version), hydratePromise has no consumer and an
// unhandled rejection would surface. The hydrateReady derivation above already
// attaches a .catch() — the rejection is consumed. No additional backstop
// needed; kept as documentation anchor.
// (Previously: `void hydratePromise.catch(() => {})` — replaced by hydrateReady.)

/**
 * Adapter that lets `ext-drains` consume `BufferStore` without a hard
 * dependency. Bind the methods so the handler can call them without `this`
 * gymnastics.
 */
const drainSource: DrainSource = {
    drainConsole: buffers.drainConsole.bind(buffers),
    drainNetwork: buffers.drainNetwork.bind(buffers),
};

const browserApi = resolveBrowserApi();

const registry = browserApi === undefined
    ? undefined
    : buildProductionRegistry({ browser: browserApi, refMap, drainSource });

// ──────────────────── runtime.onMessage — shim listener only ─────────────────
//
// We register a top-level `runtime.onMessage` listener for content-script
// capture payloads (console/network shim messages). Tool requests do NOT
// arrive here: empirical testing confirmed that `SFSafariApplication.dispatchMessage`
// delivers via `port.onMessage` on the `connectNative` port (wrapped as
// `{ name, userInfo }`), not via `runtime.onMessage`. The port-based path
// is the sole dispatch route for tool_requests.

const onMessageHost = globalThis as {
    browser?: { runtime?: { onMessage?: RuntimeOnMessageLike } }
    chrome?:  { runtime?: { onMessage?: RuntimeOnMessageLike } }
};
const onMessage = onMessageHost.browser?.runtime?.onMessage
  ?? onMessageHost.chrome?.runtime?.onMessage;

if(onMessage !== undefined) {
    // Shim listener for content-script capture payloads (console/network).
    attachShimListener(buffers, onMessage);
}

// ─────────────────────────── connectNative bridge path ───────────────────────
// The bridge maintains a connectNative port. Tool requests from the host app
// arrive here (via `SFSafariApplication.dispatchMessage`, one fragment per call,
// each wrapped as `{ name, userInfo }` — reassembled by `NativePort`).
// Responses are sent back via `bridge.postMessage`, which
// `SafariWebExtensionHandler.beginRequest` in the .appex forwards to the mailbox.

// Resolve the alarms API surface early so we can pass the recover trigger
// to the bridge before it starts connecting. In the Node/test environment
// neither `browser` nor `chrome` is available — guard and skip if absent.
const alarmsCandidate = (globalThis as {
    browser?: { alarms?: AlarmsLike }
    chrome?:  { alarms?: AlarmsLike }
}).browser?.alarms ?? (globalThis as { chrome?: { alarms?: AlarmsLike } }).chrome?.alarms;

// ─────────────────────────── greeted-set (directed hello) ────────────────────
//
// Tracks which MCP server UUIDs have already received a directed hello from
// this bg-page instance. Backed by chrome.storage.session so the set survives
// bg-page idle-unload cycles within a Safari session (session storage resets
// on Safari restart, which is the correct lifecycle — any new MCP server
// processes started after a Safari restart will have fresh UUIDs anyway).

// Storage schema version for the greeted-set blob.  v1 is intentionally
// independent of PROTOCOL_VERSION (currently 2) and STORAGE_KEY_REFMAP
// (csc:refmap:v2): the greeted-set schema has never changed, so its key
// carries v1.  Do not silently bump this without a migration strategy —
// clearing the stored set causes one redundant directed-hello per MCP server
// on the next bg-page wake (harmless, but noisy).
const STORAGE_KEY_GREETED_SET = 'csc:greeted:v1';

const storageSessionHost = globalThis as {
    browser?: { storage?: { session?: StorageSessionLike } }
    chrome?:  { storage?: { session?: StorageSessionLike } }
};
const storageSession = storageSessionHost.browser?.storage?.session
  ?? storageSessionHost.chrome?.storage?.session;

/**
 * In-memory greeted-set. Hydrated from `chrome.storage.session` at startup
 * (fire-and-forget) and written back on every `add()`. Starts empty; directed
 * hellos are re-sent once after each bg-page reload until hydration completes,
 * which is harmless: the host changes no state on a directed hello (only the
 * undirected startup hello advances its startup-hello generation).
 *
 * `chrome.storage.session` is available from Safari 17+ (MV3). On older builds
 * (or in the test/Node environment) `storageSession` is `undefined` and the
 * greeted-set falls back to purely in-memory state: it is reset on every bg-page
 * wake, so a redundant directed hello fires once per wake for any MCP server that
 * was already greeted in a prior session. This is safe for the same reason: a
 * directed hello changes nothing on the host.
 */
const greetedSet: GreetedSet = ((): GreetedSet => {
    const mem = new Set<string>();

    // Hydrate from session storage. Fire-and-forget; first tool requests
    // may arrive before hydration completes — those will get a (redundant
    // but harmless) directed hello, which the host handles idempotently.
    if(storageSession !== undefined) {
        void storageSession.get(STORAGE_KEY_GREETED_SET).then((result) => {
            const raw = result[STORAGE_KEY_GREETED_SET];
            if(!Array.isArray(raw)) {
                return undefined;
            }
            for(const uuid of raw) {
                if(typeof uuid === 'string') {
                    mem.add(uuid);
                }
            }
            return undefined;
        }).catch(() => {
            // Session storage unavailable or data corrupt — start fresh.
        });
    }

    return {
        has(mcpUuid: string): boolean {
            return mem.has(mcpUuid);
        },
        add(mcpUuid: string): void {
            mem.add(mcpUuid);
            // Persist asynchronously. Fire-and-forget — a failed write only
            // means a redundant directed hello on the next bg-page reload.
            if(storageSession !== undefined) {
                void storageSession.set({
                    [STORAGE_KEY_GREETED_SET]: [...mem],
                }).catch(() => { /* best-effort */ });
            }
        },
    };
})();

// Extension version and userAgent for directed hello payloads.
const bridgeGlobals = globalThis as {
    chrome?:    { runtime?: { getManifest?: () => { version?: string } } }
    navigator?: { userAgent?: string }
};
// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard: chrome globals declared non-optional by DOM types but absent in test/page-world contexts
const bgExtensionVersion = bridgeGlobals.chrome?.runtime?.getManifest?.()?.version ?? '0.0.0';
const bgUserAgent = bridgeGlobals.navigator?.userAgent ?? 'unknown';

const bridge = setupBridge({
    onLongBackoffNeeded: alarmsCandidate === undefined
        ? undefined
        : makeRecoverAlarmTrigger(alarmsCandidate),
});

bridge.onMessage((env) => {
    void dispatch(env, (response) => {
        void bridge.postMessage(response);
    }, {
        ...(registry === undefined ? {} : { registry }),
        sendHello:        (hello) => { void bridge.postMessage(hello); },
        greetedSet,
        extensionVersion: bgExtensionVersion,
        userAgent:        bgUserAgent,
        hydrateReady,
    });
});

bridge.onStatus((status: BridgeStatus) => {
    // Commit-now on disconnect / error — flush before the port closes so the
    // peer's next reconnect starts with up-to-date persisted state.
    if(status === 'disconnected' || status === 'error') {
        void bufferFlusher?.commitNow();
        void refMapFlusher?.commitNow();
    }
});

bridge.connect();

// Wire alarm-based heartbeat and recover-alarm scheduling. The `alarms`
// API survives bg-page idle-unload cycles; the short-backoff `setTimeout`
// entries in the bridge (indices 0-2) do not need an alarm.
if(alarmsCandidate !== undefined) {
    installBridgeAlarms({ alarms: alarmsCandidate, bridge });
    // Wire the ref-map TTL sweep alarm (every 10 minutes). The refMapFlusher
    // is optional; if storage is unavailable we still sweep the in-memory store.
    installRefMapAlarms({
        alarms:       alarmsCandidate as RefMapAlarmsLike,
        refMap,
        refMapFlusher,
        // Gate sweep on hydration completion to prevent freshly-restored entries
        // from being immediately evicted (M5).
        readyPromise: hydratePromise,
    });
}

// ─────────────────────────── tab lifecycle cleanup ────────────────────────────
// Drop ref-map, capture-buffer, and gif-recorder state on tab close / same-
// tab navigation. Without these listeners, Safari's tab-id recycling lets
// stale `ref_id`s resolve against newly-opened tabs (the model could click
// `ref_42` and hit a button on a different site entirely). Same-tab navigation
// is detected via `tabs.onUpdated` (`changeInfo.url` set) — this keeps the
// manifest at minimum permissions. The gif-recorder dropper additionally
// keeps a forgotten recording from accreting frames after the tab it targeted
// went away (its 6000-frame * ~500 KB worst-case buffer would otherwise live
// until the bg page restarts). See `./lifecycle.ts` for the full reasoning.
//
// ORDERING NOTE: the flush listener registered below (after `wireTabLifecycleListeners`)
// intentionally comes second. MV3 fires `tabs.onRemoved` listeners in FIFO
// order within the same turn, so lifecycle cleanup runs before the flush.
wireTabLifecycleListeners({
    refMap,
    buffers,
    dropGifState: dropTabFromGifState,
    host:         globalThis as LifecycleHost,
    navTombstone,
});

// ─────────────────────────── page-world CSP-bypass bootstrap ─────────────────
// The legacy content-script bootstrap (inline <script> tag injected by
// `src/extension/shims/index.ts`) is silently blocked by page CSP on strict
// sites (github.com `script-src github.githubassets.com`, MDN hash-only
// allowlists, etc.) — Safari does NOT exempt `safari-web-extension://` URLs
// from page CSP. This wires the AUGMENT path: on `tabs.onUpdated` with
// status='complete' for http(s) tabs, request executeScript({world:'MAIN'})
// to inject `page-world.js` with extension authority (bypasses page CSP).
//
// The bundle's `Symbol.for(...)` install markers (`shims/console.ts`,
// `shims/network.ts`) make co-existence with the legacy path idempotent:
// whichever path arrives second short-circuits. See `./inject-page-world.ts`
// for the full rationale.
if(browserApi !== undefined) {
    // `installPageWorldShim` is a stub in the tree; `tools/build-extension.ts`
    // swaps in a generated module (kept out of git) whose body is the entire
    // `page-world.js` IIFE pasted verbatim (see `./page-world-fn.ts`). The
    // runtime serialises the function via `.toString()` and re-parses it in
    // the target tab's MAIN world — bypassing page CSP.
    //
    // ProductionBrowserApi already declares `scripting` and `tabs` slots (per
    // dispatch.ts aggregation); InjectBrowserApi is a narrower slice that picks
    // only the methods we call. Width-of-type cast is safe at the runtime layer
    // where the underlying object is the real `browser`/`chrome` API.
    // boundary cast: ProductionBrowserApi → narrower InjectBrowserApi slice; underlying object is the real browser API.
    wirePageWorldInjection({
        browser: browserApi as unknown as InjectBrowserApi,
        func:    installPageWorldShim,
    });
}

// ─────────────────────────── toolbar-action wiring ───────────────────────────
// Registers the `action.onClicked` listener so clicking the Safari toolbar
// button signals the native host to raise the UI window via a Darwin
// notification. The listener must be registered synchronously (top-level,
// before any await) so Safari can wake the non-persistent background page on
// click. `action` and `runtime` are available on the same API surface as the
// rest of `browserApi`.
if(browserApi !== undefined) {
    // boundary cast: ProductionBrowserApi → narrower ToolbarActionBrowserApi slice; underlying object is the real browser API.
    wireToolbarAction(
        browserApi as unknown as ToolbarActionBrowserApi,
        config.nativeMessagingHostName
    );
}

// ─────────────────────────── commit-now triggers ──────────────────────────────
// These listeners force an immediate storage flush (bypassing the debounce
// window) at points where the bg page is about to lose in-flight state:
//   • `tabs.onRemoved` — a tab-close drops refMap + buffer state; the updated
//     (smaller) snapshot must be committed before Safari recycles the tab ID.
//   • `runtime.onSuspend` — Safari is about to unload the bg page. The timer
//     in DebouncedFlusher won't survive the unload, so commitNow() serialises
//     any pending debounced write.
//
// The `bridge.onStatus` disconnect/error trigger is wired above with the
// bridge.onStatus call; it covers the case where the native port drops cleanly
// (e.g. the host binary exits) while the bg page is still alive.

const onSuspendHost = globalThis as {
    browser?: { runtime?: { onSuspend?: { addListener: (cb: () => void) => void } } }
    chrome?:  { runtime?: { onSuspend?: { addListener: (cb: () => void) => void } } }
};
const onSuspend = onSuspendHost.browser?.runtime?.onSuspend
  ?? onSuspendHost.chrome?.runtime?.onSuspend;

if(onSuspend !== undefined) {
    onSuspend.addListener(() => {
        void bufferFlusher?.commitNow();
        void refMapFlusher?.commitNow();
    });
}

// Second tabs.onRemoved listener: flushes storage after the lifecycle listener
// has already cleared the dropped tab's state from the in-memory stores.
//
// ORDERING DEPENDENCY: this listener must be registered AFTER
// `wireTabLifecycleListeners` above so that, within a single `tabs.onRemoved`
// event, the lifecycle listener runs first (clearing refMap + buffer state)
// and this flush listener runs second (persisting the now-smaller snapshot).
// The MV3 service-worker event model dispatches `onRemoved` to listeners in
// FIFO registration order within the same event loop turn, so the order of
// `addListener` calls is load-bearing. Do not reorder these registrations.
const tabsOnRemovedHost = globalThis as {
    browser?: { tabs?: { onRemoved?: { addListener: (cb: (tabId: number) => void) => void } } }
    chrome?:  { tabs?: { onRemoved?: { addListener: (cb: (tabId: number) => void) => void } } }
};
const tabsOnRemovedForFlush = tabsOnRemovedHost.browser?.tabs?.onRemoved
  ?? tabsOnRemovedHost.chrome?.tabs?.onRemoved;

if(tabsOnRemovedForFlush !== undefined) {
    tabsOnRemovedForFlush.addListener(() => {
        void bufferFlusher?.commitNow();
        void refMapFlusher?.commitNow();
    });
}

export { bridge, buffers };
