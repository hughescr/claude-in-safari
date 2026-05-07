/**
 * Background service-worker entry point.
 *
 * Manifest V3 service workers run this file at module load. The work here
 * must be:
 *   1. Side-effect-free at the top level beyond constructing the bridge —
 *      Safari kills idle workers and reloads them; heavy import-time work
 *      magnifies that cost.
 *   2. Resilient to repeated reloads: bridge state is recreated from scratch
 *      every time, never persisted in the worker's globals.
 *
 * Per-tool handler wiring is *not* in this file; it belongs to P6's handler
 * module which mutates the dispatch registry at composition time.
 */

import { loadConfig } from '../../config';
import { dropTabFromGifState } from '../capture';
import { refMap } from '../dom';
import type { DrainSource } from '../drains';
import { attachShimListener, BufferStore, type RuntimeOnMessageLike } from './buffers';
import { setupBridge } from './connect';
import { buildProductionRegistry, dispatch, type ProductionBrowserApi } from './dispatch';
import { type LifecycleHost, wireTabLifecycleListeners } from './lifecycle';

const bridge = setupBridge();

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
const registry = browserApi === undefined
    ? undefined
    : buildProductionRegistry({ browser: browserApi, refMap, drainSource });

bridge.onMessage((env) => {
    void dispatch(env, (response) => {
        bridge.postMessage(response);
    }, registry === undefined ? {} : { registry });
});

bridge.onStatus(() => {
    // P5/P6 will route status changes through the structured logger.
});

bridge.connect();

const onMessageHost = globalThis as { browser?: { runtime?: { onMessage?: RuntimeOnMessageLike } }, chrome?: { runtime?: { onMessage?: RuntimeOnMessageLike } } };
const onMessage = onMessageHost.browser?.runtime?.onMessage ?? onMessageHost.chrome?.runtime?.onMessage;
if(onMessage !== undefined) {
    attachShimListener(buffers, onMessage);
}

// Drop ref-map, capture-buffer, and gif-recorder state on tab close / same-
// tab navigation. Without these listeners, Safari's tab-id recycling lets
// stale `ref_id`s resolve against newly-opened tabs (the model could click
// `ref_42` and hit a button on a different site entirely). Same-tab navigation
// is detected via `tabs.onUpdated` (`changeInfo.url` set) — this keeps the
// manifest at minimum permissions. The gif-recorder dropper additionally
// keeps a forgotten recording from accreting frames after the tab it targeted
// went away (its 6000-frame * ~500 KB worst-case buffer would otherwise live
// until the service worker restarts). See `./lifecycle.ts` for the full
// reasoning.
wireTabLifecycleListeners({
    refMap,
    buffers,
    dropGifState: dropTabFromGifState,
    host:         globalThis as LifecycleHost,
});

export { bridge, buffers };
