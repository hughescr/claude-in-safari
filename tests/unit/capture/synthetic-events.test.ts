/**
 * Unit tests for the synthetic-event helpers in
 * `src/extension/capture/synthetic-events.ts`, called directly. (The injected
 * functions in `injected-scroll.ts` run their own inlined copies; those are
 * covered by `injected-scroll.test.ts`.)
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
    clickDownInit,
    dispatchClickSequence,
    dispatchHoverEntry,
    focusNearest,
    mouseEventInit,
    parseModifiers,
    pointerEventCtor,
    pointerEventInit,
    viewportOrigin
} from '@/extension/capture/synthetic-events';

class FakeEvent {
    public readonly type: string;
    public readonly init: Record<string, unknown>;
    public readonly ctor: string = 'Event';
    public defaultPrevented = false;

    public constructor(type: string, init: Record<string, unknown> = {}) {
        this.type = type;
        this.init = init;
    }
}

class FakeMouseEvent extends FakeEvent {
    public override readonly ctor: string = 'MouseEvent';
}

class FakePointerEvent extends FakeEvent {
    public override readonly ctor: string = 'PointerEvent';
}

class FakeElement {
    public readonly received: FakeEvent[] = [];
    /** Event types whose default a listener prevents. */
    public readonly prevent = new Set<string>();
    public parentElement:     FakeElement | null = null;
    public focused = 0;
    public focus:             (() => void) | undefined;

    public constructor(focusable: boolean) {
        if(focusable) {
            this.focus = () => {
                this.focused += 1;
            };
        }
    }

    public dispatchEvent(ev: FakeEvent): boolean {
        this.received.push(ev);
        return !this.prevent.has(ev.type);
    }
}

const GLOBAL_KEYS = ['screenX', 'screenY', 'outerWidth', 'outerHeight', 'innerWidth', 'innerHeight', 'MouseEvent', 'PointerEvent'] as const;
const root = globalThis as Record<string, unknown>;
let saved: Map<string, PropertyDescriptor | undefined>;

beforeEach(() => {
    saved = new Map(GLOBAL_KEYS.map(key => [key, Object.getOwnPropertyDescriptor(root, key)]));
    Object.assign(root, {
        screenX:      10,
        screenY:      39,
        outerWidth:   1000,
        outerHeight:  1290,
        innerWidth:   1000,
        innerHeight:  1238,
        MouseEvent:   FakeMouseEvent,
        PointerEvent: FakePointerEvent,
    });
});

afterEach(() => {
    for(const [key, descriptor] of saved) {
        if(descriptor === undefined) {
            delete root[key];
        } else {
            Object.defineProperty(root, key, descriptor);
        }
    }
});

function asElement(el: FakeElement): Element {
    // boundary cast: the helpers only call dispatchEvent / focus / parentElement, which the fake provides
    return el as unknown as Element;
}

function summary(el: FakeElement): string[] {
    return el.received.map((ev) => {
        const detail = typeof ev.init.detail === 'number' ? String(ev.init.detail) : '';
        return `${ev.ctor}:${ev.type}:${String(ev.init.buttons)}:${detail}`;
    });
}

describe('parseModifiers', () => {
    it('maps every alias to its flag and ignores unknown tokens', () => {
        expect(parseModifiers('Ctrl+shift+opt+cmd+bogus')).toEqual({ ctrlKey: true, shiftKey: true, altKey: true, metaKey: true });
        expect(parseModifiers('control+option')).toEqual({ ctrlKey: true, shiftKey: false, altKey: true, metaKey: false });
        expect(parseModifiers('alt+meta+command+win+windows')).toEqual({ ctrlKey: false, shiftKey: false, altKey: true, metaKey: true });
    });

    it('sets no flag for a missing or empty string', () => {
        const none = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
        expect(parseModifiers(undefined)).toEqual(none);
        expect(parseModifiers('')).toEqual(none);
    });
});

describe('viewportOrigin / mouseEventInit / clickDownInit', () => {
    it('adds the browser-chrome inset to the outer-window corner', () => {
        expect(viewportOrigin()).toEqual({ x: 10, y: 91 });
    });

    it('builds a composed, cancelable init with screen coordinates and modifiers', () => {
        expect(mouseEventInit(5, 613, 'shift') as Record<string, unknown>).toEqual({
            bubbles:    true,
            cancelable: true,
            composed:   true,
            view:       globalThis,
            clientX:    5,
            clientY:    613,
            screenX:    15,
            screenY:    704,
            ctrlKey:    false,
            shiftKey:   true,
            altKey:     false,
            metaKey:    false,
        });
    });

    it('presses the left button for every kind but right (UI Events: button index, buttons bitmask)', () => {
        // button: 0 primary, 1 auxiliary, 2 secondary; buttons: 1 primary, 2 secondary, 4 auxiliary.
        expect(clickDownInit(1, 2, 'left', undefined)).toMatchObject({ button: 0, buttons: 1 });
        expect(clickDownInit(1, 2, 'double', undefined)).toMatchObject({ button: 0, buttons: 1 });
        expect(clickDownInit(1, 2, 'triple', undefined)).toMatchObject({ button: 0, buttons: 1 });
        expect(clickDownInit(1, 2, 'right', undefined)).toMatchObject({ button: 2, buttons: 2 });
    });
});

