/**
 * Direct unit tests for the page-world injected functions in
 * `src/extension/capture/injected-scroll.ts`. The handler-level tests in
 * `tests/unit/handlers/computer.test.ts` stub `executeScript` and never
 * exercise the injected function bodies themselves — these tests run them
 * directly against a hand-rolled DOM fake so the click sequencing /
 * shadow-DOM `composed` flag / hidden-element handling are observable.
 *
 * We don't pull jsdom (multi-MB, brings its own quirks). Instead, install
 * minimal `MouseEvent` / `PointerEvent` / `Event` constructors plus
 * `document` on `globalThis` for the duration of each test, then restore.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { clickInjected } from '@/extension/capture/injected-scroll';

interface CapturedEvent {
    type:        string
    bubbles:     boolean
    cancelable:  boolean
    composed:    boolean
    detail:      number
    button:      number
    buttons:     number
    clientX:     number
    clientY:     number
    view:        unknown
    pointerType: string | undefined
    pointerId:   number | undefined
    isPrimary:   boolean | undefined
    ctorName:    'MouseEvent' | 'PointerEvent' | 'Event'
}

class FakeEvent {
    type:        string;
    bubbles:     boolean;
    cancelable:  boolean;
    composed:    boolean;
    detail:      number;
    button:      number;
    buttons:     number;
    clientX:     number;
    clientY:     number;
    view:        unknown;
    pointerType: string | undefined;
    pointerId:   number | undefined;
    isPrimary:   boolean | undefined;
    ctorName:    'MouseEvent' | 'PointerEvent' | 'Event' = 'Event';
    defaultPrevented = false;

    constructor(type: string, init: Record<string, unknown> = {}) {
        this.type = type;
        this.bubbles = init.bubbles === true;
        this.cancelable = init.cancelable === true;
        this.composed = init.composed === true;
        this.detail = typeof init.detail === 'number' ? init.detail : 0;
        this.button = typeof init.button === 'number' ? init.button : 0;
        this.buttons = typeof init.buttons === 'number' ? init.buttons : 0;
        this.clientX = typeof init.clientX === 'number' ? init.clientX : 0;
        this.clientY = typeof init.clientY === 'number' ? init.clientY : 0;
        this.view = init.view;
        this.pointerType = typeof init.pointerType === 'string' ? init.pointerType : undefined;
        this.pointerId = typeof init.pointerId === 'number' ? init.pointerId : undefined;
        this.isPrimary = typeof init.isPrimary === 'boolean' ? init.isPrimary : undefined;
    }

    preventDefault(): void {
        if(this.cancelable) {
            this.defaultPrevented = true;
        }
    }
}

class FakeMouseEvent extends FakeEvent {
    constructor(type: string, init: Record<string, unknown> = {}) {
        super(type, init);
        this.ctorName = 'MouseEvent';
    }
}

class FakePointerEvent extends FakeMouseEvent {
    constructor(type: string, init: Record<string, unknown> = {}) {
        super(type, init);
        this.ctorName = 'PointerEvent';
    }
}

interface FakeRectOpts {
    left:   number
    top:    number
    width:  number
    height: number
}

class FakeElement {
    /**
     * Registry key (`inj_<N>`) the element is registered under in the
     * test's fake `__csc_ref_registry__v1`. Production code looks elements
     * up via the registry, not via `querySelector` — see
     * `src/extension/dom/ref-resolver.ts`.
     */
    refKey:              string;
    rectOpts:            FakeRectOpts;
    received:            CapturedEvent[];
    listeners:           Map<string, ((ev: FakeEvent) => void)[]>;
    scrollIntoViewCalls: number;
    /** Always null — FakeElement has no DOM parent; stops tryFocus upward walk. */
    parentElement = null;

    /**
     * `Node.isConnected` proxy. The injected click helper rejects refs
     * whose elements have `isConnected === false`, matching the real DOM
     * "detached subtree" case. Tests can toggle this to drive the
     * `ref-stale` branch.
     */
    isConnected = true;

    constructor(refKey: string, rectOpts: FakeRectOpts) {
        this.refKey = refKey;
        this.rectOpts = rectOpts;
        this.received = [];
        this.listeners = new Map<string, ((ev: FakeEvent) => void)[]>();
        this.scrollIntoViewCalls = 0;
    }

    addEventListener(type: string, handler: (ev: FakeEvent) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(handler);
        this.listeners.set(type, list);
    }

    dispatchEvent(ev: FakeEvent): boolean {
        this.received.push({
            type:        ev.type,
            bubbles:     ev.bubbles,
            cancelable:  ev.cancelable,
            composed:    ev.composed,
            detail:      ev.detail,
            button:      ev.button,
            buttons:     ev.buttons,
            clientX:     ev.clientX,
            clientY:     ev.clientY,
            view:        ev.view,
            pointerType: ev.pointerType,
            pointerId:   ev.pointerId,
            isPrimary:   ev.isPrimary,
            ctorName:    ev.ctorName,
        });
        const list = this.listeners.get(ev.type);
        if(list !== undefined) {
            for(const h of list) {
                h(ev);
            }
        }
        // Mirror DOM `EventTarget.dispatchEvent`: returns `false` if the
        // event is cancelable and `preventDefault()` was called by any
        // listener, `true` otherwise.
        return !ev.defaultPrevented;
    }

    getBoundingClientRect(): FakeRectOpts & { right: number, bottom: number } {
        return {
            left:   this.rectOpts.left,
            top:    this.rectOpts.top,
            width:  this.rectOpts.width,
            height: this.rectOpts.height,
            right:  this.rectOpts.left + this.rectOpts.width,
            bottom: this.rectOpts.top + this.rectOpts.height,
        };
    }

    scrollIntoView(_options?: unknown): void {
        this.scrollIntoViewCalls += 1;
    }
}

