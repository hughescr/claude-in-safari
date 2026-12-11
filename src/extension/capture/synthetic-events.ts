/**
 * Helpers for the synthetic pointer / mouse / wheel events the `computer`
 * tool's injected functions (`injected-scroll.ts`) dispatch in the page.
 *
 * Written once, here. The injected functions call them like any other
 * function; the build's inline-injected-helpers transform
 * (`tools/inline-injected-helpers.ts`) pastes each helper an injected function
 * uses into that function's body, so the serialized function stays
 * self-contained in the page.
 */

/** Modifier-key flags of a synthetic event. */
export interface ModifierState {
    ctrlKey:  boolean
    shiftKey: boolean
    altKey:   boolean
    metaKey:  boolean
}

/**
 * Per-event `defaultPrevented` flags returned by the click functions.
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

/** Click variant: maps to a specific MouseEvent type / detail count. */
export type ClickKind = 'left' | 'right' | 'double' | 'triple';

/**
 * Parse a "key+key" modifier string (e.g. "cmd+shift") into event flags.
 * Unknown tokens are ignored; a missing or empty string sets no flag.
 */
export function parseModifiers(modifiers: string | undefined): ModifierState {
    const state: ModifierState = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    if(typeof modifiers !== 'string' || modifiers.length === 0) {
        return state;
    }
    for(const tok of modifiers.toLowerCase().split('+')) {
        switch(tok) {
            case 'ctrl':
            case 'control': {
                state.ctrlKey = true;
                break;
            }
            case 'shift': {
                state.shiftKey = true;
                break;
            }
            case 'alt':
            case 'option':
            case 'opt': {
                state.altKey = true;
                break;
            }
            case 'cmd':
            case 'meta':
            case 'command':
            case 'win':
            case 'windows': {
                state.metaKey = true;
                break;
            }
        }
    }
    return state;
}

/** The page viewport's size, in CSS pixels. */
export interface ViewportSize {
    width:  number
    height: number
}

/**
 * Whether viewport point (`x`, `y`), in CSS pixels, lies inside a viewport of
 * `size`: `0 <= x < width` and `0 <= y < height`. The one definition, used by
 * the page check ({@link viewportMiss}) and the error that names the point.
 */
export function insideViewport(x: number, y: number, size: ViewportSize): boolean {
    return x >= 0 && y >= 0 && x < size.width && y < size.height;
}

/**
 * The viewport's size when any of `points` (viewport CSS pixels, `[x, y]`)
 * lies outside it, else `undefined`. Every coordinate-taking pointer action
 * checks its points with this before it dispatches or reports anything, so no
 * event, synthetic or real, lands outside the page. When the page hides its
 * size, nothing is refused.
 */
export function viewportMiss(points: readonly (readonly [number, number])[]): ViewportSize | undefined {
    const width: unknown = globalThis.innerWidth;
    const height: unknown = globalThis.innerHeight;
    if(typeof width !== 'number' || typeof height !== 'number') {
        return undefined;
    }
    const size = { width, height };
    for(const [x, y] of points) {
        if(!insideViewport(x, y, size)) {
            return size;
        }
    }
    return undefined;
}

/**
 * The viewport's top-left corner in screen coordinates. `window.screenX/Y` is
 * the outer-window (title bar) corner; adding the browser-chrome inset makes
 * an event's `screenX/Y` match what a real trusted mouse event would carry.
 */
export function viewportOrigin(): { x: number, y: number } {
    return {
        x: globalThis.screenX + (globalThis.outerWidth - globalThis.innerWidth),
        y: globalThis.screenY + (globalThis.outerHeight - globalThis.innerHeight),
    };
}

/**
 * The init dictionary shared by every synthetic mouse / wheel event at
 * viewport point (`x`, `y`): bubbling, cancelable, composed (crosses
 * shadow-DOM boundaries), `view: window` (so listeners reading `event.view`
 * resolve), screen coordinates from {@link viewportOrigin}, and the modifier
 * flags of `modifiers` ("key+key"). Callers add `button` / `buttons` (mouse)
 * or the deltas (wheel).
 */
export function mouseEventInit(x: number, y: number, modifiers: string | undefined): MouseEventInit {
    const origin = viewportOrigin();
    // boundary cast: MouseEventInit.view requires Window but injected script runs in isolated world with globalThis typed as WindowOrWorkerGlobalScope
    const view = globalThis as unknown as Window;
    return {
        bubbles:    true,
        cancelable: true,
        composed:   true,
        view,
        clientX:    x,
        clientY:    y,
        screenX:    x + origin.x,
        screenY:    y + origin.y,
        ...parseModifiers(modifiers),
    };
}

/**
 * The press-phase init of a `kind` click at viewport point (`x`, `y`). Per
 * the UI Events spec, `button` is the index of the button that changed (0
 * primary/left, 1 auxiliary/middle, 2 secondary/right) and `buttons` the
 * bitmask of the buttons held (1 primary, 2 secondary, 4 auxiliary), so a
 * left press is `button: 0, buttons: 1` and a right press
 * `button: 2, buttons: 2`. (No click kind uses the middle button.)
 */
export function clickDownInit(x: number, y: number, kind: ClickKind, modifiers: string | undefined): MouseEventInit {
    return kind === 'right'
        ? { ...mouseEventInit(x, y, modifiers), button: 2, buttons: 2 }
        : { ...mouseEventInit(x, y, modifiers), button: 0, buttons: 1 };
}

