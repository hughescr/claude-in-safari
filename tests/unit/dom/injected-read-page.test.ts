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
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { readPageInjected } from '@/extension/dom/injected-read-page';

class FakeElement {
    public readonly tagName: string;

    public dataset: { claudeRef?: string } = {};

    public children: FakeElement[] = [];

    public id: string;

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
        if(name === 'data-claude-ref' && this.dataset.claudeRef !== undefined) {
            return this.dataset.claudeRef;
        }
        return this.attrs.get(name) ?? null;
    }

    public hasAttribute(name: string): boolean {
        return this.attrs.has(name);
    }

    public setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
        if(name === 'data-claude-ref') {
            this.dataset.claudeRef = value;
        }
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
            // Support both `#id` and `[data-claude-ref="..."]` selectors.
            if(selector.startsWith('#')) {
                const id = selector.slice(1);
                return findById(body, id);
            }
            const m = /^\[data-claude-ref="([^"]+)"\]$/.exec(selector);
            if(m === null) {
                return null;
            }
            return walk(body, e => e.dataset.claudeRef === m[1]);
        },
    };
}

function walk(root: FakeElement, predicate: (el: FakeElement) => boolean): FakeElement | null {
    if(predicate(root)) {
        return root;
    }
    for(const child of root.children) {
        const found = walk(child, predicate);
        if(found !== null) {
            return found;
        }
    }
    return null;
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
    // CSS.escape is used by the IDREF resolution. Provide a minimal fallback
    // so the injected function can call CSS.escape on the id.
    root.CSS = {
        escape(value: string): string {
            // Match what the WHATWG spec describes for unreserved chars.
            // For test ids we only use simple word characters, so a passthrough
            // is sufficient; we still install something so the call doesn't
            // throw.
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
            idPrefix:     'inj_test',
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
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
            idPrefix:     'inj_test',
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
            depth:        2,
            filter:       'all',
            maxChars:     10_000,
            rootSelector: undefined,
            idPrefix:     'inj_test',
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
            idPrefix:     'inj_test',
        });
        const root = result.root;
        const targetNode = root?.children.find(c => c.tagName === 'div');
        // No IDREFS resolve, so we fall through to the title attribute.
        expect(targetNode?.name).toBe('fallback-title');
    });
});
