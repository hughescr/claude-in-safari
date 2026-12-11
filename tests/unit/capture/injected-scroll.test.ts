/**
 * Direct unit tests for the page-world injected functions in
 * `src/extension/capture/injected-scroll.ts`. The handler-level tests in
 * `tests/unit/handlers/computer.test.ts` stub `executeScript` and never
 * exercise the injected function bodies themselves — these tests run them
 * directly against a hand-rolled DOM fake so the click sequencing /
 * shadow-DOM `composed` flag / hidden-element handling / ref lookup are
 * observable.
 *
 * Ref contract (`scrollToInjected`, `hoverInjected`, `clickInjected`): the
 * `ref` arg is the element's registry NUMBER (`N` of `ref_N`), looked up in
 * `globalThis.__csc_ref_registry__v3`. A miss reports `reason:
 * 'element-not-found'` (never issued / collected / no registry on the page)
 * or `'disconnected'` (still alive but detached); lookups never delete
 * entries and never create the registry; every ref-bearing result carries the
 * registry `counter` (0 without a registry).
 *
 * We don't pull jsdom (multi-MB, brings its own quirks). Instead, install
 * minimal `MouseEvent` / `PointerEvent` / `Event` constructors plus
 * `document` on `globalThis` for the duration of each test, then restore.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { installedRefRegistry, isolateRefState, numberElement, REF_REGISTRY_KEY, refRegistry } from '../../helpers/ref-hwm';
import {
    clickInjected,
    coordinateClickInjected,
    dragInjected,
    hoverInjected,
    scrollInjected,
    scrollToInjected
} from '@/extension/capture/injected-scroll';

isolateRefState();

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
    /** The registry number (`N` of `ref_N`) the element was seeded under. */
    ref:                 number;
    rectOpts:            FakeRectOpts;
    received:            CapturedEvent[];
    listeners:           Map<string, ((ev: FakeEvent) => void)[]>;
    scrollIntoViewCalls: number;
    /** Always null — FakeElement has no DOM parent; stops tryFocus upward walk. */
    parentElement = null;

    /**
     * `Node.isConnected` proxy. The injected helpers reject refs whose
     * elements have `isConnected === false`, matching the real DOM "detached
     * subtree" case. Tests toggle this to drive the `disconnected` branch.
     */
    isConnected = true;

    constructor(ref: number, rectOpts: FakeRectOpts) {
        this.ref = ref;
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
    /** What `elementFromPoint` returns (the coordinate hover path). */
    pointElement: FakeElement | null = null;

    elementFromPoint(_x: number, _y: number): FakeElement | null {
        return this.pointElement;
    }
}

/** The page-world registry (`globalThis.__csc_ref_registry__v3`), keyed by fake elements. */
interface TestRegistry {
    idToRef: Map<number, WeakRef<object>>
}

function registryView(): TestRegistry | undefined {
    return refRegistry();
}

interface InstalledGlobals {
    document:           FakeDocument
    restore:            () => void
    /**
     * Install a fresh element under the next registry number, creating the
     * registry on first use (as the injected allocators do).
     */
    addElement:         (rect: FakeRectOpts) => FakeElement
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

    const document = new FakeDocument();
    root.document = document;
    root.MouseEvent = FakeMouseEvent;
    root.PointerEvent = FakePointerEvent;
    root.Event = FakeEvent;

