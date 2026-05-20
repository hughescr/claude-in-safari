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
 *   3. `rootRefKey` resolves through the WeakMap registry; detached/GC'd
 *      elements return `error: 'element-not-found'`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { readPageInjected } from '@/extension/dom/injected-read-page';

/**
 * Registry key used by the page-world WeakMap registry.
 * Must match the `REGISTRY_KEY` constant inside `findInjected` / `readPageInjected`.
 */
const REGISTRY_KEY = '__csc_ref_registry__v1';

class FakeElement {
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

    private readonly attrs: Map<string, string>;

    private readonly inheritedTextContent: string;

    public constructor(tagName: string, init: { attrs?: Record<string, string>, textContent?: string, id?: string } = {}) {
        this.tagName = tagName.toUpperCase();
        this.attrs = new Map<string, string>(Object.entries(init.attrs ?? {}));
        this.inheritedTextContent = init.textContent ?? '';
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

    public get textContent(): string {
        if(this.children.length === 0) {
            return this.inheritedTextContent;
        }
        // Concat self text + children text in tree order, mirroring the DOM.
        return this.inheritedTextContent + this.children.map(c => c.textContent).join('');
    }
}

interface FakeDocument {
    body:          FakeElement
    URL:           string
    title:         string
    querySelector: (selector: string) => FakeElement | null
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
    const hadRegistry = Object.hasOwn(root, REGISTRY_KEY);
    const prevRegistry = root[REGISTRY_KEY];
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
    // Always reset the registry between tests to ensure isolation.
    delete root[REGISTRY_KEY];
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
        if(hadRegistry) {
            root[REGISTRY_KEY] = prevRegistry;
        } else {
            delete root[REGISTRY_KEY];
        }
    };
}

/**
 * Manually seed an element into the page-world WeakMap registry, simulating
 * what `findInjected` or a prior `readPageInjected` call would do. Returns
 * the allocated `inj_<N>` key.
 *
 * This helper lets tests exercise `rootRefKey` resolution without needing to
 * run a full `find` or `read_page` call first.
 */
function seedRegistry(el: FakeElement): string {
    interface Registry {
        elToId:  WeakMap<object, string>
        idToRef: Map<string, WeakRef<object>>
        counter: number
    }
    const gThis = globalThis as Record<string, unknown>;
    gThis[REGISTRY_KEY] ??= {
        elToId:  new WeakMap(),
        idToRef: new Map(),
        counter: 0,
    };
    const registry = gThis[REGISTRY_KEY] as Registry;
    const existing = registry.elToId.get(el);
    if(existing !== undefined) {
        return existing;
    }
    const id = `inj_${registry.counter.toString()}`;
    registry.counter += 1;
    registry.elToId.set(el, id);
    registry.idToRef.set(id, new WeakRef(el));
    return id;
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
            rootRefKey: undefined,
        });
        const root = result.root;
        // Find the target (the one with aria-labelledby) in the tree.
        // The target is the only `div` child; the `span#lbl1` is its sibling.
        const targetNode = root?.children.find(c => c.tagName === 'div');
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
            rootRefKey: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'div');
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
            rootRefKey: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c2 => c2.tagName === 'div');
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
            rootRefKey: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'div');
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

        readPageInjected({ depth: 5, filter: 'all', maxChars: 10_000, rootRefKey: undefined });

        expect(child1.setAttributeCalls).toHaveLength(0);
        expect(child2.setAttributeCalls).toHaveLength(0);
    });

    it('returns registry keys shaped `inj_<N>` in the node tree', () => {
        const child = new FakeElement('button', { textContent: 'click' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({ depth: 5, filter: 'all', maxChars: 10_000, rootRefKey: undefined });

        const childNode = result.root?.children[0];
        expect(childNode?.refId).toMatch(/^inj_\d+$/);
        expect(childNode?.selector).toMatch(/^inj_\d+$/);
        // Must NOT look like a CSS selector.
        expect(childNode?.refId.startsWith('[data-claude-ref=')).toBe(false);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// rootRefKey resolution via WeakMap registry
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — rootRefKey WeakMap resolution', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('re-roots the walk at the registered element when rootRefKey is provided', () => {
        const child = new FakeElement('button', { textContent: 'click' });
        const body = new FakeElement('body');
        body.children = [child];
        child.children = [];
        child.parentElement = body;

        const doc = makeDoc(body);
        restore = installDocument(doc);

        // Seed the registry with `child` so we have a rootRefKey to pass.
        const refKey = seedRegistry(child);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: refKey,
        });
        // Root of the walk is `child` — it's a button with no children.
        expect(result.root?.tagName).toBe('button');
        expect(result.error).toBeUndefined();
    });

    it('returns element-not-found when rootRefKey maps to an unknown key', () => {
        const body = new FakeElement('body');
        const doc = makeDoc(body);
        restore = installDocument(doc);

        // Don't seed the registry — `inj_999` will not resolve.
        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: 'inj_999',
        });
        expect(result.error).toBe('element-not-found');
        expect(result.root).toBeNull();
    });

    it('returns element-not-found when the registered element is detached (isConnected=false)', () => {
        const child = new FakeElement('button', { textContent: 'gone' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const refKey = seedRegistry(child);
        // Simulate detachment.
        child.isConnected = false;

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: refKey,
        });
        expect(result.error).toBe('element-not-found');
        expect(result.root).toBeNull();
    });

    it('does NOT fall back to document.body when the root ref is not found', () => {
        // This is the critical contract: the handler MUST NOT silently widen
        // the read scope. If rootRefKey doesn't resolve, surface an explicit
        // error — never return the whole-page body walk.
        const child = new FakeElement('div', { textContent: 'page content' });
        const body = new FakeElement('body');
        body.children = [child];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:      5,
            filter:     'all',
            maxChars:   10_000,
            rootRefKey: 'inj_missing',
        });
        expect(result.error).toBe('element-not-found');
        // Root MUST be null — not the body.
        expect(result.root).toBeNull();
    });
});
