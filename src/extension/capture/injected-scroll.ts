/**
 * Page-world injected helpers for the `computer` tool's DOM-side actions.
 *
 * Each function is a self-contained body that gets serialized into the page
 * via `executeScript({ func, args })`. They must not close over module-scope
 * symbols and must coerce defensively (the page world's globals can be
 * anything).
 *
 * ## Modifier key support
 *
 * All pointer/mouse-emitting helpers accept an optional `modifiers` string
 * in "key+key" format (e.g. "cmd+shift") and parse it internally. The helper
 * is inlined into each function because `executeScript` serializes the
 * function body: closures over module-level helpers are unavailable in the
 * page world.
 *
 * ## isTrusted caveat
 *
 * All events dispatched here have `isTrusted: false`. Sites that gate on
 * `event.isTrusted` (anti-bot protections, native-menu triggers) may not
 * respond. Keyboard (`type`, `key`) continues to use native CGEvent via the
 * Swift bridge and remains `isTrusted: true`.
 */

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
    scrolledX: number
    scrolledY: number
}

/**
 * Scroll the page (or a sub-scroller under the optional anchor) by
 * `amount * 100px` in `direction`. Also dispatches a `WheelEvent` at the
 * anchor point so page listeners that intercept wheel events are notified
 * (even when no visual scrolling occurs because the page is already at the
 * boundary).
 */
// eslint-disable-next-line complexity, sonarjs/cognitive-complexity -- serialized via toString into the page world; cannot extract helpers across executeScript boundary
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

    // jscpd:ignore-start
    // Parse modifiers (inlined — cannot close over module helpers in page world).
    let ctrlKey = false;
    let shiftKey = false;
    let altKey = false;
    let metaKey = false;
    if(typeof args.modifiers === 'string' && args.modifiers.length > 0) {
        for(const tok of args.modifiers.toLowerCase().split('+')) {
            switch(tok) {
                case 'ctrl':
                case 'control': {
                    ctrlKey = true;
                    break;
                }
                case 'shift': {
                    shiftKey = true;
                    break;
                }
                case 'alt':
                case 'option':
                case 'opt': {
                    altKey = true;
                    break;
                }
                case 'cmd':
                case 'meta':
                case 'command':
                case 'win':
                case 'windows': {
                    metaKey = true;
                    break;
                }
            }
        }
    }

    const cx = typeof args.x === 'number' ? args.x : win.innerWidth / 2;
    const cy = typeof args.y === 'number' ? args.y : win.innerHeight / 2;

    // Viewport screen origin: `window.screenX/Y` is the outer-window (title
    // bar) corner. Add the browser-chrome inset so screenX/Y on the event
    // matches what a real trusted mouse event would carry.
    const viewportOriginX = globalThis.screenX + (globalThis.outerWidth - globalThis.innerWidth);
    const viewportOriginY = globalThis.screenY + (globalThis.outerHeight - globalThis.innerHeight);
    // jscpd:ignore-end

    // Dispatch WheelEvent at the anchor point so page scroll-listeners fire.
    let wheelTarget: Element | null = null;
    if(typeof args.x === 'number' && typeof args.y === 'number') {
        wheelTarget = globalThis.document.elementFromPoint(args.x, args.y);
    }
    const wheelEl = wheelTarget ?? globalThis.document.documentElement;
    const WheelEventCtor: typeof WheelEvent | undefined
        = typeof globalThis.WheelEvent === 'function' ? globalThis.WheelEvent : undefined;
    if(WheelEventCtor !== undefined) {
        // boundary cast: WheelEventInit.view requires Window but injected script runs in isolated world with globalThis typed as WindowOrWorkerGlobalScope
        wheelEl.dispatchEvent(new WheelEventCtor('wheel', {
            bubbles:    true,
            cancelable: true,
            composed:   true,
            view:       globalThis as unknown as Window,
            clientX:    cx,
            clientY:    cy,
            screenX:    cx + viewportOriginX,
            screenY:    cy + viewportOriginY,
            deltaX:     dx,
            deltaY:     dy,
            deltaMode:  0, // DOM_DELTA_PIXEL
            ctrlKey,
            shiftKey,
            altKey,
            metaKey,
        }));
    }

    // Also imperatively scroll so it works even when no wheel listener exists.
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
    /**
     * Registry key (`inj_<N>`) allocated by `find` / `read_page`. NOT a CSS
     * selector — the lookup happens through
     * `globalThis.__csc_ref_registry__v1.idToRef` in ISOLATED world. The
     * background handler forwards `refMap.resolve(...).selector` here
     * verbatim (the field name is legacy from before b1929ec).
     */
    refKey: string
}

