/**
 * Page-world injected helpers for the `computer` tool's DOM-side actions.
 *
 * Each function gets serialized into the page via `executeScript({ func,
 * args })` and must coerce defensively (the page world's globals can be
 * anything). The event helpers they call live in `./synthetic-events.ts`;
 * the build's inline-injected-helpers transform pastes them into each
 * function's body, so the serialized function is self-contained.
 *
 * ## Modifier key support
 *
 * All pointer/mouse-emitting functions accept an optional `modifiers` string
 * in "key+key" format (e.g. "cmd+shift"), parsed by `parseModifiers`.
 *
 * ## isTrusted caveat
 *
 * All events dispatched here have `isTrusted: false`. Sites that gate on
 * `event.isTrusted` (anti-bot protections, native-menu triggers) may not
 * respond. Keyboard (`type`, `key`) continues to use native CGEvent via the
 * Swift bridge and remains `isTrusted: true`.
 *
 * ## Refs
 *
 * The ref-bearing functions run in the ISOLATED world and look the ref up
 * with the page's ref registry (`globalThis.__csc_ref_registry__v3`, installed
 * by `installRefRegistry`; see `src/shared/refs.ts`). With no registry on the
 * page no ref was ever issued there, so the ref is not found.
 */

import type { RefLookup, RefRegistryHost } from '../../shared';
import {
    type ClickKind,
    type InjectedClickDefaults,
    type ViewportSize,
    clickDownInit,
    dispatchClickSequence,
    dispatchHoverEntry,
    mouseEventInit,
    pointerEventCtor,
    pointerEventInit,
    viewportMiss
} from './synthetic-events';

export type { InjectedClickDefaults } from './synthetic-events';

export interface InjectedScrollArgs {
    direction:  'up' | 'down' | 'left' | 'right'
    amount:     number
    /** Optional anchor — pixel coordinates from the viewport top-left. */
    x?:         number
    y?:         number
    /** Optional modifier keys in "key+key" format, e.g. "cmd+shift". */
    modifiers?: string
}

export interface InjectedScrollResult {
    scrolledX:        number
    scrolledY:        number
    /** Set, and nothing done, when the anchor is outside the viewport. */
    outsideViewport?: ViewportSize
}

/** The scroll offset, in px, of `amount` ticks in `direction`. */
function scrollDelta(direction: InjectedScrollArgs['direction'], amount: number): { dx: number, dy: number } {
    // 100px per "tick" — matches Chrome's WheelEvent default pretty closely.
    const stepPx = 100;
    let dx = 0;
    let dy = 0;
    switch(direction) {
        case 'up': {
            dy = -stepPx * amount;
            break;
        }
        case 'down': {
            dy = stepPx * amount;
            break;
        }
        case 'left': {
            dx = -stepPx * amount;
            break;
        }
        case 'right': {
            dx = stepPx * amount;
            break;
        }
    }
    return { dx, dy };
}

/**
 * The first element from `start` up (stopping below `<body>`) that can scroll
 * in the direction of (`dx`, `dy`), or `null`.
 */
