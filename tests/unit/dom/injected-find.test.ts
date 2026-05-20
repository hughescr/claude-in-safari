/**
 * Direct unit tests for `findInjected`. The handler-level tests in
 * `tests/unit/handlers/find.test.ts` stub `executeScript` and never run the
 * injected function body itself. These tests run it directly against a
 * minimal fake DOM so the no-DOM-mutation discipline is observable.
 *
 * Pin point: `makeSelector` must NEVER stamp any attribute onto elements.
 * Selectors are built as structural CSS paths (`#id` or `:nth-child` chains)
 * that identify elements without writing to the DOM. Page-side
 * MutationObservers (Heap, Mixpanel auto-track, analytics that
 * auto-instrument) must never fire due to a `find` call.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { findInjected } from '@/extension/dom/injected-find';

class FakeElement {
    public readonly tagName: string;

    public dataset: { claudeRef?: string } = {};

    /** Tracks every setAttribute call made on this element. */
    public readonly setAttributeCalls: [string, string][] = [];

    private readonly attrs: Map<string, string>;

    private readonly inheritedTextContent: string;

    /** Parent link — must be set up by test harness for nth-child path building. */
    public parentElement: FakeElement | null = null;

    /** Child elements — used by makeSelector's children-array walk for nth-child. */
    public readonly children: FakeElement[] = [];

    public constructor(tagName: string, init: { attrs?: Record<string, string>, textContent?: string } = {}) {
        this.tagName = tagName.toUpperCase();
        this.attrs = new Map<string, string>(Object.entries(init.attrs ?? {}));
        this.inheritedTextContent = init.textContent ?? '';
    }

    public getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    public setAttribute(name: string, value: string): void {
        this.setAttributeCalls.push([name, value]);
        this.attrs.set(name, value);
        if(name === 'data-claude-ref') {
            this.dataset.claudeRef = value;
        }
    }

    public get textContent(): string {
        return this.inheritedTextContent;
    }
}

interface FakeBody {
    children:         FakeElement[]
    querySelectorAll: (selector: string) => Iterable<FakeElement>
}

interface FakeDocument { body: FakeBody }

function makeDoc(elements: FakeElement[]): FakeDocument {
    const body: FakeBody = {
        children: elements,
        querySelectorAll(selector: string): Iterable<FakeElement> {
            if(selector !== '*') {
                return [];
            }
            return elements;
        },
    };
    // Wire parentElement links so makeSelector can walk up the tree.
    // `makeSelector` uses `parent.children` (an array) to find the nth-child
    // index, so the body's `children` array is sufficient; no sibling links needed.
    for(const el of elements) {
        el.parentElement = body as unknown as FakeElement;
    }
    return { body };
}

