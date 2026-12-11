/**
 * Injected functions for the `computer` tool's coordinate-space reads, which
 * `computer.ts` passes to `executeScript({ func })`:
 *   - {@link refCoordinateInjected} (ISOLATED): a ref's center plus the
 *     viewport's screen origin;
 *   - {@link windowScreenOriginInjected} (ISOLATED): the viewport's screen origin;
 *   - {@link viewportSizeInjected} (ISOLATED): the viewport's size in CSS pixels.
 *
 * Both only read window geometry, which the ISOLATED world shares with the
 * page, so they run there: a page script cannot overwrite `innerWidth` or
 * `outerWidth` for them (it can in MAIN), and they run on pages whose own
 * world is locked down.
 *
 * The helpers they call are pasted into each function's body by the
 * inline-injected-helpers transform (`tools/inline-injected-helpers.ts`).
 *
 * ### Viewport origin
 *
 * `window.screenX/Y` is the screen-space position of the **outer
 * window's** top-left corner (the title bar / native chrome). Adding
 * a viewport `clientY` to `window.screenY` therefore falls short by
 * exactly `outerHeight − innerHeight` (the browser chrome height —
 * tab bar, address bar, bookmarks bar, etc.).
 *
 * The correct viewport Y origin is:
 *   `window.screenY + (window.outerHeight − window.innerHeight)`
 *
 * Empirical (maximised Safari 26):
 *   screenY=39, outerHeight=1290, innerHeight=1238 → viewportOriginY=91
 *   real event.screenY for clientY=613: 704 = 91 + 613 ✓
 *
 * X is analogous (`screenX + outerWidth − innerWidth`); on macOS
 * Safari there is no left/right browser chrome so the X inset is 0,
 * but we compute it correctly for completeness.
 *
 * No dpr scaling: `screenX/Y`, `outerWidth/Height`, and
 * `innerWidth/Height` are all in CSS px / logical points. `CGEvent`
 * consumes logical points. Do NOT multiply by `devicePixelRatio`.
 */

import type { RefLookup, RefRegistryHost } from '../../shared';
import { type ViewportSize, viewportMiss, viewportOrigin } from './synthetic-events';

/** Page-world result from {@link refCoordinateInjected} / {@link windowScreenOriginInjected}. */
export interface RefCoordinateResult {
    found:            boolean
    x?:               number
    y?:               number
    visible?:         boolean
    /** Why a ref did not resolve (`refCoordinateInjected` only). */
    reason?:          'element-not-found' | 'disconnected'
    /** The ref registry's counter (`refCoordinateInjected` only). */
    counter?:         number
    /**
     * The screen-space X origin of the viewport's **top-left corner**
     * (not the outer window's top-left corner). Computed in the page
     * world as `window.screenX + (window.outerWidth - window.innerWidth)`.
     * On Safari with no left/right chrome (which is always the case on
     * macOS Safari — all chrome is at the top), this equals
     * `window.screenX` exactly. Kept general so right-sidebar or detached
     * toolbar layouts continue to work without code changes.
     *
     * Omitted only when the page is cross-origin-locked-down enough to
     * hide the window geometry properties — the resolve hop treats that
     * as a fatal failure since there's no sandbox-compatible fallback.
     */
    screenX?:         number
    /**
     * The screen-space Y origin of the viewport's **top-left corner**
     * (not the outer window's top-left corner). Computed in the page
     * world as `window.screenY + (window.outerHeight - window.innerHeight)`.
     * This accounts for all browser chrome at the top of the window
     * (tab bar, address bar, bookmarks bar, etc.) so that adding
     * `clientY` to this value yields the true screen Y of the pointer.
     *
     * Empirical verification (single maximised Safari 26 window):
     *   window.screenY=39, outerHeight=1290, innerHeight=1238 → screenY=91
     *   A real human click at clientY=613 recorded event.screenY=704
     *   704 = 91 + 613 ✓
     */
    screenY?:         number
    /**
     * `windowScreenOriginInjected` only: set, with no origin, when one of
     * the points to translate is outside the viewport.
     */
    outsideViewport?: ViewportSize
}

