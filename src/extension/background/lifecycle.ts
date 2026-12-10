/**
 * Tab / navigation lifecycle wiring.
 *
 * Two listeners get registered against the WebExtension API:
 *
 * 1. **`tabs.onRemoved`** — drops the tab's capture buffers and any
 *    gif-recorder state when a tab closes.
 *
 * 2. **`tabs.onUpdated`** — when the top frame's URL changes, drops the
 *    tab's gif-recorder state (a recording started on the previous page
 *    would otherwise keep capturing the new one). Capture buffers are kept —
 *    page-level console / network entries remain interesting through a
 *    navigation. The handler ignores `status='loading'` /
 *    `status='complete'` events that don't carry a `url` change.
 *
 * Element refs need no lifecycle handling: the ref high-water mark is one
 * global number (`src/extension/dom/ref-hwm.ts`), not per tab.
 *
 *    We use `tabs.onUpdated` (covered by the existing `tabs` permission)
 *    so the manifest stays at the minimum permission surface.
 *
 * The listener is split into its own file so unit tests can drive it with
 * stubs without dragging in `background/index.ts`'s import-time bridge
 * bootstrap.
 */

/** Subset of `browser.tabs.onRemoved` we depend on. */
interface TabsOnRemovedHostShape {
    tabs?: {
        onRemoved?: {
            addListener: (cb: (tabId: number) => void) => void
        }
        onUpdated?: {
            addListener: (cb: (tabId: number, changeInfo: { url?: string }, tab?: unknown) => void) => void
        }
    }
}

/**
 * Slice of {@link BufferStore} we drop. Typed loosely so tests can pass a
 * minimal stub without constructing a full store.
 */
export interface DroppableBufferStore {
    dropTab(tabId: number): void
}

/** Aggregate global host shape. Mirrors `browser` / `chrome` / `globalThis`. */
export interface LifecycleHost extends TabsOnRemovedHostShape {
    browser?: TabsOnRemovedHostShape
    chrome?:  TabsOnRemovedHostShape
}

interface LifecycleDeps {
    buffers:       DroppableBufferStore
    /**
     * Optional gif-creator state dropper. Wired in production to keep
     * `gif_creator` recording state from leaking when a tab closes or
     * navigates away — without it, a forgotten recording can retain up to
     * {@link MAX_FRAMES} screenshots in memory until the service worker
     * restarts. Optional so unit tests that don't care about gif-state can
     * omit it. Inlined as a function signature (rather than a named type
     * alias) so knip can follow the reference; an exported alias used only
     * inside this non-exported `LifecycleDeps` reads as "unused exported
     * type" to knip's reachability analysis.
     */
    dropGifState?: (tabId: number) => void
    host:          LifecycleHost
}

/**
 * Wire the tab-removed / tab-updated listeners against the host.
 *
 * No-ops silently when the host doesn't expose the API (e.g. unit-test
 * environments without a polyfill). The function is idempotent only insofar
 * as the underlying `addListener` accepts repeated calls; production calls
 * it exactly once during background-script init.
 */
/** Resolve the onRemoved event from whichever browser global is available. */
function resolveOnRemoved(host: LifecycleDeps['host']) {
    return host.browser?.tabs?.onRemoved
      ?? host.chrome?.tabs?.onRemoved
      ?? host.tabs?.onRemoved;
}

/** Resolve the onUpdated event from whichever browser global is available. */
function resolveOnUpdated(host: LifecycleDeps['host']) {
    return host.browser?.tabs?.onUpdated
      ?? host.chrome?.tabs?.onUpdated
      ?? host.tabs?.onUpdated;
}

export function wireTabLifecycleListeners(deps: LifecycleDeps): void {
    const { host, buffers, dropGifState } = deps;
    const onRemoved = resolveOnRemoved(host);
    if(onRemoved !== undefined) {
        onRemoved.addListener((tabId: number) => {
            buffers.dropTab(tabId);
            // Drop any gif_creator recorder state. A tab-close on a tab that
            // was actively recording would otherwise leave the timer ticking
            // and the frames array (up to MAX_FRAMES * ~500 KB) resident in
            // the service worker until process restart.
            dropGifState?.(tabId);
        });
    }
    const onUpdated = resolveOnUpdated(host);
    if(onUpdated !== undefined) {
        onUpdated.addListener((tabId: number, changeInfo: { url?: string }) => {
            // Only act when the URL actually changed. `tabs.onUpdated` is
            // chatty — it fires multiple times per navigation for status
            // transitions (`loading` / `complete`) that don't carry a `url`.
            // The new page is a different recording context: a `gif_creator`
            // recording started against the previous URL would otherwise keep
            // capturing the new page's frames into the prior session's
            // buffer.
            if(typeof changeInfo.url === 'string') {
                dropGifState?.(tabId);
            }
        });
    }
}