    return {
        document,
        addElement: (rect) => {
            const registry = installedRefRegistry();
            const el = new FakeElement(registry.counter + 1, rect);
            expect(numberElement(el)).toBe(el.ref);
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

/** The hover-entry events dispatched before any press, pointer-capable page. */
const HOVER_ENTRY = [
    'PointerEvent:pointerover',
    'PointerEvent:pointerenter',
    'PointerEvent:pointermove',
    'MouseEvent:mouseover',
    'MouseEvent:mouseenter',
    'MouseEvent:mousemove',
];

describe('scrollToInjected', () => {
    let env: InstalledGlobals;

    beforeEach(() => {
        env = installPageGlobals();
    });

    afterEach(() => {
        env.restore();
    });

    it('scrolls the element numbered `ref` into view and returns the registry counter', () => {
        env.addElement(DEFAULT_RECT);
        const el = env.addElement(DEFAULT_RECT);
        const result = scrollToInjected({ ref: el.ref });
        expect(result).toEqual({ scrolled: true, counter: 2 });
        expect(el.scrollIntoViewCalls).toBe(1);
    });

    it('reports element-not-found, counter 0, when the page has no registry, and does not create one', () => {
        const result = scrollToInjected({ ref: 5 });
        expect(result).toEqual({ scrolled: false, reason: 'element-not-found', counter: 0 });
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });

    it('reports element-not-found for a number an installed, empty registry never issued', () => {
        installedRefRegistry();
        const result = scrollToInjected({ ref: 5 });
        expect(result).toEqual({ scrolled: false, reason: 'element-not-found', counter: 0 });
        expect(registryView()?.idToRef.size).toBe(0);
    });

    it('reports element-not-found when the issued number is not in this registry, with the counter', () => {
        env.addElement(DEFAULT_RECT);
        env.addElement(DEFAULT_RECT);
        const result = scrollToInjected({ ref: 99 });
        expect(result.scrolled).toBe(false);
        expect(result.reason).toBe('element-not-found');
        expect(result.counter).toBe(2);
    });

    it('reports element-not-found when the element has been garbage-collected (WeakRef dead)', () => {
        env.addElement(DEFAULT_RECT);
        const registry = registryView();
        // A WeakRef whose target is gone: deref() is undefined.
        registry?.idToRef.set(1, { deref: () => undefined } as WeakRef<object>);
        const result = scrollToInjected({ ref: 1 });
        expect(result.reason).toBe('element-not-found');
        expect(result.scrolled).toBe(false);
    });

    it('reports disconnected for a detached element, never scrolls it, and keeps the entry', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.isConnected = false;
        const result = scrollToInjected({ ref: el.ref });
        expect(result).toEqual({ scrolled: false, reason: 'disconnected', counter: 1 });
        expect(el.scrollIntoViewCalls).toBe(0);
        expect(registryView()?.idToRef.has(el.ref)).toBe(true);
    });

    it('a re-attached element resolves again under the same number', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.isConnected = false;
        expect(scrollToInjected({ ref: el.ref }).reason).toBe('disconnected');
        el.isConnected = true;
        expect(scrollToInjected({ ref: el.ref })).toEqual({ scrolled: true, counter: 1 });
    });

    it('never reports a stale generation', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.isConnected = false;
        const result = scrollToInjected({ ref: el.ref });
        expect(JSON.stringify(result)).not.toContain('stale_generation');
    });
});

describe('hoverInjected', () => {
    let env: InstalledGlobals;

    beforeEach(() => {
        env = installPageGlobals();
    });

    afterEach(() => {
        env.restore();
    });

    it('ref path: dispatches the hover-entry sequence at the element centre and returns the counter', () => {
        const el = env.addElement(DEFAULT_RECT);
        const result = hoverInjected({ ref: el.ref });
        expect(result).toEqual({ hovered: true, counter: 1 });
        expect(el.scrollIntoViewCalls).toBe(1);
        expect(el.received.map(e => `${e.ctorName}:${e.type}`)).toEqual(HOVER_ENTRY);
        for(const ev of el.received) {
            expect(ev.clientX).toBe(140);
            expect(ev.clientY).toBe(70);
        }
    });

    it('ref path: a never-issued number reports element-not-found with the counter', () => {
        env.addElement(DEFAULT_RECT);
        const result = hoverInjected({ ref: 42 });
        expect(result).toEqual({ hovered: false, reason: 'element-not-found', counter: 1 });
    });

    it('ref path: a detached element reports disconnected and receives no events', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.isConnected = false;
        const result = hoverInjected({ ref: el.ref });
        expect(result).toEqual({ hovered: false, reason: 'disconnected', counter: 1 });
        expect(el.received).toHaveLength(0);
        expect(registryView()?.idToRef.has(el.ref)).toBe(true);
    });

    it('coordinate path: hovers the element at the point, returns no counter, and never creates the registry', () => {
        const el = new FakeElement(0, DEFAULT_RECT);
        env.document.pointElement = el;
        expect(registryView()).toBeUndefined();

        const result = hoverInjected({ x: 12, y: 34 });

        expect(result).toEqual({ hovered: true });
        expect(Object.hasOwn(result, 'counter')).toBe(false);
        expect(el.received.map(e => `${e.ctorName}:${e.type}`)).toEqual(HOVER_ENTRY);
        expect(el.received[0]?.clientX).toBe(12);
        expect(el.received[0]?.clientY).toBe(34);
        // The registry must not exist: the coordinate path runs in MAIN.
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });

    it('coordinate path: nothing at the point reports element-not-found without creating the registry', () => {
        env.document.pointElement = null;
        const result = hoverInjected({ x: 1, y: 2 });
        expect(result).toEqual({ hovered: false, reason: 'element-not-found' });
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });

    it('hover with neither ref nor coordinates is element-not-found and creates no registry', () => {
        const result = hoverInjected({});
        expect(result.hovered).toBe(false);
        expect(result.reason).toBe('element-not-found');
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });
});

