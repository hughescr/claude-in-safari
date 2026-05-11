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
 * page after idle periods. When the host calls `SFSafariApplication.dispatchMessage`,
 * Safari wakes the bg page and delivers the payload via `browser.runtime.onMessage`.
 * To ensure Safari knows to wake the page for these events, we register a
 * top-level `runtime.onMessage` listener **before** any async work.
 *
 * ## Message dispatch paths
 *
 * Two paths deliver envelopes to the bg page:
 *
 * 1. **`runtime.onMessage` (primary — dispatchMessage path)**:
 *    The host calls `SFSafariApplication.dispatchMessage`, which delivers the
 *    `tool_request` envelope via `browser.runtime.onMessage`. The bg page
 *    dispatches it and responds via `chrome.runtime.sendNativeMessage`, which
 *    triggers `SafariWebExtensionHandler.beginRequest` in the .appex and forwards
 *    the `tool_response` to the mailbox.
 *
 * 2. **`port.onMessage` (secondary — connectNative bridge path)**:
 *    The `ReconnectingBridge` maintains a `connectNative` port for hello/heartbeat
 *    traffic and as a fallback dispatch path. When the port is open, tool_requests
 *    arriving on it are dispatched the same way. This path is less reliable for
 *    non-persistent bg pages (the port tears down on unload), but it provides a
 *    heartbeat mechanism that lets the host detect extension liveness.
 *
 * Per-tool handler wiring is *not* in this file; it belongs to P6's handler
 * module which mutates the dispatch registry at composition time.
 */

import { loadConfig } from '../../config';
import { parseEnvelope, type ToolResponse } from '../../shared';
import { dropTabFromGifState } from '../capture';
import { refMap } from '../dom';
import type { DrainSource } from '../drains';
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

// ─────────────────────── runtime.onMessage dispatch path ─────────────────────
//
// This listener is registered synchronously so Safari knows to wake the bg
// page when a `dispatchMessage` tool_request arrives from the host app.
//
// Delivery model: the host calls
//   SFSafariApplication.dispatchMessage(withName: "tool_request", userInfo: envelope)
// Safari delivers the `userInfo` payload as the `message` argument here.
//
// Response model: we call `chrome.runtime.sendNativeMessage` with the
// `tool_response` envelope. That triggers `SafariWebExtensionHandler.beginRequest`
// in the .appex, which calls `client.send(envelope)`, which the Swift host
// receives via `mailbox.awaitResponse(id:)`.

/**
 * Shape of the `chrome.runtime.sendNativeMessage` function we depend on.
 * Typed locally to avoid importing heavyweight `@types/chrome` just for this
 * one call site.
 */
type SendNativeMessageFn = (
    hostName: string,
    message:  unknown,
    callback: (response?: unknown) => void
) => void;

/**
 * Narrow slice of `globalThis` we read to find `sendNativeMessage`. Both
 * the polyfill path (`browser.runtime`) and the raw path (`chrome.runtime`)
 * are checked.
 */
interface RuntimeWithSendNative {
    browser?: { runtime?: { sendNativeMessage?: SendNativeMessageFn } }
    chrome?:  { runtime?: { sendNativeMessage?: SendNativeMessageFn } }
}

function resolveSendNativeMessage(): SendNativeMessageFn | undefined {
    const root = globalThis as RuntimeWithSendNative;
    return root.browser?.runtime?.sendNativeMessage
      ?? root.chrome?.runtime?.sendNativeMessage;
}

/**
 * Build the sendFn for the `runtime.onMessage` dispatch path.
 * Sends the `tool_response` envelope back to the Swift host via
 * `sendNativeMessage`, which delivers it through `SafariWebExtensionHandler`
 * → `MailboxClient.send` → `IPCMailbox.deliver`.
 *
 * Returns `undefined` when `sendNativeMessage` is not available (test
 * environment or misconfigured extension).
 */
function makeSendNativeMessageSendFn(
    hostName: string
): ((env: ToolResponse) => void) | undefined {
    const sendNativeMessage = resolveSendNativeMessage();
    if(sendNativeMessage === undefined) {
        return undefined;
    }
    return (env) => {
        sendNativeMessage(hostName, env, (_response) => {
            // The .appex returns a null-result ack; we don't need it.
        });
    };
}

const onMessageHost = globalThis as {
    browser?: { runtime?: { onMessage?: RuntimeOnMessageLike } }
    chrome?:  { runtime?: { onMessage?: RuntimeOnMessageLike } }
};
const onMessage = onMessageHost.browser?.runtime?.onMessage
  ?? onMessageHost.chrome?.runtime?.onMessage;

if(onMessage !== undefined) {
    // Register the top-level listener BEFORE any async work so Safari knows
    // to wake this page when a `dispatchMessage` tool_request arrives.
    //
    // The listener handles two message categories:
    //   1. tool_request envelopes from dispatchMessage → dispatch + sendNativeMessage
    //   2. All other messages → fall through (attachShimListener handles shim payloads)
    onMessage.addListener((message, _sender) => {
        // Try to parse the message as a wire envelope. The host encodes the
        // full tool_request envelope as `userInfo` in dispatchMessage; Safari
        // delivers that dict here as `message`.
        let env;
        try {
            env = parseEnvelope(message);
        } catch{
            // Not an envelope — the shim listener (registered below) handles
            // content-script capture payloads. No sync response needed.
            return;
        }

        // Only handle tool_request here. hello/heartbeat/tool_response on
        // this path would be unusual; ignore them so the port-based path
        // handles them cleanly.
        if(env.kind !== 'tool_request') {
            return;
        }

        // Dispatch the tool_request. The response goes back to the Swift
        // host via sendNativeMessage → SafariWebExtensionHandler → MailboxClient.
        const sendFn = makeSendNativeMessageSendFn(config.nativeMessagingHostName);
        if(sendFn !== undefined && registry !== undefined) {
            void dispatch(env, sendFn, { registry });
        }
        // Return undefined (not `true`): we do NOT use the synchronous
        // sendResponse callback. The response flows back asynchronously via
        // sendNativeMessage on a separate channel.
    });

    // Shim listener for content-script capture payloads (console/network).
    // Registered after the tool_request listener; both fire for every inbound
    // message, so they handle their respective subsets independently.
    attachShimListener(buffers, onMessage);
}

// ─────────────────────────── connectNative bridge path ───────────────────────
// The bridge maintains a connectNative port for hello/heartbeat traffic. It
// also acts as a secondary dispatch path for tool_requests that arrive on
// the port (rare once the primary runtime.onMessage path is wired).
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
    // P5/P6 will route status changes through the structured logger.
});

bridge.connect();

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
