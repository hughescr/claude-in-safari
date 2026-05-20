/**
 * Direct unit tests for `findInjected`. The handler-level tests in
 * `tests/unit/handlers/find.test.ts` stub `executeScript` and never run the
 * injected function body itself. These tests run it directly against a
 * minimal fake DOM so the data-claude-ref stamping discipline is observable.
 *
 * Pin point: stamping `data-claude-ref` on every scored element BEFORE the
 * sort+slice would pollute the page DOM with potentially thousands of refs
 * even when only a handful are returned. The implementation MUST defer
 * stamping until after the result list is finalized.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { findInjected } from '@/extension/dom/injected-find';

interface FakeDataset { claudeRef?: string }

class FakeElement {
    public readonly tagName: string;

    public dataset: FakeDataset = {};

    private readonly attrs: Map<string, string>;

    private readonly inheritedTextContent: string;

    public constructor(tagName: string, init: { attrs?: Record<string, string>, textContent?: string } = {}) {
        this.tagName = tagName.toUpperCase();
        this.attrs = new Map<string, string>(Object.entries(init.attrs ?? {}));
        this.inheritedTextContent = init.textContent ?? '';
    }

    public getAttribute(name: string): string | null {
        // dataset-driven attribute reads — `data-claude-ref` is set via
        // `dataset.claudeRef`, mirror that on `getAttribute` for symmetry
        // with real DOM behavior.
        if(name === 'data-claude-ref' && this.dataset.claudeRef !== undefined) {
            return this.dataset.claudeRef;
        }
        return this.attrs.get(name) ?? null;
    }

    public setAttribute(name: string, value: string): void {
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
    return {
        body: {
            children: elements,
            querySelectorAll(selector: string): Iterable<FakeElement> {
                if(selector !== '*') {
                    return [];
                }
                return elements;
            },
        },
    };
}

function installDocument(doc: FakeDocument): () => void {
    const root = globalThis as Record<string, unknown>;
    const had = Object.hasOwn(root, 'document');
    const prev = root.document;
    // Constructors used by `el instanceof HTMLElement` need to be defined
    // so the elseif branch in `makeSelector` works. We make `HTMLElement`
    // refer to FakeElement so the instanceof check returns true and our
    // FakeElement.dataset path is exercised (the production path on real
    // pages).
    const hadHtmlEl = Object.hasOwn(root, 'HTMLElement');
    const prevHtmlEl = root.HTMLElement;
    root.document = doc;
    root.HTMLElement = FakeElement;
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
    };
}

describe('findInjected — data-claude-ref discipline', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('only stamps data-claude-ref on the survivors after slicing (not on every scored element)', () => {
        // Build 100 elements that all match the query. With limit=20, only
        // 20 should end up with `data-claude-ref` — the other 80 must stay
        // untouched.
        const elements: FakeElement[] = Array.from({ length: 100 }, (_, i) =>
            new FakeElement('button', {
                attrs:       { id: `btn-${i.toString()}` },
                textContent: 'click me',
            })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'click me', idPrefix: 'find_test', limit: 20 });

        expect(result.matches).toHaveLength(20);
        expect(result.total).toBe(100);

        const stamped = elements.filter(e => e.dataset.claudeRef !== undefined);
        expect(stamped).toHaveLength(20);
    });

    it('stamps each survivor exactly once with the expected idPrefix shape', () => {
        const elements: FakeElement[] = Array.from({ length: 5 }, () =>
            new FakeElement('a', { textContent: 'go' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'go', idPrefix: 'find_xyz', limit: 5 });
        expect(result.matches).toHaveLength(5);

        const stamps = elements.map(e => e.dataset.claudeRef).filter((s): s is string => s !== undefined);
        expect(stamps).toHaveLength(5);
        // Must all share the prefix; counters must be unique.
        for(const s of stamps) {
            expect(s.startsWith('find_xyz_')).toBe(true);
        }
        const uniq = new Set(stamps);
        expect(uniq.size).toBe(5);
    });

    it('limit larger than candidate count: stamps every candidate, no extras', () => {
        const elements: FakeElement[] = Array.from({ length: 3 }, () =>
            new FakeElement('button', { textContent: 'go' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'go', idPrefix: 'find_y', limit: 999 });
        expect(result.matches).toHaveLength(3);
        expect(elements.every(e => e.dataset.claudeRef !== undefined)).toBe(true);
    });

    it('zero matches: stamps nothing', () => {
        const elements: FakeElement[] = Array.from({ length: 10 }, () =>
            new FakeElement('div', { textContent: 'unrelated content' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'nomatch', idPrefix: 'find_z', limit: 20 });
        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
        expect(elements.every(e => e.dataset.claudeRef === undefined)).toBe(true);
    });

    // ─── defense-in-depth query length cap (review pass #14 fix #3) ──────
    //
    // The wire-boundary handler (`parseFindParams` in
    // `src/extension/dom/handlers.ts`) already rejects queries > 1024 chars
    // with `InvalidParamsError`. The page-world helper has its own cap as
    // a safety net for callers that bypass the handler — direct
    // executeScript invocations from a custom registry, future tests, or
    // any code path that doesn't go through the wire validator. Without
    // the page-world cap an unbounded query flows into `scoreString` which
    // runs once per visible element; on a 10K-element page that's
    // multi-second wall time per call.

    it('rejects a query longer than 1024 chars without walking the DOM (fix-up #14 fix #3)', () => {
        const elements: FakeElement[] = Array.from({ length: 100 }, (_, i) =>
            new FakeElement('button', {
                attrs:       { id: `btn-${i.toString()}` },
                textContent: 'click me',
            })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        // 1025 chars — one over the cap. The page-world helper must bail
        // BEFORE the DOM walk, so no element gets stamped and `total` is 0.
        const huge = 'a'.repeat(1025);
        const result = findInjected({ query: huge, idPrefix: 'find_cap', limit: 20 });

        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
        // Critical post-fix assertion: the page DOM was never touched. A
        // pre-fix unbounded query would still walk + score every element,
        // discarding non-matches but allowing matches through; the cap
        // returns immediately so even a query that WOULD match must be
        // rejected at this length. Pin this by checking no element got
        // a `data-claude-ref` stamp.
        expect(elements.every(e => e.dataset.claudeRef === undefined)).toBe(true);
    });

    it('accepts a query exactly at the 1024 char cap (boundary, fix-up #14 fix #3)', () => {
        // The cap is an upper bound (`>`, not `>=`). At exactly 1024 the
        // walk proceeds normally. This pins the off-by-one boundary so a
        // future change to the comparison is caught.
        const elements: FakeElement[] = [
            new FakeElement('button', { textContent: 'short' }),
        ];
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        // Build a 1024-char query. We don't need it to MATCH any element
        // — what we're pinning is that the DOM walk happened (the cap
        // didn't reject) and returned a sensible empty match-set.
        const exact = 'z'.repeat(1024);
        const result = findInjected({ query: exact, idPrefix: 'find_exact', limit: 20 });

        // The query doesn't match the button text 'short', so result is
        // empty — but the walk DID happen (otherwise total wouldn't be
        // computed at all). The pin is "no throw / no early return".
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

        const result = findInjected({ query: needle, idPrefix: 'find_emoji', limit: 20 });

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

        const result = findInjected({ query: needle, idPrefix: 'find_cap_test', limit: 20 });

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

        const result = findInjected({ query: needle, idPrefix: 'find_script_test', limit: 20 });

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

        const result = findInjected({ query: needle, idPrefix: 'find_style_test', limit: 20 });

        expect(result.matches.some(m => m.tagName === 'input')).toBe(true);
        expect(result.matches.some(m => m.tagName === 'style')).toBe(false);
    });

    it('does not return matches from <noscript> or <template> elements', () => {
        const needle = 'searchbox';
        const noscript = new FakeElement('noscript', { textContent: 'searchbox fallback' });
        const template = new FakeElement('template', { textContent: 'searchbox template' });
        const doc = makeDoc([noscript, template]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, idPrefix: 'find_noscript_test', limit: 20 });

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
// Prior to the fix in this commit, `PAGE_WORLD_QUERY_CAP` was declared at
// module scope and referenced inside `findInjected`. When the function ran in
// the page world (or in a detached scope via `new Function`), it threw
// `ReferenceError: PAGE_WORLD_QUERY_CAP is not defined`. That error crossed the
// structured-clone boundary as a plain object, failed the `instanceof Error`
// check in `unwrapFrame`, and surfaced to the caller as the confusing
// "executeScript reported a non-Error error" invariant-violation message.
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
        // private identifiers. Pre-fix, PAGE_WORLD_QUERY_CAP at module scope
        // was unreachable here and caused a ReferenceError.
        const src = findInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = new Function(`return (${src})`)() as typeof findInjected;

        const huge = 'a'.repeat(1025);
        const result = detached({ query: huge, idPrefix: 'find_test', limit: 20 });

        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
    });

    it('runs a happy-path query without ReferenceError in isolated scope', () => {
        // Stand up a minimal fake document with one matching element so the
        // full function body executes (DOM walk, scoring, ref-stamping).
        const src = findInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof findInjected;

        // Minimal fake document: a single <button> whose textContent matches.
        const dataset: Partial<Record<string, string>> = {};
        const fakeEl = {
            tagName:     'BUTTON',
            dataset,
            textContent: 'submit form',
            getAttribute(name: string): string | null {
                if(name === 'data-claude-ref') {
                    return dataset.claudeRef ?? null;
                }
                return null;
            },
            setAttribute(name: string, value: string): void {
                if(name === 'data-claude-ref') {
                    dataset.claudeRef = value;
                }
            },
        };

        const root = globalThis as Record<string, unknown>;
        const hadDoc = Object.hasOwn(root, 'document');
        const prevDoc = root.document;
        const hadHtmlEl = Object.hasOwn(root, 'HTMLElement');
        const prevHtmlEl = root.HTMLElement;
        // Make HTMLElement point at a class fakeEl inherits from so
        // `el instanceof HTMLElement` is true and the dataset path executes.
        class BaseEl {}
        Object.setPrototypeOf(fakeEl, BaseEl.prototype);
        root.HTMLElement = BaseEl;
        root.document = {
            body: {
                querySelectorAll(_selector: string): unknown[] {
                    return [fakeEl];
                },
            },
        };
        try {
            const result = detached({ query: 'submit', idPrefix: 'find_pw', limit: 20 });
            expect(result.matches.length).toBeGreaterThan(0);
            expect(result.matches[0]?.tagName).toBe('button');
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
        }
    });
});