describe('pointerEventCtor / pointerEventInit', () => {
    it('returns the page\'s PointerEvent, or undefined when the page removed it', () => {
        expect(pointerEventCtor()).toBe(FakePointerEvent as unknown as typeof PointerEvent);
        delete root.PointerEvent;
        expect(pointerEventCtor()).toBeUndefined();
    });

    it('marks the init as the primary mouse pointer', () => {
        expect(pointerEventInit({ clientX: 3 })).toEqual({ clientX: 3, pointerId: 1, pointerType: 'mouse', isPrimary: true });
    });
});

describe('focusNearest', () => {
    it('focuses the nearest focusable ancestor and stops there', () => {
        const top = new FakeElement(true);
        const middle = new FakeElement(true);
        const leaf = new FakeElement(false);
        leaf.parentElement = middle;
        middle.parentElement = top;
        focusNearest(asElement(leaf));
        expect([leaf.focused, middle.focused, top.focused]).toEqual([0, 1, 0]);
    });

    it('swallows a throwing focus()', () => {
        const el = new FakeElement(false);
        el.focus = () => {
            throw new Error('nope');
        };
        expect(() => {
            focusNearest(asElement(el));
        }).not.toThrow();
    });
});

describe('dispatchHoverEntry', () => {
    it('dispatches pointer then mouse entry events; the enter events do not bubble', () => {
        const el = new FakeElement(false);
        dispatchHoverEntry(asElement(el), { bubbles: true, buttons: 0 }, pointerEventCtor());
        expect(el.received.map(ev => `${ev.ctor}:${ev.type}:${String(ev.init.bubbles)}`)).toEqual([
            'PointerEvent:pointerover:true',
            'PointerEvent:pointerenter:false',
            'PointerEvent:pointermove:true',
            'MouseEvent:mouseover:true',
            'MouseEvent:mouseenter:false',
            'MouseEvent:mousemove:true',
        ]);
    });

    it('skips the pointer events without a PointerEvent constructor', () => {
        const el = new FakeElement(false);
        dispatchHoverEntry(asElement(el), {}, undefined);
        expect(el.received.map(ev => ev.type)).toEqual(['mouseover', 'mouseenter', 'mousemove']);
    });
});

describe('dispatchClickSequence', () => {
    it('dispatches a double click: two press/release cycles, then dblclick, focusing on each press', () => {
        const el = new FakeElement(true);
        const defaults = dispatchClickSequence(asElement(el), 'double', { buttons: 1 }, true);
        expect(summary(el).slice(6)).toEqual([
            'PointerEvent:pointerdown:1:1',
            'MouseEvent:mousedown:1:1',
            'PointerEvent:pointerup:0:1',
            'MouseEvent:mouseup:0:1',
            'MouseEvent:click:0:1',
            'PointerEvent:pointerdown:1:2',
            'MouseEvent:mousedown:1:2',
            'PointerEvent:pointerup:0:2',
            'MouseEvent:mouseup:0:2',
            'MouseEvent:click:0:2',
            'MouseEvent:dblclick:0:2',
        ]);
        expect(el.focused).toBe(2);
        expect(defaults).toEqual({ pointerdown: false, mousedown: false, pointerup: false, mouseup: false, click: false, dblclick: false });
    });

    it('reports prevented defaults, uses contextmenu for right, and does not focus when told not to', () => {
        const el = new FakeElement(true);
        el.prevent.add('mousedown');
        el.prevent.add('contextmenu');
        delete root.PointerEvent;
        const defaults = dispatchClickSequence(asElement(el), 'right', { button: 2, buttons: 2 }, false);
        expect(el.received.map(ev => ev.type)).toEqual(['mouseover', 'mouseenter', 'mousemove', 'mousedown', 'mouseup', 'contextmenu']);
        expect(el.focused).toBe(0);
        expect(defaults).toEqual({ mousedown: true, mouseup: false, contextmenu: true });
    });

    it('dispatches a triple click as a double click plus a third cycle', () => {
        const el = new FakeElement(false);
        dispatchClickSequence(asElement(el), 'triple', {}, false);
        const clicks = el.received.filter(ev => ev.type === 'click' || ev.type === 'dblclick').map(ev => `${ev.type}:${String(ev.init.detail)}`);
        expect(clicks).toEqual(['click:1', 'click:2', 'dblclick:2', 'click:3']);
    });
});