export interface InjectedScrollToResult {
    scrolled: boolean
    /**
     * `'ref-stale'` when the registry has no live element for `refKey`
     * (page rerendered, element GC'd, navigation cleared the ISOLATED
     * `globalThis`). The handler maps this to `RefStaleError`.
     */
    reason?:  string
}

/**
 * ISOLATED-world: resolve `refKey` through the `__csc_ref_registry__v1`
 * WeakMap and scroll the element into view.
 *
 * Self-contained for `executeScript({func})` serialization. The registry
 * init block intentionally duplicates the shape used in `findInjected` /
 * `readPageInjected` / `formInputInjected`; all sites must stay in
 * lockstep.
 */
export function scrollToInjected(args: InjectedScrollToArgs): InjectedScrollToResult {
    // jscpd:ignore-start
    interface RegistryEntry {
        weakRef:    WeakRef<Element>
        generation: number
    }
    interface Registry {
        elToId:     WeakMap<Element, string>
        idToRef:    Map<string, RegistryEntry>
        counter:    number
        generation: number
    }
    const REGISTRY_KEY = '__csc_ref_registry__v1';
    const gThis = globalThis as Record<string, unknown>;
    const registry = gThis[REGISTRY_KEY] as Registry | undefined;
    if(registry === undefined) {
        return { scrolled: false, reason: 'ref-stale' };
    }
    const entry = registry.idToRef.get(args.refKey);
    const el = entry?.weakRef.deref() ?? null;
    if(entry === undefined || el?.isConnected !== true) {
        if(entry !== undefined) {
            registry.idToRef.delete(args.refKey);
        }
        return { scrolled: false, reason: 'ref-stale' };
    }
    // Generation check (N-05 / H-BC): element still attached but superseded
    // by a newer walker pass (pushState survival case). `'stale_generation'`
    // distinguishes this from physically-detached `'ref-stale'`.
    if(entry.generation < registry.generation) {
        return { scrolled: false, reason: 'stale_generation' };
    }
    // jscpd:ignore-end
    el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    return { scrolled: true };
}

export interface InjectedHoverArgs {
    /**
     * Optional ISOLATED-world registry key (`inj_<N>`) for ref-based hover.
     * When set, the function runs in ISOLATED to resolve the ref via
     * `__csc_ref_registry__v1`. When unset, the call runs in MAIN and uses
     * `(x,y)` + `elementFromPoint` instead.
     */
    refKey?:    string
    x?:         number
    y?:         number
    /** Optional modifier keys in "key+key" format, e.g. "cmd+shift". */
    modifiers?: string
}

export interface InjectedHoverResult {
    hovered: boolean
    /**
     * `'ref-stale'` when the ref-bearing variant's registry lookup
     * comes back empty. Handler maps to `RefStaleError`.
     */
    reason?: string
}

/**
 * Synthetic-event hover. Dispatches a full pointer/mouse enter+move sequence
 * to the resolved element:
 *   pointerover → pointerenter → pointermove → mouseover → mouseenter → mousemove
 *
 * Does NOT trigger native CSS `:hover` rules — the browser doesn't apply
 * hover state from synthesized events (`isTrusted: false`).
 */
