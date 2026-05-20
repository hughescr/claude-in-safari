/**
 * Direct unit tests for `findInjected`. The handler-level tests in
 * `tests/unit/handlers/find.test.ts` stub `executeScript` and never run the
 * injected function body itself. These tests run it directly against a
 * minimal fake DOM so the WeakMap-registry discipline is observable.
 *
 * Pin points:
 *   1. No DOM mutation — no `setAttribute`, no `dataset` writes.
 *      The WeakMap registry stores element identity without touching the DOM.
 *   2. Element identity preserved — re-registering the same Element returns
 *      the same `inj_<N>` key (idempotent).
 *   3. Registry key format is `inj_<N>` (not a CSS selector).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { findInjected } from '@/extension/dom/injected-find';

class FakeElement {
    public readonly tagName: string;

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
    for(const el of elements) {
        el.parentElement = body as unknown as FakeElement;
    }
    return { body };
}

/**
 * Registry key used by the page-world WeakMap registry.
 * Must match the `REGISTRY_KEY` constant inside `findInjected` / `readPageInjected`.
 */
const REGISTRY_KEY = '__csc_ref_registry__v1';

function installDocument(doc: FakeDocument): () => void {
    const root = globalThis as Record<string, unknown>;
    const had = Object.hasOwn(root, 'document');
    const prev = root.document;
    const hadHtmlEl = Object.hasOwn(root, 'HTMLElement');
    const prevHtmlEl = root.HTMLElement;
    const hadCss = Object.hasOwn(root, 'CSS');
    const prevCss = root.CSS;
    const hadRegistry = Object.hasOwn(root, REGISTRY_KEY);
    const prevRegistry = root[REGISTRY_KEY];
    root.document = doc;
    // HTMLElement is NOT set to FakeElement here — the new implementation
    // does not use `el instanceof HTMLElement` at all. We keep a no-op
    // placeholder so any instanceof check resolves to false cleanly.
    class NeverMatch {}
    root.HTMLElement = NeverMatch;
    root.CSS = {
        escape(value: string): string {
            return value.replaceAll(/[^\w-]/g, (c: string) => `\\${c}`);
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
        if(hadRegistry) {
            root[REGISTRY_KEY] = prevRegistry;
        } else {
            delete root[REGISTRY_KEY];
        }
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// WeakMap registry discipline
// ─────────────────────────────────────────────────────────────────────────────

describe('findInjected — WeakMap registry discipline', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('does NOT stamp any attribute on matched elements (no DOM mutation)', () => {
        // Build 100 elements that all match the query. With limit=20, only
        // 20 survive — none of them must have any attribute set on them.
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
        // Critical: no element must have had setAttribute called on it.
        for(const el of elements) {
            expect(el.setAttributeCalls).toHaveLength(0);
        }
    });

    it('does NOT set data-claude-ref on any element', () => {
        const elements: FakeElement[] = Array.from({ length: 5 }, () =>
            new FakeElement('a', { textContent: 'go' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        findInjected({ query: 'go', limit: 5 });

        for(const el of elements) {
            // eslint-disable-next-line unicorn/prefer-dom-node-dataset -- FakeElement has no .dataset; testing that no attribute was stamped
            expect(el.getAttribute('data-claude-ref')).toBeNull();
            expect(el.setAttributeCalls.some(([name]) => name === 'data-claude-ref')).toBe(false);
        }
    });

    it('returns registry keys shaped `inj_<N>` (not CSS attribute selectors)', () => {
        const elements: FakeElement[] = Array.from({ length: 3 }, () =>
            new FakeElement('button', { textContent: 'go' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'go', limit: 5 });
        expect(result.matches).toHaveLength(3);
        for(const m of result.matches) {
            expect(m.refId).toMatch(/^inj_\d+$/);
            expect(m.selector).toMatch(/^inj_\d+$/);
            // Must NOT look like a CSS selector.
            expect(m.refId.startsWith('[data-claude-ref=')).toBe(false);
            expect(m.refId.startsWith('#')).toBe(false);
        }
    });

    it('zero matches: registers nothing', () => {
        const elements: FakeElement[] = Array.from({ length: 10 }, () =>
            new FakeElement('div', { textContent: 'unrelated content' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'nomatch', limit: 20 });
        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
        // Registry must be empty (or not created at all).
        const registry = (globalThis as Record<string, unknown>)[REGISTRY_KEY] as
            { idToRef?: Map<string, unknown> } | undefined;
        expect(registry?.idToRef?.size ?? 0).toBe(0);
    });

    it('registers only survivors, not pre-slice candidates', () => {
        // With limit=3 and 10 matching elements, only 3 should be in the registry.
        const elements: FakeElement[] = Array.from({ length: 10 }, () =>
            new FakeElement('button', { textContent: 'click me' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'click me', limit: 3 });
        expect(result.matches).toHaveLength(3);

        const registry = (globalThis as Record<string, unknown>)[REGISTRY_KEY] as
            { idToRef?: Map<string, unknown> } | undefined;
        // Exactly 3 entries in the registry (only survivors were registered).
        expect(registry?.idToRef?.size ?? 0).toBe(3);
    });

    it('re-registering the same element returns the same refId (idempotent)', () => {
        const el = new FakeElement('button', { textContent: 'hello' });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        // Two separate find calls on the same page with the same element.
        const result1 = findInjected({ query: 'hello', limit: 20 });
        const result2 = findInjected({ query: 'hello', limit: 20 });

        expect(result1.matches).toHaveLength(1);
        expect(result2.matches).toHaveLength(1);
        // Same element must get the same refId both times.
        expect(result1.matches[0]?.refId).toBe(result2.matches[0]?.refId);
    });

    it('different elements get different refIds', () => {
        const elements: FakeElement[] = [
            new FakeElement('button', { textContent: 'click' }),
            new FakeElement('a', { textContent: 'click' }),
        ];
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'click', limit: 20 });
        expect(result.matches).toHaveLength(2);
        const ids = result.matches.map(m => m.refId);
        expect(new Set(ids).size).toBe(2);
    });

    // ─── defense-in-depth query length cap (review pass #14 fix #3) ──────
    //
    // The wire-boundary handler (`parseFindParams` in
    // `src/extension/dom/handlers.ts`) already rejects queries > 1024 chars
    // with `InvalidParamsError`. The page-world helper has its own cap as
    // a safety net for callers that bypass the handler.

    it('rejects a query longer than 1024 chars without walking the DOM (fix-up #14 fix #3)', () => {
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
        // Registry must be untouched — the cap bails before the DOM walk.
        const registry = (globalThis as Record<string, unknown>)[REGISTRY_KEY] as
            { idToRef?: Map<string, unknown> } | undefined;
        expect(registry?.idToRef?.size ?? 0).toBe(0);
        // Also: no setAttribute called on any element.
        for(const el of elements) {
            expect(el.setAttributeCalls).toHaveLength(0);
        }
    });

    it('accepts a query exactly at the 1024 char cap (boundary, fix-up #14 fix #3)', () => {
        const elements: FakeElement[] = [
            new FakeElement('button', { textContent: 'short' }),
        ];
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const exact = 'z'.repeat(1024);
        const result = findInjected({ query: exact, limit: 20 });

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
        // Build a string of exactly 98 ASCII chars + 2 emoji (each emoji is a
        // surrogate pair: 2 UTF-16 code units but 1 code point). The total is
        // 100 code points but 102 UTF-16 code units — a naive `.slice(0, 100)`
        // on the UTF-16 representation would split the second emoji's pair.
        const emoji = '😀'; // U+1F600 — requires a surrogate pair in UTF-16
        const base = 'a'.repeat(98);
        const textWith100CodePoints = `${base}${emoji}${emoji}`; // 98 + 1 + 1 = 100 code points
        // Add more text beyond the 100-code-point boundary (padding forces truncation).
        const longText = `${textWith100CodePoints}${'b'.repeat(10)}`;

        // The element must match the query so it lands in the results.
        const needle = 'aaa'; // the base starts with 'a's
        const el = new FakeElement('div', { textContent: longText });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20 });

        expect(result.matches.length).toBeGreaterThan(0);
        for(const m of result.matches) {
            // Must be at most 101 code points (100 content + 1 ellipsis).
            expect([...m.text].length).toBeLessThanOrEqual(101);
            // Must end with ellipsis because truncation occurred.
            expect(m.text.endsWith('…')).toBe(true);
            // Verify no lone surrogates: encoding to UTF-8 via TextEncoder
            // would throw/replace lone surrogates; instead check via regex.
            // A lone high surrogate is \uD800–\uDBFF not followed by \uDC00–\uDFFF.
            // A lone low surrogate is \uDC00–\uDFFF not preceded by \uD800–\uDBFF.
            expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(m.text)).toBe(false);
            expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(m.text)).toBe(false);
        }
    });

    it('caps match text to ≤102 chars even when the container textContent is ≥1000 chars', () => {
        // Build a <form> whose textContent is well over 1000 chars with the
        // needle near the start, so it scores and lands in the result.
        const needle = 'searchbox';
        const padding = 'x'.repeat(1000);
        const longText = `${needle} ${padding}`;
        const form = new FakeElement('form', { textContent: longText });
        const doc = makeDoc([form]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20 });

        expect(result.matches.length).toBeGreaterThan(0);
        for(const m of result.matches) {
            // 100 content chars + the single '…' character = 101; allow 102 for safety.
            expect([...m.text].length).toBeLessThanOrEqual(102);
        }
    });

    it('does not return matches from <script> elements', () => {
        const needle = 'searchbox';
        // A <script> tag whose textContent contains the needle — must be skipped.
        const script = new FakeElement('script', { textContent: 'var searchbox = true;' });
        // A regular element that also contains the needle — must still match.
        const button = new FakeElement('button', { textContent: needle });
        const doc = makeDoc([script, button]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20 });

        // The button must appear; the script must not.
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
//
// `executeScript({ world: 'MAIN' })` serializes the function via `.toString()`
// and evaluates the source text in the page's main world, which has NO access
// to the extension's module scope. Any identifier that lives outside the
// function body — such as a module-scope `const PAGE_WORLD_QUERY_CAP` — becomes
// a `ReferenceError` at runtime in the page world.
//
// These tests faithfully reproduce that isolation via `new Function(src)()`:
// the function is evaluated in a fresh top-level scope where module-private
// identifiers are genuinely unreachable — exactly as Safari's page-world
// sandbox behaves.
// ─────────────────────────────────────────────────────────────────────────────

describe('findInjected page-world self-containment', () => {
    it('returns cap-rejection (not ReferenceError) for a >1024-char query in isolated scope', () => {
        // Reproduce executeScript({ world: 'MAIN' }) semantics: serialize to
        // string, evaluate in a context that has no access to the module's
        // private identifiers.
        const src = findInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = new Function(`return (${src})`)() as typeof findInjected;

        const huge = 'a'.repeat(1025);
        const result = detached({ query: huge, limit: 20 });

        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
    });

    it('runs a happy-path query without ReferenceError in isolated scope', () => {
        // Stand up a minimal fake document with one matching element so the
        // full function body executes (DOM walk, scoring, registry write).
        const src = findInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof findInjected;

        // Minimal fake document: a single <button> whose textContent matches.
        const fakeEl = {
            tagName:     'BUTTON',
            children:    [],
            textContent: 'submit form',
            getAttribute(_name: string): string | null {
                return null;
            },
        };

        const root = globalThis as Record<string, unknown>;
        const hadDoc = Object.hasOwn(root, 'document');
        const prevDoc = root.document;
        const hadHtmlEl = Object.hasOwn(root, 'HTMLElement');
        const prevHtmlEl = root.HTMLElement;
        const hadRegistry = Object.hasOwn(root, REGISTRY_KEY);
        const prevRegistry = root[REGISTRY_KEY];
        class BaseEl {}
        root.HTMLElement = BaseEl;
        root.document = {
            body: {
                querySelectorAll(_selector: string): unknown[] {
                    return [fakeEl];
                },
            },
        };
        delete root[REGISTRY_KEY];
        try {
            const result = detached({ query: 'submit', limit: 20 });
            expect(result.matches.length).toBeGreaterThan(0);
            expect(result.matches[0]?.tagName).toBe('button');
            // Registry key should be `inj_<N>` format.
            expect(result.matches[0]?.refId).toMatch(/^inj_\d+$/);
        } finally {
            if(hadDoc) {
                root.document = prevDoc;
            } else {
                delete root.document;
            }
            if(hadHtmlEl) {
                root.HTMLElement = prevHtmlEl;
            } else {
                delete root.HTMLElement;
            }
            if(hadRegistry) {
                root[REGISTRY_KEY] = prevRegistry;
            } else {
                delete root[REGISTRY_KEY];
            }
        }
    });
});
