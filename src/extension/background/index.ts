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
 * `{ name, userInfo }`. `NativePort.handleRawMessage` unwraps this shape
 * before handing off to `parseEnvelope`. Responses are sent back via
 * `port.postMessage`, which `SafariWebExtensionHandler.beginRequest` in the
 * .appex forwards to the mailbox.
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
import { dropTabFromGifState } from '../capture';
import { refMap } from '../dom';
import type { DrainSource } from '../drains';
import { type AlarmsLike, installBridgeAlarms } from '../bridge';
import { attachShimListener, BufferStore, type RuntimeOnMessageLike } from './buffers';
import { setupBridge } from './connect';
import { buildProductionRegistry, dispatch, type ProductionBrowserApi } from './dispatch';
import { type LifecycleHost, wireTabLifecycleListeners } from './lifecycle';

// DEFERRED (T12): refMap, BufferStore, and gif-recorder state are in-memory
// and are lost when the bg page is unloaded. Migrate to the Storage API so
// that partial state (captured console/network buffers, ref_id allocations)
// survives idle-unload cycles. Phase 1 smoke test (tabs_context_mcp) does
// not exercise these.

// DEFERRED (T11): setTimeout/setInterval in bridge/reconnect.ts,
// capture/gif-creator.ts, and capture/computer.ts will not survive bg-page
// unloads. Migrate to `browser.alarms` for reconnect scheduling and rethink
// the gif/computer timer model. Phase 1 does not exercise these paths.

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

// DEFERRED (T12): BufferStore is recreated fresh on every bg-page load.
// Console and network entries captured before an idle-unload are lost.
// Acceptable for Phase 1; migrate to Storage API for T12.
const buffers = new BufferStore({
    console: config.maxConsoleBufferPerTab,
    network: config.maxNetworkBufferPerTab,
});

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

// DEFERRED (T12): refMap is recreated fresh on every bg-page load. Ref IDs
// allocated in a previous load are lost; the host would need to re-query them.
// Acceptable for Phase 1. Migrate to Storage API for T12.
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
// arrive here (via `SFSafariApplication.dispatchMessage` which wraps the
// envelope as `{ name, userInfo }` — unwrapped by `NativePort.handleRawMessage`).
// Responses are sent back via `bridge.postMessage`, which
// `SafariWebExtensionHandler.beginRequest` in the .appex forwards to the mailbox.
//
// DEFERRED (T11): bridge internals use setTimeout for heartbeat and reconnect
// scheduling. These timers are lost when the bg page is unloaded. The
// heartbeat will lapse, but that is acceptable for Phase 1 — the host has
// its own timeout. Migrate to `browser.alarms` for T11.

const bridge = setupBridge();

bridge.onMessage((env) => {
    void dispatch(env, (response) => {
        bridge.postMessage(response);
    }, registry === undefined ? {} : { registry });
});

bridge.onStatus(() => {
    // TODO: wire status changes to the structured logger.
});

bridge.connect();

// Wire alarm-based heartbeat and reconnect scheduling. The `alarms` API
// survives bg-page idle-unload cycles; `setTimeout`-based scheduling
// (still present in the bridge for short backoffs) does not.
// Guard: in the Node/test environment neither `browser` nor `chrome` is
// present, so `browserApi` is undefined and we skip alarm registration.
const alarmsCandidate = (globalThis as {
    browser?: { alarms?: AlarmsLike }
    chrome?:  { alarms?: AlarmsLike }
}).browser?.alarms ?? (globalThis as { chrome?: { alarms?: AlarmsLike } }).chrome?.alarms;

if(alarmsCandidate !== undefined) {
    installBridgeAlarms({ alarms: alarmsCandidate, bridge });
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
wireTabLifecycleListeners({
    refMap,
    buffers,
    dropGifState: dropTabFromGifState,
    host:         globalThis as LifecycleHost,
});

export { bridge, buffers };