// eslint-disable-next-line complexity, sonarjs/cognitive-complexity -- serialized via toString into the page world; cannot extract helpers across executeScript boundary
export function hoverInjected(args: InjectedHoverArgs): InjectedHoverResult {
    let el: Element | null = null;
    let cx = 0;
    let cy = 0;
    if(typeof args.refKey === 'string') {
        // jscpd:ignore-start
        // ISOLATED-world registry lookup. The block intentionally duplicates
        // `findInjected` / `readPageInjected` / `formInputInjected` for
        // page-world serialization (no shared module helpers).
        interface RegistryEntry {
            weakRef:    WeakRef<Element>
            generation: number
        }
        interface Registry {
            elToId:     WeakMap<Element, string>
            idToRef:    Map<string, RegistryEntry>
            counter:    number
            generation: number
        }
        const REGISTRY_KEY = '__csc_ref_registry__v1';
        const gThis = globalThis as Record<string, unknown>;
        const registry = gThis[REGISTRY_KEY] as Registry | undefined;
        if(registry === undefined) {
            return { hovered: false, reason: 'ref-stale' };
        }
        const entry = registry.idToRef.get(args.refKey);
        const candidate = entry?.weakRef.deref() ?? null;
        if(entry === undefined || candidate?.isConnected !== true) {
            if(entry !== undefined) {
                registry.idToRef.delete(args.refKey);
            }
            return { hovered: false, reason: 'ref-stale' };
        }
        // Generation check (N-05 / H-BC): element still attached but
        // superseded by a newer walker pass (pushState survival case).
        // `'stale_generation'` distinguishes from physically-detached.
        if(entry.generation < registry.generation) {
            return { hovered: false, reason: 'stale_generation' };
        }
        el = candidate;
        el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
        const rect = el.getBoundingClientRect();
        cx = Math.round(rect.left + rect.width / 2);
        cy = Math.round(rect.top + rect.height / 2);
        // jscpd:ignore-end
    } else if(typeof args.x === 'number' && typeof args.y === 'number') {
        cx = args.x;
        cy = args.y;
        el = globalThis.document.elementFromPoint(cx, cy);
    }
    if(el === null) {
        return { hovered: false, reason: 'element-not-found' };
    }

    // jscpd:ignore-start
    // Parse modifiers (inlined — cannot close over module helpers in page world).
    let ctrlKey = false;
    let shiftKey = false;
    let altKey = false;
    let metaKey = false;
    if(typeof args.modifiers === 'string' && args.modifiers.length > 0) {
        for(const tok of args.modifiers.toLowerCase().split('+')) {
            switch(tok) {
                case 'ctrl':
                case 'control': {
                    ctrlKey = true;
                    break;
                }
                case 'shift': {
                    shiftKey = true;
                    break;
                }
                case 'alt':
                case 'option':
                case 'opt': {
                    altKey = true;
                    break;
                }
                case 'cmd':
                case 'meta':
                case 'command':
                case 'win':
                case 'windows': {
                    metaKey = true;
                    break;
                }
            }
        }
    }

    // Viewport screen origin: `window.screenX/Y` is the outer-window (title
    // bar) corner. Add the browser-chrome inset so screenX/Y on the event
    // matches what a real trusted mouse event would carry.
    const viewportOriginX = globalThis.screenX + (globalThis.outerWidth - globalThis.innerWidth);
    const viewportOriginY = globalThis.screenY + (globalThis.outerHeight - globalThis.innerHeight);
    // boundary cast: MouseEventInit.view requires Window but injected script runs in isolated world with globalThis typed as WindowOrWorkerGlobalScope
    const baseInit: MouseEventInit = {
        bubbles:    true,
        cancelable: true,
        composed:   true,
        view:       globalThis as unknown as Window,
        clientX:    cx,
        clientY:    cy,
        screenX:    cx + viewportOriginX,
        screenY:    cy + viewportOriginY,
        button:     0,
        buttons:    0,
        ctrlKey,
        shiftKey,
        altKey,
        metaKey,
    };
    // jscpd:ignore-end

    const PointerEventCtor: typeof PointerEvent | undefined
        = typeof globalThis.PointerEvent === 'function' ? globalThis.PointerEvent : undefined;
    const pointerInit: PointerEventInit = {
        ...baseInit,
        pointerId:   1,
        pointerType: 'mouse',
        isPrimary:   true,
    };

    if(PointerEventCtor !== undefined) {
        el.dispatchEvent(new PointerEventCtor('pointerover', pointerInit));
        el.dispatchEvent(new PointerEventCtor('pointerenter', { ...pointerInit, bubbles: false }));
        el.dispatchEvent(new PointerEventCtor('pointermove', pointerInit));
    }
    el.dispatchEvent(new MouseEvent('mouseover', baseInit));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...baseInit, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mousemove', baseInit));
    return { hovered: true };
}

