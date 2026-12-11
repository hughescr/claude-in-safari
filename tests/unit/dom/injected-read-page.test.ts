/**
 * Direct unit tests for `readPageInjected`. Handler-level tests in
 * `tests/unit/handlers/read-page.test.ts` stub `executeScript` and never run
 * the injected body — these run the function directly against a small fake
 * DOM so the accessible-name / IDREFS-list parsing is observable.
 *
 * Pin points:
 *   1. `aria-labelledby` is a *space-separated list of IDREFS*. The older
 *      implementation treated the whole string as a single id and silently
 *      dropped multi-label cases. The fix splits on whitespace and concatenates
 *      each referenced element's text content with a space.
 *   2. DOM mutation policy: `readPageInjected` must never call `setAttribute`
 *      or write `dataset.*` on any walked element. Element identity is tracked
 *      by the page-world WeakMap registry.
 *   3. Refs are permanent `ref_<N>` numbers from the registry
 *      (`__csc_ref_registry__v3`): numbering starts above `max(counter, hwm)`,
 *      an element keeps its number across reads, and the result reports the
 *      registry `counter`.
 *   4. `rootRef` resolves through the registry; an unknown number returns
 *      `error: 'element-not-found'`, a detached element `'disconnected'`, and
 *      lookups never delete entries.
 *   5. Size budget, attribute cut and deadline apply to every walk.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { installedRefRegistry, installingRegistry, isolateRefState, numberElement, REF_REGISTRY_KEY, refRegistry } from '../../helpers/ref-hwm';
import { RefStaleError, RefUnknownError } from '@/errors';
import { buildReadPageHandler, refHwm } from '@/extension/dom';
import { serializeTreeWithinBudget } from '@/extension/dom/full-output';
import {
    type InjectedReadPageArgs,
    type InjectedReadPageNode,
    type InjectedReadPageResult,
    readPageInjected as rawReadPageInjected
} from '@/extension/dom/injected-read-page';

isolateRefState();

/**
 * `readPageInjected` as its handler calls it: a page without a registry gets
 * one installed and the call is repeated (the bare sentinel path is covered in
 * `tests/unit/dom/injected-ref-registry.test.ts`).
 */
const readPageInjected = installingRegistry(rawReadPageInjected);

/**
 * Minimal text-node fake. `textContentSkippingScripts` walks `Node.childNodes`
 * and inspects `nodeType` / `nodeValue` — text nodes are nodeType 3.
 */
class FakeTextNode {
    public readonly nodeType = 3;

    public constructor(public readonly nodeValue: string) {}
}

class FakeElement {
    public readonly nodeType = 1;

    public readonly tagName: string;

    /** Tracks every setAttribute call made on this element. */
    public readonly setAttributeCalls: [string, string][] = [];

    /** Children — must be set up by the test; mirrored to sibling/parent links by linkChildren(). */
    public children: FakeElement[] = [];

    public id: string;

    /** DOM navigation properties wired by linkChildren(). */
    public parentElement: FakeElement | null = null;

    /**
     * Whether this element is currently attached to the document. Tests can
     * set this to false to simulate a detached element (as if el.remove() was
     * called and the WeakRef survived GC long enough for the test to observe).
     */
    public isConnected = true;

    /**
     * Open shadow root (M-04 shadow DOM descent test surface). When set, the
     * walker should descend into `shadowRoot.children` exactly as it would
     * for `el.children`. Default null (no shadow tree).
     */
    public shadowRoot: { children: FakeElement[], activeElement?: FakeElement | null } | null = null;

    /**
     * JS-property onclick handler (M-04 interactive detection — the property
     * form, not the HTML attribute). Default null; tests set this to a
     * function to simulate `el.onclick = fn` assigned imperatively at runtime.
     */
    public onclick: ((ev: unknown) => void) | null = null;

    /** Layout metrics, as `readPageInjected` reads them for `state.scroll`. */
    public scrollLeft = 0;

    public scrollTop = 0;

    public scrollWidth = 0;

    public scrollHeight = 0;

    public clientWidth = 0;

    public clientHeight = 0;

    /** What `matches(':disabled')` answers (a real browser also applies `<fieldset disabled>`). */
    public disabledMatch = false;

    private readonly attrs: Map<string, string>;

    private readonly inheritedTextContent: string;

    /** Text that follows the element children (`<p>Hello <b>world</b> there</p>`: `afterText` is ` there`). */
    private readonly trailingText: string;

    public constructor(tagName: string, init: { attrs?: Record<string, string>, textContent?: string, afterText?: string, id?: string } = {}) {
        this.tagName = tagName.toUpperCase();
        this.attrs = new Map<string, string>(Object.entries(init.attrs ?? {}));
        this.inheritedTextContent = init.textContent ?? '';
        this.trailingText = init.afterText ?? '';
        this.id = init.id ?? '';
        if(this.id !== '') {
            this.attrs.set('id', this.id);
        }
    }

    public getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    public hasAttribute(name: string): boolean {
        return this.attrs.has(name);
    }

    public setAttribute(name: string, value: string): void {
        this.setAttributeCalls.push([name, value]);
        this.attrs.set(name, value);
    }

    public matches(selector: string): boolean {
        return selector === ':disabled' && this.disabledMatch;
    }

    /** Used by `probeRefInjected` once a ref resolves. */
    public scrollIntoView(): void { /* no layout in the fake DOM */ }

    public getBoundingClientRect(): { left: number, top: number, width: number, height: number } {
        return { left: 0, top: 0, width: 10, height: 10 };
    }

    public get textContent(): string {
        if(this.children.length === 0) {
            return this.inheritedTextContent + this.trailingText;
        }
        // Concat self text + children text in tree order, mirroring the DOM.
        // Critically: this aggregates EVERY descendant's text — including the
        // source of any `<script>` / `<style>` child. The fix under test is
        // that the walker no longer calls this directly; it uses
        // `collectText`, which skips `isNonContentTag` tags.
        return this.inheritedTextContent + this.children.map(c => c.textContent).join('') + this.trailingText;
    }

    /**
     * Mirror of `Node.childNodes`: when this element has inheritedTextContent
     * we expose it as a leading text-node child (nodeType 3), followed by the
     * element children (nodeType 1). The walker's helper relies on this to
     * skip descendant script/style source without descending into them.
     */
    public get childNodes(): (FakeElement | FakeTextNode)[] {
        const out: (FakeElement | FakeTextNode)[] = [];
        if(this.inheritedTextContent !== '') {
            out.push(new FakeTextNode(this.inheritedTextContent));
        }
        for(const c of this.children) {
            out.push(c);
        }
        if(this.trailingText !== '') {
            out.push(new FakeTextNode(this.trailingText));
        }
        return out;
    }
}

/** The constraint-validation surface every form control has. */
class FakeControl extends FakeElement {
    public value = '';

    public required = false;

    public willValidate = false;

    public validity = { valid: true };

    public validationMessage = '';
}

/**
 * A form control: `readPageInjected` reads `.value` on anything that is
 * `instanceof HTMLInputElement` / `HTMLTextAreaElement`, which
 * `installFormControls` makes this class.
 */
class FakeInput extends FakeControl {
    public type = '';

    public checked = false;

    public indeterminate = false;

    public readOnly = false;
}

/** A `<select>`: `installFormControls` makes this class the page's `HTMLSelectElement`. */
class FakeSelect extends FakeControl {
    public multiple = false;

    public selectedOptions: { text: string }[] = [];
}

/** Makes `FakeInput` the page's `HTMLInputElement` and `HTMLTextAreaElement`, `FakeSelect` its `HTMLSelectElement`; returns the undo. */
function installFormControls(): () => void {
    const globals = globalThis as Record<string, unknown>;
    const prevInput = globals.HTMLInputElement;
    const prevTextarea = globals.HTMLTextAreaElement;
    const prevSelect = globals.HTMLSelectElement;
    globals.HTMLInputElement = FakeInput;
    globals.HTMLTextAreaElement = FakeInput;
    globals.HTMLSelectElement = FakeSelect;
    return () => {
        globals.HTMLInputElement = prevInput;
        globals.HTMLTextAreaElement = prevTextarea;
        globals.HTMLSelectElement = prevSelect;
    };
}

interface FakeDocument {
    body:              FakeElement
    URL:               string
    title:             string
    querySelector:     (selector: string) => FakeElement | null
    activeElement?:    FakeElement | null
    documentElement?:  FakeElement
    scrollingElement?: FakeElement | null
}

function findById(root: FakeElement, id: string): FakeElement | null {
    if(root.id === id) {
        return root;
    }
    for(const child of root.children) {
        const found = findById(child, id);
        if(found !== null) {
            return found;
        }
    }
    return null;
}

function makeDoc(body: FakeElement, url = 'https://example.com/', title = 'Test'): FakeDocument {
    return {
        body,
        URL: url,
        title,
        querySelector(selector: string): FakeElement | null {
            // Support `#id` selectors (for aria-labelledby IDREFS resolution).
            // The WeakMap registry approach no longer uses querySelector for
            // ref resolution — rootRefKey is looked up directly in the registry.
            if(selector.startsWith('#')) {
                const id = selector.slice(1);
                return findById(body, id);
            }
            return null;
        },
    };
}

function installDocument(doc: FakeDocument): () => void {
    const root = globalThis as Record<string, unknown>;
    const had = Object.hasOwn(root, 'document');
    const prev = root.document;
    const hadHtml = Object.hasOwn(root, 'HTMLElement');
    const prevHtml = root.HTMLElement;
    const hadInput = Object.hasOwn(root, 'HTMLInputElement');
    const prevInput = root.HTMLInputElement;
    const hadTextarea = Object.hasOwn(root, 'HTMLTextAreaElement');
    const prevTextarea = root.HTMLTextAreaElement;
    const hadSelect = Object.hasOwn(root, 'HTMLSelectElement');
    const prevSelect = root.HTMLSelectElement;
    const hadCss = Object.hasOwn(root, 'CSS');
    const prevCss = root.CSS;
    root.document = doc;
    root.HTMLElement = FakeElement;
    // Form-element constructors used by `el instanceof HTMLInputElement` etc.
    // We don't need them to participate; just a noop class so instanceof
    // returns false for our FakeElement instances.
    class NeverMatch {}
    root.HTMLInputElement = NeverMatch;
    root.HTMLTextAreaElement = NeverMatch;
    root.HTMLSelectElement = NeverMatch;
    // CSS.escape is used by the IDREF resolution. Provide a minimal fallback.
    root.CSS = {
        escape(value: string): string {
            return value.replaceAll(/[^\w-]/g, c => `\\${c}`);
        },
    };
    return () => {
        if(had) {
            root.document = prev;
        } else {
            delete root.document;
        }
        if(hadHtml) {
            root.HTMLElement = prevHtml;
        } else {
            delete root.HTMLElement;
        }
        if(hadInput) {
            root.HTMLInputElement = prevInput;
        } else {
            delete root.HTMLInputElement;
        }
        if(hadTextarea) {
            root.HTMLTextAreaElement = prevTextarea;
        } else {
            delete root.HTMLTextAreaElement;
        }
        if(hadSelect) {
            root.HTMLSelectElement = prevSelect;
        } else {
            delete root.HTMLSelectElement;
        }
        if(hadCss) {
            root.CSS = prevCss;
        } else {
            delete root.CSS;
        }
    };
}

/** The page-world registry (`globalThis.__csc_ref_registry__v3`), keyed by fake elements. */
interface TestRegistry {
    elToId:  WeakMap<object, number>
    idToRef: Map<number, WeakRef<object>>
    counter: number
}

function registryView(): TestRegistry | undefined {
    return refRegistry();
}

/**
 * Number an element in the page-world registry (installing it if needed),
 * simulating what `findInjected` or a prior `readPageInjected` call would do.
 * Returns the element's number (its existing one when already numbered).
 *
 * This helper lets tests exercise `rootRef` resolution without running a full
 * `find` or `read_page` call first.
 */
function seedRegistry(el: FakeElement): number {
    return numberElement(el);
}

/** A ref cap no test tree reaches (tests of the cap pass their own). */
const NO_REF_CAP = 1_000_000;

/**
 * `readPageInjected` with the args every walk needs defaulted: no re-root,
 * hwm 0, a generous deadline (the clock is real here, so the deadline never
 * decides these tests; tests that exercise it install a fake clock), and a
 * ref cap no test tree reaches.
 */
function readPage(args: Partial<InjectedReadPageArgs> = {}): InjectedReadPageResult {
    return readPageInjected({
        depth:      5,
        filter:     'all',
        maxChars:   10_000,
        rootRef:    undefined,
        hwm:        0,
        deadlineMs: 60_000,
        maxRefs:    NO_REF_CAP,
        ...args,
    });
}

/** Every refId in the tree, depth-first pre-order. */
function collectRefs(node: InjectedReadPageNode | null): string[] {
    if(node === null) {
        return [];
    }
    return [node.refId, ...node.children.flatMap(c => collectRefs(c))];
}

function countNodes(node: { children: unknown[] } | null): number {
    if(node === null) {
        return 0;
    }
    return 1 + node.children.reduce<number>((n, c) => n + countNodes(c as { children: unknown[] }), 0);
}

/**
 * A page-world clock the test controls: `performance.now()` returns the value
 * `clock.t` and advances by `clock.step` on every read, so a deadline is hit
 * after a known number of reads with no real waiting.
 */
function installFakeClock(step: number): { restore: () => void, clock: { t: number } } {
    const perf = globalThis.performance as { now: () => number };
    const original = perf.now;
    const clock = { t: 1000 };
    perf.now = () => {
        const current = clock.t;
        clock.t += step;
        return current;
    };
    return {
        clock,
        restore: () => {
            perf.now = original;
        },
    };
}