class FakeDocument {
    elements: FakeElement[] = [];

    register(el: FakeElement): void {
        this.elements.push(el);
    }

    /**
     * Retained for legacy callers (e.g. coordinate-based hover via
     * `elementFromPoint`). Ref-based actions no longer go through
     * querySelector — they look up via the registry in
     * `installRegistry()` below. Returns null because no production
     * code path passes CSS selectors to the ref-bearing helpers.
     */
    querySelector(_selector: string): FakeElement | null {
        return null;
    }

    /**
     * Build a fake `__csc_ref_registry__v1` populated with the registered
     * elements. Production code in the ISOLATED world consults this
     * registry; tests must install it on `globalThis` so the injected
     * helpers' lookups succeed.
     */
    installRegistry(root: Record<string, unknown>): void {
        // Post-N-05 registry shape: idToRef maps to `{weakRef, generation}`
        // entries and the registry carries a `generation` counter. All
        // seeded entries are stamped at generation 0, matching the registry's
        // generation 0, so the generation staleness check is a pass-through
        // unless a test deliberately mutates the counters.
        const idToRef = new Map<string, { weakRef: { deref: () => unknown }, generation: number }>();
        for(const el of this.elements) {
            idToRef.set(el.refKey, {
                weakRef:    { deref: () => (el.isConnected ? el : null) },
                generation: 0,
            });
        }
        root.__csc_ref_registry__v1 = {
            elToId:     new WeakMap(),
            idToRef,
            counter:    idToRef.size,
            generation: 0,
        };
    }
}

interface InstalledGlobals {
    document:           FakeDocument
    restore:            () => void
    /**
     * Install a fresh element registered under `refKey` (an ISOLATED-world
     * registry key, shape `inj_<N>`). The element is automatically pushed
     * into `globalThis.__csc_ref_registry__v1.idToRef` so the injected
     * helpers can resolve it.
     */
    addElement:         (refKey: string, rect: FakeRectOpts) => FakeElement
    /** Remove `globalThis.PointerEvent` to exercise the legacy fallback path. */
    removePointerEvent: () => void
}

const DEFAULT_RECT: FakeRectOpts = { left: 100, top: 50, width: 80, height: 40 };

function installPageGlobals(): InstalledGlobals {
    const root = globalThis as Record<string, unknown>;
    const original: Record<string, { had: boolean, value: unknown }> = {};
    const remember = (key: string): void => {
        original[key] = {
            had:   Object.hasOwn(root, key),
            value: root[key],
        };
    };
    remember('document');
    remember('MouseEvent');
    remember('PointerEvent');
    remember('Event');
    remember('__csc_ref_registry__v1');

    const document = new FakeDocument();
    root.document = document;
    root.MouseEvent = FakeMouseEvent;
    root.PointerEvent = FakePointerEvent;
    root.Event = FakeEvent;
    // Empty registry up front; addElement re-installs after each new element
    // so the registry stays in sync with the document's element list.
    document.installRegistry(root);

    return {
        document,
        addElement: (refKey, rect) => {
            const el = new FakeElement(refKey, rect);
            document.register(el);
            // Re-install: registry is keyed by refKey; the new element
            // needs to be discoverable for the production helpers to
            // resolve it.
            document.installRegistry(root);
            return el;
        },
        removePointerEvent: () => {
            delete root.PointerEvent;
        },
        restore: () => {
            for(const [key, snap] of Object.entries(original)) {
                if(snap.had) {
                    root[key] = snap.value;
                } else {
                    delete root[key];
                }
            }
        },
    };
}