function scrollableAncestor(start: Element | null, dx: number, dy: number): Element | null {
    let el = start;
    while(el !== null && el !== globalThis.document.body) {
        const style = globalThis.getComputedStyle(el);
        const overflowY = style.overflowY;
        const overflowX = style.overflowX;
        const canScrollY = (overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight;
        const canScrollX = (overflowX === 'auto' || overflowX === 'scroll') && el.scrollWidth > el.clientWidth;
        if((dy !== 0 && canScrollY) || (dx !== 0 && canScrollX)) {
            return el;
        }
        el = el.parentElement;
    }
    return null;
}

/**
 * Scroll the page (or a sub-scroller under the optional anchor) by
 * `amount * 100px` in `direction`. Also dispatches a `WheelEvent` at the
 * anchor point so page listeners that intercept wheel events are notified
 * (even when no visual scrolling occurs because the page is already at the
 * boundary).
 */
export function scrollInjected(args: InjectedScrollArgs): InjectedScrollResult {
    const win = globalThis;
    if(typeof args.x === 'number' && typeof args.y === 'number') {
        const outsideViewport = viewportMiss([[args.x, args.y]]);
        if(outsideViewport !== undefined) {
            return { scrolledX: 0, scrolledY: 0, outsideViewport };
        }
    }
    const { dx, dy } = scrollDelta(args.direction, args.amount);

    const cx = typeof args.x === 'number' ? args.x : win.innerWidth / 2;
    const cy = typeof args.y === 'number' ? args.y : win.innerHeight / 2;

    // Dispatch WheelEvent at the anchor point so page scroll-listeners fire.
    let wheelTarget: Element | null = null;
    if(typeof args.x === 'number' && typeof args.y === 'number') {
        wheelTarget = globalThis.document.elementFromPoint(args.x, args.y);
    }
    const wheelEl = wheelTarget ?? globalThis.document.documentElement;
    const WheelEventCtor: typeof WheelEvent | undefined
        = typeof globalThis.WheelEvent === 'function' ? globalThis.WheelEvent : undefined;
    if(WheelEventCtor !== undefined) {
        wheelEl.dispatchEvent(new WheelEventCtor('wheel', {
            ...mouseEventInit(cx, cy, args.modifiers),
            deltaX:    dx,
            deltaY:    dy,
            deltaMode: 0, // DOM_DELTA_PIXEL
        }));
    }

    // Also imperatively scroll so it works even when no wheel listener exists.
    if(typeof args.x === 'number' && typeof args.y === 'number') {
        // The first scrollable ancestor of the hit, if any.
        const scroller = scrollableAncestor(globalThis.document.elementFromPoint(args.x, args.y), dx, dy);
        if(scroller !== null) {
            scroller.scrollBy({ left: dx, top: dy, behavior: 'auto' });
            return { scrolledX: dx, scrolledY: dy };
        }
    }
    win.scrollBy({ left: dx, top: dy, behavior: 'auto' });
    return { scrolledX: dx, scrolledY: dy };
}

export interface InjectedScrollToArgs {
    /**
     * Ref number (`N` of `ref_N`). Looked up in the ISOLATED-world registry
     * `globalThis.__csc_ref_registry__v3` (see `src/shared/refs.ts`), never
     * via `querySelector`.
     */
    ref: number
}

export interface InjectedScrollToResult {
    scrolled: boolean
    /**
     * `'element-not-found'` / `'disconnected'` when the ref did not resolve;
     * the handler maps it to `ref_stale` or `ref_unknown`.
     */
    reason?:  'element-not-found' | 'disconnected'
    /** The registry's counter (highest number it has issued). */
    counter:  number
}

/**
 * ISOLATED-world: look `args.ref` up in the ref registry and scroll the
 * element into view.
 *
 * Self-contained for `executeScript({func})` serialization. With no registry
 * on the page no ref was ever issued there, so the ref is not found.
 */
export function scrollToInjected(args: InjectedScrollToArgs): InjectedScrollToResult {
    const registry = (globalThis as RefRegistryHost).__csc_ref_registry__v3;
    const counter = registry?.counter ?? 0;
    const hit: RefLookup = registry?.elementForRef(args.ref) ?? { reason: 'element-not-found' };
    if('reason' in hit) {
        return { scrolled: false, reason: hit.reason, counter };
    }
    hit.el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    return { scrolled: true, counter };
}

export interface InjectedHoverArgs {
    /**
     * Optional ref number for ref-based hover. When set, the function runs in
     * ISOLATED to look the ref up in the registry. When unset, the call runs
     * in MAIN and uses `(x,y)` + `elementFromPoint` instead (and never touches
     * the registry: creating it in MAIN would expose it to the page).
     */
    ref?:       number
    x?:         number
    y?:         number
    /** Optional modifier keys in "key+key" format, e.g. "cmd+shift". */
    modifiers?: string
}

export interface InjectedHoverResult {
    hovered:          boolean
    /**
     * `'element-not-found'` / `'disconnected'` when the ref-bearing variant's
     * lookup misses (the handler maps those to `ref_stale` / `ref_unknown`);
     * `'element-not-found'` also when a coordinate hits nothing.
     */
    reason?:          string
    /** The registry's counter; ref-bearing variant only. */
    counter?:         number
    /** Set, and nothing dispatched, when the coordinate is outside the viewport. */
    outsideViewport?: ViewportSize
}

/**
 * Synthetic-event hover. Dispatches a full pointer/mouse enter+move sequence
 * to the resolved element:
 *   pointerover → pointerenter → pointermove → mouseover → mouseenter → mousemove
 *
 * Does NOT trigger native CSS `:hover` rules — the browser doesn't apply
 * hover state from synthesized events (`isTrusted: false`).
 */
export function hoverInjected(args: InjectedHoverArgs): InjectedHoverResult {
    let el: Element | null = null;
    let cx = 0;
    let cy = 0;
    let counter: number | undefined;
    if(typeof args.ref === 'number') {
        // Only the ref path (ISOLATED world) reads the registry; the
        // coordinate path runs in MAIN, where there is none.
        const registry = (globalThis as RefRegistryHost).__csc_ref_registry__v3;
        counter = registry?.counter ?? 0;
        const hit: RefLookup = registry?.elementForRef(args.ref) ?? { reason: 'element-not-found' };
        if('reason' in hit) {
            return { hovered: false, reason: hit.reason, counter };
        }
        el = hit.el;
        el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
        const rect = el.getBoundingClientRect();
        cx = Math.round(rect.left + rect.width / 2);
        cy = Math.round(rect.top + rect.height / 2);
    } else if(typeof args.x === 'number' && typeof args.y === 'number') {
        cx = args.x;
        cy = args.y;
        const outsideViewport = viewportMiss([[cx, cy]]);
        if(outsideViewport !== undefined) {
            return { hovered: false, outsideViewport };
        }
        el = globalThis.document.elementFromPoint(cx, cy);
    }
    if(el === null) {
        return { hovered: false, reason: 'element-not-found' };
    }

    dispatchHoverEntry(el, { ...mouseEventInit(cx, cy, args.modifiers), button: 0, buttons: 0 }, pointerEventCtor());
    return counter === undefined ? { hovered: true } : { hovered: true, counter };
}

export interface InjectedClickArgs {
    /** Click variant. Maps to a specific MouseEvent type / detail count. */
    kind:       ClickKind
    /**
     * Ref number (`N` of `ref_N`) of the click target, looked up in the
     * ISOLATED-world ref registry, never via `querySelector`.
     */
    ref:        number
    /** Optional modifier keys in "key+key" format, e.g. "cmd+shift". */
    modifiers?: string
}

export interface InjectedClickResult {
    clicked:     boolean
    /** Element bounding-rect center in viewport coordinates, [x, y]. */
    coordinate?: readonly [number, number]
    /**
     * `false` when the resolved element has a zero-area bounding rect (e.g.
     * `display: none`, detached, collapsed). Events were still dispatched so
     * synthetic listeners can fire, but the click is unlikely to have a
     * user-visible effect — callers can warn the model.
     */
    visible?:    boolean
    /**
     * `'element-not-found'` / `'disconnected'` when the ref did not resolve
     * (the handler maps those to `ref_stale` / `ref_unknown`).
     */
    reason?:     string
    /**
     * Per-event `defaultPrevented` flags. Present for every successful click
     * dispatch (`clicked === true`) so the caller can surface
     * cancellation behavior to the model. See {@link InjectedClickDefaults}.
     */
    defaults?:   InjectedClickDefaults
    /** The registry's counter (highest number it has issued). */
    counter:     number
}

/**
 * Synthetic click dispatch (ref-based). Looks the ref up in the registry,
 * scrolls it into view, computes its bounding-rect center, and dispatches a
 * faithful pointer → mouse → click sequence.
 *
 * Event sequence (per action):
 *   - `left`   → pointerover/enter/move → pointerdown, mousedown, focus,
 *                pointerup, mouseup, click
 *   - `right`  → same but contextmenu instead of click; button=2 on the
 *                press, release and contextmenu events, buttons=2 while held
 *   - `double` → full sequence with `detail: 1`, then full sequence with
 *                `detail: 2`, then `dblclick`
 *   - `triple` → full sequence ×1, ×2 + dblclick, ×3
 *
 * Per the UI Events spec, `buttons` carries the pressed-button bitmask only
 * during `pointerdown` / `mousedown`; `pointerup`, `mouseup`, `click`,
 * `contextmenu`, and `dblclick` use `buttons: 0`.
 *
 * Events have `isTrusted: false`. Sites gating on `isTrusted` may not respond.
 */
export function clickInjected(args: InjectedClickArgs): InjectedClickResult {
    // This function only looks refs up, so the counter cannot change below.
    const registry = (globalThis as RefRegistryHost).__csc_ref_registry__v3;
    const counter = registry?.counter ?? 0;
    const hit: RefLookup = registry?.elementForRef(args.ref) ?? { reason: 'element-not-found' };
    if('reason' in hit) {
        return { clicked: false, reason: hit.reason, counter };
    }
    const el = hit.el;
    el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const visible = rect.width > 0 && rect.height > 0;
    const defaults = dispatchClickSequence(el, args.kind, clickDownInit(x, y, args.kind, args.modifiers), true);
    return { clicked: true, coordinate: [x, y], visible, defaults, counter };
}

// --- Coordinate-based click (hit-testing via elementFromPoint) ---

export interface InjectedCoordinateClickArgs {
    kind:       ClickKind
    x:          number
    y:          number
    modifiers?: string
}

export interface InjectedCoordinateClickResult {
    clicked:          boolean
    visible?:         boolean
    defaults?:        InjectedClickDefaults
    reason?:          string
    /** Set, and nothing dispatched, when the coordinate is outside the viewport. */
    outsideViewport?: ViewportSize
}

/**
 * Coordinate-based synthetic click. Hit-tests at (x, y) via
 * `document.elementFromPoint`, then dispatches a faithful pointer/mouse
 * event sequence on the resolved element.
 *
 * If no element is found at the coordinate (whitespace, transparent area),
 * still dispatches on `document.documentElement` — matching real browser
 * behavior where clicks on empty areas hit the root. Returns `clicked: true`
 * always (the click was issued; whether the page responded is indicated by
 * the `defaults` flags).
 *
 * When `elementFromPoint` returns null (hit-test missed), focus is NOT
 * attempted — real browsers don't focus `<html>` on a whitespace click.
 *
 * Per the UI Events spec, `buttons` carries the pressed-button bitmask only
 * during `pointerdown` / `mousedown`; release and click events use `buttons: 0`.
 *
 * Events have `isTrusted: false`. Inline focus-on-mousedown matches the
 * real browser's focus-management behavior for most input elements.
 */
export function coordinateClickInjected(args: InjectedCoordinateClickArgs): InjectedCoordinateClickResult {
    const { x, y } = args;
    const outsideViewport = viewportMiss([[x, y]]);
    if(outsideViewport !== undefined) {
        return { clicked: false, outsideViewport };
    }
    const target = globalThis.document.elementFromPoint(x, y);
    // When elementFromPoint returns null (hit on whitespace/transparent area),
    // dispatch on documentElement to mirror real browser behavior.
    const el = target ?? globalThis.document.documentElement;
    // Track whether the hit-test found a specific element (null = miss).
    const hitFound = target !== null;

    const downInit = clickDownInit(x, y, args.kind, args.modifiers);
    const rect = el.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0;
    // Real browsers don't focus <html> on a whitespace click, so focus only
    // when the hit-test found an element.
    const defaults = dispatchClickSequence(el, args.kind, downInit, hitFound);
    return { clicked: true, visible, defaults };
}

// --- Drag ---

export interface InjectedDragArgs {
    startX:     number
    startY:     number
    endX:       number
    endY:       number
    modifiers?: string
}

export interface InjectedDragResult {
    dragged:          boolean
    /** Set, and nothing dispatched, when either end is outside the viewport. */
    outsideViewport?: ViewportSize
}

/**
 * Synthetic left-click drag. Dispatches:
 *   pointerdown + mousedown at start →
 *   N intermediate pointermove + mousemove steps →
 *   pointerup + mouseup at end
 *
 * Intermediate steps interpolate linearly between start and end (4 steps
 * total including start and end endpoints). This matches the minimum
 * sequence needed by drag-and-drop libraries that listen for at least one
 * `mousemove` between `mousedown` and `mouseup`.
 *
 * Events have `isTrusted: false`.
 */
export function dragInjected(args: InjectedDragArgs): InjectedDragResult {
    const outsideViewport = viewportMiss([[args.startX, args.startY], [args.endX, args.endY]]);
    if(outsideViewport !== undefined) {
        return { dragged: false, outsideViewport };
    }
    const startTarget = globalThis.document.elementFromPoint(args.startX, args.startY);
    const startEl = startTarget ?? globalThis.document.documentElement;
    const endTarget = globalThis.document.elementFromPoint(args.endX, args.endY);
    const endEl = endTarget ?? globalThis.document.documentElement;

    const PointerEventCtor = pointerEventCtor();
    const makeInit = (cx: number, cy: number, btns: number): MouseEventInit => ({
        ...mouseEventInit(cx, cy, args.modifiers),
        button:  0,
        buttons: btns,
    });

    // Mousedown at start.
    const downInit = makeInit(args.startX, args.startY, 1);
    if(PointerEventCtor !== undefined) {
        startEl.dispatchEvent(new PointerEventCtor('pointerdown', pointerEventInit(downInit)));
    }
    startEl.dispatchEvent(new MouseEvent('mousedown', downInit));

    // Intermediate moves (interpolated). buttons=1 while held.
    const STEPS = 4;
    for(let i = 1; i <= STEPS; i++) {
        const t = i / STEPS;
        const mx = args.startX + (args.endX - args.startX) * t;
        const my = args.startY + (args.endY - args.startY) * t;
        const moveInit = makeInit(mx, my, 1);
        if(PointerEventCtor !== undefined) {
            startEl.dispatchEvent(new PointerEventCtor('pointermove', pointerEventInit(moveInit)));
        }
        startEl.dispatchEvent(new MouseEvent('mousemove', moveInit));
    }

    // Mouseup at end. buttons=0 after release.
    const upInit = makeInit(args.endX, args.endY, 0);
    if(PointerEventCtor !== undefined) {
        endEl.dispatchEvent(new PointerEventCtor('pointerup', pointerEventInit(upInit)));
    }
    endEl.dispatchEvent(new MouseEvent('mouseup', { ...upInit, button: 0 }));

    return { dragged: true };
}

export interface InjectedTypeArgs {
    text: string
}

export interface InjectedTypeResult {
    typed:   boolean
    method?: 'execCommand' | 'value-set'
    reason?: string
}

/**
 * Best-effort synthetic typing. Tries `execCommand('insertText')` first
 * (works in contenteditable + most form fields), then falls back to setting
 * `.value` directly on inputs/textareas.
 */
export function typeInjected(args: InjectedTypeArgs): InjectedTypeResult {
    const active = globalThis.document.activeElement;
    if(active === null) {
        return { typed: false, reason: 'no-active-element' };
    }
    // Try execCommand first — works for inputs, textareas, contenteditable.
    // execCommand is deprecated on the standards track but every shipping browser
    // (including Safari 17+) still implements it; the alternative — synthesizing
    // `beforeinput`/`input` events — is even less reliable across frameworks.
    let executed: boolean;
    try {
        // eslint-disable-next-line sonarjs/deprecation -- still the most reliable cross-browser synthetic-typing path
        executed = globalThis.document.execCommand('insertText', false, args.text);
    } catch{
        executed = false;
    }
    if(executed) {
        return { typed: true, method: 'execCommand' };
    }
    if(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        active.value += args.text;
        active.dispatchEvent(new Event('input', { bubbles: true }));
        active.dispatchEvent(new Event('change', { bubbles: true }));
        return { typed: true, method: 'value-set' };
    }
    return { typed: false, reason: 'unsupported-active-element' };
}
