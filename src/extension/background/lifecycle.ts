/**
 * Tab / navigation lifecycle wiring.
 *
 * Two listeners get registered against the WebExtension API:
 *
 * 1. **`tabs.onRemoved`** — drops both the per-tab ref-map state and the
 *    per-tab capture buffers when a tab closes. Without this, Safari's
 *    tab-id recycling lets a fresh tab inherit `ref_id`s allocated against
 *    the closed tab; the model could click `ref_42` thinking it's still on
 *    the original page when the same integer now points at a completely
 *    different site (the upstream review flagged a "Logout" hijack scenario
 *    as the practical worst-case).
 *
 * 2. **`tabs.onUpdated`** — drops the per-tab ref-map (but not the capture
 *    buffers — page-level console / network entries remain interesting
 *    through a navigation) when the top frame's URL changes. Same-tab
 *    navigation replaces the DOM and the page-world WeakMap registry, so
 *    every `inj_<N>` key allocated earlier is gone; resolving an old
 *    `ref_id` would return `element-not-found` at best or, on same-URL
 *    navigations, hit a coincidentally-similar element on the new page.
 *
 *    We use `tabs.onUpdated` (covered by the existing `tabs` permission)
 *    so the manifest stays at the minimum permission surface — Apple App
 *    Store reviewers favor that, and `tabs.onUpdated` covers the same
 *    scenarios:
 *      - Top-frame navigation: fires with `changeInfo.url` set → cleared.
 *      - Subframe navigation:  does NOT fire → not cleared. Correct,
 *        because refs are scoped to top-frame elements via
 *        `document.querySelector` (subframe DOM is its own document).
 *      - Tab close: handled by `tabs.onRemoved` below; orthogonal.
 *    The handler ignores `status='loading'` / `status='complete'` events
 *    that don't carry a `url` change — those don't replace the DOM.
 *
 * The listener is split into its own file so unit tests can drive it with
 * stubs without dragging in `background/index.ts`'s import-time bridge
 * bootstrap.
 */

import type { RefMap } from '../../shared';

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
    refMap:        Pick<RefMap, 'clearTab'>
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
export function wireTabLifecycleListeners(deps: LifecycleDeps): void {
    const { host, refMap, buffers, dropGifState } = deps;
    const onRemoved = host.browser?.tabs?.onRemoved
      ?? host.chrome?.tabs?.onRemoved
      ?? host.tabs?.onRemoved;
    if(onRemoved !== undefined) {
        onRemoved.addListener((tabId: number) => {
            refMap.clearTab(tabId);
            buffers.dropTab(tabId);
            // Drop any gif_creator recorder state. A tab-close on a tab that
            // was actively recording would otherwise leave the timer ticking
            // and the frames array (up to MAX_FRAMES * ~500 KB) resident in
            // the service worker until process restart.
            dropGifState?.(tabId);
        });
    }
    const onUpdated = host.browser?.tabs?.onUpdated
      ?? host.chrome?.tabs?.onUpdated
      ?? host.tabs?.onUpdated;
    if(onUpdated !== undefined) {
        // Note: SPA navigations via history.pushState do not fire changeInfo.url.
        // Stale refs from before the pushState will fail at use-time with InvalidRefError —
        // graceful degradation, but the model may need to re-call read_page/find after a SPA route change.
        // See docs/PROTOCOL.md "Limitations" for the full caller-facing description.
        onUpdated.addListener((tabId: number, changeInfo: { url?: string }) => {
            // Only clear when the URL actually changed. `tabs.onUpdated` is
            // chatty — it fires multiple times per navigation for status
            // transitions (`loading` / `complete`) that don't carry a `url`.
            // Those transitions don't replace the DOM, so the existing ref
            // map remains valid; only the URL-change event marks a fresh
            // document.
            if(typeof changeInfo.url === 'string') {
                refMap.clearTab(tabId);
                // Same reasoning as for ref-map: the new page is a different
                // recording context. A `gif_creator` recording started against
                // the previous URL would otherwise keep capturing the new
                // page's frames into the prior session's buffer.
                dropGifState?.(tabId);
            }
        });
    }
}