describe('clickInjected', () => {
    let env: InstalledGlobals;

    beforeEach(() => {
        env = installPageGlobals();
    });

    afterEach(() => {
        env.restore();
    });

    it('returns element-not-found (with the counter) when the registry has no element for the number', () => {
        // The lookup happens via the ISOLATED-world registry, not
        // querySelector. A miss is reported with its reason so the handler can
        // map it to `ref_stale` / `ref_unknown` for the wire.
        env.addElement(DEFAULT_RECT);
        const result = clickInjected({ ref: 999, kind: 'left' });
        expect(result.clicked).toBe(false);
        expect(result.reason).toBe('element-not-found');
        expect(result.coordinate).toBeUndefined();
        expect(result.counter).toBe(1);
    });

    it('returns element-not-found on an empty registry, counter 0', () => {
        const result = clickInjected({ ref: 1, kind: 'left' });
        expect(result.clicked).toBe(false);
        expect(result.reason).toBe('element-not-found');
        expect(result.counter).toBe(0);
    });

    it('returns disconnected for a detached element, dispatches nothing, and keeps the entry', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.isConnected = false;
        const result = clickInjected({ ref: el.ref, kind: 'left' });
        expect(result.clicked).toBe(false);
        expect(result.reason).toBe('disconnected');
        expect(result.counter).toBe(1);
        expect(el.received).toHaveLength(0);
        expect(registryView()?.idToRef.has(el.ref)).toBe(true);
    });

    it('a miss never reports stale_generation', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.isConnected = false;
        expect(JSON.stringify(clickInjected({ ref: el.ref, kind: 'left' }))).not.toContain('stale_generation');
        expect(JSON.stringify(clickInjected({ ref: 77, kind: 'left' }))).not.toContain('stale_generation');
    });

    it('a re-attached element is clickable again under the same number', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.isConnected = false;
        expect(clickInjected({ ref: el.ref, kind: 'left' }).reason).toBe('disconnected');
        el.isConnected = true;
        const again = clickInjected({ ref: el.ref, kind: 'left' });
        expect(again.clicked).toBe(true);
        expect(again.counter).toBe(1);
    });

    it('left click dispatches hover-entry then pointerdown -> mousedown -> pointerup -> mouseup -> click with composed:true', () => {
        const el = env.addElement({ left: 100, top: 50, width: 80, height: 40 });
        const result = clickInjected({ ref: el.ref, kind: 'left' });
        expect(result.clicked).toBe(true);
        expect(result.visible).toBe(true);
        expect(result.counter).toBe(1);
        // Bounding-rect center is (140, 70).
        expect(result.coordinate).toEqual([140, 70]);
        expect(el.scrollIntoViewCalls).toBe(1);
        const types = el.received.map(e => `${e.ctorName}:${e.type}`);
        // Full sequence: hover-entry events precede the down/up/click sequence,
        // matching real browser behavior when the cursor first enters an element.
        expect(types).toEqual([
            ...HOVER_ENTRY,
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
        const el = env.addElement(DEFAULT_RECT);
        const result = clickInjected({ ref: el.ref, kind: 'right' });
        expect(result.clicked).toBe(true);
        const types = el.received.map(e => `${e.ctorName}:${e.type}`);
        // Hover-entry events precede down/up/contextmenu.
        expect(types).toEqual([
            ...HOVER_ENTRY,
            'PointerEvent:pointerdown',
            'MouseEvent:mousedown',
            'PointerEvent:pointerup',
            'MouseEvent:mouseup',
            'MouseEvent:contextmenu',
        ]);
        // Per UI Events spec: `button` is the index of the button that
        // changed state (2 = secondary/right) on the press, release and
        // contextmenu events, and 0 on the hover entry, where none changed.
        // `buttons` is the held-buttons bitmask: 2 (secondary) only during
        // the press phase, 0 otherwise. (4 would be the auxiliary/middle button.)
        const pressEvents = new Set(['pointerdown', 'mousedown']);
        const hoverEntry = new Set(['pointerover', 'pointerenter', 'pointermove', 'mouseover', 'mouseenter', 'mousemove']);
        for(const ev of el.received) {
            expect(ev.button).toBe(hoverEntry.has(ev.type) ? 0 : 2);
            expect(ev.buttons).toBe(pressEvents.has(ev.type) ? 2 : 0);
        }
    });

    it('double click dispatches two full sequences and a final dblclick', () => {
        const el = env.addElement(DEFAULT_RECT);
        const result = clickInjected({ ref: el.ref, kind: 'double' });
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
        const el = env.addElement(DEFAULT_RECT);
        const result = clickInjected({ ref: el.ref, kind: 'triple' });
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
        const el = env.addElement(DEFAULT_RECT);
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
        clickInjected({ ref: el.ref, kind: 'left' });
        // pointerover fires before pointerdown; click fires last.
        expect(seen).toEqual(['pointerover', 'pointerdown', 'click:1:true']);
    });

    it('falls back to the mouse-only sequence when PointerEvent is unavailable', () => {
        const el = env.addElement(DEFAULT_RECT);
        env.removePointerEvent();
        const result = clickInjected({ ref: el.ref, kind: 'left' });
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
        const el = env.addElement({ left: 0, top: 0, width: 0, height: 0 });
        const result = clickInjected({ ref: el.ref, kind: 'left' });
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
        const el = env.addElement({ left: 10, top: 20, width: 200, height: 0 });
        const result = clickInjected({ ref: el.ref, kind: 'left' });
        expect(result.visible).toBe(false);
    });

    it('marks visible:true when the rect has nonzero width AND height', () => {
        const el = env.addElement({ left: 10, top: 20, width: 200, height: 40 });
        const result = clickInjected({ ref: el.ref, kind: 'left' });
        expect(result.visible).toBe(true);
    });

    it('records pointerdown defaultPrevented when a listener cancels it; remaining sequence still fires', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.addEventListener('pointerdown', (ev) => {
            ev.preventDefault();
        });
        const result = clickInjected({ ref: el.ref, kind: 'left' });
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
            ...HOVER_ENTRY,
            'PointerEvent:pointerdown',
            'MouseEvent:mousedown',
            'PointerEvent:pointerup',
            'MouseEvent:mouseup',
            'MouseEvent:click',
        ]);
    });

    it('records click defaultPrevented when a listener cancels the final click', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.addEventListener('click', (ev) => {
            ev.preventDefault();
        });
        const result = clickInjected({ ref: el.ref, kind: 'left' });
        expect(result.clicked).toBe(true);
        expect(result.defaults?.click).toBe(true);
        expect(result.defaults?.pointerdown).toBe(false);
    });

    it('records contextmenu defaultPrevented for right-click cancellation', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.addEventListener('contextmenu', (ev) => {
            ev.preventDefault();
        });
        const result = clickInjected({ ref: el.ref, kind: 'right' });
        expect(result.clicked).toBe(true);
        expect(result.defaults?.contextmenu).toBe(true);
    });

    it('records dblclick defaultPrevented for double-click cancellation', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.addEventListener('dblclick', (ev) => {
            ev.preventDefault();
        });
        const result = clickInjected({ ref: el.ref, kind: 'double' });
        expect(result.clicked).toBe(true);
        expect(result.defaults?.dblclick).toBe(true);
    });

    it('omits pointer-step defaults in the legacy fallback (PointerEvent missing)', () => {
        const el = env.addElement(DEFAULT_RECT);
        el.addEventListener('mousedown', (ev) => {
            ev.preventDefault();
        });
        env.removePointerEvent();
        const result = clickInjected({ ref: el.ref, kind: 'left' });
        expect(result.clicked).toBe(true);
        expect(result.defaults?.pointerdown).toBeUndefined();
        expect(result.defaults?.pointerup).toBeUndefined();
        expect(result.defaults?.mousedown).toBe(true);
        expect(result.defaults?.click).toBe(false);
    });
});