describe('clickInjected', () => {
    let env: InstalledGlobals;

    beforeEach(() => {
        env = installPageGlobals();
    });

    afterEach(() => {
        env.restore();
    });

    it('returns ref-stale when the registry has no element for the refKey (cluster 1)', () => {
        // Post-cluster-1: the lookup happens via the ISOLATED-world
        // `__csc_ref_registry__v1` WeakMap, not querySelector. A missing
        // key is reported as `ref-stale` so the handler can map it to
        // `RefStaleError` for the wire.
        const result = clickInjected({ refKey: 'inj_missing', kind: 'left' });
        expect(result.clicked).toBe(false);
        expect(result.reason).toBe('ref-stale');
        expect(result.coordinate).toBeUndefined();
    });

    it('left click dispatches hover-entry then pointerdown -> mousedown -> pointerup -> mouseup -> click with composed:true', () => {
        const el = env.addElement('ref_1', { left: 100, top: 50, width: 80, height: 40 });
        const result = clickInjected({ refKey: 'ref_1', kind: 'left' });
        expect(result.clicked).toBe(true);
        expect(result.visible).toBe(true);
        // Bounding-rect center is (140, 70).
        expect(result.coordinate).toEqual([140, 70]);
        expect(el.scrollIntoViewCalls).toBe(1);
        const types = el.received.map(e => `${e.ctorName}:${e.type}`);
        // Full sequence: hover-entry events precede the down/up/click sequence,
        // matching real browser behavior when the cursor first enters an element.
        expect(types).toEqual([
            'PointerEvent:pointerover',
            'PointerEvent:pointerenter',
            'PointerEvent:pointermove',
            'MouseEvent:mouseover',
            'MouseEvent:mouseenter',
            'MouseEvent:mousemove',
            'PointerEvent:pointerdown',
            'MouseEvent:mousedown',
            'PointerEvent:pointerup',
            'MouseEvent:mouseup',
            'MouseEvent:click',
        ]);
        // Every dispatched event must be `composed: true` so it crosses
        // shadow-DOM boundaries. Note: pointerenter/mouseenter have bubbles:false
        // by spec — check all others for bubbles:true.
        const nonEnterEvents = el.received.filter(e => e.type !== 'pointerenter' && e.type !== 'mouseenter');
        for(const ev of nonEnterEvents) {
            expect(ev.composed).toBe(true);
            expect(ev.bubbles).toBe(true);
            expect(ev.cancelable).toBe(true);
            expect(ev.clientX).toBe(140);
            expect(ev.clientY).toBe(70);
            expect(ev.view).toBeDefined();
        }
        // pointerenter and mouseenter have bubbles:false by spec.
        const enterEvents = el.received.filter(e => e.type === 'pointerenter' || e.type === 'mouseenter');
        for(const ev of enterEvents) {
            expect(ev.bubbles).toBe(false);
        }
        // Per UI Events spec: button=0 (left) on all events.
        // buttons bitmask is 1 (bit 0 = pressed) only during press phase;
        // hover-entry, release (mouseup/pointerup), click, and dblclick use buttons=0.
        const pressEvents = new Set(['pointerdown', 'mousedown']);
        for(const ev of el.received) {
            expect(ev.button).toBe(0);
            if(pressEvents.has(ev.type)) {
                expect(ev.buttons).toBe(1);
            } else {
                expect(ev.buttons).toBe(0);
            }
        }
    });

    it('right click ends with contextmenu and uses button:2', () => {
        const el = env.addElement('ref_r', DEFAULT_RECT);
        const result = clickInjected({ refKey: 'ref_r', kind: 'right' });
        expect(result.clicked).toBe(true);
        const types = el.received.map(e => `${e.ctorName}:${e.type}`);
        // Hover-entry events precede down/up/contextmenu.
        expect(types).toEqual([
            'PointerEvent:pointerover',
            'PointerEvent:pointerenter',
            'PointerEvent:pointermove',
            'MouseEvent:mouseover',
            'MouseEvent:mouseenter',
            'MouseEvent:mousemove',
            'PointerEvent:pointerdown',
            'MouseEvent:mousedown',
            'PointerEvent:pointerup',
            'MouseEvent:mouseup',
            'MouseEvent:contextmenu',
        ]);
        // Per UI Events spec: button=2 (right) on all events.
        // buttons bitmask is 4 (bit 2 = secondary pressed) only during press phase.
        const pressEvents = new Set(['pointerdown', 'mousedown']);
        for(const ev of el.received) {
            expect(ev.button).toBe(2);
            if(pressEvents.has(ev.type)) {
                expect(ev.buttons).toBe(4);
            } else {
                expect(ev.buttons).toBe(0);
            }
        }
    });

    it('double click dispatches two full sequences and a final dblclick', () => {
        const el = env.addElement('ref_d', DEFAULT_RECT);
        const result = clickInjected({ refKey: 'ref_d', kind: 'double' });
        expect(result.clicked).toBe(true);
        const summary = el.received.map(e => `${e.type}:${e.detail.toString()}`);
        // Hover-entry events (detail:0) precede two click cycles followed by dblclick.
        expect(summary).toEqual([
            'pointerover:0',
            'pointerenter:0',
            'pointermove:0',
            'mouseover:0',
            'mouseenter:0',
            'mousemove:0',
            'pointerdown:1',
            'mousedown:1',
            'pointerup:1',
            'mouseup:1',
            'click:1',
            'pointerdown:2',
            'mousedown:2',
            'pointerup:2',
            'mouseup:2',
            'click:2',
            'dblclick:2',
        ]);
    });

    it('triple click dispatches three full sequences plus a dblclick after the second click', () => {
        const el = env.addElement('ref_t', DEFAULT_RECT);
        const result = clickInjected({ refKey: 'ref_t', kind: 'triple' });
        expect(result.clicked).toBe(true);
        const summary = el.received.map(e => `${e.type}:${e.detail.toString()}`);
        // Hover-entry events (detail:0) precede three click cycles.
        expect(summary).toEqual([
            'pointerover:0',
            'pointerenter:0',
            'pointermove:0',
            'mouseover:0',
            'mouseenter:0',
            'mousemove:0',
            'pointerdown:1',
            'mousedown:1',
            'pointerup:1',
            'mouseup:1',
            'click:1',
            'pointerdown:2',
            'mousedown:2',
            'pointerup:2',
            'mouseup:2',
            'click:2',
            'dblclick:2',
            'pointerdown:3',
            'mousedown:3',
            'pointerup:3',
            'mouseup:3',
            'click:3',
        ]);
    });

    it('listeners attached via addEventListener fire for synthetic events', () => {
        const el = env.addElement('ref_listen', DEFAULT_RECT);
        const seen: string[] = [];
        el.addEventListener('click', (ev) => {
            seen.push(`click:${ev.detail.toString()}:${ev.composed.toString()}`);
        });
        el.addEventListener('pointerdown', () => {
            seen.push('pointerdown');
        });
        el.addEventListener('pointerover', () => {
            seen.push('pointerover');
        });
        clickInjected({ refKey: 'ref_listen', kind: 'left' });
        // pointerover fires before pointerdown; click fires last.
        expect(seen).toEqual(['pointerover', 'pointerdown', 'click:1:true']);
    });

    it('falls back to the mouse-only sequence when PointerEvent is unavailable', () => {
        const el = env.addElement('ref_legacy', DEFAULT_RECT);
        env.removePointerEvent();
        const result = clickInjected({ refKey: 'ref_legacy', kind: 'left' });
        expect(result.clicked).toBe(true);
        const types = el.received.map(e => `${e.ctorName}:${e.type}`);
        // No PointerEvents — hover-entry events are mouse-only, then mousedown/mouseup/click.
        expect(types).toEqual([
            'MouseEvent:mouseover',
            'MouseEvent:mouseenter',
            'MouseEvent:mousemove',
            'MouseEvent:mousedown',
            'MouseEvent:mouseup',
            'MouseEvent:click',
        ]);
    });

    it('marks visible:false when the element has a zero-area rect (e.g. display:none) but still dispatches events', () => {
        const el = env.addElement('ref_hidden', { left: 0, top: 0, width: 0, height: 0 });
        const result = clickInjected({ refKey: 'ref_hidden', kind: 'left' });
        expect(result.clicked).toBe(true);
        expect(result.visible).toBe(false);
        // Rect center is (0, 0) — events still fire so listeners run.
        expect(result.coordinate).toEqual([0, 0]);
        expect(el.received.length).toBeGreaterThan(0);
        const types = el.received.map(e => e.type);
        expect(types).toContain('click');
    });

    it('marks visible:false when the rect has nonzero width but zero height (AND semantics)', () => {
        // The spec for "occupies area" requires BOTH dimensions to be nonzero.
        env.addElement('ref_thin', { left: 10, top: 20, width: 200, height: 0 });
        const result = clickInjected({ refKey: 'ref_thin', kind: 'left' });
        expect(result.visible).toBe(false);
    });

    it('marks visible:true when the rect has nonzero width AND height', () => {
        env.addElement('ref_visible', { left: 10, top: 20, width: 200, height: 40 });
        const result = clickInjected({ refKey: 'ref_visible', kind: 'left' });
        expect(result.visible).toBe(true);
    });

    it('records pointerdown defaultPrevented when a listener cancels it; remaining sequence still fires', () => {
        const el = env.addElement('ref_pdcancel', DEFAULT_RECT);
        el.addEventListener('pointerdown', (ev) => {
            ev.preventDefault();
        });
        const result = clickInjected({ refKey: 'ref_pdcancel', kind: 'left' });
        expect(result.clicked).toBe(true);
        expect(result.defaults).toBeDefined();
        expect(result.defaults?.pointerdown).toBe(true);
        // Conservative policy: full sequence still fires so listeners can
        // observe the events even when an earlier handler cancelled.
        expect(result.defaults?.mousedown).toBe(false);
        expect(result.defaults?.pointerup).toBe(false);
        expect(result.defaults?.mouseup).toBe(false);
        expect(result.defaults?.click).toBe(false);
        const types = el.received.map(e => `${e.ctorName}:${e.type}`);
        expect(types).toEqual([
            'PointerEvent:pointerover',
            'PointerEvent:pointerenter',
            'PointerEvent:pointermove',
            'MouseEvent:mouseover',
            'MouseEvent:mouseenter',
            'MouseEvent:mousemove',
            'PointerEvent:pointerdown',
            'MouseEvent:mousedown',
            'PointerEvent:pointerup',
            'MouseEvent:mouseup',
            'MouseEvent:click',
        ]);
    });

    it('records click defaultPrevented when a listener cancels the final click', () => {
        const el = env.addElement('ref_clickcancel', DEFAULT_RECT);
        el.addEventListener('click', (ev) => {
            ev.preventDefault();
        });
        const result = clickInjected({ refKey: 'ref_clickcancel', kind: 'left' });
        expect(result.clicked).toBe(true);
        expect(result.defaults?.click).toBe(true);
        expect(result.defaults?.pointerdown).toBe(false);
    });

    it('records contextmenu defaultPrevented for right-click cancellation', () => {
        const el = env.addElement('ref_ctxcancel', DEFAULT_RECT);
        el.addEventListener('contextmenu', (ev) => {
            ev.preventDefault();
        });
        const result = clickInjected({ refKey: 'ref_ctxcancel', kind: 'right' });
        expect(result.clicked).toBe(true);
        expect(result.defaults?.contextmenu).toBe(true);
    });

    it('records dblclick defaultPrevented for double-click cancellation', () => {
        const el = env.addElement('ref_dblcancel', DEFAULT_RECT);
        el.addEventListener('dblclick', (ev) => {
            ev.preventDefault();
        });
        const result = clickInjected({ refKey: 'ref_dblcancel', kind: 'double' });
        expect(result.clicked).toBe(true);
        expect(result.defaults?.dblclick).toBe(true);
    });

    it('omits pointer-step defaults in the legacy fallback (PointerEvent missing)', () => {
        const el = env.addElement('ref_legacy_def', DEFAULT_RECT);
        el.addEventListener('mousedown', (ev) => {
            ev.preventDefault();
        });
        env.removePointerEvent();
        const result = clickInjected({ refKey: 'ref_legacy_def', kind: 'left' });
        expect(result.clicked).toBe(true);
        expect(result.defaults?.pointerdown).toBeUndefined();
        expect(result.defaults?.pointerup).toBeUndefined();
        expect(result.defaults?.mousedown).toBe(true);
        expect(result.defaults?.click).toBe(false);
    });
});