/**
 * The page world's `PointerEvent` constructor, or `undefined` when the page
 * removed it. Universally available on shipping browsers, but the page
 * world's globals can be anything (sites occasionally delete constructors),
 * so callers fall back to the mouse-only sequence.
 */
export function pointerEventCtor(): typeof PointerEvent | undefined {
    return typeof globalThis.PointerEvent === 'function' ? globalThis.PointerEvent : undefined;
}

/** `init` as the primary mouse pointer's `PointerEventInit`. */
export function pointerEventInit(init: MouseEventInit): PointerEventInit {
    return { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true };
}

/**
 * Dispatch the hover-entry sequence on `el`:
 *   pointerover → pointerenter → pointermove → mouseover → mouseenter → mousemove
 * (the pointer events only when `PointerEventCtor` is defined). The `enter`
 * events do not bubble.
 */
export function dispatchHoverEntry(el: Element, init: MouseEventInit, PointerEventCtor: typeof PointerEvent | undefined): void {
    if(PointerEventCtor !== undefined) {
        const pointerInit = pointerEventInit(init);
        el.dispatchEvent(new PointerEventCtor('pointerover', pointerInit));
        el.dispatchEvent(new PointerEventCtor('pointerenter', { ...pointerInit, bubbles: false }));
        el.dispatchEvent(new PointerEventCtor('pointermove', pointerInit));
    }
    el.dispatchEvent(new MouseEvent('mouseover', init));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mousemove', init));
}

/**
 * Focus `el` or its nearest focusable ancestor. Walks `parentElement` only —
 * does not cross shadow-DOM host boundaries (known minor limitation; hosts
 * are opaque from within).
 */
export function focusNearest(el: Element): void {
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
}

/**
 * Dispatch a full synthetic click of `kind` on `el` and return the per-event
 * `defaultPrevented` flags.
 *
 * `downInit` is the press-phase init (`buttons` = the pressed-button
 * bitmask). Event sequence:
 *   - hover entry (pointerover/enter/move, mouseover/enter/move),
 *     `button: 0, buttons: 0` because the cursor arrives before any button
 *     is pressed;
 *   - per cycle: pointerdown, mousedown, focus (when `focusOnDown`),
 *     pointerup, mouseup, then `click` (`contextmenu` for `right`);
 *   - `double` → cycles with `detail` 1 and 2, then `dblclick`;
 *     `triple` → cycles 1, 2, `dblclick`, cycle 3.
 *
 * Per the UI Events spec, `buttons` carries the pressed-button bitmask only
 * during `pointerdown` / `mousedown`; release, click, `contextmenu` and
 * `dblclick` events use `buttons: 0`. The full sequence is dispatched
 * whatever the page's listeners do.
 */
export function dispatchClickSequence(el: Element, kind: ClickKind, downInit: MouseEventInit, focusOnDown: boolean): InjectedClickDefaults {
    const PointerEventCtor = pointerEventCtor();
    const defaults: InjectedClickDefaults = {};
    const releaseInit: MouseEventInit = { ...downInit, buttons: 0 };

    const dispatchDownUp = (detail: number): void => {
        const downWithDetail: MouseEventInit = { ...downInit, detail };
        const upWithDetail: MouseEventInit = { ...releaseInit, detail };
        if(PointerEventCtor !== undefined) {
            defaults.pointerdown = !el.dispatchEvent(new PointerEventCtor('pointerdown', pointerEventInit(downWithDetail)));
        }
        defaults.mousedown = !el.dispatchEvent(new MouseEvent('mousedown', downWithDetail));
        // Real browsers move focus on mousedown.
        if(focusOnDown) {
            focusNearest(el);
        }
        if(PointerEventCtor !== undefined) {
            defaults.pointerup = !el.dispatchEvent(new PointerEventCtor('pointerup', pointerEventInit(upWithDetail)));
        }
        defaults.mouseup = !el.dispatchEvent(new MouseEvent('mouseup', upWithDetail));
    };
    const dispatchClickCycle = (clickType: 'click' | 'contextmenu', detail: number): void => {
        dispatchDownUp(detail);
        const ok = el.dispatchEvent(new MouseEvent(clickType, { ...releaseInit, detail }));
        if(clickType === 'click') {
            defaults.click = !ok;
        } else {
            defaults.contextmenu = !ok;
        }
    };
    const dispatchDoubleClick = (): void => {
        dispatchClickCycle('click', 1);
        dispatchClickCycle('click', 2);
        defaults.dblclick = !el.dispatchEvent(new MouseEvent('dblclick', { ...releaseInit, detail: 2 }));
    };

    // No button changes state on the hover entry: `button` 0, as for any
    // move (and as the `hover` action sends).
    dispatchHoverEntry(el, { ...releaseInit, button: 0 }, PointerEventCtor);
    switch(kind) {
        case 'left': {
            dispatchClickCycle('click', 1);
            break;
        }
        case 'right': {
            dispatchClickCycle('contextmenu', 1);
            break;
        }
        case 'double': {
            dispatchDoubleClick();
            break;
        }
        case 'triple': {
            dispatchDoubleClick();
            dispatchClickCycle('click', 3);
            break;
        }
    }
    return defaults;
}