describe('ref-bearing injected functions are self-contained under toString', () => {
    let env: InstalledGlobals;

    beforeEach(() => {
        env = installPageGlobals();
    });

    afterEach(() => {
        env.restore();
    });

    /** Evaluate a function's source in a fresh scope, as `executeScript({ func })` does. */
    function detach<T>(fn: T): T {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        return new Function(`return (${String(fn)})`)() as T;
    }

    it('scrollToInjected resolves and misses from its serialized source', () => {
        const el = env.addElement(DEFAULT_RECT);
        const scrollTo = detach(scrollToInjected);
        expect(scrollTo({ ref: el.ref })).toEqual({ scrolled: true, counter: 1 });
        expect(scrollTo({ ref: 50 })).toEqual({ scrolled: false, reason: 'element-not-found', counter: 1 });
    });

    it('hoverInjected: ref path resolves, coordinate path never creates the registry', () => {
        const hover = detach(hoverInjected);
        const el = env.addElement(DEFAULT_RECT);
        expect(hover({ ref: el.ref })).toEqual({ hovered: true, counter: 1 });

        Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
        env.document.pointElement = new FakeElement(0, DEFAULT_RECT);
        expect(hover({ x: 1, y: 1 })).toEqual({ hovered: true });
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });

    it('clickInjected resolves and reports disconnected from its serialized source', () => {
        const el = env.addElement(DEFAULT_RECT);
        const click = detach(clickInjected);
        expect(click({ ref: el.ref, kind: 'left' }).clicked).toBe(true);
        el.isConnected = false;
        const miss = click({ ref: el.ref, kind: 'left' });
        expect(miss.reason).toBe('disconnected');
        expect(miss.counter).toBe(1);
    });
});