function installDocument(doc: FakeDocument): () => void {
    const root = globalThis as Record<string, unknown>;
    const had = Object.hasOwn(root, 'document');
    const prev = root.document;
    const hadHtmlEl = Object.hasOwn(root, 'HTMLElement');
    const prevHtmlEl = root.HTMLElement;
    const hadCss = Object.hasOwn(root, 'CSS');
    const prevCss = root.CSS;
    root.document = doc;
    // HTMLElement is NOT set to FakeElement here — the new makeSelector does
    // not use `el instanceof HTMLElement` at all (no dataset writes). We keep
    // a no-op placeholder so any instanceof check resolves to false cleanly.
    class NeverMatch {}
    root.HTMLElement = NeverMatch;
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
        if(hadHtmlEl) {
            root.HTMLElement = prevHtmlEl;
        } else {
            delete root.HTMLElement;
        }
        if(hadCss) {
            root.CSS = prevCss;
        } else {
            delete root.CSS;
        }
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// Core no-DOM-mutation discipline tests
// ─────────────────────────────────────────────────────────────────────────────

describe('findInjected — no DOM mutation', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('never calls setAttribute on any element (including survivors)', () => {
        // 100 elements all matching the query, limit=20. The old code stamped
        // `data-claude-ref` on the 20 survivors. The new code must call
        // setAttribute zero times on any element.
        const elements: FakeElement[] = Array.from({ length: 100 }, (_, i) =>
            new FakeElement('button', {
                attrs:       { id: `btn-${i.toString()}` },
                textContent: 'click me',
            })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'click me', limit: 20 });

        expect(result.matches).toHaveLength(20);
        expect(result.total).toBe(100);

        // Critical: zero setAttribute calls across all 100 elements.
        const totalSetAttrCalls = elements.reduce((sum, el) => sum + el.setAttributeCalls.length, 0);
        expect(totalSetAttrCalls).toBe(0);
    });

    it('never sets dataset.claudeRef on any element', () => {
        const elements: FakeElement[] = Array.from({ length: 20 }, () =>
            new FakeElement('a', { textContent: 'go' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        findInjected({ query: 'go', limit: 20 });

        expect(elements.every(el => el.dataset.claudeRef === undefined)).toBe(true);
    });

    it('zero matches: still no setAttribute calls', () => {
        const elements: FakeElement[] = Array.from({ length: 10 }, () =>
            new FakeElement('div', { textContent: 'unrelated content' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'nomatch', limit: 20 });
        expect(result.matches).toHaveLength(0);

        const totalSetAttrCalls = elements.reduce((sum, el) => sum + el.setAttributeCalls.length, 0);
        expect(totalSetAttrCalls).toBe(0);
    });

    it('selectors for elements with id use #id format (not data-claude-ref)', () => {
        const el = new FakeElement('button', {
            attrs:       { id: 'submit-btn' },
            textContent: 'submit form',
        });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        const result = findInjected({ query: 'submit', limit: 20 });

        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]?.selector).toBe('#submit-btn');
        // No data-claude-ref stamping.
        expect(el.setAttributeCalls.length).toBe(0);
    });

    it('selectors for elements without id use nth-child path (not data-claude-ref)', () => {
        // Use a non-id element that requires nth-child resolution.
        const el = new FakeElement('button', { textContent: 'submit form' });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        const result = findInjected({ query: 'submit', limit: 20 });

        expect(result.matches).toHaveLength(1);
        // The selector must be a structural path, not a data-claude-ref selector.
        const sel = result.matches[0]?.selector ?? '';
        expect(sel.includes('data-claude-ref')).toBe(false);
        // el is the first (and only) child of body → nth-child(1)
        expect(sel).toBe('body > button:nth-child(1)');
        // No mutation.
        expect(el.setAttributeCalls.length).toBe(0);
    });

    it('selectors contain no data-claude-ref for any match', () => {
        const elements: FakeElement[] = Array.from({ length: 5 }, (_, i) =>
            new FakeElement('a', {
                attrs:       { id: `link-${i.toString()}` },
                textContent: 'click here',
            })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'click here', limit: 5 });

        expect(result.matches).toHaveLength(5);
        for(const match of result.matches) {
            expect(match.selector.includes('data-claude-ref')).toBe(false);
            // All have ids, so they use #id format.
            expect(match.selector.startsWith('#')).toBe(true);
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Ref resolution round-trip
// ─────────────────────────────────────────────────────────────────────────────

describe('findInjected — selector correctness', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });
    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('id-bearing elements produce a querySelector-resolvable #id selector', () => {
        const el = new FakeElement('div', {
            attrs:       { id: 'main-content' },
            textContent: 'hello world',
        });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        const result = findInjected({ query: 'hello', limit: 1 });
        expect(result.matches).toHaveLength(1);
        const sel = result.matches[0]?.selector;
        expect(sel).toBe('#main-content');
    });

    it('escapes special characters in ids with CSS.escape', () => {
        const el = new FakeElement('div', {
            attrs:       { id: 'foo:bar' },
            textContent: 'special id element',
        });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        const result = findInjected({ query: 'special', limit: 1 });
        expect(result.matches).toHaveLength(1);
        // Our fake CSS.escape replaces `:` with `\:`.
        expect(result.matches[0]?.selector).toBe(String.raw`#foo\:bar`);
    });

    it('each match selector is unique even for same-tag siblings with ids', () => {
        const elements: FakeElement[] = Array.from({ length: 5 }, (_, i) =>
            new FakeElement('button', {
                attrs:       { id: `btn-${i.toString()}` },
                textContent: 'click',
            })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'click', limit: 5 });
        expect(result.matches).toHaveLength(5);

        const selectors = new Set(result.matches.map(m => m.selector));
        expect(selectors.size).toBe(5);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Defense-in-depth query length cap (review pass #14 fix #3)
// ─────────────────────────────────────────────────────────────────────────────

describe('findInjected — query cap', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });
    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('rejects a query longer than 1024 chars without walking the DOM', () => {
        const elements: FakeElement[] = Array.from({ length: 100 }, (_, i) =>
            new FakeElement('button', {
                attrs:       { id: `btn-${i.toString()}` },
                textContent: 'click me',
            })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const huge = 'a'.repeat(1025);
        const result = findInjected({ query: huge, limit: 20 });

        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
        // DOM was never touched.
        const totalSetAttrCalls = elements.reduce((sum, el) => sum + el.setAttributeCalls.length, 0);
        expect(totalSetAttrCalls).toBe(0);
    });

    it('accepts a query exactly at the 1024 char cap', () => {
        const elements: FakeElement[] = [
            new FakeElement('button', { textContent: 'short' }),
        ];
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const exact = 'z'.repeat(1024);
        const result = findInjected({ query: exact, limit: 20 });

        // The query doesn't match 'short', so empty — but no throw.
        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Text-length cap and script/style skip regression tests
// ─────────────────────────────────────────────────────────────────────────────

describe('findInjected — text cap and tag filtering', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });
    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('caps match text to ≤102 code points even with emoji near the 100-code-point boundary and produces no lone surrogates', () => {
        const emoji = '😀';
        const base = 'a'.repeat(98);
        const textWith100CodePoints = `${base}${emoji}${emoji}`;
        const longText = `${textWith100CodePoints}${'b'.repeat(10)}`;

        const needle = 'aaa';
        const el = new FakeElement('div', { textContent: longText });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20 });

        expect(result.matches.length).toBeGreaterThan(0);
        for(const m of result.matches) {
            expect([...m.text].length).toBeLessThanOrEqual(101);
            expect(m.text.endsWith('…')).toBe(true);
            expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(m.text)).toBe(false);
            expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(m.text)).toBe(false);
        }
    });

    it('caps match text to ≤102 chars even when the container textContent is ≥1000 chars', () => {
        const needle = 'searchbox';
        const padding = 'x'.repeat(1000);
        const longText = `${needle} ${padding}`;
        const form = new FakeElement('form', { textContent: longText });
        const doc = makeDoc([form]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20 });

        expect(result.matches.length).toBeGreaterThan(0);
        for(const m of result.matches) {
            expect([...m.text].length).toBeLessThanOrEqual(102);
        }
    });

    it('does not return matches from <script> elements', () => {
        const needle = 'searchbox';
        const script = new FakeElement('script', { textContent: 'var searchbox = true;' });
        const button = new FakeElement('button', { textContent: needle });
        const doc = makeDoc([script, button]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20 });

        expect(result.matches.some(m => m.tagName === 'button')).toBe(true);
        expect(result.matches.some(m => m.tagName === 'script')).toBe(false);
    });

    it('does not return matches from <style> elements', () => {
        const needle = 'searchbox';
        const style = new FakeElement('style', { textContent: '.searchbox { color: red; }' });
        const input = new FakeElement('input', { attrs: { placeholder: needle }, textContent: '' });
        const doc = makeDoc([style, input]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20 });

        expect(result.matches.some(m => m.tagName === 'input')).toBe(true);
        expect(result.matches.some(m => m.tagName === 'style')).toBe(false);
    });

    it('does not return matches from <noscript> or <template> elements', () => {
        const needle = 'searchbox';
        const noscript = new FakeElement('noscript', { textContent: 'searchbox fallback' });
        const template = new FakeElement('template', { textContent: 'searchbox template' });
        const doc = makeDoc([noscript, template]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20 });

        expect(result.matches).toHaveLength(0);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Page-world self-containment regression tests
// ─────────────────────────────────────────────────────────────────────────────

describe('findInjected page-world self-containment', () => {
    it('returns cap-rejection (not ReferenceError) for a >1024-char query in isolated scope', () => {
        const src = findInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation
        const detached = new Function(`return (${src})`)() as typeof findInjected;

        const huge = 'a'.repeat(1025);
        const result = detached({ query: huge, limit: 20 });

        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
    });

    it('runs a happy-path query without ReferenceError in isolated scope', () => {
        const src = findInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation
        const detached = new Function(`return (${src})`)() as typeof findInjected;

        const setAttrCalls: [string, string][] = [];
        const fakeEl = {
            tagName:     'BUTTON',
            dataset:     {} as Record<string, string>,
            textContent: 'submit form',
            getAttribute(name: string): string | null {
                if(name === 'id') {
                    return 'my-button';
                }
                return null;
            },
            setAttribute(name: string, value: string): void {
                setAttrCalls.push([name, value]);
            },
        };

        const root = globalThis as Record<string, unknown>;
        const hadDoc = Object.hasOwn(root, 'document');
        const prevDoc = root.document;
        const hadCss = Object.hasOwn(root, 'CSS');
        const prevCss = root.CSS;
        const hadHtmlEl = Object.hasOwn(root, 'HTMLElement');
        const prevHtmlEl = root.HTMLElement;
        class NeverMatch {}
        root.HTMLElement = NeverMatch;
        root.CSS = {
            escape(value: string): string {
                return value.replaceAll(/[^\w-]/g, (c: string) => `\\${c}`);
            },
        };
        root.document = {
            body: {
                querySelectorAll(_selector: string): unknown[] {
                    return [fakeEl];
                },
            },
        };
        try {
            const result = detached({ query: 'submit', limit: 20 });
            expect(result.matches.length).toBeGreaterThan(0);
            expect(result.matches[0]?.tagName).toBe('button');
            // Selector uses #id, no setAttribute calls.
            expect(result.matches[0]?.selector).toBe('#my-button');
            expect(setAttrCalls.length).toBe(0);
        } finally {
            if(hadDoc) {
                root.document = prevDoc;
            } else {
                delete root.document;
            }
            if(hadCss) {
                root.CSS = prevCss;
            } else {
                delete root.CSS;
            }
            if(hadHtmlEl) {
                root.HTMLElement = prevHtmlEl;
            } else {
                delete root.HTMLElement;
            }
        }
    });
});