describe('readPageInjected — aria-labelledby IDREFS', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('resolves a single-id aria-labelledby (existing behavior)', () => {
        const label = new FakeElement('span', { id: 'lbl1', textContent: 'Hello label' });
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'lbl1' } });
        const body = new FakeElement('body');
        body.children = [label, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const root = result.root;
        // Find the target (the one with aria-labelledby) in the tree.
        // The target is the only `div` child; the `span#lbl1` is its sibling.
        const targetNode = root?.children.find(c => c.tagName === 'DIV');
        expect(targetNode?.name).toBe('Hello label');
    });

    it('resolves multi-id aria-labelledby and concatenates with spaces', () => {
        // Multi-id IDREFS: `aria-labelledby="first second"` → name is the
        // text of #first joined with text of #second by a space.
        const first = new FakeElement('span', { id: 'first', textContent: 'Hello' });
        const second = new FakeElement('span', { id: 'second', textContent: 'World' });
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'first second' } });
        const body = new FakeElement('body');
        body.children = [first, second, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'DIV');
        expect(targetNode?.name).toBe('Hello World');
    });

    it('handles three-id aria-labelledby separated by whitespace', () => {
        const a = new FakeElement('span', { id: 'a', textContent: 'One' });
        const b = new FakeElement('span', { id: 'b', textContent: 'Two' });
        const c = new FakeElement('span', { id: 'c', textContent: 'Three' });
        // Mix multiple spaces and a tab to ensure ASCII-whitespace tokenization.
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'a  b\tc' } });
        const body = new FakeElement('body');
        body.children = [a, b, c, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const root = result.root;
        const targetNode = root?.children.find(c2 => c2.tagName === 'DIV');
        expect(targetNode?.name).toBe('One Two Three');
    });

    it('falls through to next name source when none of the IDREFS resolve', () => {
        const target = new FakeElement('div', {
            attrs:       { 'aria-labelledby': 'missing1 missing2', title: 'fallback-title' },
            textContent: 'some content',
        });
        const body = new FakeElement('body');
        body.children = [target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'DIV');
        // No IDREFS resolve, so we fall through to the title attribute.
        expect(targetNode?.name).toBe('fallback-title');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// DOM mutation discipline
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — DOM mutation discipline', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('never calls setAttribute on any walked element', () => {
        const child1 = new FakeElement('button', { textContent: 'click' });
        const child2 = new FakeElement('a', { textContent: 'link' });
        const body = new FakeElement('body');
        body.children = [child1, child2];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        readPage();

        expect(child1.setAttributeCalls).toHaveLength(0);
        expect(child2.setAttributeCalls).toHaveLength(0);
    });

    it('returns refs shaped `ref_<N>` in the node tree, with no selector key', () => {
        const child = new FakeElement('button', { textContent: 'click' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPage();

        expect(result.root?.refId).toBe('ref_1');
        const childNode = result.root?.children[0];
        expect(childNode?.refId).toBe('ref_2');
        expect(Object.hasOwn(childNode ?? {}, 'selector')).toBe(false);
        expect(Object.hasOwn(childNode ?? {}, 'chars')).toBe(false);
        expect(result.counter).toBe(2);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Permanent refs: numbering, stability, hwm
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — permanent refs', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('creates the registry under `__csc_ref_registry__v3` with numeric elToId / idToRef', () => {
        const button = new FakeElement('button', { textContent: 'go' });
        const body = new FakeElement('body');
        body.children = [button];
        restore = installDocument(makeDoc(body));

        readPage();

        const registry = registryView();
        expect(registry?.elToId).toBeInstanceOf(WeakMap);
        expect(registry?.idToRef).toBeInstanceOf(Map);
        expect(registry?.elToId.get(body)).toBe(1);
        expect(registry?.elToId.get(button)).toBe(2);
        expect(registry?.idToRef.get(2)?.deref()).toBe(button);
        expect(registry?.counter).toBe(2);
    });

    it('numbers pre-order from 1 on a fresh registry with hwm 0', () => {
        const a = new FakeElement('div');
        const b = new FakeElement('div');
        a.children = [new FakeElement('span')];
        const body = new FakeElement('body');
        body.children = [a, b];
        restore = installDocument(makeDoc(body));

        const result = readPage();

        expect(collectRefs(result.root)).toEqual(['ref_1', 'ref_2', 'ref_3', 'ref_4']);
        expect(result.counter).toBe(4);
    });

    it('an element keeps its ref across repeated reads, even after it moves', () => {
        const a = new FakeElement('button', { textContent: 'a' });
        const b = new FakeElement('button', { textContent: 'b' });
        const body = new FakeElement('body');
        body.children = [a, b];
        restore = installDocument(makeDoc(body));

        const first = readPage();
        const firstRefs = new Map(first.root?.children.map(c => [c.name, c.refId]));

        // Re-order the siblings: numbers follow the elements, not the positions.
        body.children = [b, a];
        const second = readPage();
        const secondRefs = new Map(second.root?.children.map(c => [c.name, c.refId]));

        expect(secondRefs.get('a')).toBe(firstRefs.get('a'));
        expect(secondRefs.get('b')).toBe(firstRefs.get('b'));
        expect(second.root?.refId).toBe(first.root?.refId);
        // Nothing new was numbered.
        expect(second.counter).toBe(first.counter);
    });

    it('a new element appearing later is numbered after the existing ones', () => {
        const a = new FakeElement('button', { textContent: 'a' });
        const body = new FakeElement('body');
        body.children = [a];
        restore = installDocument(makeDoc(body));
        readPage();

        const added = new FakeElement('button', { textContent: 'added' });
        body.children = [added, a];
        const result = readPage();

        expect(result.root?.children[0]?.refId).toBe('ref_3');
        expect(result.root?.children[1]?.refId).toBe('ref_2');
        expect(result.counter).toBe(3);
    });

    it('a fresh registry with hwm 40 issues 41 next', () => {
        const button = new FakeElement('button', { textContent: 'go' });
        const body = new FakeElement('body');
        body.children = [button];
        restore = installDocument(makeDoc(body));

        const result = readPage({ hwm: 40 });

        expect(result.root?.refId).toBe('ref_41');
        expect(result.root?.children[0]?.refId).toBe('ref_42');
        expect(result.counter).toBe(42);
    });

    it('ignores an hwm lower than the registry counter (max wins)', () => {
        const a = new FakeElement('button', { textContent: 'a' });
        const body = new FakeElement('body');
        body.children = [a];
        restore = installDocument(makeDoc(body));
        readPage();

        const late = new FakeElement('button', { textContent: 'late' });
        body.children = [a, late];
        const result = readPage({ hwm: 1 });

        expect(result.root?.children[1]?.refId).toBe('ref_3');
        expect(result.counter).toBe(3);
    });

    it('shares numbers with find: an element numbered there keeps that number in read_page', () => {
        const button = new FakeElement('button', { textContent: 'found' });
        const body = new FakeElement('body');
        body.children = [button];
        restore = installDocument(makeDoc(body));
        // As `findInjected` would have left it.
        const found = seedRegistry(button);

        const result = readPage();

        expect(found).toBe(1);
        expect(result.root?.children[0]?.refId).toBe('ref_1');
        // The body is new: numbered after the find-issued ref.
        expect(result.root?.refId).toBe('ref_2');
        expect(result.counter).toBe(2);
    });

    it('numbers a non-interactive wrapper after its interactive descendants under filter:"interactive"', () => {
        // The wrapper is only surfaced once a descendant turned out to be
        // interactive, so the descendant is numbered first.
        const button = new FakeElement('button', { textContent: 'go' });
        const body = new FakeElement('body');
        body.children = [button];
        restore = installDocument(makeDoc(body));

        const result = readPage({ filter: 'interactive' });

        expect(result.root?.children[0]?.refId).toBe('ref_1');
        expect(result.root?.refId).toBe('ref_2');
        expect(result.counter).toBe(2);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// rootRef resolution via the registry
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — rootRef registry resolution', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('re-roots the walk at the registered element when rootRef is provided', () => {
        const child = new FakeElement('button', { textContent: 'click' });
        const body = new FakeElement('body');
        body.children = [child];
        child.children = [];
        child.parentElement = body;

        const doc = makeDoc(body);
        restore = installDocument(doc);

        // Seed the registry with `child` so we have a rootRef to pass.
        const ref = seedRegistry(child);

        const result = readPage({ rootRef: ref });
        // Root of the walk is `child` — it's a button with no children — and
        // it keeps the number it was seeded with.
        expect(result.root?.tagName).toBe('BUTTON');
        expect(result.root?.refId).toBe(`ref_${ref.toString()}`);
        expect(result.error).toBeUndefined();
        // The body was never walked, so it was never numbered.
        expect(result.counter).toBe(ref);
    });

    it('returns element-not-found for a number the registry never issued, and walks nothing', () => {
        const body = new FakeElement('body');
        body.children = [new FakeElement('button', { textContent: 'x' })];
        const doc = makeDoc(body);
        restore = installDocument(doc);

        // Don't seed the registry — ref number 999 will not resolve.
        const result = readPage({ rootRef: 999 });
        expect(result.error).toBe('element-not-found');
        expect(result.root).toBeNull();
        expect(result.truncated).toBe(false);
        // Nothing was walked, so nothing was numbered.
        expect(result.counter).toBe(0);
        expect(registryView()?.idToRef.size ?? 0).toBe(0);
    });

    it('returns disconnected when the registered element is detached (isConnected=false)', () => {
        const child = new FakeElement('button', { textContent: 'gone' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const ref = seedRegistry(child);
        // Simulate detachment.
        child.isConnected = false;

        const result = readPage({ rootRef: ref });
        expect(result.error).toBe('disconnected');
        expect(result.root).toBeNull();
    });

    it('does NOT fall back to document.body when the root ref is not found', () => {
        // This is the critical contract: the handler MUST NOT silently widen
        // the read scope. If rootRef doesn't resolve, surface an explicit
        // error — never return the whole-page body walk.
        const child = new FakeElement('div', { textContent: 'page content' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPage({ rootRef: 12_345 });
        expect(result.error).toBe('element-not-found');
        // Root MUST be null — not the body.
        expect(result.root).toBeNull();
    });

    it('reports url and title alongside an error', () => {
        const body = new FakeElement('body');
        restore = installDocument(makeDoc(body, 'https://example.com/x', 'Title X'));

        const result = readPage({ rootRef: 5 });
        expect(result.error).toBe('element-not-found');
        expect(result.url).toBe('https://example.com/x');
        expect(result.title).toBe('Title X');
    });

    it('lookups never delete entries: a re-attached element resolves again with the same number', () => {
        const child = new FakeElement('button', { textContent: 'back' });
        const body = new FakeElement('body');
        body.children = [child];
        restore = installDocument(makeDoc(body));
        const ref = seedRegistry(child);

        child.isConnected = false;
        expect(readPage({ rootRef: ref }).error).toBe('disconnected');
        // The disconnected miss left the entry in place.
        expect(registryView()?.idToRef.has(ref)).toBe(true);
        expect(registryView()?.elToId.get(child)).toBe(ref);

        // An unknown number misses without disturbing anything either.
        expect(readPage({ rootRef: ref + 100 }).error).toBe('element-not-found');
        expect(registryView()?.idToRef.size).toBe(1);

        // Re-attach: same element, same number, resolves.
        child.isConnected = true;
        const again = readPage({ rootRef: ref });
        expect(again.error).toBeUndefined();
        expect(again.root?.refId).toBe(`ref_${ref.toString()}`);
    });

    it('a root-ref walk numbers new descendants above the counter and the hwm', () => {
        const inner = new FakeElement('span', { textContent: 'in' });
        const host = new FakeElement('div');
        host.children = [inner];
        const body = new FakeElement('body');
        body.children = [host];
        restore = installDocument(makeDoc(body));
        const ref = seedRegistry(host);

        const result = readPage({ rootRef: ref, hwm: 20 });

        expect(result.root?.refId).toBe(`ref_${ref.toString()}`);
        expect(result.root?.children[0]?.refId).toBe('ref_21');
        expect(result.counter).toBe(21);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-04: interactive filter expansion
//
// The pre-fix filter accepted `<button>`, `<a>`, etc. and any element with a
// role on the small allow-list. It missed common click patterns: div/span
// with explicit ARIA role, div/span with imperative onclick handlers (the
// React/Vue pattern where the handler is attached via `el.onclick = fn`
// rather than the inline `onclick="..."` attribute), and elements inside
// open shadow trees (Lit / Stencil / FAST / web components).
//
// Acceptance: each of the three new surfaces should be picked up by
// `filter:'interactive'` without false positives on truly inert elements.
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — M-04 interactive filter expansion', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('picks up a div with explicit role="button" under filter:"interactive"', () => {
        // Common pattern in design systems (Material UI, Chakra) — semantic
        // tag is div, accessibility role is button.
        const button = new FakeElement('div', {
            attrs:       { role: 'button' },
            textContent: 'Save',
        });
        const body = new FakeElement('body');
        body.children = [button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        // The body wrapper has no role, so it's the wrapper; the div-button
        // is its first interactive descendant. With our filter expansion,
        // it must appear in the tree.
        const button_node = result.root?.children.find(c => c.tagName === 'DIV');
        expect(button_node).toBeDefined();
        expect(button_node?.role).toBe('button');
    });

    it('picks up a div with role="link" / "menuitem" / "tab" / "switch"', () => {
        // Spot-check a few interactive roles from the expanded allow-list.
        const roles = ['link', 'menuitem', 'tab', 'switch', 'checkbox', 'radio'];
        for(const role of roles) {
            const el = new FakeElement('div', {
                attrs:       { role },
                textContent: `r-${role}`,
            });
            const body = new FakeElement('body');
            body.children = [el];

            const doc = makeDoc(body);
            restore?.();
            restore = installDocument(doc);

            const result = readPageInjected({
                depth:      5,
                filter:     'interactive',
                maxChars:   10_000,
                rootRef:    undefined,
                hwm:        0,
                deadlineMs: 60_000,
                maxRefs:    NO_REF_CAP,
            });
            const refs = collectRefs(result.root);
            // We expect the body wrapper plus the div (2 refs at minimum).
            // Most importantly: the div role must appear in the tree.
            const found = result.root?.children.find(c => c.role === role);
            expect(found, `role ${role} should be picked up by interactive filter`).toBeDefined();
            expect(refs.length).toBeGreaterThanOrEqual(2);
        }
    });

    it('picks up a div with imperative el.onclick handler (no HTML attribute)', () => {
        // React / Vue pattern: handler attached via property, not via
        // inline HTML attribute. The pre-fix filter only checked the
        // attribute (`hasAttribute('onclick')`); this catches the property
        // form too.
        const tile = new FakeElement('div', { textContent: 'Tile' });
        // No `onclick` attribute…
        expect(tile.hasAttribute('onclick')).toBe(false);
        // …but el.onclick is set imperatively. We deliberately use the
        // property form (not addEventListener) because the injected filter
        // checks `el.onclick !== null` as the React/Vue handler pattern.
        // eslint-disable-next-line unicorn/prefer-add-event-listener -- intentional: testing imperative `el.onclick = fn` detection in M-04
        tile.onclick = () => { /* no-op */ };

        const body = new FakeElement('body');
        body.children = [tile];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const tileNode = result.root?.children.find(c => c.tagName === 'DIV');
        expect(tileNode).toBeDefined();
    });

    it('does NOT pick up a plain div (no role, no handler) under filter:"interactive"', () => {
        // Negative control: a totally inert div should NOT appear in
        // the interactive tree.
        const inert = new FakeElement('div', { textContent: 'just text' });
        const body = new FakeElement('body');
        body.children = [inert];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        // No interactive descendants → the entire branch (including body
        // wrapper) drops out, leaving root null.
        expect(result.root).toBeNull();
    });

    it('keeps bare <a> without href as interactive (regression guard)', () => {
        // `<a>` without href is still interactive — JS-driven anchor links
        // (Bluesky, Vercel, etc.) attach click handlers to bare anchors.
        const anchor = new FakeElement('a', { textContent: 'Click' });
        const body = new FakeElement('body');
        body.children = [anchor];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const anchorNode = result.root?.children.find(c => c.tagName === 'A');
        expect(anchorNode).toBeDefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-04: shadow DOM descent
//
// Open shadow roots (Lit / Stencil / FAST / web components frameworks) host
// their internal tree on `el.shadowRoot.children`. The walker must descend
// into those children so refs into shadow trees are allocated and resolvable
// via the ISOLATED-world WeakMap registry (which keys by element identity).
//
// Closed shadow roots (where `shadowRoot` is null) are inaccessible by
// design — we don't fight that; we just respect it.
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — shadow DOM descent (M-04)', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('descends into open shadowRoot.children', () => {
        // Host element with a button inside its shadow root.
        const shadowButton = new FakeElement('button', { textContent: 'in-shadow' });
        const host = new FakeElement('my-widget');
        host.shadowRoot = { children: [shadowButton] };

        const body = new FakeElement('body');
        body.children = [host];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        // The host's children should include the shadow-tree button.
        const hostNode = result.root?.children.find(c => c.tagName === 'MY-WIDGET');
        expect(hostNode).toBeDefined();
        const shadowChild = hostNode?.children.find(c => c.tagName === 'BUTTON');
        expect(shadowChild).toBeDefined();
        expect(shadowChild?.name).toBe('in-shadow');
    });

    it('picks up interactive elements inside open shadow trees under filter:"interactive"', () => {
        const shadowButton = new FakeElement('button', { textContent: 'shadow-click' });
        const host = new FakeElement('my-widget');
        host.shadowRoot = { children: [shadowButton] };

        const body = new FakeElement('body');
        body.children = [host];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'interactive',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        // The host wrapper is non-interactive but contains an interactive
        // descendant, so it's surfaced as a wrapper with the shadow button
        // as its child.
        const hostNode = result.root?.children.find(c => c.tagName === 'MY-WIDGET');
        expect(hostNode).toBeDefined();
        const button = hostNode?.children.find(c => c.tagName === 'BUTTON');
        expect(button).toBeDefined();
    });

    it('allocates a ref for the shadow-tree element so cross-world bridge can resolve it', () => {
        // The ref namespace must be uniform — refs minted for shadow-tree
        // elements must look identical to refs for light-DOM elements
        // (`ref_<N>`). The registry keys by element identity, which doesn't
        // care about light-vs-shadow.
        const shadowEl = new FakeElement('button', { textContent: 'x' });
        const host = new FakeElement('my-widget');
        host.shadowRoot = { children: [shadowEl] };

        const body = new FakeElement('body');
        body.children = [host];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const hostNode = result.root?.children.find(c => c.tagName === 'MY-WIDGET');
        const button = hostNode?.children.find(c => c.tagName === 'BUTTON');
        expect(button?.refId).toMatch(/^ref_\d+$/);
        // …and it resolves through the registry like any other element.
        const num = Number(button?.refId.slice('ref_'.length));
        expect(registryView()?.idToRef.get(num)?.deref()).toBe(shadowEl);
    });

    it('does NOT descend when shadowRoot is null (closed shadow tree)', () => {
        // No shadowRoot → walk only the light-DOM children. (Closed shadow
        // trees appear this way in our test fakes.)
        const host = new FakeElement('my-widget');
        host.shadowRoot = null;
        // Light-DOM child only.
        host.children = [new FakeElement('span', { textContent: 'light' })];

        const body = new FakeElement('body');
        body.children = [host];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const hostNode = result.root?.children.find(c => c.tagName === 'MY-WIDGET');
        expect(hostNode?.children.find(c => c.tagName === 'SPAN')).toBeDefined();
        // No buttons / shadow elements should appear.
        expect(hostNode?.children.find(c => c.tagName === 'BUTTON')).toBeUndefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// M-03: hard cap pre-estimation
//
// The pre-fix walker checked `charsRef.value > maxChars` AFTER pushing each
// node — by the time it noticed the overage we'd already serialized far past
// the budget (E2E findings showed read_page returning 70k chars for a 30k
// budget). The fix adds a pre-serialization projection: before walking each
// element, estimate its subtree size and bail if it would exceed the budget.
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — M-03 hard cap', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('marks truncated and stops walking when maxChars projection is exceeded', () => {
        // Make a wide body with many siblings so the projection check fires.
        const body = new FakeElement('body');
        for(let i = 0; i < 200; i += 1) {
            body.children.push(new FakeElement('div', { textContent: `child-${i.toString()}` }));
        }

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   500,  // small enough to trigger truncation
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        expect(result.truncated).toBe(true);
        // Even with 200 children the walk must stop close to the budget: the
        // returned tree's real JSON size stays within a small multiple of it.
        expect(JSON.stringify(result.root).length).toBeLessThan(2000);
        expect(countNodes(result.root)).toBeLessThan(201);
    });

    it('does not mark truncated when the tree fits comfortably under maxChars', () => {
        const body = new FakeElement('body');
        body.children = [new FakeElement('span', { textContent: 'hi' })];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   50_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        expect(result.truncated).toBe(false);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// L-FA / M-BB: script/style text-content discipline
//
// `Element.textContent` includes ALL descendant text — including the source
// of inline `<script>` and `<style>` children. Without the fix the AT-tree's
// `name` strings carried entire CSS rules (MDN `:host{display:contents}`,
// NYT masthead `#masthead-section-label, ... { display: none }`) and JS
// bootstrap blobs (Reddit `window.hasTabBeenBackgrounded=...`, chatgpt.com
// `window.__oai_logHTML?window.__oai_logHTML():window.__oai_SSR_HTML=...`).
// The walker now uses `textContentSkippingScripts` for the text fallback in
// `getName` (and for `aria-labelledby` IDREFS), and additionally drops
// SCRIPT/STYLE/NOSCRIPT/TEMPLATE elements from being walked at all.
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — L-FA script/style text cleanliness', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('does not include <script> source in the name fallback', () => {
        // The chatgpt.com M-BB pattern: a div whose first visible text is
        // "Drop images to upload" followed by an inline <script> that
        // assigns `window.__oai_logHTML`. The pre-fix name was
        // "Drop images to uploadImageswindow.__oai_logHTML?...". Now only
        // the visible text survives.
        const script = new FakeElement('script', {
            textContent: 'window.__oai_logHTML?window.__oai_logHTML():window.__oai_SSR_HTML=Date.now();',
        });
        const target = new FakeElement('div', { textContent: 'Drop images to upload' });
        target.children = [script];

        const body = new FakeElement('body');
        body.children = [target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const targetNode = result.root?.children.find(c => c.tagName === 'DIV');
        expect(targetNode?.name).toBe('Drop images to upload');
        // Negative assertion: the script payload must not leak in.
        expect(targetNode?.name).not.toContain('__oai_logHTML');
        expect(targetNode?.name).not.toContain('window.');
    });

    it('does not include <style> CSS rules in the name fallback', () => {
        // MDN web-component pattern: a custom element with an inline style.
        // `<mdn-button><style>:host{display:contents}</style>Click me</mdn-button>`
        // Pre-fix name was ":host{display:contents}Click me". Now just
        // "Click me".
        const style = new FakeElement('style', {
            textContent: ':host{display:contents}',
        });
        const target = new FakeElement('mdn-button', { textContent: 'Click me' });
        // Order matters in the DOM — the inheritedTextContent comes first as
        // a leading text-node child, so the style is the second child element.
        target.children = [style];

        const body = new FakeElement('body');
        body.children = [target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const targetNode = result.root?.children.find(c => c.tagName === 'MDN-BUTTON');
        expect(targetNode?.name).toBe('Click me');
        expect(targetNode?.name).not.toContain(':host');
        expect(targetNode?.name).not.toContain('display:');
    });

    it('does not enumerate a top-level <style> element as a walked node', () => {
        // Element-level skipTags filter: SCRIPT/STYLE/NOSCRIPT/TEMPLATE
        // should never appear as walk candidates. Pre-fix, a <style> in
        // the body was walked and its CSS source became the `name`.
        const style = new FakeElement('style', {
            textContent: '#masthead-section-label, ... { display: none }',
        });
        const button = new FakeElement('button', { textContent: 'click me' });
        const body = new FakeElement('body');
        body.children = [style, button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        // Style must not be in the tree.
        expect(result.root?.children.find(c => c.tagName === 'STYLE')).toBeUndefined();
        // Button must still be there.
        expect(result.root?.children.find(c => c.tagName === 'BUTTON')).toBeDefined();
    });

    it('does not enumerate <script> / <noscript> / <template> as walked nodes', () => {
        const script = new FakeElement('script', { textContent: 'var x = 1;' });
        const noscript = new FakeElement('noscript', { textContent: 'fallback' });
        const tpl = new FakeElement('template', { textContent: '<div>x</div>' });
        const button = new FakeElement('button', { textContent: 'click' });
        const body = new FakeElement('body');
        body.children = [script, noscript, tpl, button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const tags = (result.root?.children ?? []).map(c => c.tagName);
        // tagName is emitted verbatim from the DOM (UPPER-case), so the
        // walker output is compared case-sensitively against UPPER-case names.
        expect(tags).not.toContain('SCRIPT');
        expect(tags).not.toContain('NOSCRIPT');
        expect(tags).not.toContain('TEMPLATE');
        expect(tags).toContain('BUTTON');
    });

    it('aria-labelledby resolution also skips descendant script/style text', () => {
        // A label element with `<style>` and `<script>` children plus visible
        // text. The accessible name must be the visible text only.
        const innerStyle = new FakeElement('style', { textContent: '.x { color: red; }' });
        const innerScript = new FakeElement('script', { textContent: 'alert(1);' });
        const label = new FakeElement('span', { id: 'lbl1', textContent: 'Save changes' });
        label.children = [innerStyle, innerScript];

        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'lbl1' } });
        const body = new FakeElement('body');
        body.children = [label, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      2,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const targetNode = result.root?.children.find(c => c.tagName === 'DIV');
        expect(targetNode?.name).toBe('Save changes');
        expect(targetNode?.name).not.toContain('color:');
        expect(targetNode?.name).not.toContain('alert');
    });

    it('preserves visible text from non-skipped descendants (regression guard)', () => {
        // An element with NO script/style children: behaviour must be
        // identical to the pre-fix baseline.
        const inner = new FakeElement('span', { textContent: 'inner ' });
        const outer = new FakeElement('div', { textContent: 'outer ' });
        outer.children = [inner];

        const body = new FakeElement('body');
        body.children = [outer];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });
        const outerNode = result.root?.children.find(c => c.tagName === 'DIV');
        // Each element carries its own text: the span's is on the span.
        expect(outerNode?.name).toBe('outer');
        expect(outerNode?.children[0]?.name).toBe('inner');
    });
});

describe('readPageInjected — tagName casing contract', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('emits the root and descendant tagName verbatim (UPPER-case), not lower-cased', () => {
        // Contract: the wire `tagName` is `el.tagName` as the DOM reports it —
        // UPPER-case for HTML elements (BODY, DIV, A, BUTTON) — so a
        // case-sensitive chrome-trained client matches. The walker MUST NOT
        // lower-case it. (Bug: lower-casing silently broke `tagName === 'BUTTON'`
        // style checks on Safari.)
        const anchor = new FakeElement('a', { attrs: { href: '/next' }, textContent: 'Next' });
        const button = new FakeElement('button', { textContent: 'Go' });
        const body = new FakeElement('body');
        body.children = [anchor, button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });

        // Root is the <body>: UPPER-case, matched case-sensitively.
        expect(result.root?.tagName).toBe('BODY');

        const tags = (result.root?.children ?? []).map(c => c.tagName);
        expect(tags).toContain('A');
        expect(tags).toContain('BUTTON');
        // Defensive: the lower-case spellings must NOT appear.
        expect(tags).not.toContain('a');
        expect(tags).not.toContain('button');
    });

    it('keeps role lower-case even though tagName is UPPER-case', () => {
        // role falls back to the lower-cased tag name when no explicit `role`
        // attribute is present. This is intentional and MUST stay lower-case
        // (only `tagName` was un-lower-cased). A <button> → tagName 'BUTTON',
        // role 'button'.
        const button = new FakeElement('button', { textContent: 'Go' });
        const body = new FakeElement('body');
        body.children = [button];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRef:    undefined,
            hwm:        0,
            deadlineMs: 60_000,
            maxRefs:    NO_REF_CAP,
        });

        const node = result.root?.children.find(c => c.tagName === 'BUTTON');
        expect(node).toBeDefined();
        expect(node?.tagName).toBe('BUTTON');
        expect(node?.role).toBe('button');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Size budget, attribute cut, deadline and key order (every walk)
// ─────────────────────────────────────────────────────────────────────────────

/** A body with `n` buttons, each with a long label, to overflow small budgets. */
function bigBody(n: number): FakeElement {
    const body = new FakeElement('body');
    body.children = Array.from({ length: n }, (_, i) => new FakeElement('button', { textContent: `Button number ${i.toString()} `.repeat(4) }));
    return body;
}

describe('readPageInjected — budget, attribute cut and deadline', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('walks past a small budget only when given the larger budget', () => {
        restore = installDocument(makeDoc(bigBody(50)));
        const small = readPage({ maxChars: 1000 });
        const full = readPage({ maxChars: 5_000_000 });

        expect(small.truncated).toBe(true);
        expect(full.truncated).toBe(false);
        expect(countNodes(full.root)).toBe(51);
        expect(countNodes(full.root)).toBeGreaterThan(countNodes(small.root));
    });

    it('stops at the deadline and returns what it collected, marked truncated', () => {
        const restoreDoc = installDocument(makeDoc(bigBody(50)));
        const fake = installFakeClock(1);
        restore = () => {
            fake.restore();
            restoreDoc();
        };
        // One clock read to set the deadline, then one per walked node: with a
        // 10 ms budget and 1 ms per read the 10th node trips it, so the body
        // plus 8 buttons were collected.
        const result = readPage({ maxChars: 5_000_000, deadlineMs: 10 });

        expect(result.truncated).toBe(true);
        expect(result.root).not.toBeNull();
        expect(countNodes(result.root)).toBe(9);
    });

    it('returns no tree when the deadline has already passed at the root', () => {
        const restoreDoc = installDocument(makeDoc(bigBody(5)));
        const fake = installFakeClock(1);
        restore = () => {
            fake.restore();
            restoreDoc();
        };
        const result = readPage({ maxChars: 5_000_000, deadlineMs: 0 });

        expect(result.truncated).toBe(true);
        expect(result.root).toBeNull();
        expect(result.counter).toBe(0);
    });

    it('a generous deadline never truncates the walk', () => {
        const restoreDoc = installDocument(makeDoc(bigBody(50)));
        const fake = installFakeClock(1);
        restore = () => {
            fake.restore();
            restoreDoc();
        };
        const result = readPage({ maxChars: 5_000_000, deadlineMs: 1_000_000 });

        expect(result.truncated).toBe(false);
        expect(countNodes(result.root)).toBe(51);
    });

    it('numbers only the nodes it collected when the deadline cuts the walk', () => {
        const restoreDoc = installDocument(makeDoc(bigBody(50)));
        const fake = installFakeClock(1);
        restore = () => {
            fake.restore();
            restoreDoc();
        };
        const result = readPage({ maxChars: 5_000_000, deadlineMs: 10 });

        expect(result.counter).toBe(9);
        expect(registryView()?.idToRef.size).toBe(9);
    });

    it('cuts long attribute values (data: URIs) to 2,000 chars with a visible marker, in every walk', () => {
        const dataUri = `data:image/png;base64,${'A'.repeat(10_000)}`;
        const body = new FakeElement('body');
        body.children = [new FakeElement('img', { attrs: { src: dataUri, alt: 'pic' } })];
        restore = installDocument(makeDoc(body));

        // A small budget and a huge one both cut: there is no uncut mode.
        for(const maxChars of [10_000, 5_000_000]) {
            const result = readPage({ maxChars });
            const src = result.root?.children[0]?.attributes.src ?? '';
            expect(src).toBe(`${dataUri.slice(0, 2000)}…[cut: ${(dataUri.length - 2000).toString()} more chars]`);
            expect(result.root?.children[0]?.attributes.alt).toBe('pic');
        }
    });

    it('leaves an attribute value of exactly 2,000 chars whole', () => {
        const exact = 'h'.repeat(2000);
        const body = new FakeElement('body');
        body.children = [new FakeElement('a', { attrs: { href: exact } })];
        restore = installDocument(makeDoc(body));

        const result = readPage();

        expect(result.root?.children[0]?.attributes.href).toBe(exact);
    });

    it('counts attributes in its size estimate', () => {
        const body = new FakeElement('body');
        body.children = Array.from({ length: 50 }, () => new FakeElement('a', { attrs: { href: `https://x.test/${'p'.repeat(1500)}` } }));
        restore = installDocument(makeDoc(body));

        const result = readPage({ maxChars: 20_000 });

        // 50 × ~1.5 KB of href is far past 20,000 chars.
        expect(result.truncated).toBe(true);
        expect(countNodes(result.root)).toBeLessThan(51);
    });

    it('counts a form control value in its size estimate', () => {
        const body = new FakeElement('body');
        body.children = Array.from({ length: 50 }, () => {
            const input = new FakeInput('input');
            input.value = 'v'.repeat(1500);
            return input;
        });
        const restoreDoc = installDocument(makeDoc(body));
        const restoreControls = installFormControls();
        restore = () => {
            restoreControls();
            restoreDoc();
        };

        const result = readPage({ maxChars: 20_000 });

        expect(result.truncated).toBe(true);
        expect(countNodes(result.root)).toBeLessThan(51);
    });

    it('counts the refId in its size estimate', () => {
        // Two otherwise identical trees: a high hwm makes every refId longer
        // ("ref_1000000001" vs "ref_1"), so the smallest budget the whole tree
        // fits in must be larger.
        const body = new FakeElement('body');
        body.children = Array.from({ length: 12 }, () => new FakeElement('i'));
        restore = installDocument(makeDoc(body));

        /** Smallest `maxChars` for which the whole tree is walked (binary search). */
        function smallestFullBudget(hwm: number): number {
            let lo = 0;
            let hi = 100_000;
            while(lo < hi) {
                const mid = Math.floor((lo + hi) / 2);
                Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
                if(readPage({ maxChars: mid, hwm }).truncated) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            return lo;
        }

        expect(smallestFullBudget(1_000_000_000)).toBeGreaterThan(smallestFullBudget(0));
    });

    it('puts value before attributes in every node that has a value', () => {
        const input = new FakeInput('input', { attrs: { type: 'text', name: 'q' } });
        input.value = 'typed';
        const body = new FakeElement('body');
        body.children = [input];
        const restoreDoc = installDocument(makeDoc(body));
        const restoreControls = installFormControls();
        restore = () => {
            restoreControls();
            restoreDoc();
        };

        const result = readPage();

        const node = result.root?.children[0];
        expect(node?.value).toBe('typed');
        expect(Object.keys(node ?? {})).toEqual(['refId', 'tagName', 'role', 'name', 'value', 'attributes', 'children']);
        // A node without a value has no `value` key at all.
        expect(Object.keys(result.root ?? {})).toEqual(['refId', 'tagName', 'role', 'name', 'attributes', 'children']);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// value and name caps, bounded name collection
// ─────────────────────────────────────────────────────────────────────────────

/** The marker `capText` appends: the exact number of chars cut. */
const cutMarker = (n: number): string => `…[cut: ${n.toString()} more chars]`;
/** The marker for a name built from several subtrees: no count. */
const NO_COUNT_MARKER = '…[cut: more chars]';

/** Runs `fn` with `body` installed as the document (and form controls, when asked), then undoes it. */
function withDoc<T>(body: FakeElement, fn: () => T, opts: { controls?: boolean, doc?: FakeDocument } = {}): T {
    const undoDoc = installDocument(opts.doc ?? makeDoc(body));
    const undoControls = opts.controls === true ? installFormControls() : (): void => { /* no form controls */ };
    try {
        return fn();
    } finally {
        undoControls();
        undoDoc();
    }
}

/** The name `readPageInjected` gives `body` itself when its children are walked (a depth-1 read). */
function nameOfRoot(body: FakeElement): string {
    return withDoc(body, () => readPage({ depth: 1 }).root?.name ?? '<no root>');
}

/**
 * The unbounded implementation of the text name: the text of `el`'s whole
 * subtree (or, with `ownOnly`, of its direct child text nodes), whitespace
 * collapsed and trimmed, first 80 chars + `…` when longer.
 */
function referenceName(el: FakeElement, ownOnly = false): string {
    const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const collect = (node: FakeElement | FakeTextNode): string => {
        if(node instanceof FakeTextNode) {
            return node.nodeValue;
        }
        if(skip.has(node.tagName) || (ownOnly && node !== el)) {
            return '';
        }
        return node.childNodes.map(c => collect(c)).join('');
    };
    const text = collect(el).replaceAll(/\s+/g, ' ').trim();
    return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/** A text node that counts how often its value is read. */
class CountingText {
    public readonly nodeType = 3;

    public constructor(private readonly text: string, private readonly stats: { reads: number }) {}

    public get nodeValue(): string {
        this.stats.reads += 1;
        return this.text;
    }
}

/** Replaces `el.childNodes` by an iterable that counts every node handed out. */
function countChildNodes(el: FakeElement, nodes: readonly unknown[], stats: { yielded: number }): void {
    Object.defineProperty(el, 'childNodes', {
        get: () => ({
            * [Symbol.iterator](): Generator<unknown> {
                for(const n of nodes) {
                    stats.yielded += 1;
                    yield n;
                }
            },
        }),
    });
}

describe('readPageInjected — ref cap (maxRefs)', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('issues at most maxRefs new numbers, then stops marked truncated', () => {
        restore = installDocument(makeDoc(bigBody(50)));
        const result = readPage({ maxChars: 5_000_000, maxRefs: 10 });

        expect(result.truncated).toBe(true);
        expect(result.counter).toBeLessThanOrEqual(10);
        // The body, then buttons while room is left for the body's frame.
        expect(countNodes(result.root)).toBe(9);
    });

    it('counts from max(counter, hwm)', () => {
        restore = installDocument(makeDoc(bigBody(50)));
        const result = readPage({ maxChars: 5_000_000, hwm: 100, maxRefs: 3 });

        expect(result.truncated).toBe(true);
        expect(result.counter).toBeGreaterThan(100);
        expect(result.counter).toBeLessThanOrEqual(103);
    });

    it('leaves room for interactive wrappers numbered after their children', () => {
        // body > div > div > div > 20 buttons: under `interactive` each div
        // (and the body) is a wrapper numbered only after its children.
        const buttons = Array.from({ length: 20 }, (_, i) => new FakeElement('button', { textContent: `b${i.toString()}` }));
        const inner = new FakeElement('div');
        inner.children = buttons;
        const middle = new FakeElement('div');
        middle.children = [inner];
        const outer = new FakeElement('div');
        outer.children = [middle];
        const body = new FakeElement('body');
        body.children = [outer];
        restore = installDocument(makeDoc(body));

        const result = readPage({ filter: 'interactive', maxChars: 5_000_000, maxRefs: 5 });

        expect(result.truncated).toBe(true);
        // One button plus the four wrappers above it: exactly the cap.
        expect(result.counter).toBe(5);
        expect(countNodes(result.root)).toBe(5);
    });

    it('numbers an element already has do not count against the cap', () => {
        restore = installDocument(makeDoc(bigBody(50)));
        const first = readPage({ maxChars: 5_000_000 });
        expect(first.counter).toBe(51);
        // The next call is given the mark, 51, which the first one raised.
        // Each button needs room for itself and the body's frame: 2.
        const again = readPage({ maxChars: 5_000_000, hwm: 51, maxRefs: 2 });

        expect(again.truncated).toBe(false);
        expect(countNodes(again.root)).toBe(51);
        expect(again.counter).toBe(51);
    });

    describe('the cap is absolute (hwm + maxRefs) when the page\'s counter is already above hwm', () => {
        it('numbers only up to hwm + maxRefs, counting from the counter', () => {
            restore = installDocument(makeDoc(bigBody(50)));
            // Newer turns numbered this tab up to 25; a late call given
            // hwm 20 with a reserve of 10 may still number 26..30.
            installedRefRegistry().counter = 25;
            const result = readPage({ maxChars: 5_000_000, hwm: 20, maxRefs: 10 });

            expect(result.truncated).toBe(true);
            // The body (26), then buttons while room is left for the body's
            // frame: 27..29. Never above 30.
            expect(result.counter).toBe(29);
            const numbers = collectRefs(result.root).map(r => Number(r.slice('ref_'.length)));
            expect(numbers).toEqual([26, 27, 28, 29]);
        });

        it('numbers nothing when the counter is already at or above hwm + maxRefs', () => {
            restore = installDocument(makeDoc(bigBody(50)));
            installedRefRegistry().counter = 40;
            const result = readPage({ maxChars: 5_000_000, hwm: 20, maxRefs: 10 });

            expect(result.truncated).toBe(true);
            expect(result.root).toBeNull();
            expect(result.counter).toBe(40);
            expect(refRegistry()?.idToRef.size).toBe(0);
        });

        it('under filter:"interactive", keeps room for the wrappers within the absolute cap', () => {
            const buttons = Array.from({ length: 20 }, (_, i) => new FakeElement('button', { textContent: `b${i.toString()}` }));
            const inner = new FakeElement('div');
            inner.children = buttons;
            const body = new FakeElement('body');
            body.children = [inner];
            restore = installDocument(makeDoc(body));
            installedRefRegistry().counter = 105;

            const result = readPage({ filter: 'interactive', maxChars: 5_000_000, hwm: 100, maxRefs: 10 });

            expect(result.truncated).toBe(true);
            // Three buttons, then the two wrappers above them: 106..110.
            expect(result.counter).toBe(110);
            expect(countNodes(result.root)).toBe(5);
            expect(collectRefs(result.root).every(r => Number(r.slice('ref_'.length)) <= 110)).toBe(true);
        });

        it('a node the registry refuses to number is left out (never emitted without a ref), marked truncated', () => {
            restore = installDocument(makeDoc(bigBody(3)));
            const registry = installedRefRegistry();
            const real = registry.refNumberFor;
            let calls = 0;
            // The second number is refused, as if the counter had moved
            // under the walk: that button and everything after it are dropped.
            // boundary cast: the method is readonly on the type; this test swaps it in place
            (registry as { refNumberFor: typeof real }).refNumberFor = (el, hwm, ceiling) => {
                calls += 1;
                return calls === 2 ? undefined : real(el, hwm, ceiling);
            };
            const result = readPage({ maxChars: 5_000_000 });

            expect(result.truncated).toBe(true);
            expect(collectRefs(result.root)).toEqual(['ref_1']);
        });

        it('an interactive wrapper the registry refuses to number is dropped with its subtree', () => {
            const div = new FakeElement('div');
            div.children = [new FakeElement('button', { textContent: 'go' })];
            const body = new FakeElement('body');
            body.children = [div];
            restore = installDocument(makeDoc(body));
            const registry = installedRefRegistry();
            const real = registry.refNumberFor;
            // The button is numbered; its wrapper is refused.
            // boundary cast: the method is readonly on the type; this test swaps it in place
            (registry as { refNumberFor: typeof real }).refNumberFor = (el, hwm, ceiling) => (el === (div as unknown as Element) ? undefined : real(el, hwm, ceiling));
            const result = readPage({ filter: 'interactive', maxChars: 5_000_000 });

            expect(result.truncated).toBe(true);
            expect(result.root).toBeNull();
        });
    });
});

describe('readPageInjected — value and name caps', () => {
    function inputWith(value: string, attrs: Record<string, string> = {}): FakeInput {
        const input = new FakeInput('input', { attrs });
        input.value = value;
        return input;
    }

    function bodyOf(...children: FakeElement[]): FakeElement {
        const body = new FakeElement('body');
        body.children = children;
        return body;
    }

    it('cuts a value at 2,000 chars with the exact count of the chars cut', () => {
        const body = bodyOf(inputWith('v'.repeat(7345)));

        const node = withDoc(body, () => readPage().root?.children[0], { controls: true });

        expect(node?.value).toBe(`${'v'.repeat(2000)}${cutMarker(5345)}`);
    });

    it('leaves a value of exactly 2,000 chars whole, and one of 2,001 cut by one', () => {
        const body = bodyOf(inputWith('v'.repeat(2000)), inputWith('w'.repeat(2001)));

        const nodes = withDoc(body, () => readPage().root?.children, { controls: true });

        expect(nodes?.[0]?.value).toBe('v'.repeat(2000));
        expect(nodes?.[1]?.value).toBe(`${'w'.repeat(2000)}${cutMarker(1)}`);
    });

    it('keeps the empty value an empty string, and gives non-controls no value at all', () => {
        const body = bodyOf(inputWith(''));

        const root = withDoc(body, () => readPage().root, { controls: true });

        expect(root?.children[0]?.value).toBe('');
        expect('value' in (root ?? {})).toBe(false);
    });

    for(const source of ['aria-label', 'placeholder', 'alt', 'title']) {
        it(`cuts a ${source} name at 2,000 chars with the exact count`, () => {
            const body = bodyOf(inputWith('', { [source]: 'n'.repeat(2500) }));

            const node = withDoc(body, () => readPage().root?.children[0], { controls: true });

            expect(node?.name).toBe(`${'n'.repeat(2000)}${cutMarker(500)}`);
        });

        it(`leaves a ${source} name of exactly 2,000 chars whole`, () => {
            const body = bodyOf(inputWith('', { [source]: 'n'.repeat(2000) }));

            const node = withDoc(body, () => readPage().root?.children[0], { controls: true });

            expect(node?.name).toBe('n'.repeat(2000));
        });
    }

    function labelledTree(labels: Record<string, string>, ids: string): { body: FakeElement, target: FakeElement } {
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': ids }, textContent: 'own text' });
        const body = bodyOf(...Object.entries(labels).map(([id, text]) => new FakeElement('span', { id, textContent: text })), target);
        return { body, target };
    }

    const nameOfTarget = (body: FakeElement, doc?: FakeDocument): string | undefined =>
        withDoc(body, () => readPage({ maxChars: 5_000_000 }).root?.children.at(-1)?.name, { doc });

    it('cuts an aria-labelledby name at 2,000 chars, with a marker that carries no count', () => {
        const { body } = labelledTree({ a: 'a'.repeat(1500), b: 'b'.repeat(1500) }, 'a b');

        // 1,500 + the separating space + 499 = 2,000.
        expect(nameOfTarget(body)).toBe(`${'a'.repeat(1500)} ${'b'.repeat(499)}${NO_COUNT_MARKER}`);
    });

    it('cuts a single huge aria-labelledby label at 2,000 chars', () => {
        const { body } = labelledTree({ a: 'a'.repeat(1_000_000) }, 'a');

        expect(nameOfTarget(body)).toBe(`${'a'.repeat(2000)}${NO_COUNT_MARKER}`);
    });

    it('leaves an aria-labelledby name of exactly 2,000 chars whole', () => {
        const { body } = labelledTree({ a: 'a'.repeat(1000), b: 'b'.repeat(999) }, 'a b');

        expect(nameOfTarget(body)).toBe(`${'a'.repeat(1000)} ${'b'.repeat(999)}`);
    });

    it('reads at most 32 ids of an aria-labelledby list, and marks the name as cut', () => {
        const labels = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`l${i.toString()}`, 'x']));
        const { body } = labelledTree(labels, Object.keys(labels).join(' '));
        const doc = makeDoc(body);
        const lookups: string[] = [];
        const lookUp = doc.querySelector;
        doc.querySelector = (selector: string) => {
            lookups.push(selector);
            return lookUp(selector);
        };

        expect(nameOfTarget(body, doc)).toBe(`${Array.from({ length: 32 }, () => 'x').join(' ')}${NO_COUNT_MARKER}`);
        expect(lookups).toHaveLength(32);
    });

    it('skips an id token longer than 2,000 chars without looking it up', () => {
        const { body } = labelledTree({}, 'z'.repeat(2001));
        const doc = makeDoc(body);
        const lookups: string[] = [];
        const lookUp = doc.querySelector;
        doc.querySelector = (selector: string) => {
            lookups.push(selector);
            return lookUp(selector);
        };

        // Falls through to the target's own text, as when no id resolves.
        expect(nameOfTarget(body, doc)).toBe('own text');
        expect(lookups).toHaveLength(0);
    });

    it('a 5,000,000-char value costs only its capped length in the size estimate', () => {
        const body = bodyOf(inputWith('v'.repeat(5_000_000)));

        // Uncapped, that one value alone would pass a 10,000-char budget.
        const result = withDoc(body, () => readPage({ maxChars: 10_000 }), { controls: true });

        expect(result.truncated).toBe(false);
        expect(result.root?.children[0]?.value).toBe(`${'v'.repeat(2000)}${cutMarker(4_998_000)}`);
    });

    it('re-rooted by ref at a textarea whose value is over 5,000,000 chars, returns that node with the capped value', () => {
        const ta = new FakeInput('textarea');
        ta.value = 'v'.repeat(5_000_001);
        const body = bodyOf(ta);

        const result = withDoc(body, () => {
            const whole = readPage({ maxChars: 5_000_000 });
            const ref = Number((whole.root?.children[0]?.refId ?? '').slice('ref_'.length));
            return readPage({ maxChars: 5_000_000, rootRef: ref });
        }, { controls: true });

        expect(result.truncated).toBe(false);
        expect(result.root?.tagName).toBe('TEXTAREA');
        expect(result.root?.value).toBe(`${'v'.repeat(2000)}${cutMarker(4_998_001)}`);
    });
});

describe('readPageInjected — bounded name collection', () => {
    // `div` takes its own text only; `button` (interactive) its whole subtree.
    for(const [tag, ownOnly] of [['div', true], ['button', false]] as const) {
        it(`keeps the name the unbounded collection gave, for text of every length and shape (${tag})`, () => {
            const nested = new FakeElement(tag, { textContent: '  ab ', afterText: ' \n gh ' });
            nested.children = [
                new FakeElement('span', { textContent: 'cd ' }),
                new FakeElement('script', { textContent: 'var secret = 1;' }),
                new FakeElement('span', { textContent: ' ef' }),
            ];
            const cases = [
                new FakeElement(tag, { textContent: 'x'.repeat(80) }),
                new FakeElement(tag, { textContent: 'x'.repeat(81) }),
                new FakeElement(tag, { textContent: '   \n  hello \t\n world  ' }),
                new FakeElement(tag, { textContent: `${'x'.repeat(80)}${' '.repeat(50)}` }),
                new FakeElement(tag, { textContent: `${'x'.repeat(80)} y` }),
                new FakeElement(tag, { textContent: '' }),
                new FakeElement(tag, { textContent: ' \n\t ' }),
                new FakeElement(tag, { textContent: 'ab '.repeat(100_000) }),
                nested,
            ];

            for(const el of cases) {
                expect(nameOfRoot(el)).toBe(referenceName(el, ownOnly));
            }
            expect(nameOfRoot(nested)).toBe(ownOnly ? 'ab gh' : 'ab cd ef gh');
        });
    }

    it('reads about as many text nodes as the 80 chars need, out of thousands', () => {
        const stats = { reads: 0, yielded: 0 };
        const root = new FakeElement('div');
        const nodes = Array.from({ length: 5000 }, () => new CountingText('word ', stats));
        countChildNodes(root, nodes, stats);

        const name = nameOfRoot(root);

        expect(name).toBe(`${'word '.repeat(5000).trim().slice(0, 80)}…`);
        // 17 five-char nodes pass 80 trimmed chars.
        expect(stats.yielded).toBeLessThanOrEqual(20);
        expect(stats.reads).toBeLessThanOrEqual(20);
    });

    it('reads a huge text node once, and slices it', () => {
        const stats = { reads: 0, yielded: 0 };
        const root = new FakeElement('div');
        countChildNodes(root, [new CountingText('y'.repeat(5_000_000), stats)], stats);

        expect(nameOfRoot(root)).toBe(`${'y'.repeat(80)}…`);
        expect(stats.reads).toBe(1);
    });

    it('stops after 1,000 nodes in a subtree of 100,000 whitespace-only text nodes', () => {
        const stats = { reads: 0, yielded: 0 };
        const root = new FakeElement('div');
        countChildNodes(root, Array.from({ length: 100_000 }, () => new CountingText(' ', stats)), stats);

        expect(nameOfRoot(root)).toBe('');
        expect(stats.yielded).toBeLessThanOrEqual(1000);
        expect(stats.reads).toBeLessThanOrEqual(1000);
    });

    it('stops after 1,000 nodes in a subtree of 100,000 textless elements', () => {
        const stats = { reads: 0, yielded: 0 };
        const root = new FakeElement('div');
        countChildNodes(root, Array.from({ length: 100_000 }, () => new FakeElement('i')), stats);

        expect(nameOfRoot(root)).toBe('');
        expect(stats.yielded).toBeLessThanOrEqual(1000);
    });

    it('finds text that comes within the node bound, among empty elements', () => {
        const stats = { reads: 0, yielded: 0 };
        const root = new FakeElement('div');
        const kids = [...Array.from({ length: 900 }, () => new FakeElement('i')), new CountingText('found it', stats)];
        countChildNodes(root, kids, stats);

        expect(nameOfRoot(root)).toBe('found it');
    });

    it('does not overflow the stack on a 20,000-deep chain of elements', () => {
        const root = new FakeElement('div');
        let tip = root;
        for(let i = 0; i < 20_000; i++) {
            const next = new FakeElement('div');
            tip.children = [next];
            tip = next;
        }

        expect(nameOfRoot(root)).toBe('');
    });

    it('reads no more than 10,000 chars of text-node values per name', () => {
        // 50,000 spaces then text: the text is past the scan budget.
        const root = new FakeElement('div', { textContent: `${' '.repeat(50_000)}tail` });

        expect(nameOfRoot(root)).toBe('');
    });
});

describe('readPageInjected — a container\'s name is its own text', () => {
    /** An element with `children`, in one expression. */
    function make(tag: string, init: ConstructorParameters<typeof FakeElement>[1], ...children: FakeElement[]): FakeElement {
        const el = new FakeElement(tag, init);
        el.children = children;
        return el;
    }

    /** A whole walk (depth 5, a budget nothing reaches) of `body`, with form controls installed. */
    function read(body: FakeElement, args: Partial<InjectedReadPageArgs> = {}): InjectedReadPageResult {
        return withDoc(body, () => readPage({ maxChars: 5_000_000, ...args }), { controls: true });
    }

    /** `[tagName, name]` of every node, depth-first pre-order. */
    function namesOf(node: InjectedReadPageNode | null | undefined): [string, string][] {
        return node === null || node === undefined ? [] : [[node.tagName, node.name], ...node.children.flatMap(c => namesOf(c))];
    }

    it('names `<p>Hello <b>world</b> there</p>` "Hello there" and its `<b>` "world", so no text is lost', () => {
        const p = make('p', { textContent: 'Hello ', afterText: ' there' }, make('b', { textContent: 'world' }));

        const root = read(make('body', {}, p)).root;

        expect(namesOf(root)).toEqual([['BODY', ''], ['P', 'Hello there'], ['B', 'world']]);
    });

    describe('a child element is a word break in the own text', () => {
        it('names `<p>foo<b>bar</b>baz</p>` "foo baz", not "foobaz"', () => {
            const p = make('p', { textContent: 'foo' }, make('b', { textContent: 'bar' }));
            // `afterText` is the text node after the child element.
            const withTail = make('p', { textContent: 'foo', afterText: 'baz' }, make('b', { textContent: 'bar' }));

            expect(namesOf(read(make('body', {}, withTail)).root).slice(1)).toEqual([['P', 'foo baz'], ['B', 'bar']]);
            expect(namesOf(read(make('body', {}, p)).root).slice(1)).toEqual([['P', 'foo'], ['B', 'bar']]);
        });

        it('names `<p>$<span>10</span>.00</p>` "$ .00", not "$.00"', () => {
            const p = make('p', { textContent: '$', afterText: '.00' }, make('span', { textContent: '10' }));

            expect(namesOf(read(make('body', {}, p)).root).slice(1)).toEqual([['P', '$ .00'], ['SPAN', '10']]);
        });

        it('adds no space at the start or end, and never two in a row', () => {
            const spaced = make('p', { textContent: 'a ', afterText: ' b' }, make('i', { textContent: 'x' }), make('i', { textContent: 'y' }));
            const leading = make('p', { afterText: 'tail' }, make('i', { textContent: 'x' }));
            const trailing = make('p', { textContent: 'head' }, make('i', { textContent: 'x' }));
            const twoChildren = make('p', { textContent: 'a', afterText: 'b' }, make('i', {}), make('i', {}));

            const names = read(make('body', {}, spaced, leading, trailing, twoChildren)).root?.children.map(c => c.name);

            expect(names).toEqual(['a b', 'tail', 'head', 'a b']);
        });

        it('does not count a skipped `<script>` as a break', () => {
            const p = make('p', { textContent: 'foo', afterText: 'bar' }, make('script', { textContent: 'var x;' }));

            expect(read(make('body', {}, p)).root?.children[0]?.name).toBe('foobar');
        });
    });

    describe('an element whose children are not walked is named by the text of its whole subtree', () => {
        const page = (): FakeElement => make('body', {}, make('div', { textContent: 'own ' }, make('span', { textContent: 'below ' }, make('b', { textContent: 'deep' }))));

        it('at the depth limit, where the walked one above it keeps its own text', () => {
            const nodes = namesOf(read(page(), { depth: 2 }).root);

            expect(nodes).toEqual([['BODY', ''], ['DIV', 'own'], ['SPAN', 'below deep']]);
        });

        it('on a read of depth 0, the root', () => {
            expect(namesOf(read(page(), { depth: 0 }).root)).toEqual([['BODY', 'own below deep']]);
        });

        it('cuts that text at 80 chars plus …', () => {
            const body = make('body', {}, make('div', {}, make('span', { textContent: 's'.repeat(100) })));

            expect(namesOf(read(body, { depth: 1 }).root).at(-1)).toEqual(['DIV', `${'s'.repeat(80)}…`]);
        });

        it('keeps an explicit label at the depth limit', () => {
            const body = make('body', {}, make('div', { attrs: { 'aria-label': 'Menu' } }, make('span', { textContent: 'below' })));

            expect(namesOf(read(body, { depth: 1 }).root).at(-1)).toEqual(['DIV', 'Menu']);
        });

        it('on a node whose children the size budget did not let the walk start', () => {
            const body = make('body', {}, make('div', { textContent: 'own ' }, make('span', { textContent: 'below' })));
            // The smallest budget that still numbers the div and cuts what is below it.
            let cut: InjectedReadPageResult | undefined;
            for(let budget = 0; budget < 2000 && cut === undefined; budget += 1) {
                Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
                const r = withDoc(body, () => readPage({ maxChars: budget }));
                if(r.truncated && namesOf(r.root).some(([tag]) => tag === 'DIV') && !namesOf(r.root).some(([tag]) => tag === 'SPAN')) {
                    cut = r;
                }
            }

            expect(namesOf(cut?.root).find(([tag]) => tag === 'DIV')).toEqual(['DIV', 'own below']);
        });

        it('on a node whose children the walk left half walked, but not on one whose children were all walked', () => {
            const first = make('li', { textContent: 'first' });
            const second = make('li', { textContent: 'second' });
            const list = make('ul', { textContent: 'head' }, first, second);
            // A budget that numbers the list and its first item and no more.
            const body = make('body', {}, list);
            let cut: InjectedReadPageResult | undefined;
            for(let budget = 0; budget < 2000 && cut === undefined; budget += 1) {
                Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
                const r = withDoc(body, () => readPage({ maxChars: budget }));
                const tags = namesOf(r.root);
                if(r.truncated && tags.filter(([tag]) => tag === 'LI').length === 1) {
                    cut = r;
                }
            }

            expect(namesOf(cut?.root).find(([tag]) => tag === 'UL')).toEqual(['UL', 'headfirstsecond']);
            expect(namesOf(read(body).root).find(([tag]) => tag === 'UL')).toEqual(['UL', 'head']);
        });
    });

    it('gives an element with no own text and no label the empty name, whatever its descendants hold', () => {
        const ul = make('ul', {}, make('li', { textContent: 'one' }), make('li', { textContent: 'two' }));

        const root = read(make('body', { textContent: ' \n ' }, ul)).root;

        expect(namesOf(root)).toEqual([['BODY', ''], ['UL', ''], ['LI', 'one'], ['LI', 'two']]);
    });

    it('collapses every run of whitespace to one space and trims, across text nodes too', () => {
        const wrapper = make('div', { textContent: 'Main menu\n\t\n\t\n\n\n\t\t\t\t\n\t\t\n\n\t\n\tMain menu\n\tmove to sidebar  ', afterText: '\n\t hide' });

        const root = read(make('body', {}, wrapper)).root;

        expect(root?.children[0]?.name).toBe('Main menu Main menu move to sidebar hide');
    });

    it('cuts the own text at 80 chars plus …, and counts nothing from child elements toward it', () => {
        const child = make('span', { textContent: 'c'.repeat(50) });
        const shortOwn = make('div', { textContent: 'o'.repeat(70) }, child);
        const longOwn = make('div', { textContent: 'o'.repeat(100) });

        const root = read(make('body', {}, shortOwn, longOwn)).root;

        expect(root?.children[0]?.name).toBe('o'.repeat(70));
        expect(root?.children[1]?.name).toBe(`${'o'.repeat(80)}…`);
    });

    it('changes only the name of the leaf whose text changed, never an ancestor\'s', () => {
        const tree = (leafText: string): FakeElement => make(
            'body', { textContent: 'page' },
            make('div', { textContent: 'wrapper' },
                make('ul', {},
                    make('li', { textContent: 'first' }),
                    make('li', { textContent: 'second ' }, make('span', { textContent: leafText })))));

        const before = namesOf(read(tree('old word')).root);
        const after = namesOf(read(tree('new word')).root);

        expect(before.map(([, name]) => name)).toEqual(['page', 'wrapper', '', 'first', 'second', 'old word']);
        const changed = before.flatMap(([, name], i) => (name === after[i]?.[1] ? [] : [i]));
        expect(changed).toEqual([5]);
        expect(after.at(-1)).toEqual(['SPAN', 'new word']);
    });

    describe('an interactive element keeps the text of its whole subtree', () => {
        const label = (): FakeElement => make('span', { textContent: 'Save ' }, make('i', { textContent: 'now' }));

        for(const [what, build] of [
            ['a button', (): FakeElement => make('button', {}, label())],
            ['a link', (): FakeElement => make('a', { attrs: { href: '/x' } }, label())],
            ['a div with role="button"', (): FakeElement => make('div', { attrs: { role: 'button' } }, label())],
            ['a div with a tabindex', (): FakeElement => make('div', { attrs: { tabindex: '0' } }, label())],
            ['a div with an onclick attribute', (): FakeElement => make('div', { attrs: { onclick: 'go()' } }, label())],
            ['a div with an onclick property', (): FakeElement => {
                const div = make('div', {}, label());
                // eslint-disable-next-line unicorn/prefer-add-event-listener -- intentional: the `el.onclick = fn` property form is what the interactive check reads
                div.onclick = (): void => { /* a handler assigned at runtime */ };
                return div;
            }],
            ['a label wrapping its text', (): FakeElement => make('label', {}, label())],
        ] as const) {
            it(`${what}, and its children still carry theirs`, () => {
                const root = read(make('body', {}, build())).root;

                expect(namesOf(root).slice(1).map(([, name]) => name)).toEqual(['Save now', 'Save', 'now']);
            });
        }

        it('cuts that text at 80 chars plus …, as before', () => {
            const button = make('button', { textContent: 'a'.repeat(60) }, make('span', { textContent: 'b'.repeat(60) }));

            const root = read(make('body', {}, button)).root;

            expect(root?.children[0]?.name).toBe(`${'a'.repeat(60)}${'b'.repeat(20)}…`);
        });

        it('keeps a button\'s text in the interactive filter, where its ancestors are nameless wrappers', () => {
            const body = make('body', { textContent: 'page text' }, make('div', { textContent: 'wrapper text' }, make('button', {}, label())));

            const root = read(body, { filter: 'interactive' }).root;

            expect(namesOf(root)).toEqual([['BODY', ''], ['DIV', ''], ['BUTTON', 'Save now']]);
        });
    });

    describe('an explicit label wins over own text, for containers and interactive elements alike', () => {
        const text = { textContent: 'own text' };

        it('aria-label, with its whitespace collapsed', () => {
            const root = read(make('body', {}, make('div', { ...text, attrs: { 'aria-label': ' Close\n  panel ' } }), make('button', { ...text, attrs: { 'aria-label': 'Go' } }))).root;

            expect(namesOf(root).slice(1)).toEqual([['DIV', 'Close panel'], ['BUTTON', 'Go']]);
        });

        it('aria-labelledby, over title, alt and own text', () => {
            const lbl = make('span', { id: 'lbl', textContent: 'From\n label' });
            const target = make('div', { ...text, attrs: { 'aria-labelledby': 'lbl', title: 'T', alt: 'A' } });

            const root = read(make('body', {}, lbl, target)).root;

            expect(root?.children[1]?.name).toBe('From label');
        });

        it('placeholder, then alt, then title, for the elements that have them', () => {
            const input = new FakeInput('input', { attrs: { placeholder: 'Search\n here', alt: 'A', title: 'T' } });
            const img = make('img', { attrs: { alt: ' A\n b ', title: 'T' } });
            const area = make('div', { ...text, attrs: { title: 'Tip' } });

            const root = read(make('body', {}, input, img, area)).root;

            expect(namesOf(root).slice(1)).toEqual([['INPUT', 'Search here'], ['IMG', 'A b'], ['DIV', 'Tip']]);
        });

        it('a whitespace-only label gives way to the next source', () => {
            const root = read(make('body', {}, make('div', { ...text, attrs: { 'aria-label': ' \n ' } }))).root;

            expect(root?.children[0]?.name).toBe('own text');
        });
    });

    it('leaves headings, text-only labels and table cells as the text they hold, a cell with markup as its own text', () => {
        const cellWithMarkup = make('td', { textContent: 'Total ' }, make('b', { textContent: '42' }));
        const body = make('body', {},
            make('h1', { textContent: 'Title\n  here' }),
            make('label', { textContent: 'Email ' }, new FakeInput('input', { attrs: { placeholder: 'you@x.test' } })),
            make('table', {}, make('tr', {}, make('td', { textContent: 'A1' }), cellWithMarkup)));

        const root = read(body).root;

        expect(namesOf(root)).toEqual([
            ['BODY', ''], ['H1', 'Title here'],
            ['LABEL', 'Email'], ['INPUT', 'you@x.test'],
            ['TABLE', ''], ['TR', ''], ['TD', 'A1'], ['TD', 'Total'], ['B', '42'],
        ]);
    });

    it('names a shadow host by its own light-DOM text, and its shadow content by the shadow elements', () => {
        const slot = make('slot', { textContent: 'fallback text' });
        const host = make('my-widget', { textContent: 'light text' }, make('span', { textContent: 'slotted' }));
        host.shadowRoot = { children: [make('div', { textContent: 'shadow text' }, slot)] };

        const root = read(make('body', {}, host)).root;

        expect(namesOf(root)).toEqual([
            ['BODY', ''], ['MY-WIDGET', 'light text'],
            ['SPAN', 'slotted'], ['DIV', 'shadow text'], ['SLOT', 'fallback text'],
        ]);
    });

    it('keeps every word of the page in some node of a full walk of non-interactive markup', () => {
        const body = make('body', { textContent: 'top ', afterText: ' bottom' },
            make('main', { textContent: 'm1 ' },
                make('p', { textContent: 'Hello\n', afterText: ' tail ' }, make('em', { textContent: 'deep ' }, make('b', { textContent: 'deeper' }))),
                make('ul', {}, make('li', { textContent: 'x ', afterText: ' y ' }), make('li', {}, make('span', { textContent: 'z ' })))),
            make('section', { afterText: ' after' }, make('h2', { textContent: 'head' })));
        const words = (s: string): string[] => s.split(/\s+/).filter(w => w !== '').toSorted((a, b) => a.localeCompare(b));

        const root = read(body).root;

        expect(words(namesOf(root).map(([, name]) => name).join(' '))).toEqual(words(body.textContent));
    });

    it('counts exactly the collapsed own-text name in the size estimate', () => {
        /** The smallest `maxChars` that does not cut the walk of a body holding a `div` of this text. */
        function fittingBudget(own: string): number {
            const body = make('body', {}, make('div', { textContent: own }, make('span', { textContent: 'a long child text that is not part of the name' })));
            for(let budget = 0; budget < 10_000; budget += 1) {
                Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
                if(!withDoc(body, () => readPage({ maxChars: budget })).truncated) {
                    return budget;
                }
            }
            throw new Error('no budget fits');
        }

        expect(fittingBudget('ab\n\n\t   cd')).toBe(fittingBudget('ab cd'));
        expect(fittingBudget('ab cdef') - fittingBudget('ab cd')).toBe(2);
    });
});

describe('readPageInjected — depth', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('stops descending at the requested depth and numbers only what it walked', () => {
        const leaf = new FakeElement('span');
        const mid = new FakeElement('div');
        mid.children = [leaf];
        const body = new FakeElement('body');
        body.children = [mid];
        restore = installDocument(makeDoc(body));

        const result = readPage({ depth: 1 });

        expect(countNodes(result.root)).toBe(2);
        expect(result.counter).toBe(2);
        expect(registryView()?.elToId.get(leaf)).toBeUndefined();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Page-world self-containment
//
// `executeScript` serializes the function with `.toString()` and evaluates the
// source in the page's ISOLATED world, which has no access to this module's
// scope. `new Function` reproduces that isolation.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// element state (`state` on a node)
// ─────────────────────────────────────────────────────────────────────────────

/** `el` with `props` assigned: the live properties a state test gives a fake element. */
function withProps<T extends FakeElement>(el: T, props: Record<string, unknown>): T {
    return Object.assign(el, props);
}

/** A checkbox / radio / text input fake of the given `type`, with `props` set. */
function inputOf(type: string, props: Record<string, unknown> = {}): FakeInput {
    return withProps(new FakeInput('input', { attrs: { type } }), { type, ...props });
}

/** The read of a page whose body holds `children`: the body's node (form controls installed). */
function readBody(children: FakeElement[], opts: { doc?: Partial<FakeDocument>, args?: Partial<InjectedReadPageArgs> } = {}): InjectedReadPageNode {
    const body = new FakeElement('body');
    body.children = children;
    const doc = Object.assign(makeDoc(body), opts.doc);
    const { root } = withDoc(body, () => readPage(opts.args), { controls: true, doc });
    if(root === null) {
        throw new Error('the read returned no tree');
    }
    return root;
}

/** The `state` of each of `children`, in order (`undefined` where a node has none). */
function statesOf(children: FakeElement[], opts: Parameters<typeof readBody>[1] = {}): (InjectedReadPageNode['state'] | undefined)[] {
    return readBody(children, opts).children.map(c => c.state);
}

interface FakeStyle { overflowX: string, overflowY: string, display?: string }

/** Runs `fn` with `getComputedStyle` answering from `styles` (every other element: `visible`); records its calls. */
function withComputedStyle<T>(styles: Map<FakeElement, FakeStyle>, calls: FakeElement[], fn: () => T): T {
    const globals = globalThis as Record<string, unknown>;
    const had = Object.hasOwn(globals, 'getComputedStyle');
    const prev = globals.getComputedStyle;
    globals.getComputedStyle = (el: FakeElement): FakeStyle => {
        calls.push(el);
        return styles.get(el) ?? { overflowX: 'visible', overflowY: 'visible', display: 'block' };
    };
    try {
        return fn();
    } finally {
        if(had) {
            globals.getComputedStyle = prev;
        } else {
            Reflect.deleteProperty(globals, 'getComputedStyle');
        }
    }
}

/** An element whose content is larger than its box on the given axes. */
function overflowing(axes: { x?: boolean, y?: boolean }, tag = 'div'): FakeElement {
    return withProps(new FakeElement(tag), {
        scrollWidth:  axes.x === true ? 900 : 100,
        clientWidth:  100,
        scrollHeight: axes.y === true ? 500 : 100,
        clientHeight: 100,
    });
}

const ARIA_STATES = [
    'aria-expanded', 'aria-selected', 'aria-checked', 'aria-pressed', 'aria-current',
    'aria-disabled', 'aria-invalid', 'aria-busy', 'aria-haspopup', 'aria-modal',
] as const;

describe('readPageInjected — element state: form state', () => {
    it('gives an ordinary element no state key at all', () => {
        const root = readBody([new FakeElement('div', { textContent: 'plain' }), new FakeElement('a', { attrs: { href: '/x' }, textContent: 'link' })]);

        expect(Object.hasOwn(root, 'state')).toBe(false);
        for(const child of root.children) {
            expect(Object.hasOwn(child, 'state')).toBe(false);
        }
    });

    it('always writes checked for checkboxes and radios, from the live property, not the attribute', () => {
        const states = statesOf([
            inputOf('checkbox', { checked: true }),
            withProps(new FakeInput('input', { attrs: { type: 'checkbox', checked: '' } }), { type: 'checkbox' }),
            inputOf('radio'),
            inputOf('radio', { checked: true }),
        ]);

        expect(states).toEqual([{ checked: true }, { checked: false }, { checked: false }, { checked: true }]);
    });

    it('writes no checked for other inputs, whatever their checked property says', () => {
        expect(statesOf([inputOf('text', { checked: true }), inputOf('range'), new FakeInput('textarea')])).toEqual([undefined, undefined, undefined]);
    });

    it('writes indeterminate only when it is set', () => {
        expect(statesOf([inputOf('checkbox', { indeterminate: true }), inputOf('checkbox')])).toEqual([
            { checked: false, indeterminate: true },
            { checked: false },
        ]);
    });

    it('writes disabled when the element matches :disabled, with no disabled attribute of its own', () => {
        const fieldset = withProps(new FakeElement('fieldset', { attrs: { disabled: '' } }), { disabledMatch: true });
        // Inside `<fieldset disabled>` the browser makes the control match
        // `:disabled`; it has no `disabled` attribute or property itself.
        const inherited = withProps(inputOf('text'), { disabledMatch: true });
        fieldset.children = [inherited];
        const outside = inputOf('text');
        const asked: string[] = [];
        outside.matches = (selector: string): boolean => {
            asked.push(selector);
            return false;
        };

        const root = readBody([fieldset, outside]);

        expect(inherited.hasAttribute('disabled')).toBe(false);
        expect(root.children[0]?.state).toEqual({ disabled: true });
        expect(root.children[0]?.children[0]?.state).toEqual({ disabled: true });
        expect(root.children[1]?.state).toBeUndefined();
        expect(asked).toEqual([':disabled']);
    });

    it('writes readonly and required from the live properties, only when true', () => {
        const textarea = withProps(new FakeInput('textarea'), { readOnly: true });
        const select = withProps(new FakeSelect('select'), { required: true });

        expect(statesOf([
            inputOf('text', { readOnly: true, required: true }),
            textarea,
            select,
            inputOf('text', { readOnly: false, required: false }),
        ])).toEqual([{ readonly: true, required: true }, { readonly: true }, { required: true }, undefined]);
    });

    it('reports the selected option text of a single select, and nothing when none is selected', () => {
        const [chosen, empty] = statesOf([
            withProps(new FakeSelect('select'), { selectedOptions: [{ text: 'Two' }] }),
            new FakeSelect('select'),
        ]);

        expect(chosen).toEqual({ selectedText: 'Two' });
        expect(empty).toBeUndefined();
    });

    it('reports a multiple select as multiple with an array of the selected texts', () => {
        const [some, none] = statesOf([
            withProps(new FakeSelect('select'), { multiple: true, selectedOptions: [{ text: 'A' }, { text: 'B' }] }),
            withProps(new FakeSelect('select'), { multiple: true }),
        ]);

        expect(some).toEqual({ selectedText: ['A', 'B'], multiple: true });
        expect(none).toEqual({ selectedText: [], multiple: true });
    });

    it('cuts selectedText with the walk text cap', () => {
        const long = 'x'.repeat(2500);
        const [single, multiple] = statesOf([
            withProps(new FakeSelect('select'), { selectedOptions: [{ text: long }] }),
            withProps(new FakeSelect('select'), { multiple: true, selectedOptions: [{ text: long }, { text: 'ok' }] }),
        ]);

        const cut = `${'x'.repeat(2000)}${cutMarker(500)}`;
        expect(single?.selectedText).toBe(cut);
        expect(multiple?.selectedText).toEqual([cut, 'ok']);
    });

    it('reports invalid with the capped validation message for a control that fails validation', () => {
        const failing = inputOf('email', { willValidate: true, validity: { valid: false }, validationMessage: 'Please include an @' });
        const failingSelect = withProps(new FakeSelect('select'), { willValidate: true, validity: { valid: false }, validationMessage: 'Pick one' });
        const longMessage = inputOf('text', { willValidate: true, validity: { valid: false }, validationMessage: 'm'.repeat(2100) });

        const [input, select, long] = statesOf([failing, failingSelect, longMessage]);

        expect(input).toEqual({ invalid: true, validationMessage: 'Please include an @' });
        expect(select).toEqual({ invalid: true, validationMessage: 'Pick one' });
        expect(long?.validationMessage).toBe(`${'m'.repeat(2000)}${cutMarker(100)}`);
    });

    it('does not report invalid for a valid control or one outside validation', () => {
        expect(statesOf([
            inputOf('text', { willValidate: true }),
            // A disabled or read-only control does not validate (`willValidate` false) even when its value is bad.
            inputOf('text', { willValidate: false, validity: { valid: false }, validationMessage: 'ignored' }),
        ])).toEqual([undefined, undefined]);
    });

    it('writes contenteditable on an editing host only', () => {
        expect(statesOf([
            new FakeElement('div', { attrs: { contenteditable: '' } }),
            new FakeElement('div', { attrs: { contenteditable: 'true' } }),
            new FakeElement('div', { attrs: { contenteditable: 'plaintext-only' } }),
            new FakeElement('div', { attrs: { contenteditable: 'false' } }),
            new FakeElement('div', { attrs: { contenteditable: 'inherit' } }),
            new FakeElement('div'),
        ])).toEqual([
            { contenteditable: true },
            { contenteditable: true },
            { contenteditable: true },
            undefined,
            undefined,
            undefined,
        ]);
    });
});

describe('readPageInjected — element state: ARIA, reachability', () => {
    it('writes each ARIA state under its full attribute name with the value as is', () => {
        for(const name of ARIA_STATES) {
            const [state] = statesOf([new FakeElement('div', { attrs: { [name]: 'false' } })]);

            expect(state).toEqual({ [name]: 'false' });
        }
    });

    it('keeps aria-expanded="false" and an empty value, and ignores absent and unlisted attributes', () => {
        expect(statesOf([
            new FakeElement('button', { attrs: { 'aria-expanded': 'false', 'aria-haspopup': 'menu', 'aria-label': 'Menu', 'aria-controls': 'm' } }),
            new FakeElement('div', { attrs: { 'aria-busy': '' } }),
            new FakeElement('div', { attrs: { 'aria-label': 'only a label' } }),
        ])).toEqual([{ 'aria-expanded': 'false', 'aria-haspopup': 'menu' }, { 'aria-busy': '' }, undefined]);
    });

    it('cuts a long ARIA value with the walk text cap', () => {
        const [state] = statesOf([new FakeElement('div', { attrs: { 'aria-current': 'c'.repeat(2050) } })]);

        expect(state?.['aria-current']).toBe(`${'c'.repeat(2000)}${cutMarker(50)}`);
    });

    it('writes focused on document.activeElement only', () => {
        const first = new FakeElement('button', { textContent: 'a' });
        const second = new FakeElement('button', { textContent: 'b' });

        expect(statesOf([first, second], { doc: { activeElement: first } })).toEqual([{ focused: true }, undefined]);
        expect(statesOf([first, second], { doc: { activeElement: null } })).toEqual([undefined, undefined]);
    });

    it('never writes focused on body or documentElement', () => {
        const html = new FakeElement('html');
        const body = new FakeElement('body');
        const asBody = withDoc(body, () => readPage(), { doc: { ...makeDoc(body), activeElement: body } });
        const asHtml = readBody([], { doc: { documentElement: html, activeElement: html } });

        expect(asBody.root?.state).toBeUndefined();
        expect(asHtml.state).toBeUndefined();
    });

    it('reports the focused element inside an open shadow root, not its host', () => {
        const inner = new FakeElement('input');
        const host = new FakeElement('my-widget');
        host.shadowRoot = { children: [inner], activeElement: inner };

        const root = readBody([host], { doc: { activeElement: host } });

        expect(root.children[0]?.state).toBeUndefined();
        expect(root.children[0]?.children[0]?.state).toEqual({ focused: true });
    });

    it('always writes open for details and dialog, and for nothing else', () => {
        expect(statesOf([
            withProps(new FakeElement('details'), { open: true }),
            withProps(new FakeElement('details'), { open: false }),
            new FakeElement('dialog'),
            withProps(new FakeElement('dialog'), { open: true }),
            withProps(new FakeElement('div'), { open: true }),
        ])).toEqual([{ open: true }, { open: false }, { open: false }, { open: true }, undefined]);
    });

    it('writes inert only when the element’s own inert property is true', () => {
        expect(statesOf([withProps(new FakeElement('div'), { inert: true }), withProps(new FakeElement('div'), { inert: false })]))
            .toEqual([{ inert: true }, undefined]);
    });

    it('writes hidden when checkVisibility answers false, and nothing when it answers true', () => {
        const visibility = (visible: boolean): FakeElement => withProps(new FakeElement('div'), { checkVisibility: () => visible });

        expect(withComputedStyle(new Map(), [], () => statesOf([visibility(false), visibility(true)]))).toEqual([{ hidden: true }, undefined]);
    });

    it('reads the computed style only for an element checkVisibility reports as not rendered', () => {
        const rendered = withProps(new FakeElement('div'), { checkVisibility: () => true });
        const gone = withProps(new FakeElement('div'), { checkVisibility: () => false });
        const calls: FakeElement[] = [];

        withComputedStyle(new Map(), calls, () => statesOf([rendered, gone]));

        expect(calls).toEqual([gone]);
    });

    describe('display: contents', () => {
        const contents: FakeStyle = { overflowX: 'visible', overflowY: 'visible', display: 'contents' };
        const none: FakeStyle = { overflowX: 'visible', overflowY: 'visible', display: 'none' };
        /** A fake with no box (`checkVisibility` false), a `display` style and `parent` as its parent. */
        const boxless = (parent: FakeElement | null): FakeElement => withProps(new FakeElement('div'), { checkVisibility: () => false, parentElement: parent });
        const rendered = (): FakeElement => withProps(new FakeElement('div'), { checkVisibility: () => true });

        it('is not hidden under a rendered parent', () => {
            const wrapper = boxless(rendered());

            expect(withComputedStyle(new Map([[wrapper, contents]]), [], () => statesOf([wrapper]))).toEqual([undefined]);
        });

        it('is hidden under a parent that has no box and is not display: contents', () => {
            const parent = boxless(null);
            const wrapper = boxless(parent);

            expect(withComputedStyle(new Map([[parent, none], [wrapper, contents]]), [], () => statesOf([wrapper]))).toEqual([{ hidden: true }]);
        });

        it('is not hidden through a chain of display: contents wrappers over a rendered parent', () => {
            const outer = boxless(rendered());
            const inner = boxless(outer);
            const styles = new Map([[outer, contents], [inner, contents]]);

            expect(withComputedStyle(styles, [], () => statesOf([inner, outer]))).toEqual([undefined, undefined]);
        });

        it('is hidden through a chain of display: contents wrappers under a display: none parent', () => {
            const parent = boxless(null);
            const outer = boxless(parent);
            const inner = boxless(outer);
            const styles = new Map([[parent, none], [outer, contents], [inner, contents]]);

            expect(withComputedStyle(styles, [], () => statesOf([inner]))).toEqual([{ hidden: true }]);
        });

        it('is not hidden when it has no parent, or its parent has no checkVisibility', () => {
            const orphan = boxless(null);
            const plain = new FakeElement('div');
            const child = boxless(plain);
            const styles = new Map([[orphan, contents], [child, contents]]);

            expect(withComputedStyle(styles, [], () => statesOf([orphan, child]))).toEqual([undefined, undefined]);
        });

        /** A shadow root (a document fragment, node type 11) hosted by `host`. */
        const shadowRootOf = (host: FakeElement): { nodeType: number, host: FakeElement } => ({ nodeType: 11, host });
        /** A boxless top-level element of `host`'s shadow tree: no parent element, its root node the shadow root. */
        const shadowTop = (host: FakeElement, tag = 'div'): FakeElement => withProps(new FakeElement(tag), {
            checkVisibility: () => false,
            parentElement:   null,
            getRootNode:     () => shadowRootOf(host),
        });

        it('at the top of a shadow tree, continues to the shadow host: hidden under a hidden host', () => {
            const host = boxless(null);
            const slot = shadowTop(host, 'slot');
            const wrapper = shadowTop(host);
            const styles = new Map([[host, none], [slot, contents], [wrapper, contents]]);

            expect(withComputedStyle(styles, [], () => statesOf([slot, wrapper]))).toEqual([{ hidden: true }, { hidden: true }]);
        });

        it('at the top of a shadow tree, is not hidden under a rendered host', () => {
            const slot = shadowTop(rendered(), 'slot');

            expect(withComputedStyle(new Map([[slot, contents]]), [], () => statesOf([slot]))).toEqual([undefined]);
        });

        it('stops at a root node that is not a shadow root (a document, or a detached element itself)', () => {
            const top = withProps(new FakeElement('div'), {
                checkVisibility: () => false,
                parentElement:   null,
                getRootNode:     () => ({ nodeType: 9 }),
            });
            const detached = withProps(new FakeElement('a'), { checkVisibility: () => false, parentElement: null, host: 'x.test' });
            withProps(detached, { getRootNode: () => detached });
            const styles = new Map([[top, contents], [detached, contents]]);

            expect(withComputedStyle(styles, [], () => statesOf([top, detached]))).toEqual([undefined, undefined]);
        });
    });

    it('writes no hidden key when the element has no checkVisibility method', () => {
        expect(statesOf([new FakeElement('div'), withProps(new FakeElement('div'), { checkVisibility: undefined })])).toEqual([undefined, undefined]);
    });

    it('calls checkVisibility once per element, on that element, with visibilityProperty: true', () => {
        const calls: { self: unknown, options: unknown }[] = [];
        const el = withProps(new FakeElement('div'), {
            checkVisibility(this: unknown, options: unknown): boolean {
                calls.push({ self: this, options });
                return true;
            },
        });

        statesOf([el]);

        expect(calls).toEqual([{ self: el, options: { visibilityProperty: true } }]);
    });

    it('writes keys in a fixed order', () => {
        const el = withProps(inputOf('checkbox', { checked: true, readOnly: true }), { disabledMatch: true, inert: true, checkVisibility: () => false });
        el.setAttribute('aria-pressed', 'true');
        el.setAttribute('contenteditable', 'true');

        const [state] = withComputedStyle(new Map(), [], () => statesOf([el], { doc: { activeElement: el } }));

        expect(Object.keys(state ?? {})).toEqual(['checked', 'disabled', 'readonly', 'contenteditable', 'aria-pressed', 'focused', 'inert', 'hidden']);
    });
});

describe('readPageInjected — element state: scroll', () => {
    const page = (): FakeElement => withProps(new FakeElement('html'), {
        scrollLeft:   3.4,
        scrollTop:    120.6,
        scrollWidth:  1280,
        scrollHeight: 4000,
        clientWidth:  1265,
        clientHeight: 800,
    });

    it('writes scroll, in whole pixels, on the root from document.scrollingElement', () => {
        const root = readBody([], { doc: { scrollingElement: page() } });

        expect(root.state).toEqual({ scroll: { x: 3, y: 121, scrollWidth: 1280, scrollHeight: 4000, clientWidth: 1265, clientHeight: 800 } });
    });

    it('writes scroll on the root even when the page does not scroll', () => {
        const fits = withProps(new FakeElement('html'), { scrollWidth: 800, clientWidth: 800, scrollHeight: 600, clientHeight: 600 });

        const root = readBody([], { doc: { scrollingElement: fits } });

        expect(root.state).toEqual({ scroll: { x: 0, y: 0, scrollWidth: 800, scrollHeight: 600, clientWidth: 800, clientHeight: 600 } });
    });

    it('writes no page scroll without a scrolling element', () => {
        expect(readBody([], { doc: { scrollingElement: null } }).state).toBeUndefined();
    });

    it('writes page scroll on the root only: a walk re-rooted at another element gets none', () => {
        const child = new FakeElement('div');
        const body = new FakeElement('body');
        body.children = [child];
        const doc = makeDoc(body);
        doc.scrollingElement = page();
        const restore = installDocument(doc);
        try {
            const ref = seedRegistry(child);
            const bodyRef = seedRegistry(body);

            expect(readPage({ rootRef: ref }).root?.state).toBeUndefined();
            expect(readPage({ rootRef: bodyRef }).root?.state?.scroll?.scrollHeight).toBe(4000);
        } finally {
            restore();
        }
    });

    it('writes scroll on a scrollable region, per axis, only when computed overflow scrolls', () => {
        const vertical = overflowing({ y: true });
        const horizontal = overflowing({ x: true });
        const overlay = overflowing({ y: true });
        const clipped = overflowing({ y: true });
        const visible = overflowing({ y: true });
        // Overflows only horizontally, but only the vertical axis scrolls.
        const wrongAxis = overflowing({ x: true });
        const styles = new Map<FakeElement, FakeStyle>([
            [vertical, { overflowX: 'visible', overflowY: 'auto' }],
            [horizontal, { overflowX: 'scroll', overflowY: 'visible' }],
            [overlay, { overflowX: 'visible', overflowY: 'overlay' }],
            [clipped, { overflowX: 'hidden', overflowY: 'hidden' }],
            [visible, { overflowX: 'visible', overflowY: 'visible' }],
            [wrongAxis, { overflowX: 'visible', overflowY: 'auto' }],
        ]);
        const calls: FakeElement[] = [];

        const states = withComputedStyle(styles, calls, () => statesOf([vertical, horizontal, overlay, clipped, visible, wrongAxis]));

        const region = (width: number, height: number): object => ({ scroll: { x: 0, y: 0, scrollWidth: width, scrollHeight: height, clientWidth: 100, clientHeight: 100 } });
        expect(states).toEqual([region(100, 500), region(900, 100), region(100, 500), undefined, undefined, undefined]);
    });

    it('reports the position of a scrollable region', () => {
        const list = withProps(overflowing({ y: true }, 'ul'), { scrollTop: 42.2, scrollLeft: 0 });
        const styles = new Map<FakeElement, FakeStyle>([[list, { overflowX: 'visible', overflowY: 'auto' }]]);

        const [state] = withComputedStyle(styles, [], () => statesOf([list]));

        expect(state?.scroll).toEqual({ x: 0, y: 42, scrollWidth: 100, scrollHeight: 500, clientWidth: 100, clientHeight: 100 });
    });

    it('reads the computed style only of elements whose content is larger than their box', () => {
        const fits = withProps(new FakeElement('div'), { scrollWidth: 100, clientWidth: 100, scrollHeight: 100, clientHeight: 100 });
        const noLayout = new FakeElement('span');
        const overflows = overflowing({ y: true });
        const styles = new Map<FakeElement, FakeStyle>([[fits, { overflowX: 'auto', overflowY: 'auto' }]]);
        const calls: FakeElement[] = [];

        const states = withComputedStyle(styles, calls, () => statesOf([fits, noLayout, overflows]));

        // `fits` has `overflow: auto` but nothing to scroll: no state, and no style read.
        expect(states).toEqual([undefined, undefined, undefined]);
        expect(calls).toEqual([overflows]);
    });

    it('gives an overflow:visible element no scroll', () => {
        const calls: FakeElement[] = [];

        const [state] = withComputedStyle(new Map(), calls, () => statesOf([overflowing({ x: true, y: true })]));

        expect(state).toBeUndefined();
        expect(calls).toHaveLength(1);
    });
});

describe('readPageInjected — element state: filter and budget', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('reports state on interactive nodes and on the wrapper under filter:"interactive"', () => {
        const box = inputOf('checkbox', { checked: true });
        const root = readBody([box, new FakeElement('div', { textContent: 'plain' })], {
            args: { filter: 'interactive' },
            doc:  { scrollingElement: withProps(new FakeElement('html'), { scrollWidth: 800, clientWidth: 800, scrollHeight: 900, clientHeight: 600 }) },
        });

        expect(root.children.map(c => c.tagName)).toEqual(['INPUT']);
        expect(root.children[0]?.state).toEqual({ checked: true });
        expect(root.state?.scroll?.scrollHeight).toBe(900);
    });

    it('counts state in the size estimate: nodes whose only weight is state run the walk out of budget', () => {
        const heavy = (): FakeElement => new FakeElement('div', { attrs: { 'aria-current': 'c'.repeat(1500) } });
        const light = (): FakeElement => new FakeElement('div');
        const body = (make: () => FakeElement): FakeElement => {
            const el = new FakeElement('body');
            el.children = Array.from({ length: 50 }, () => make());
            return el;
        };

        const withState = withDoc(body(heavy), () => readPage({ maxChars: 20_000 }));
        const without = withDoc(body(light), () => readPage({ maxChars: 20_000 }));

        // 50 × ~1.5 KB of aria-current is far past 20,000 chars; the same tree without it fits.
        expect(without.truncated).toBe(false);
        expect(withState.truncated).toBe(true);
        expect(countNodes(withState.root)).toBeLessThan(51);
    });

    it('counts the root’s state too: a budget that fits a bare body does not fit the same body with page scroll', () => {
        const bare = new FakeElement('body');
        /** Smallest `maxChars` for which the root is not cut (binary search). */
        function smallestBudget(doc: FakeDocument): number {
            let lo = 0;
            let hi = 10_000;
            while(lo < hi) {
                const mid = Math.floor((lo + hi) / 2);
                Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
                const cut = withDoc(bare, () => readPage({ maxChars: mid }), { doc }).truncated;
                if(cut) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            return lo;
        }
        const plain = makeDoc(bare);
        const scrolled = makeDoc(bare);
        scrolled.scrollingElement = withProps(new FakeElement('html'), { scrollWidth: 1280, scrollHeight: 4000, clientWidth: 1265, clientHeight: 800 });

        expect(smallestBudget(scrolled)).toBeGreaterThan(smallestBudget(plain));
    });

    it('counts hidden in the size estimate exactly: the state adds its own JSON length to the walk’s size', () => {
        const hiddenDiv = (): FakeElement => withProps(new FakeElement('div'), { checkVisibility: () => false });
        const shownDiv = (): FakeElement => withProps(new FakeElement('div'), { checkVisibility: () => true });
        /** The tree's JSON length at the smallest `maxChars` that does not cut it. */
        function fittingLength(make: () => FakeElement): number {
            const body = new FakeElement('body');
            body.children = [make()];
            for(let budget = 0; budget < 10_000; budget += 1) {
                Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
                const result = withComputedStyle(new Map(), [], () => withDoc(body, () => readPage({ maxChars: budget })));
                if(!result.truncated) {
                    return budget;
                }
            }
            throw new Error('no budget fits');
        }

        // The size estimate adds the state's own JSON (`{"hidden":true}`, 15 chars) plus the 9 of `,"state":`.
        expect(fittingLength(hiddenDiv) - fittingLength(shownDiv)).toBe('{"hidden":true}'.length + 9);
    });

    it('serialises the same JSON as the saved file does: state sits after attributes, before children', () => {
        const box = inputOf('checkbox', { checked: true });
        const root = readBody([box], { doc: { scrollingElement: withProps(new FakeElement('html'), { scrollHeight: 10, clientHeight: 10 }) } });

        expect(Object.keys(root.children[0] ?? {})).toEqual(['refId', 'tagName', 'role', 'name', 'value', 'attributes', 'state', 'children']);
        expect(Object.keys(root)).toEqual(['refId', 'tagName', 'role', 'name', 'attributes', 'state', 'children']);
        expect(serializeTreeWithinBudget(root, 100_000)).toEqual({ json: JSON.stringify(root), truncated: false });
    });

    it('reads state without touching the DOM', () => {
        const box = inputOf('checkbox', { checked: true });
        const select = withProps(new FakeSelect('select'), { selectedOptions: [{ text: 'x' }] });

        readBody([box, select]);

        expect(box.setAttributeCalls).toHaveLength(0);
        expect(select.setAttributeCalls).toHaveLength(0);
    });

    it('carries state through the handler into the saved file', async () => {
        const box = inputOf('checkbox', { checked: true });
        const body = new FakeElement('body');
        body.children = [box];
        const undoDoc = installDocument(makeDoc(body));
        const undoControls = installFormControls();
        restore = () => {
            undoControls();
            undoDoc();
        };
        const browser = createMockBrowserApi({
            executeScriptStub: details => [{ result: (details.func as (...a: unknown[]) => unknown)(...details.args) }],
        });

        // `max_chars` below the tree's size: the tree goes to the full output.
        const result = await buildReadPageHandler({ browser, refHwm })({ tabId: 5, max_chars: 20 });

        expect(result.root).toBeUndefined();
        const saved = JSON.parse(result._fullOutput?.content ?? 'null') as InjectedReadPageNode;
        expect(saved.children[0]?.state).toEqual({ checked: true });
    });
});

describe('readPageInjected — page-world self-containment', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('runs from its serialized source: numbers from 1 with the installed registry, and honours rootRef', () => {
        const src = rawReadPageInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = installingRegistry(new Function(`return (${src})`)() as typeof rawReadPageInjected);

        const button = new FakeElement('button', { textContent: 'go' });
        const body = new FakeElement('body');
        body.children = [button];
        restore = installDocument(makeDoc(body));

        const result = detached({ depth: 5, filter: 'all', maxChars: 10_000, rootRef: undefined, hwm: 0, deadlineMs: 60_000, maxRefs: NO_REF_CAP });
        expect(result.root?.refId).toBe('ref_1');
        expect(result.root?.children[0]?.refId).toBe('ref_2');
        expect(result.counter).toBe(2);
        expect(registryView()?.elToId.get(button)).toBe(2);

        const rerooted = detached({ depth: 5, filter: 'all', maxChars: 10_000, rootRef: 2, hwm: 0, deadlineMs: 60_000, maxRefs: NO_REF_CAP });
        expect(rerooted.root?.tagName).toBe('BUTTON');
        expect(rerooted.error).toBeUndefined();

        const missing = detached({ depth: 5, filter: 'all', maxChars: 10_000, rootRef: 77, hwm: 0, deadlineMs: 60_000, maxRefs: NO_REF_CAP });
        expect(missing.error).toBe('element-not-found');
    });

    it('reports element state from its serialized source, with the state helpers pasted in', () => {
        const src = rawReadPageInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = installingRegistry(new Function(`return (${src})`)() as typeof rawReadPageInjected);
        const box = inputOf('checkbox', { checked: true });
        const select = withProps(new FakeSelect('select'), { multiple: true, selectedOptions: [{ text: 'A' }] });
        const body = new FakeElement('body');
        body.children = [box, select, new FakeElement('div', { attrs: { 'aria-expanded': 'false' } })];
        const doc = makeDoc(body);
        doc.activeElement = box;
        doc.scrollingElement = withProps(new FakeElement('html'), { scrollTop: 7, scrollHeight: 900, clientHeight: 600, scrollWidth: 800, clientWidth: 800 });
        const undoDoc = installDocument(doc);
        const undoControls = installFormControls();
        restore = () => {
            undoControls();
            undoDoc();
        };

        const result = detached({ depth: 5, filter: 'all', maxChars: 10_000, rootRef: undefined, hwm: 0, deadlineMs: 60_000, maxRefs: NO_REF_CAP });

        expect(result.root?.state?.scroll).toEqual({ x: 0, y: 7, scrollWidth: 800, scrollHeight: 900, clientWidth: 800, clientHeight: 600 });
        expect(result.root?.children.map(c => c.state)).toEqual([
            { checked: true, focused: true },
            { selectedText: ['A'], multiple: true },
            { 'aria-expanded': 'false' },
        ]);
    });
});

describe('read_page handler — refs end to end against the real injected walk', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    /** A mock browser that runs the injected functions for real against the fake DOM. */
    function realBrowser(): ReturnType<typeof createMockBrowserApi> {
        return createMockBrowserApi({
            executeScriptStub: details => [{ result: (details.func as (...a: unknown[]) => unknown)(...details.args) }],
        });
    }

    it('returns the whole tree with refs in the full output of a large page, and the refs re-root a later read', async () => {
        // body > 60 × (div > button)
        const body = new FakeElement('body');
        body.children = Array.from({ length: 60 }, (_, i) => {
            const div = new FakeElement('div');
            div.children = [new FakeElement('button', { textContent: `Button ${i.toString()}` })];
            return div;
        });
        restore = installDocument(makeDoc(body));
        const handler = buildReadPageHandler({ browser: realBrowser(), refHwm });

        // Far too small for all 121 nodes: the tree goes to the full output.
        const result = await handler({ tabId: 7, max_chars: 4000 });

        expect(result.truncated).toBe(true);
        expect(result.root).toBeUndefined();
        expect(result._fullOutput?.ext).toBe('json');
        const fullTree = JSON.parse(result._fullOutput?.content ?? 'null') as InjectedReadPageNode;
        expect(countNodes(fullTree)).toBe(121);
        expect(fullTree.refId).toBe('ref_1');
        expect(refHwm.get()).toBe(121);

        // A ref from that tree re-roots a later read at that element.
        const second = fullTree.children[1]?.refId;
        expect(second).toBeDefined();
        const sub = await handler({ tabId: 7, ref_id: second });
        expect(sub.root?.refId).toBe(second);
        expect(sub.root?.children).toHaveLength(1);
    });

    it('a ref number is never reused after the page registry is lost: the global hwm keeps numbering above it', async () => {
        const first = new FakeElement('body');
        first.children = [new FakeElement('button', { textContent: 'one' })];
        const restoreFirst = installDocument(makeDoc(first));
        const handler = buildReadPageHandler({ browser: realBrowser(), refHwm });
        const before = await handler({ tabId: 3 });
        expect(before.root?.refId).toBe('ref_1');
        expect(refHwm.get()).toBe(2);
        restoreFirst();

        // A new document: the ISOLATED-world registry is gone, the hwm is not.
        Reflect.deleteProperty(globalThis, REF_REGISTRY_KEY);
        const second = new FakeElement('body');
        second.children = [new FakeElement('button', { textContent: 'two' })];
        restore = installDocument(makeDoc(second));
        const after = await handler({ tabId: 3 });

        expect(after.root?.refId).toBe('ref_3');
        expect(after.root?.children[0]?.refId).toBe('ref_4');
        // The old number is stale (issued, element gone), a never-issued one is unknown.
        const stale: unknown = await handler({ tabId: 3, ref_id: 'ref_1' }).catch((error: unknown) => error);
        expect(stale).toBeInstanceOf(RefStaleError);
        const unknown: unknown = await handler({ tabId: 3, ref_id: 'ref_99' }).catch((error: unknown) => error);
        expect(unknown).toBeInstanceOf(RefUnknownError);
    });
});