describe('ref-bearing injected functions on a page with no registry', () => {
    let env: InstalledGlobals;

    beforeEach(() => {
        env = installPageGlobals();
    });

    afterEach(() => {
        env.restore();
    });

    it('report element-not-found with counter 0, dispatch nothing, and create no registry', () => {
        // An element exists at the point, but no ref was ever issued here.
        const el = new FakeElement(1, DEFAULT_RECT);
        env.document.pointElement = el;
        expect(clickInjected({ ref: 1, kind: 'left' })).toEqual({ clicked: false, reason: 'element-not-found', counter: 0 });
        expect(hoverInjected({ ref: 1 })).toEqual({ hovered: false, reason: 'element-not-found', counter: 0 });
        expect(scrollToInjected({ ref: 1 })).toEqual({ scrolled: false, reason: 'element-not-found', counter: 0 });
        expect(el.received).toHaveLength(0);
        expect(el.scrollIntoViewCalls).toBe(0);
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });
});

describe('coordinate pointer actions outside the viewport', () => {
    const root = globalThis as Record<string, unknown>;
    const SIZE = { width: 800, height: 600 };
    let env: InstalledGlobals;
    let saved: Map<string, PropertyDescriptor | undefined>;
    let el: FakeElement;
    let scrolledBy: number;

    beforeEach(() => {
        env = installPageGlobals();
        saved = new Map(['innerWidth', 'innerHeight', 'scrollBy'].map(key => [key, Object.getOwnPropertyDescriptor(root, key)]));
        scrolledBy = 0;
        Object.assign(root, {
            innerWidth:  SIZE.width,
            innerHeight: SIZE.height,
            scrollBy:    () => {
                scrolledBy += 1;
            },
        });
        el = new FakeElement(0, DEFAULT_RECT);
        env.document.pointElement = el;
    });

    afterEach(() => {
        for(const [key, descriptor] of saved) {
            if(descriptor === undefined) {
                delete root[key];
            } else {
                Object.defineProperty(root, key, descriptor);
            }
        }
        env.restore();
    });

    const OUTSIDE: [number, number][] = [[10, -1], [-1, 10], [800, 10], [10, 600]];

    it('click, hover and scroll report the viewport size and dispatch nothing', () => {
        for(const [x, y] of OUTSIDE) {
            expect(coordinateClickInjected({ kind: 'left', x, y })).toEqual({ clicked: false, outsideViewport: SIZE });
            expect(hoverInjected({ x, y })).toEqual({ hovered: false, outsideViewport: SIZE });
            expect(scrollInjected({ direction: 'down', amount: 3, x, y }))
                .toEqual({ scrolledX: 0, scrolledY: 0, outsideViewport: SIZE });
        }
        expect(el.received).toHaveLength(0);
        expect(scrolledBy).toBe(0);
    });

    it('drag reports the viewport size and dispatches nothing when either end is outside', () => {
        for(const [x, y] of OUTSIDE) {
            expect(dragInjected({ startX: x, startY: y, endX: 5, endY: 5 })).toEqual({ dragged: false, outsideViewport: SIZE });
            expect(dragInjected({ startX: 5, startY: 5, endX: x, endY: y })).toEqual({ dragged: false, outsideViewport: SIZE });
        }
        expect(el.received).toHaveLength(0);
    });

    it('points on the viewport\'s edges are inside and act as before', () => {
        expect(coordinateClickInjected({ kind: 'left', x: 0, y: 0 }).clicked).toBe(true);
        expect(hoverInjected({ x: 799, y: 599 })).toEqual({ hovered: true });
        expect(el.received.length).toBeGreaterThan(0);
    });
});
