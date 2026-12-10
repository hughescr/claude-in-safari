/**
 * The page's ref registry is installed by ONE injected function,
 * `installRefRegistry`, and carries its own methods; every other injected
 * function only reads `globalThis.__csc_ref_registry__v3`.
 *
 * Pinned here:
 *   - the install is idempotent: an existing registry keeps its state;
 *   - the installer and the methods it installs work from serialized source;
 *   - `refNumberFor` / `elementForRef` semantics, including the absolute
 *     ceiling `refNumberFor` never numbers above;
 *   - a new registry starts above an older build's v2 registry counter;
 *   - an allocating function (`findInjected`, `readPageInjected`) on a page
 *     with no registry returns `{ registryMissing: true }` and does nothing
 *     else: it reads no DOM, numbers nothing and creates no registry, even
 *     when an older build's data-only `__csc_ref_registry__v2` is present.
 *
 * The dead-entry sweep is pinned in `ref-registry-sweep.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { installedRefRegistry, isolateRefState, NO_CEILING, numberElement, REF_REGISTRY_KEY, refRegistry } from '../../helpers/ref-hwm';
import { findInjected } from '@/extension/dom/injected-find';
import { readPageInjected } from '@/extension/dom/injected-read-page';
import { installRefRegistry } from '@/extension/dom/injected-ref-registry';

isolateRefState();

class FakeElement {
    public isConnected = true;
}

const asElement = (el: FakeElement): Element => el as unknown as Element;

describe('installRefRegistry', () => {
    it('installs an empty registry with its methods', () => {
        expect(refRegistry()).toBeUndefined();
        expect(installRefRegistry()).toEqual({ installed: true });
        const registry = refRegistry();
        expect(registry?.counter).toBe(0);
        expect(registry?.idToRef.size).toBe(0);
        expect(typeof registry?.refNumberFor).toBe('function');
        expect(typeof registry?.elementForRef).toBe('function');
    });

    it('is idempotent: a second install keeps the registry, its numbers and its counter', () => {
        const el = new FakeElement();
        const registry = installedRefRegistry();
        expect(registry.refNumberFor(asElement(el), 41, NO_CEILING)).toBe(42);

        expect(installRefRegistry()).toEqual({ installed: false });

        expect(refRegistry()).toBe(registry);
        expect(registry.counter).toBe(42);
        expect(registry.refNumberFor(asElement(el), 0, NO_CEILING)).toBe(42);
        expect(registry.elementForRef(42)).toEqual({ el: asElement(el) });
    });

    describe('with an older build\'s v2 registry in the document', () => {
        const root = globalThis as Record<string, unknown>;

        afterEach(() => {
            Reflect.deleteProperty(root, '__csc_ref_registry__v2');
        });

        it('starts its counter at the v2 counter, so numbers the old registry issued are never issued again here', () => {
            root.__csc_ref_registry__v2 = { elToId: new WeakMap(), idToRef: new Map(), counter: 57, sizeAfterSweep: 0 };
            const registry = installedRefRegistry();
            expect(registry.counter).toBe(57);
            // Even with a lower mark, the next number is above the old ones.
            expect(registry.refNumberFor(asElement(new FakeElement()), 3, NO_CEILING)).toBe(58);
        });

        it('ignores a v2 counter that is missing, not a number, not finite, or not positive', () => {
            for(const counter of [undefined, '9', Number.NaN, Number.POSITIVE_INFINITY, -4, 0]) {
                Reflect.deleteProperty(root, REF_REGISTRY_KEY);
                root.__csc_ref_registry__v2 = { counter };
                expect(installedRefRegistry().counter).toBe(0);
            }
        });
    });

    it('works from its serialized source, as executeScript runs it', () => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = new Function(`return (${String(installRefRegistry)})`)() as typeof installRefRegistry;
        expect(detached()).toEqual({ installed: true });
        expect(detached()).toEqual({ installed: false });
        const el = new FakeElement();
        const registry = installedRefRegistry();
        expect(registry.refNumberFor(asElement(el), 0, NO_CEILING)).toBe(1);
        expect(registry.elementForRef(1)).toEqual({ el: asElement(el) });
    });
});

describe('registry methods', () => {
    it('refNumberFor numbers above max(counter, hwm) and keeps an element\'s number', () => {
        const registry = installedRefRegistry();
        const [a, b, c] = [new FakeElement(), new FakeElement(), new FakeElement()];
        expect(registry.refNumberFor(asElement(a), 0, NO_CEILING)).toBe(1);
        expect(registry.refNumberFor(asElement(b), 10, NO_CEILING)).toBe(11);
        // Below the counter: the counter wins.
        expect(registry.refNumberFor(asElement(c), 3, NO_CEILING)).toBe(12);
        expect(registry.refNumberFor(asElement(a), 100, NO_CEILING)).toBe(1);
        expect(registry.counter).toBe(12);
    });

    it('refNumberFor never issues a new number above the ceiling: it numbers nothing and returns undefined', () => {
        const registry = installedRefRegistry();
        const [a, b, c] = [new FakeElement(), new FakeElement(), new FakeElement()];
        // Up to the ceiling, inclusive.
        expect(registry.refNumberFor(asElement(a), 10, 11)).toBe(11);
        expect(registry.refNumberFor(asElement(b), 10, 11)).toBeUndefined();
        expect(registry.counter).toBe(11);
        expect(registry.idToRef.size).toBe(1);
        expect(registry.elementForRef(12)).toEqual({ reason: 'element-not-found' });
        // An element that already has a number keeps it, even above the ceiling.
        expect(registry.refNumberFor(asElement(a), 0, 5)).toBe(11);
        // The page's counter above the call's hwm: the ceiling is absolute
        // (hwm + reserve), not counted from the counter.
        expect(registry.refNumberFor(asElement(c), 2, 2 + 9)).toBeUndefined();
        expect(registry.refNumberFor(asElement(c), 2, 2 + 10)).toBe(12);
        expect(registry.counter).toBe(12);
    });

    it('elementForRef: connected → the element; detached → disconnected (entry kept); never issued → element-not-found', () => {
        const registry = installedRefRegistry();
        const el = new FakeElement();
        const n = numberElement(el);
        expect(registry.elementForRef(n)).toEqual({ el: asElement(el) });
        el.isConnected = false;
        expect(registry.elementForRef(n)).toEqual({ reason: 'disconnected' });
        expect(registry.idToRef.has(n)).toBe(true);
        el.isConnected = true;
        expect(registry.elementForRef(n)).toEqual({ el: asElement(el) });
        expect(registry.elementForRef(n + 1)).toEqual({ reason: 'element-not-found' });
    });
});

describe('allocating functions on a page with no registry', () => {
    const root = globalThis as Record<string, unknown>;
    let hadDocument = false;
    let savedDocument: unknown;
    let documentReads = 0;

    beforeEach(() => {
        hadDocument = Object.hasOwn(root, 'document');
        savedDocument = root.document;
        documentReads = 0;
        // Any DOM access fails the test: the sentinel path must touch nothing.
        Object.defineProperty(root, 'document', {
            configurable: true,
            get:          () => {
                documentReads += 1;
                throw new Error('the sentinel path must not read the DOM');
            },
        });
    });

    afterEach(() => {
        Reflect.deleteProperty(root, 'document');
        if(hadDocument) {
            root.document = savedDocument;
        }
    });

    it('findInjected returns registryMissing, reads no DOM and creates no registry', () => {
        expect(findInjected({ query: 'go', limit: 20, hwm: 7 })).toEqual({ registryMissing: true });
        expect(documentReads).toBe(0);
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });

    it('readPageInjected returns registryMissing, reads no DOM and creates no registry (with or without rootRef)', () => {
        const base = { depth: 5, filter: 'all', maxChars: 10_000, hwm: 7, deadlineMs: 1000, maxRefs: 100 } as const;
        expect(readPageInjected({ ...base, rootRef: undefined })).toEqual({ registryMissing: true });
        expect(readPageInjected({ ...base, rootRef: 3 })).toEqual({ registryMissing: true });
        expect(documentReads).toBe(0);
        expect(Object.hasOwn(globalThis, REF_REGISTRY_KEY)).toBe(false);
    });

    it('an older build\'s data-only v2 registry is not taken for an installed one', () => {
        root.__csc_ref_registry__v2 = { elToId: new WeakMap(), idToRef: new Map(), counter: 9, sizeAfterSweep: 0 };
        try {
            expect(findInjected({ query: 'go', limit: 20, hwm: 9 })).toEqual({ registryMissing: true });
            expect(documentReads).toBe(0);
        } finally {
            Reflect.deleteProperty(root, '__csc_ref_registry__v2');
        }
    });
});