export interface InjectedClickArgs {
    /** Click variant. Maps to a specific MouseEvent type / detail count. */
    kind:       'left' | 'right' | 'double' | 'triple'
    /**
     * ISOLATED-world registry key (`inj_<N>`) for the click target. The
     * background `RefMap`'s `selector` field stores it (legacy field name
     * predates b1929ec moving the registry into ISOLATED). Lookup happens
     * via `__csc_ref_registry__v1.idToRef`, never `querySelector`.
     */
    refKey:     string
    /** Optional modifier keys in "key+key" format, e.g. "cmd+shift". */
    modifiers?: string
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
 * Synthetic click dispatch (ref-based). Resolves `selector` to an element,
 * scrolls it into view, computes its bounding-rect center, and dispatches a
 * faithful pointer → mouse → click sequence.
 *
 * Event sequence (per action):
 *   - `left`   → pointerover/enter/move → pointerdown, mousedown, focus,
 *                pointerup, mouseup, click
 *   - `right`  → same but contextmenu instead of click, button=2/buttons=4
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
// eslint-disable-next-line complexity, sonarjs/cognitive-complexity -- serialized via toString into the page world; cannot extract helpers across executeScript boundary
export function clickInjected(args: InjectedClickArgs): InjectedClickResult {
    // jscpd:ignore-start
    // ISOLATED-world registry lookup; mirrors `findInjected` etc. The block
    // is inlined because `executeScript({func})` serialization cannot
    // follow imports — every site that needs the registry duplicates the
    // shape verbatim.
    interface RegistryEntry {
        weakRef:    WeakRef<Element>
        generation: number
    }
    interface Registry {
        elToId:     WeakMap<Element, string>
        idToRef:    Map<string, RegistryEntry>
        counter:    number
        generation: number
    }
    const REGISTRY_KEY = '__csc_ref_registry__v1';
    const gThis = globalThis as Record<string, unknown>;
    const registry = gThis[REGISTRY_KEY] as Registry | undefined;
    if(registry === undefined) {
        return { clicked: false, reason: 'ref-stale' };
    }
    const entry = registry.idToRef.get(args.refKey);
    const candidate = entry?.weakRef.deref() ?? null;
    if(entry === undefined || candidate?.isConnected !== true) {
        if(entry !== undefined) {
            registry.idToRef.delete(args.refKey);
        }
        return { clicked: false, reason: 'ref-stale' };
    }
    // Generation check (N-05 / H-BC): element still attached but superseded
    // by a newer walker pass (pushState survival case). `'stale_generation'`
    // distinguishes from physically-detached `'ref-stale'`.
    if(entry.generation < registry.generation) {
        return { clicked: false, reason: 'stale_generation' };
    }
    const el = candidate;
    el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const visible = rect.width > 0 && rect.height > 0;

    // Parse modifiers (inlined — cannot close over module helpers in page world).
    let ctrlKey = false;
    let shiftKey = false;
    let altKey = false;
    let metaKey = false;
    if(typeof args.modifiers === 'string' && args.modifiers.length > 0) {
        for(const tok of args.modifiers.toLowerCase().split('+')) {
            switch(tok) {
                case 'ctrl':
                case 'control': {
                    ctrlKey = true;
                    break;
                }
                case 'shift': {
                    shiftKey = true;
                    break;
                }
                case 'alt':
                case 'option':
                case 'opt': {
                    altKey = true;
                    break;
                }
                case 'cmd':
                case 'meta':
                case 'command':
                case 'win':
                case 'windows': {
                    metaKey = true;
                    break;
                }
            }
        }
    }

    const button = args.kind === 'right' ? 2 : 0;
    // `buttons` is a bitmask of currently-held buttons: bit 0 = primary,
    // bit 1 = secondary. Encoded directly to avoid a no-bitwise lint hit.
    const buttonsDown = button === 0 ? 1 : 4;
    // `view: window` is set on every event so listener code reading
    // `event.view` resolves; `composed: true` lets events cross shadow-DOM
    // boundaries (critical for Web Components-based sites).
    // boundary cast: page-world `globalThis` IS the Window at runtime, but the function body is type-checked under the worker/library typing where `globalThis` is `Window | typeof globalThis`. The DOM listener contract explicitly accepts `Window` here.

    // Viewport screen origin: `window.screenX/Y` is the outer-window (title
    // bar) corner. Add the browser-chrome inset so screenX/Y on the event
    // matches what a real trusted mouse event would carry.
    const viewportOriginX = globalThis.screenX + (globalThis.outerWidth - globalThis.innerWidth);
    const viewportOriginY = globalThis.screenY + (globalThis.outerHeight - globalThis.innerHeight);
    // boundary cast: MouseEventInit.view requires Window but injected script runs in isolated world with globalThis typed as WindowOrWorkerGlobalScope
    const baseInit: MouseEventInit = {
        bubbles:    true,
        cancelable: true,
        composed:   true,
        view:       globalThis as unknown as Window,
        clientX:    x,
        clientY:    y,
        screenX:    x + viewportOriginX,
        screenY:    y + viewportOriginY,
        button,
        buttons:    buttonsDown,
        ctrlKey,
        shiftKey,
        altKey,
        metaKey,
    };
    // Hover-entry events occur before any button is pressed, so buttons=0.
    // Per UI Events spec, `buttons` reflects currently-held buttons; on hover
    // the cursor arrives with no button held.
    const hoverInit: MouseEventInit = { ...baseInit, buttons: 0 };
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

    // Helper: focus the target or nearest focusable ancestor.
    // Note: walks parentElement only — does not cross shadow-DOM host
    // boundaries (known minor limitation; hosts are opaque from within).
    const tryFocus = (): void => {
        let focusEl: Element | null = el;
        while(focusEl !== null) {
            if(typeof (focusEl as HTMLElement).focus === 'function') {
                try {
                    (focusEl as HTMLElement).focus();
                } catch{ /* ignore */ }
                break;
            }
            focusEl = focusEl.parentElement;
        }
    };

    // Per UI Events spec: pressed-button `buttons` bitmask applies only
    // to the press phase (pointerdown/mousedown). Release and click events
    // carry `buttons: 0`. `button` (logical button index) stays consistent
    // across all events — 0 for left, 2 for right.
    const releaseInit: MouseEventInit = { ...baseInit, buttons: 0 };

    const dispatchDownUp = (detail: number): void => {
        const downWithDetail: MouseEventInit = { ...baseInit, detail };
        const upWithDetail: MouseEventInit = { ...releaseInit, detail };
        if(PointerEventCtor !== undefined) {
            const ok = el.dispatchEvent(new PointerEventCtor('pointerdown', {
                ...downWithDetail,
                pointerId:   1,
                pointerType: 'mouse',
                isPrimary:   true,
            }));
            defaults.pointerdown = !ok;
        }
        const mdOk = el.dispatchEvent(new MouseEvent('mousedown', downWithDetail));
        defaults.mousedown = !mdOk;
        // Focus the target (or nearest focusable ancestor) after mousedown,
        // matching real browser behavior where mousedown triggers focus changes.
        tryFocus();
        if(PointerEventCtor !== undefined) {
            const puOk = el.dispatchEvent(new PointerEventCtor('pointerup', {
                ...upWithDetail,
                pointerId:   1,
                pointerType: 'mouse',
                isPrimary:   true,
            }));
            defaults.pointerup = !puOk;
        }
        const muOk = el.dispatchEvent(new MouseEvent('mouseup', upWithDetail));
        defaults.mouseup = !muOk;
    };
    // Intentionally identical to coordinateClickInjected.dispatchClickCycle —
    // cannot share: executeScript serializes the body; closures are unavailable
    // across page-world boundaries.
    const dispatchClickCycle = (clickType: 'click' | 'contextmenu', detail: number): void => {
        dispatchDownUp(detail);
        // click/contextmenu/dblclick carry buttons:0 per UI Events spec.
        const ok = el.dispatchEvent(new MouseEvent(clickType, { ...releaseInit, detail }));
        if(clickType === 'click') {
            defaults.click = !ok;
        } else {
            defaults.contextmenu = !ok;
        }
    };

    // Dispatch pointerover/enter/move before down events (matching real browser
    // sequence when the cursor moves to a new element). These use hoverInit
    // (buttons:0) because the cursor arrives before any button is pressed.
    if(PointerEventCtor !== undefined) {
        el.dispatchEvent(new PointerEventCtor('pointerover', {
            ...hoverInit, pointerId: 1, pointerType: 'mouse', isPrimary: true
        }));
        el.dispatchEvent(new PointerEventCtor('pointerenter', {
            ...hoverInit, bubbles: false, pointerId: 1, pointerType: 'mouse', isPrimary: true
        }));
        el.dispatchEvent(new PointerEventCtor('pointermove', {
            ...hoverInit, pointerId: 1, pointerType: 'mouse', isPrimary: true
        }));
    }
    el.dispatchEvent(new MouseEvent('mouseover', hoverInit));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...hoverInit, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mousemove', hoverInit));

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
            // dblclick carries buttons:0 per UI Events spec.
            const dcOk = el.dispatchEvent(new MouseEvent('dblclick', { ...releaseInit, detail: 2 }));
            defaults.dblclick = !dcOk;
            break;
        }
        case 'triple': {
            dispatchClickCycle('click', 1);
            dispatchClickCycle('click', 2);
            // dblclick carries buttons:0 per UI Events spec.
            const dcOk = el.dispatchEvent(new MouseEvent('dblclick', { ...releaseInit, detail: 2 }));
            defaults.dblclick = !dcOk;
            dispatchClickCycle('click', 3);
            break;
        }
    }
    return { clicked: true, coordinate: [x, y], visible, defaults };
    // jscpd:ignore-end
}

