/**
 * Direct unit tests for `readPageInjected`. Handler-level tests in
 * `tests/unit/handlers/read-page.test.ts` stub `executeScript` and never run
 * the injected body — these run the function directly against a small fake
 * DOM so the accessible-name / IDREFS-list parsing is observable.
 *
 * Pin point: `aria-labelledby` is a *space-separated list of IDREFS*. The
 * older implementation treated the whole string as a single id and silently
 * dropped multi-label cases. The fix splits on whitespace and concatenates
 * each referenced element's text content with a space.
 *
 * DOM mutation policy: `readPageInjected` must never call `setAttribute` or
 * write `dataset.*` on any walked element. Selectors are structural CSS paths.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { readPageInjected } from '@/extension/dom/injected-read-page';

class FakeElement {
    public readonly tagName: string;

    public dataset: { claudeRef?: string } = {};

    /** Children — must be set up by the test; mirrored to sibling/parent links by linkChildren(). */
    public children: FakeElement[] = [];

    public id: string;

    /** DOM navigation properties wired by linkChildren(). */
    public parentElement: FakeElement | null = null;

    public firstElementChild: FakeElement | null = null;

    public nextElementSibling: FakeElement | null = null;

    /** Tracks every setAttribute call made on this element. */
    public readonly setAttributeCalls: [string, string][] = [];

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
        if(name === 'data-claude-ref') {
            this.dataset.claudeRef = value;
        }
    }

    public get textContent(): string {
        if(this.children.length === 0) {
            return this.inheritedTextContent;
        }
        return this.inheritedTextContent + this.children.map(c => c.textContent).join('');
    }
}

/**
 * Wire parent, firstElementChild, and nextElementSibling links for an element
 * and its children recursively. Must be called on the body after assembling
 * the tree so that `makeSelector`'s `:nth-child` walk can navigate upward.
 */
function linkChildren(parent: FakeElement, body: FakeElement): void {
    parent.firstElementChild = parent.children[0] ?? null;
    for(const [i, child] of parent.children.entries()) {
        child.parentElement = parent === body ? body : parent;
        child.nextElementSibling = parent.children[i + 1] ?? null;
        linkChildren(child, body);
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
    // Wire all parent/sibling/firstElementChild links.
    linkChildren(body, body);
    return {
        body,
        URL: url,
        title,
        querySelector(selector: string): FakeElement | null {
            // Support `#id` selectors (the new structural format from makeSelector).
            if(selector.startsWith('#')) {
                const escapedId = selector.slice(1);
                // Reverse our fake CSS.escape (replace `\X` → `X`) for lookup.
                const id = escapedId.replaceAll(/\\(.)/g, '$1');
                return findById(body, id);
            }
            // `body` and `body > ...` path selectors from makeSelector's nth-child path.
            // For the IDREFS tests the elements all have ids, so this path is not needed.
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
    // HTMLElement is set to FakeElement so `el instanceof HTMLElement` in
    // getValue() resolves correctly; makeSelector no longer uses instanceof.
    root.HTMLElement = FakeElement;
    class NeverMatch {}
    root.HTMLInputElement = NeverMatch;
    root.HTMLTextAreaElement = NeverMatch;
    root.HTMLSelectElement = NeverMatch;
    root.CSS = {
        escape(value: string): string {
            return value.replaceAll(/[^\w-]/g, (c: string) => `\\${c}`);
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

// ─────────────────────────────────────────────────────────────────────────────
// No DOM mutation
// ─────────────────────────────────────────────────────────────────────────────

describe('readPageInjected — no DOM mutation', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });
    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('never calls setAttribute on walked elements', () => {
        const label = new FakeElement('span', { id: 'lbl1', textContent: 'Hello label' });
        const target = new FakeElement('div', { id: 'target', attrs: { 'aria-labelledby': 'lbl1' } });
        const body = new FakeElement('body');
        body.children = [label, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        readPageInjected({
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
        });

        // Collect all elements in the tree.
        function allElements(el: FakeElement): FakeElement[] {
            return [el, ...el.children.flatMap(c => allElements(c))];
        }
        const all = allElements(body);
        const totalSetAttrCalls = all.reduce((sum, el) => sum + el.setAttributeCalls.length, 0);
        expect(totalSetAttrCalls).toBe(0);
    });

    it('never sets dataset.claudeRef on walked elements', () => {
        const el = new FakeElement('div', { id: 'foo', textContent: 'content' });
        const body = new FakeElement('body');
        body.children = [el];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        readPageInjected({
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
        });

        expect(el.dataset.claudeRef).toBeUndefined();
        expect(body.dataset.claudeRef).toBeUndefined();
    });

    it('selectors are structural (#id or body path), never data-claude-ref', () => {
        const el = new FakeElement('div', { id: 'main', textContent: 'content' });
        const body = new FakeElement('body');
        body.children = [el];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
        });

        function collectSelectors(node: typeof result.root): string[] {
            if(node === null) {
                return [];
            }
            return [node.selector, ...node.children.flatMap(n => collectSelectors(n))];
        }
        const selectors = collectSelectors(result.root);
        for(const sel of selectors) {
            expect(sel.includes('data-claude-ref')).toBe(false);
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// aria-labelledby IDREFS tests (existing behavior, unchanged)
// ─────────────────────────────────────────────────────────────────────────────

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
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'div');
        expect(targetNode?.name).toBe('Hello label');
    });

    it('resolves multi-id aria-labelledby and concatenates with spaces', () => {
        const first = new FakeElement('span', { id: 'first', textContent: 'Hello' });
        const second = new FakeElement('span', { id: 'second', textContent: 'World' });
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'first second' } });
        const body = new FakeElement('body');
        body.children = [first, second, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'div');
        expect(targetNode?.name).toBe('Hello World');
    });

    it('handles three-id aria-labelledby separated by whitespace', () => {
        const a = new FakeElement('span', { id: 'a', textContent: 'One' });
        const b = new FakeElement('span', { id: 'b', textContent: 'Two' });
        const c = new FakeElement('span', { id: 'c', textContent: 'Three' });
        const target = new FakeElement('div', { attrs: { 'aria-labelledby': 'a  b\tc' } });
        const body = new FakeElement('body');
        body.children = [a, b, c, target];

        const doc = makeDoc(body);
        restore = installDocument(doc);

        const result = readPageInjected({
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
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
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'div');
        expect(targetNode?.name).toBe('fallback-title');
    });
});
