/**
 * Tests of the `computer` tool's coordinate-space injected functions
 * (`src/extension/capture/injected-coordinates.ts`), each evaluated from its
 * serialized source in a scope without its module, as `executeScript` runs
 * it — so they also prove the helpers (`windowViewportOrigin`, and
 * `viewportOrigin` from `synthetic-events.ts`) were pasted into each body.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { isolateRefState, numberElement } from '../../helpers/ref-hwm';
import {
    refCoordinateInjected,
    viewportSizeInjected,
    windowScreenOriginInjected
} from '@/extension/capture/injected-coordinates';

isolateRefState();

function detached<F extends (...args: never[]) => unknown>(fn: F): F {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates executeScript's page-world evaluation of the serialized function; the source is our own module's
    return new Function(`return (${fn.toString()})`)() as F;
}

const GEOMETRY = { screenX: 10, screenY: 39, outerWidth: 1000, outerHeight: 1290, innerWidth: 1000, innerHeight: 1238 };
const KEYS = ['window', ...Object.keys(GEOMETRY)];
const root = globalThis as Record<string, unknown>;
let saved: Map<string, PropertyDescriptor | undefined>;

beforeEach(() => {
    saved = new Map(KEYS.map(key => [key, Object.getOwnPropertyDescriptor(root, key)]));
    // As in a page: `window` is the global object, carrying the geometry.
    Object.assign(root, GEOMETRY, { window: root });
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

class FakeElement {
    public isConnected = true;
    public scrolled = 0;

    public scrollIntoView(): void {
        this.scrolled += 1;
    }

    public getBoundingClientRect(): { left: number, top: number, width: number, height: number } {
        return { left: 100, top: 50, width: 80, height: 41 };
    }
}

describe('windowScreenOriginInjected', () => {
    it('reports the viewport origin: the outer-window corner plus the chrome inset', () => {
        expect(detached(windowScreenOriginInjected)({ points: [] })).toEqual({ found: true, screenX: 10, screenY: 91 });
        // Points on the viewport's edges are inside (0 ≤ x < 1000, 0 ≤ y < 1238).
        expect(detached(windowScreenOriginInjected)({ points: [[0, 0], [999, 1237]] }))
            .toEqual({ found: true, screenX: 10, screenY: 91 });
    });

    it('omits the origin when the window geometry is hidden', () => {
        root.window = {};
        expect(detached(windowScreenOriginInjected)({ points: [] })).toEqual({ found: true });
    });

    it('reports the viewport size and no origin when a point is outside the viewport', () => {
        const size = { width: 1000, height: 1238 };
        for(const point of [[10, -1], [-1, 10], [1000, 10], [10, 1238]] as [number, number][]) {
            expect(detached(windowScreenOriginInjected)({ points: [[5, 5], point] }))
                .toEqual({ found: true, outsideViewport: size });
        }
    });
});

describe('viewportSizeInjected', () => {
    it('reports innerWidth × innerHeight when both are finite positive numbers', () => {
        root.innerWidth = 1023;
        root.innerHeight = 700;
        expect(detached(viewportSizeInjected)()).toEqual({ viewport: { width: 1023, height: 700 } });
    });

    it('reports nothing otherwise', () => {
        root.innerWidth = 0;
        root.innerHeight = 700;
        expect(detached(viewportSizeInjected)()).toEqual({});
        root.innerWidth = 1000;
        root.innerHeight = Number.NaN;
        expect(detached(viewportSizeInjected)()).toEqual({});
        root.innerWidth = undefined;
        root.innerHeight = 700;
        expect(detached(viewportSizeInjected)()).toEqual({});
    });
});

describe('refCoordinateInjected', () => {
    it('returns the ref\'s center, visibility and the viewport origin', () => {
        const el = new FakeElement();
        const ref = numberElement(el);
        expect(detached(refCoordinateInjected)({ ref })).toEqual({
            found: true, x: 140, y: 71, visible: true, screenX: 10, screenY: 91, counter: ref,
        });
        expect(el.scrolled).toBe(1);
    });

    it('reports a miss with the origin and the registry counter', () => {
        expect(detached(refCoordinateInjected)({ ref: 5 })).toEqual({
            found: false, reason: 'element-not-found', screenX: 10, screenY: 91, counter: 0,
        });
        const el = new FakeElement();
        const ref = numberElement(el);
        el.isConnected = false;
        root.window = {};
        expect(detached(refCoordinateInjected)({ ref })).toEqual({
            found: false, reason: 'disconnected', screenX: undefined, screenY: undefined, counter: ref,
        });
    });
});