/** Page-world result from {@link viewportSizeInjected}. */
export interface ViewportSizeResult {
    /**
     * The target tab's viewport size in CSS pixels. Omitted when the page
     * world doesn't expose a usable size — the caller then uses the capture
     * as it is.
     */
    viewport?: ViewportSize
}

/**
 * The viewport's screen-space top-left origin (see the file header), or
 * `undefined` when the page world is cross-origin-locked down enough to hide
 * the window geometry properties.
 */
function windowViewportOrigin(): { screenX: number, screenY: number } | undefined {
    const w = globalThis.window;
    if(
        typeof w.screenX !== 'number'
        || typeof w.screenY !== 'number'
        || typeof w.outerWidth !== 'number'
        || typeof w.outerHeight !== 'number'
        || typeof w.innerWidth !== 'number'
        || typeof w.innerHeight !== 'number'
    ) {
        return undefined;
    }
    const origin = viewportOrigin();
    return { screenX: origin.x, screenY: origin.y };
}

/**
 * Inject-into-page-world: report the **viewport's** screen-space
 * top-left origin for the target tab's window. No element resolution.
 * The shared {@link RefCoordinateResult} shape carries `found: true`
 * as a no-op sentinel (the type wasn't worth splitting for one field).
 *
 * If the page-world is cross-origin-locked down enough to hide the
 * window geometry properties, we omit them; Swift propagates a
 * `permission_denied`-style failure rather than guessing.
 *
 * `args.points` are the viewport points the caller will translate (the
 * click / hover / scroll point, both ends of a drag): when one is outside
 * the viewport the result carries `outsideViewport` and no origin, so no
 * screen point is ever produced for it.
 */
export function windowScreenOriginInjected(args: { points: [number, number][] }): RefCoordinateResult {
    const outsideViewport = viewportMiss(args.points);
    if(outsideViewport !== undefined) {
        return { found: true, outsideViewport };
    }
    const origin = windowViewportOrigin();
    if(origin === undefined) {
        return { found: true };
    }
    return { found: true, screenX: origin.screenX, screenY: origin.screenY };
}

/**
 * Inject-into-page-world: read the target tab's viewport size,
 * `window.innerWidth` × `window.innerHeight` in CSS pixels.
 *
 * `captureVisibleTab` returns the capture at Safari's own resolution, which
 * is not always the viewport's times `devicePixelRatio`; the size of the
 * capture over this size is the scale `computer.screenshot` resamples by and
 * `computer.zoom` maps its region by (see `screenshot-scale.ts`).
 *
 * Returns `{ viewport }` only when both are finite positive numbers; any
 * other reading is reported as `{}` so the caller uses the capture as it is
 * (and says so in the result's `imageScale`). Runs in the ISOLATED world, as
 * the file header says.
 */
export function viewportSizeInjected(): ViewportSizeResult {
    const width: unknown = globalThis.innerWidth;
    const height: unknown = globalThis.innerHeight;
    if(typeof width !== 'number' || typeof height !== 'number') {
        return {};
    }
    if(!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return {};
    }
    return { viewport: { width, height } };
}

/**
 * Inject-into-ISOLATED-world: look the ref up in the registry, scroll
 * it into view, return its bounding-rect center in viewport CSS pixels
 * PLUS the **viewport's** screen-space top-left origin (omitted when the
 * page hides the window geometry) so the dispatcher can translate to
 * screen coordinates in a single hop.
 */
export function refCoordinateInjected(args: { ref: number }): RefCoordinateResult {
    const origin = windowViewportOrigin();
    const screenX = origin?.screenX;
    const screenY = origin?.screenY;
    // The page's ref registry (`installRefRegistry`). With none, no ref was
    // ever issued in this document, so the ref is not found.
    const registry = (globalThis as RefRegistryHost).__csc_ref_registry__v3;
    const counter = registry?.counter ?? 0;
    const hit: RefLookup = registry?.elementForRef(args.ref) ?? { reason: 'element-not-found' };
    if('reason' in hit) {
        return { found: false, reason: hit.reason, screenX, screenY, counter };
    }
    const el = hit.el;
    el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0;
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    return { found: true, x, y, visible, screenX, screenY, counter };
}
