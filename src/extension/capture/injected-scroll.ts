/**
 * Page-world injected helpers for the `computer` tool's DOM-side actions.
 *
 * Each function is a self-contained body that gets serialized into the page
 * via `executeScript({ func, args })`. They must not close over module-scope
 * symbols and must coerce defensively (the page world's globals can be
 * anything).
 */

export interface InjectedScrollArgs {
    direction: 'up' | 'down' | 'left' | 'right'
    amount:    number
    /** Optional anchor — pixel coordinates from the viewport top-left. */
    x?:        number
    y?:        number
}

export interface InjectedScrollResult {
    scrolledX: number
    scrolledY: number
}

/**
 * Scroll the page (or a sub-scroller under the optional anchor) by
 * `amount * line-height` in `direction`. `amount` is the schema's
 * `scroll_amount` value (1–10).
 */
export function scrollInjected(args: InjectedScrollArgs): InjectedScrollResult {
    const win = globalThis;
    // 100px per "tick" — matches Chrome's WheelEvent default pretty closely.
    const stepPx = 100;
    let dx = 0;
    let dy = 0;
    switch(args.direction) {
        case 'up': {
            dy = -stepPx * args.amount;
            break;
        }
        case 'down': {
            dy = stepPx * args.amount;
            break;
        }
        case 'left': {
            dx = -stepPx * args.amount;
            break;
        }
        case 'right': {
            dx = stepPx * args.amount;
            break;
        }
    }
    if(typeof args.x === 'number' && typeof args.y === 'number') {
        const target = globalThis.document.elementFromPoint(args.x, args.y);
        // Walk up from the hit to find the first scrollable ancestor.
        let el: Element | null = target;
        while(el !== null && el !== globalThis.document.body) {
            const style = win.getComputedStyle(el);
            const overflowY = style.overflowY;
            const overflowX = style.overflowX;
            const canScrollY = (overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight;
            const canScrollX = (overflowX === 'auto' || overflowX === 'scroll') && el.scrollWidth > el.clientWidth;
            if((dy !== 0 && canScrollY) || (dx !== 0 && canScrollX)) {
                el.scrollBy({ left: dx, top: dy, behavior: 'auto' });
                return { scrolledX: dx, scrolledY: dy };
            }
            el = el.parentElement;
        }
    }
    win.scrollBy({ left: dx, top: dy, behavior: 'auto' });
    return { scrolledX: dx, scrolledY: dy };
}

export interface InjectedScrollToArgs {
    selector: string
}

export interface InjectedScrollToResult {
    scrolled: boolean
    reason?:  string
}

/**
 * Scroll the element matching `selector` into view. The element comes from
 * a ref-map lookup performed by the background before injection.
 */
export function scrollToInjected(args: InjectedScrollToArgs): InjectedScrollToResult {
    const el = globalThis.document.querySelector(args.selector);
    if(el === null) {
        return { scrolled: false, reason: 'element-not-found' };
    }
    el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    return { scrolled: true };
}

export interface InjectedHoverArgs {
    /** Optional selector for ref-based hover; falls back to coordinate. */
    selector?: string
    x?:        number
    y?:        number
}

export interface InjectedHoverResult {
    hovered: boolean
    reason?: string
}

/**
 * Synthetic-event hover. Dispatches `mouseover`/`mouseenter` to the resolved
 * element. Does NOT trigger native CSS `:hover` rules — the browser doesn't
 * apply hover state from synthesized events. Documented as a v1 caveat.
 */
export function hoverInjected(args: InjectedHoverArgs): InjectedHoverResult {
    let el: Element | null = null;
    if(typeof args.selector === 'string') {
        el = globalThis.document.querySelector(args.selector);
    } else if(typeof args.x === 'number' && typeof args.y === 'number') {
        el = globalThis.document.elementFromPoint(args.x, args.y);
    }
    if(el === null) {
        return { hovered: false, reason: 'element-not-found' };
    }
    const opts: MouseEventInit = { bubbles: true, cancelable: true };
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    el.dispatchEvent(new MouseEvent('mouseenter', opts));
    el.dispatchEvent(new MouseEvent('mousemove', opts));
    return { hovered: true };
}

export interface InjectedClickArgs {
    /** Click variant. Maps to a specific MouseEvent type / detail count. */
    kind:     'left' | 'right' | 'double' | 'triple'
    /** CSS selector resolved from a ref-map entry (set by the BG worker). */
    selector: string
}

/**
 * Per-event `defaultPrevented` flags returned by {@link clickInjected}.
 *
 * `dispatchEvent` returns `false` if any listener called `preventDefault()` on
 * a cancelable event; we capture that signal per-step so the caller (and,
 * eventually, the tool response surfaced to the model) can tell whether a page
 * handler actively suppressed part of the synthetic click sequence. Some web
 * apps rely on `preventDefault()` for input throttling, drag prevention,
 * focus-stealing protection, etc — without this, the model has no way to know
 * its click was logically rejected.
 *
 * Conservative semantics: we dispatch the *full* sequence regardless of
 * cancellation (matching the browser behavior for non-pointer trusted events),
 * but record each step's result. A short-circuiting strategy (skip later
 * events on `pointerdown` cancel) is documented as a follow-up if the
 * pass-through approach proves too lenient for real apps.
 *
 * Each flag is `true` if a listener called `preventDefault()` on that
 * specific event, `false` if not, or `undefined` if that step was skipped
 * (e.g. the legacy fallback skips pointer events when `PointerEvent` is
 * absent in the page world).
 */
export interface InjectedClickDefaults {
    pointerdown?: boolean
    mousedown?:   boolean
    pointerup?:   boolean
    mouseup?:     boolean
    /** `click` for left/double/triple, `contextmenu` for right. */
    click?:       boolean
    contextmenu?: boolean
    /** Set for `double`/`triple` after the second cycle. */
    dblclick?:    boolean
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
    reason?:     string
    /**
     * Per-event `defaultPrevented` flags. Present for every successful click
     * dispatch (`clicked === true`) so the caller can surface
     * cancellation behavior to the model. See {@link InjectedClickDefaults}.
     */
    defaults?:   InjectedClickDefaults
}

/**
 * Synthetic click dispatch. Resolves `selector` to an element, scrolls it
 * into view, computes its bounding-rect center, and dispatches a faithful
 * pointer → mouse → click sequence so React/Vue/anti-bot frameworks listening
 * for the modern PointerEvent path (or the legacy mouse path) all fire:
 *
 *   - `left`   → `pointerdown`, `mousedown`, `pointerup`, `mouseup`, `click`
 *   - `right`  → `pointerdown`, `mousedown`, `pointerup`, `mouseup`, `contextmenu`
 *   - `double` → full sequence with `detail: 1`, then full sequence with
 *                `detail: 2`, then `dblclick`
 *   - `triple` → full sequence with `detail: 1`, full sequence with `detail: 2`
 *                followed by `dblclick`, then full sequence with `detail: 3`
 *
 * Every event is dispatched with `bubbles`, `cancelable`, and **`composed`**
 * true (the last is required for events to cross shadow-DOM boundaries —
 * outer document/window listeners on Web Components-based sites would never
 * fire otherwise). `view: window` is set so listener code reading `event.view`
 * works.
 *
 * `triple_click` is a best-effort approximation of the platform sequence: a
 * real OS triple-click on macOS fires three full pointer/mouse cycles plus
 * exactly one `dblclick` between the second and third cycles. We replicate
 * that here. Sites that key off `detail >= 3` see the third click; sites that
 * listen for `dblclick` fire after the second cycle.
 *
 * If `PointerEvent` is unavailable in the page world (rare on modern
 * browsers), the pointer steps are silently skipped and the legacy mouse
 * path still fires.
 *
 * `dispatchEvent` returns `false` when any listener calls `preventDefault()`
 * on a cancelable event. We capture each step's return value into
 * {@link InjectedClickDefaults} so the caller can surface cancellation to
 * the model — useful for sites that throttle inputs or block drag-start via
 * `preventDefault()`. The full sequence still fires (conservative policy):
 * non-trusted DOM events don't short-circuit later steps, and downstream
 * listeners can still inspect `event.defaultPrevented` if they care.
 *
 * Synthetic events do NOT trigger native menus / focus side-effects the way
 * a real OS click does — that requires the CGEvent bridge on the Swift side.
 * The DOM-level dispatch is the JS-path fallback used when the caller has a
 * `ref` (no pixel coordinate) and the native path declined to handle it.
 */
export function clickInjected(args: InjectedClickArgs): InjectedClickResult {
    const el = globalThis.document.querySelector(args.selector);
    if(el === null) {
        return { clicked: false, reason: 'element-not-found' };
    }
    el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const visible = rect.width > 0 || rect.height > 0;
    const button = args.kind === 'right' ? 2 : 0;
    // `buttons` is a bitmask of currently-held buttons: bit 0 = primary,
    // bit 1 = secondary. Encoded directly to avoid a no-bitwise lint hit.
    const buttons = button === 0 ? 1 : 4;
    // `view: window` is set on every event so listener code reading
    // `event.view` resolves; `composed: true` lets events cross shadow-DOM
    // boundaries (critical for Web Components-based sites).
    // boundary cast: page-world `globalThis` IS the Window at runtime, but the function body is type-checked under the worker/library typing where `globalThis` is `Window | typeof globalThis`. The DOM listener contract explicitly accepts `Window` here.
    const baseInit: MouseEventInit = {
        bubbles:    true,
        cancelable: true,
        composed:   true,
        view:       globalThis as unknown as Window,
        clientX:    x,
        clientY:    y,
        button,
        buttons,
    };
    // PointerEvent is universally available on shipping browsers, but the
    // page world's globals can be anything (sites occasionally delete
    // constructors). Probe defensively and fall back to the mouse-only
    // sequence if it's gone.
    const PointerEventCtor: typeof PointerEvent | undefined
        = typeof globalThis.PointerEvent === 'function' ? globalThis.PointerEvent : undefined;
    // Per-step `defaultPrevented` flags. `dispatchEvent` returns `true` if no
    // listener called `preventDefault()` on a cancelable event, `false`
    // otherwise — we invert and record. The conservative policy is to keep
    // dispatching the full sequence regardless (real-browser non-trusted
    // events don't get short-circuited); the caller surfaces the flags so
    // the model can detect when a page handler actively rejected the click.
    const defaults: InjectedClickDefaults = {};
    const dispatchDownUp = (detail: number): void => {
        const initWithDetail: MouseEventInit = { ...baseInit, detail };
        if(PointerEventCtor !== undefined) {
            const ok = el.dispatchEvent(new PointerEventCtor('pointerdown', {
                ...initWithDetail,
                pointerId:   1,
                pointerType: 'mouse',
                isPrimary:   true,
            }));
            defaults.pointerdown = !ok;
        }
        const mdOk = el.dispatchEvent(new MouseEvent('mousedown', initWithDetail));
        defaults.mousedown = !mdOk;
        if(PointerEventCtor !== undefined) {
            const puOk = el.dispatchEvent(new PointerEventCtor('pointerup', {
                ...initWithDetail,
                pointerId:   1,
                pointerType: 'mouse',
                isPrimary:   true,
            }));
            defaults.pointerup = !puOk;
        }
        const muOk = el.dispatchEvent(new MouseEvent('mouseup', initWithDetail));
        defaults.mouseup = !muOk;
    };
    const dispatchClickCycle = (clickType: 'click' | 'contextmenu', detail: number): void => {
        dispatchDownUp(detail);
        const ok = el.dispatchEvent(new MouseEvent(clickType, { ...baseInit, detail }));
        if(clickType === 'click') {
            defaults.click = !ok;
        } else {
            defaults.contextmenu = !ok;
        }
    };
    switch(args.kind) {
        case 'left': {
            dispatchClickCycle('click', 1);
            break;
        }
        case 'right': {
            dispatchClickCycle('contextmenu', 1);
            break;
        }
        case 'double': {
            dispatchClickCycle('click', 1);
            dispatchClickCycle('click', 2);
            const dcOk = el.dispatchEvent(new MouseEvent('dblclick', { ...baseInit, detail: 2 }));
            defaults.dblclick = !dcOk;
            break;
        }
        case 'triple': {
            dispatchClickCycle('click', 1);
            dispatchClickCycle('click', 2);
            const dcOk = el.dispatchEvent(new MouseEvent('dblclick', { ...baseInit, detail: 2 }));
            defaults.dblclick = !dcOk;
            dispatchClickCycle('click', 3);
            break;
        }
    }
    return { clicked: true, coordinate: [x, y], visible, defaults };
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