// --- Coordinate-based click (hit-testing via elementFromPoint) ---

export interface InjectedCoordinateClickArgs {
    kind:       'left' | 'right' | 'double' | 'triple'
    x:          number
    y:          number
    modifiers?: string
}

export interface InjectedCoordinateClickResult {
    clicked:   boolean
    visible?:  boolean
    defaults?: InjectedClickDefaults
    reason?:   string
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
// eslint-disable-next-line complexity -- serialized via toString into the page world; cannot extract helpers across executeScript boundary
export function coordinateClickInjected(args: InjectedCoordinateClickArgs): InjectedCoordinateClickResult {
    const { x, y } = args;
    const target = globalThis.document.elementFromPoint(x, y);
    // When elementFromPoint returns null (hit on whitespace/transparent area),
    // dispatch on documentElement to mirror real browser behavior.
    const el = target ?? globalThis.document.documentElement;
    // Track whether the hit-test found a specific element (null = miss).
    const hitFound = target !== null;

    // jscpd:ignore-start
    // Parse modifiers (inlined — cannot close over module helpers in page world).
    let ctrlKey = false;
    let shiftKey = false;
    let altKey = false;
    let metaKey = false;
    if(typeof args.modifiers === 'string' && args.modifiers.length > 0) {
        for(const tok of args.modifiers.toLowerCase().split('+')) {
            switch(tok) {
                case 'ctrl':
                case 'control': {
                    ctrlKey = true;
                    break;
                }
                case 'shift': {
                    shiftKey = true;
                    break;
                }
                case 'alt':
                case 'option':
                case 'opt': {
                    altKey = true;
                    break;
                }
                case 'cmd':
                case 'meta':
                case 'command':
                case 'win':
                case 'windows': {
                    metaKey = true;
                    break;
                }
            }
        }
    }

    const button = args.kind === 'right' ? 2 : 0;
    const buttonsDown = button === 0 ? 1 : 4;

    // Viewport screen origin: `window.screenX/Y` is the outer-window (title
    // bar) corner. Add the browser-chrome inset so screenX/Y on the event
    // matches what a real trusted mouse event would carry.
    const viewportOriginX = globalThis.screenX + (globalThis.outerWidth - globalThis.innerWidth);
    const viewportOriginY = globalThis.screenY + (globalThis.outerHeight - globalThis.innerHeight);
    // boundary cast: MouseEventInit.view requires Window but injected script runs in isolated world with globalThis typed as WindowOrWorkerGlobalScope
    const baseInit: MouseEventInit = {
        bubbles:    true,
        cancelable: true,
        composed:   true,
        view:       globalThis as unknown as Window,
        clientX:    x,
        clientY:    y,
        screenX:    x + viewportOriginX,
        screenY:    y + viewportOriginY,
        button,
        buttons:    buttonsDown,
        ctrlKey,
        shiftKey,
        altKey,
        metaKey,
    };
    // Hover-entry events occur before any button is pressed, so buttons=0.
    const hoverInit: MouseEventInit = { ...baseInit, buttons: 0 };
    const PointerEventCtor: typeof PointerEvent | undefined
        = typeof globalThis.PointerEvent === 'function' ? globalThis.PointerEvent : undefined;
    const defaults: InjectedClickDefaults = {};

    // Helper: focus the target or nearest focusable ancestor.
    // Note: walks parentElement only — does not cross shadow-DOM host
    // boundaries (known minor limitation; hosts are opaque from within).
    // Not called when the hit-test missed (target null) — real browsers
    // don't focus <html> on a whitespace click.
    // Intentionally identical to clickInjected.tryFocus — cannot share:
    // executeScript serializes the body; closures are unavailable across
    // page-world boundaries.
    // eslint-disable-next-line sonarjs/no-identical-functions -- page-world serialization forbids sharing helpers; see comment above
    const tryFocus = (): void => {
        let focusEl: Element | null = el;
        while(focusEl !== null) {
            if(typeof (focusEl as HTMLElement).focus === 'function') {
                try {
                    (focusEl as HTMLElement).focus();
                } catch{ /* ignore */ }
                break;
            }
            focusEl = focusEl.parentElement;
        }
    };

    // Per UI Events spec: pressed-button `buttons` bitmask applies only
    // to the press phase (pointerdown/mousedown). Release and click events
    // carry `buttons: 0`. `button` (logical button index) stays consistent
    // across all events — 0 for left, 2 for right.
    const releaseInit: MouseEventInit = { ...baseInit, buttons: 0 };

    const dispatchDownUp = (detail: number): void => {
        const downWithDetail: MouseEventInit = { ...baseInit, detail };
        const upWithDetail: MouseEventInit = { ...releaseInit, detail };
        if(PointerEventCtor !== undefined) {
            const ok = el.dispatchEvent(new PointerEventCtor('pointerdown', {
                ...downWithDetail,
                pointerId:   1,
                pointerType: 'mouse',
                isPrimary:   true,
            }));
            defaults.pointerdown = !ok;
        }
        const mdOk = el.dispatchEvent(new MouseEvent('mousedown', downWithDetail));
        defaults.mousedown = !mdOk;
        // Focus only when the hit-test found a real element (not documentElement fallback).
        if(hitFound) {
            tryFocus();
        }
        if(PointerEventCtor !== undefined) {
            const puOk = el.dispatchEvent(new PointerEventCtor('pointerup', {
                ...upWithDetail,
                pointerId:   1,
                pointerType: 'mouse',
                isPrimary:   true,
            }));
            defaults.pointerup = !puOk;
        }
        const muOk = el.dispatchEvent(new MouseEvent('mouseup', upWithDetail));
        defaults.mouseup = !muOk;
    };
    // Intentionally identical to clickInjected.dispatchClickCycle — cannot
    // share: executeScript serializes the body; closures are unavailable across
    // page-world boundaries.
    // eslint-disable-next-line sonarjs/no-identical-functions -- page-world serialization forbids sharing helpers; see comment above
    const dispatchClickCycle = (clickType: 'click' | 'contextmenu', detail: number): void => {
        dispatchDownUp(detail);
        // click/contextmenu/dblclick carry buttons:0 per UI Events spec.
        const ok = el.dispatchEvent(new MouseEvent(clickType, { ...releaseInit, detail }));
        if(clickType === 'click') {
            defaults.click = !ok;
        } else {
            defaults.contextmenu = !ok;
        }
    };

    const rect = el.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0;

    // Dispatch hover-entry events before down events. Use hoverInit (buttons:0)
    // because the cursor arrives before any button is pressed.
    if(PointerEventCtor !== undefined) {
        el.dispatchEvent(new PointerEventCtor('pointerover', {
            ...hoverInit, pointerId: 1, pointerType: 'mouse', isPrimary: true
        }));
        el.dispatchEvent(new PointerEventCtor('pointerenter', {
            ...hoverInit, bubbles: false, pointerId: 1, pointerType: 'mouse', isPrimary: true
        }));
        el.dispatchEvent(new PointerEventCtor('pointermove', {
            ...hoverInit, pointerId: 1, pointerType: 'mouse', isPrimary: true
        }));
    }
    el.dispatchEvent(new MouseEvent('mouseover', hoverInit));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...hoverInit, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mousemove', hoverInit));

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
            // dblclick carries buttons:0 per UI Events spec.
            const dcOk = el.dispatchEvent(new MouseEvent('dblclick', { ...releaseInit, detail: 2 }));
            defaults.dblclick = !dcOk;
            break;
        }
        case 'triple': {
            dispatchClickCycle('click', 1);
            dispatchClickCycle('click', 2);
            // dblclick carries buttons:0 per UI Events spec.
            const dcOk = el.dispatchEvent(new MouseEvent('dblclick', { ...releaseInit, detail: 2 }));
            defaults.dblclick = !dcOk;
            dispatchClickCycle('click', 3);
            break;
        }
    }
    return { clicked: true, visible, defaults };
    // jscpd:ignore-end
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
    dragged: boolean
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
// eslint-disable-next-line complexity -- serialized via toString into the page world; cannot extract helpers across executeScript boundary
export function dragInjected(args: InjectedDragArgs): InjectedDragResult {
    // jscpd:ignore-start
    // Parse modifiers (inlined — cannot close over module helpers in page world).
    let ctrlKey = false;
    let shiftKey = false;
    let altKey = false;
    let metaKey = false;
    if(typeof args.modifiers === 'string' && args.modifiers.length > 0) {
        for(const tok of args.modifiers.toLowerCase().split('+')) {
            switch(tok) {
                case 'ctrl':
                case 'control': {
                    ctrlKey = true;
                    break;
                }
                case 'shift': {
                    shiftKey = true;
                    break;
                }
                case 'alt':
                case 'option':
                case 'opt': {
                    altKey = true;
                    break;
                }
                case 'cmd':
                case 'meta':
                case 'command':
                case 'win':
                case 'windows': {
                    metaKey = true;
                    break;
                }
            }
        }
    }
    // jscpd:ignore-end

    const startTarget = globalThis.document.elementFromPoint(args.startX, args.startY);
    const startEl = startTarget ?? globalThis.document.documentElement;
    const endTarget = globalThis.document.elementFromPoint(args.endX, args.endY);
    const endEl = endTarget ?? globalThis.document.documentElement;

    const PointerEventCtor: typeof PointerEvent | undefined
        = typeof globalThis.PointerEvent === 'function' ? globalThis.PointerEvent : undefined;

    // Viewport screen origin: `window.screenX/Y` is the outer-window (title
    // bar) corner. Add the browser-chrome inset so screenX/Y on the event
    // matches what a real trusted mouse event would carry.
    const viewportOriginX = globalThis.screenX + (globalThis.outerWidth - globalThis.innerWidth);
    const viewportOriginY = globalThis.screenY + (globalThis.outerHeight - globalThis.innerHeight);
    // boundary cast: MouseEventInit.view requires Window but injected script runs in isolated world with globalThis typed as WindowOrWorkerGlobalScope
    const makeInit = (cx: number, cy: number, btns: number): MouseEventInit => ({
        bubbles:    true,
        cancelable: true,
        composed:   true,
        view:       globalThis as unknown as Window,
        clientX:    cx,
        clientY:    cy,
        screenX:    cx + viewportOriginX,
        screenY:    cy + viewportOriginY,
        button:     0,
        buttons:    btns,
        ctrlKey,
        shiftKey,
        altKey,
        metaKey,
    });

    // Mousedown at start.
    const downInit = makeInit(args.startX, args.startY, 1);
    if(PointerEventCtor !== undefined) {
        startEl.dispatchEvent(new PointerEventCtor('pointerdown', {
            ...downInit, pointerId: 1, pointerType: 'mouse', isPrimary: true
        }));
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
            startEl.dispatchEvent(new PointerEventCtor('pointermove', {
                ...moveInit, pointerId: 1, pointerType: 'mouse', isPrimary: true
            }));
        }
        startEl.dispatchEvent(new MouseEvent('mousemove', moveInit));
    }

    // Mouseup at end. buttons=0 after release.
    const upInit = makeInit(args.endX, args.endY, 0);
    if(PointerEventCtor !== undefined) {
        endEl.dispatchEvent(new PointerEventCtor('pointerup', {
            ...upInit, pointerId: 1, pointerType: 'mouse', isPrimary: true
        }));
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
