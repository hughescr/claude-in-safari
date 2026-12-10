/**
 * Direct unit tests for `findInjected`. The handler-level tests in
 * `tests/unit/handlers/find.test.ts` stub `executeScript` and never run the
 * injected function body itself. These tests run it directly against a
 * minimal fake DOM so the WeakMap-registry discipline is observable.
 *
 * Pin points:
 *   1. No DOM mutation — no `setAttribute`, no `dataset` writes.
 *      The WeakMap registry stores element identity without touching the DOM.
 *   2. Permanent refs — an element keeps its `ref_<N>` across repeated calls,
 *      and a second find never resets the numbering.
 *   3. Numbering — starts at 1 on a fresh registry with hwm 0, continues
 *      above the tab's `hwm`, and the result reports the registry `counter`.
 *
 * `findInjected` is called the way its handler calls it
 * (`installingRegistry`): a page without a registry gets one installed and
 * the call is repeated. The bare sentinel path is covered in
 * `tests/unit/dom/injected-ref-registry.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { installedRefRegistry, installingRegistry, isolateRefState, numberElement, refRegistry } from '../../helpers/ref-hwm';
import { findInjected as rawFindInjected } from '@/extension/dom/injected-find';

isolateRefState();

const findInjected = installingRegistry(rawFindInjected);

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

    /**
     * Mirror of `Node.childNodes`: when this element has `inheritedTextContent`
     * set we expose it as a leading text-node child (nodeType 3), followed by
     * the element children (nodeType 1). This matches real DOM behaviour and
     * lets `textContentSkippingScripts` walk descendants by node type.
     */
    public get childNodes(): (FakeElement | FakeTextNode)[] {
        const out: (FakeElement | FakeTextNode)[] = [];
        if(this.inheritedTextContent !== '') {
            out.push(new FakeTextNode(this.inheritedTextContent));
        }
        for(const c of this.children) {
            out.push(c);
        }
        return out;
    }

    public get textContent(): string {
        // Mirror the DOM: textContent concatenates *all* descendant text, even
        // the source of `<script>` / `<style>` children. The fix under test
        // is that the walker no longer calls this getter directly; it uses
        // `textContentSkippingScripts`, which skips `isNonContentTag` tags. We keep this
        // getter polluting to make the regression observable.
        const childText = this.children.map(c => c.textContent).join('');
        return this.inheritedTextContent + childText;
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

/** The page-world registry (`globalThis.__csc_ref_registry__v3`), keyed by fake elements. */
interface TestRegistry {
    elToId:  WeakMap<object, number>
    idToRef: Map<number, WeakRef<object>>
    counter: number
}

function readRegistry(): TestRegistry | undefined {
    return refRegistry();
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

        const result = findInjected({ query: 'click me', limit: 20, hwm: 0 });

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

        findInjected({ query: 'go', limit: 5, hwm: 0 });

        for(const el of elements) {
            // eslint-disable-next-line unicorn/prefer-dom-node-dataset -- FakeElement has no .dataset; testing that no attribute was stamped
            expect(el.getAttribute('data-claude-ref')).toBeNull();
            expect(el.setAttributeCalls.some(([name]) => name === 'data-claude-ref')).toBe(false);
        }
    });

    it('returns refs shaped `ref_<N>`, numbered from 1 on a fresh registry with hwm 0, with no selector field', () => {
        const elements: FakeElement[] = Array.from({ length: 3 }, () =>
            new FakeElement('button', { textContent: 'go' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'go', limit: 5, hwm: 0 });
        expect(result.matches).toHaveLength(3);
        expect(result.matches.map(m => m.refId).toSorted((a, b) => a.localeCompare(b))).toEqual(['ref_1', 'ref_2', 'ref_3']);
        expect(result.counter).toBe(3);
        for(const m of result.matches) {
            expect(m.refId).toMatch(/^ref_\d+$/);
            expect(Object.hasOwn(m, 'selector')).toBe(false);
        }
    });

    it('creates the registry with the numeric elToId / idToRef shape under `__csc_ref_registry__v3`', () => {
        const el = new FakeElement('button', { textContent: 'hello' });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        findInjected({ query: 'hello', limit: 20, hwm: 0 });

        const registry = readRegistry();
        expect(registry).toBeDefined();
        expect(registry?.elToId).toBeInstanceOf(WeakMap);
        expect(registry?.idToRef).toBeInstanceOf(Map);
        expect(registry?.elToId.get(el)).toBe(1);
        expect(registry?.idToRef.get(1)?.deref()).toBe(el);
        expect(registry?.counter).toBe(1);
    });

    it('zero matches: registers nothing and reports counter 0', () => {
        const elements: FakeElement[] = Array.from({ length: 10 }, () =>
            new FakeElement('div', { textContent: 'unrelated content' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'nomatch', limit: 20, hwm: 0 });
        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
        expect(result.counter).toBe(0);
        // Registry must be empty (or not created at all).
        expect(readRegistry()?.idToRef.size ?? 0).toBe(0);
    });

    it('registers only survivors, not pre-slice candidates', () => {
        // With limit=3 and 10 matching elements, only 3 should be in the registry.
        const elements: FakeElement[] = Array.from({ length: 10 }, () =>
            new FakeElement('button', { textContent: 'click me' })
        );
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'click me', limit: 3, hwm: 0 });
        expect(result.matches).toHaveLength(3);
        expect(result.total).toBe(10);

        // Exactly 3 entries in the registry (only survivors were registered).
        expect(readRegistry()?.idToRef.size ?? 0).toBe(3);
        expect(result.counter).toBe(3);
    });

    it('an element keeps its ref across repeated finds (idempotent)', () => {
        const el = new FakeElement('button', { textContent: 'hello' });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        // Two separate find calls on the same page with the same element.
        const result1 = findInjected({ query: 'hello', limit: 20, hwm: 0 });
        const result2 = findInjected({ query: 'hello', limit: 20, hwm: 0 });

        expect(result1.matches).toHaveLength(1);
        expect(result2.matches).toHaveLength(1);
        // Same element must get the same refId both times.
        expect(result1.matches[0]?.refId).toBe('ref_1');
        expect(result2.matches[0]?.refId).toBe('ref_1');
        expect(result2.counter).toBe(1);
    });

    it('keeps the ref when the element moves in document order between finds', () => {
        const el = new FakeElement('button', { textContent: 'hello world' });
        const other = new FakeElement('a', { textContent: 'hello there' });
        const doc = makeDoc([el, other]);
        restore = installDocument(doc);

        const first = findInjected({ query: 'hello world', limit: 20, hwm: 0 });
        const firstRef = first.matches[0]?.refId;
        expect(firstRef).toBe('ref_1');

        // Move the element to the end of the document order.
        doc.body.querySelectorAll = (): Iterable<FakeElement> => [other, el];
        const second = findInjected({ query: 'hello world', limit: 20, hwm: 0 });
        expect(second.matches.find(m => m.tagName === 'BUTTON')?.refId).toBe(firstRef);
        // The other element is numbered after, never renumbering `el`.
        const third = findInjected({ query: 'hello there', limit: 20, hwm: 0 });
        expect(third.matches.find(m => m.tagName === 'A')?.refId).toBe('ref_2');
    });

    it('different elements get different refs', () => {
        const elements: FakeElement[] = [
            new FakeElement('button', { textContent: 'click' }),
            new FakeElement('a', { textContent: 'click' }),
        ];
        const doc = makeDoc(elements);
        restore = installDocument(doc);

        const result = findInjected({ query: 'click', limit: 20, hwm: 0 });
        expect(result.matches).toHaveLength(2);
        const ids = result.matches.map(m => m.refId);
        expect(new Set(ids).size).toBe(2);
    });

    it('a second find does NOT reset the numbering: new elements continue after the earlier ones', () => {
        const first = new FakeElement('button', { textContent: 'alpha' });
        const second = new FakeElement('button', { textContent: 'beta' });
        const doc = makeDoc([first, second]);
        restore = installDocument(doc);

        const r1 = findInjected({ query: 'alpha', limit: 20, hwm: 0 });
        const r2 = findInjected({ query: 'beta', limit: 20, hwm: 0 });
        const r3 = findInjected({ query: 'alpha', limit: 20, hwm: 0 });

        expect(r1.matches[0]?.refId).toBe('ref_1');
        expect(r2.matches[0]?.refId).toBe('ref_2');
        expect(r3.matches[0]?.refId).toBe('ref_1');
        expect(r3.counter).toBe(2);
    });

    it('a fresh registry with hwm 40 issues 41 next, and reports counter 41', () => {
        const el = new FakeElement('button', { textContent: 'go' });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        const result = findInjected({ query: 'go', limit: 20, hwm: 40 });

        expect(result.matches[0]?.refId).toBe('ref_41');
        expect(result.counter).toBe(41);
        expect(readRegistry()?.idToRef.has(41)).toBe(true);
    });

    it('ignores an hwm lower than the registry counter (max wins)', () => {
        const a = new FakeElement('button', { textContent: 'alpha' });
        const b = new FakeElement('button', { textContent: 'beta' });
        const c = new FakeElement('button', { textContent: 'gamma' });
        const doc = makeDoc([a, b, c]);
        restore = installDocument(doc);

        findInjected({ query: 'alpha', limit: 20, hwm: 0 });
        findInjected({ query: 'beta', limit: 20, hwm: 0 });
        // Counter is 2; a stale hwm of 1 must not pull the next number back.
        const result = findInjected({ query: 'gamma', limit: 20, hwm: 1 });

        expect(result.matches[0]?.refId).toBe('ref_3');
        expect(result.counter).toBe(3);
    });

    it('an hwm above the counter wins for new elements but does not renumber known ones', () => {
        const a = new FakeElement('button', { textContent: 'alpha' });
        const b = new FakeElement('button', { textContent: 'beta' });
        const doc = makeDoc([a, b]);
        restore = installDocument(doc);

        findInjected({ query: 'alpha', limit: 20, hwm: 0 });
        const known = findInjected({ query: 'alpha', limit: 20, hwm: 100 });
        expect(known.matches[0]?.refId).toBe('ref_1');
        // A known element does not allocate, so the counter is unchanged.
        expect(known.counter).toBe(1);
        const fresh = findInjected({ query: 'beta', limit: 20, hwm: 100 });
        expect(fresh.matches[0]?.refId).toBe('ref_101');
    });

    it('shares numbers with read_page: an element numbered there keeps that number in find', () => {
        const el = new FakeElement('button', { textContent: 'shared' });
        const doc = makeDoc([el]);
        restore = installDocument(doc);

        // Pre-number the element exactly as readPageInjected would have.
        expect(numberElement(el, 6)).toBe(7);

        const result = findInjected({ query: 'shared', limit: 20, hwm: 0 });

        expect(result.matches[0]?.refId).toBe('ref_7');
        expect(result.counter).toBe(7);
    });

    describe('the reserve is absolute (hwm + limit) when the page\'s counter is already above hwm', () => {
        function fiveMatches(): FakeElement[] {
            const els = Array.from({ length: 5 }, (_, i) => new FakeElement('button', { textContent: `pick ${i.toString()}` }));
            restore = installDocument(makeDoc(els));
            return els;
        }

        it('numbers new matches only up to hwm + limit and leaves the rest out, counted in unnumbered', () => {
            fiveMatches();
            // Newer turns numbered this tab up to 12; a late call given hwm 10
            // with limit 5 may still number 13..15.
            installedRefRegistry().counter = 12;
            const result = findInjected({ query: 'pick', limit: 5, hwm: 10 });

            expect(result.matches.map(m => m.refId)).toEqual(['ref_13', 'ref_14', 'ref_15']);
            expect(result.unnumbered).toBe(2);
            expect(result.total).toBe(5);
            expect(result.counter).toBe(15);
        });

        it('numbers nothing new once the counter is at or above hwm + limit, but still returns matches that have a number', () => {
            const els = fiveMatches();
            const known = numberElement(els[1] ?? {}, 0);
            installedRefRegistry().counter = 30;
            const result = findInjected({ query: 'pick', limit: 5, hwm: 10 });

            expect(result.matches.map(m => m.refId)).toEqual([`ref_${known.toString()}`]);
            expect(result.matches[0]?.text).toBe('pick 1');
            expect(result.unnumbered).toBe(4);
            expect(result.counter).toBe(30);
            expect(refRegistry()?.idToRef.size).toBe(1);
        });

        it('with room below the ceiling every survivor is numbered and unnumbered is 0', () => {
            fiveMatches();
            installedRefRegistry().counter = 3;
            const result = findInjected({ query: 'pick', limit: 10, hwm: 0 });

            expect(result.matches.map(m => m.refId)).toEqual(['ref_4', 'ref_5', 'ref_6', 'ref_7', 'ref_8']);
            expect(result.unnumbered).toBe(0);
        });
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
        const result = findInjected({ query: huge, limit: 20, hwm: 0 });

        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
        expect(result.counter).toBe(0);
        // Registry must be untouched — the cap bails before the DOM walk.
        expect(readRegistry()?.idToRef.size ?? 0).toBe(0);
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
        const result = findInjected({ query: exact, limit: 20, hwm: 0 });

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

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });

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

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });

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

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });

        // The button must appear; the script must not.
        expect(result.matches.some(m => m.tagName === 'BUTTON')).toBe(true);
        expect(result.matches.some(m => m.tagName === 'SCRIPT')).toBe(false);
    });

    it('does not return matches from <style> elements', () => {
        const needle = 'searchbox';
        const style = new FakeElement('style', { textContent: '.searchbox { color: red; }' });
        const input = new FakeElement('input', { attrs: { placeholder: needle }, textContent: '' });
        const doc = makeDoc([style, input]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });

        expect(result.matches.some(m => m.tagName === 'INPUT')).toBe(true);
        expect(result.matches.some(m => m.tagName === 'STYLE')).toBe(false);
    });

    it('does not return matches from <noscript> or <template> elements', () => {
        const needle = 'searchbox';
        const noscript = new FakeElement('noscript', { textContent: 'searchbox fallback' });
        const template = new FakeElement('template', { textContent: 'searchbox template' });
        const doc = makeDoc([noscript, template]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });

        expect(result.matches).toHaveLength(0);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Page-world self-containment regression tests
//
// `executeScript({ world: 'MAIN' })` serializes the function via `.toString()`
// and evaluates the source text in the page's main world, which has NO access
// to the extension's module scope. Any identifier that lives outside the
// function body — such as the module-scope `MAX_FIND_QUERY_LENGTH` and
// `isNonContentTag` — would be a `ReferenceError` at runtime in the page
// world; the inline-injected-helpers transform pastes them into the body.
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
        const src = rawFindInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = installingRegistry(new Function(`return (${src})`)() as typeof rawFindInjected);

        const huge = 'a'.repeat(1025);
        const result = detached({ query: huge, limit: 20, hwm: 0 });

        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
        expect(result.counter).toBe(0);
    });

    it('runs a happy-path query without ReferenceError in isolated scope', () => {
        // Stand up a minimal fake document with one matching element so the
        // full function body executes (DOM walk, scoring, registry write).
        const src = rawFindInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = installingRegistry(new Function(`return (${src})`)() as typeof rawFindInjected);

        // Minimal fake document: a single <button> whose textContent matches.
        // `textContentSkippingScripts` walks `childNodes` rather than reading
        // `.textContent`, so we expose the visible text as a single text-node
        // child (nodeType 3, nodeValue 'submit form'). nodeType 1 marks the
        // button itself.
        const fakeEl = {
            nodeType:    1,
            tagName:     'BUTTON',
            children:    [],
            childNodes:  [{ nodeType: 3, nodeValue: 'submit form' }],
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
        class BaseEl {}
        root.HTMLElement = BaseEl;
        root.document = {
            body: {
                querySelectorAll(_selector: string): unknown[] {
                    return [fakeEl];
                },
            },
        };
        try {
            const result = detached({ query: 'submit', limit: 20, hwm: 0 });
            expect(result.matches.length).toBeGreaterThan(0);
            expect(result.matches[0]?.tagName).toBe('BUTTON');
            // The detached copy numbers from 1 with the installed registry.
            expect(result.matches[0]?.refId).toBe('ref_1');
            expect(result.counter).toBe(1);
            expect(readRegistry()?.elToId.get(fakeEl)).toBe(1);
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

// ─────────────────────────────────────────────────────────────────────────────
// L-FA / M-BB: descendant script/style text must not leak into match.text
//
// The candidate filter at `skipTags.has(el.tagName)` (existing) prevents
// `<script>` / `<style>` from being scored as candidates themselves. The
// remaining leak was `scoreElement` reading `el.textContent`, which
// concatenates ALL descendants — including the source of inline script /
// style children. The fix routes that read through `textContentSkippingScripts`.
// ─────────────────────────────────────────────────────────────────────────────

describe('findInjected — descendant script/style text discipline (L-FA / M-BB)', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    /**
     * Build a flat-querySelectorAll document where the supplied element list
     * is the search universe. The fake walker doesn't recurse on its own;
     * test fixtures must pass every walked descendant in the elements array.
     */
    function makeNestedDoc(elements: FakeElement[]): FakeDocument {
        const body: FakeBody = {
            children: elements,
            querySelectorAll(selector: string): Iterable<FakeElement> {
                if(selector !== '*') {
                    return [];
                }
                return elements;
            },
        };
        return { body };
    }

    it('match.text on a div with an inline <script> child is the visible text only (chatgpt M-BB)', () => {
        // Reproduces the chatgpt.com pattern: a candidate <div> whose
        // visible text is "Drop images to upload" followed by an inline
        // script that includes the needle. Pre-fix match.text was
        // `"Drop images to uploadImageswindow.__oai_logHTML?..."`. Now
        // only the visible text contributes.
        const needle = 'Drop images';
        const script = new FakeElement('script', {
            textContent: 'window.__oai_logHTML?window.__oai_logHTML():window.__oai_SSR_HTML=Date.now();',
        });
        const target = new FakeElement('div', { textContent: 'Drop images to upload' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fixture mutates readonly children for nested tree setup
        (target as any).children = [script];

        // The flat universe: both the script and the target div. (The
        // candidate filter drops the script; the div is the one we score.)
        const doc = makeNestedDoc([target, script]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });
        const match = result.matches.find(m => m.tagName === 'DIV');
        expect(match).toBeDefined();
        expect(match?.text).toBe('Drop images to upload');
        // Negative assertions — pin the leak class.
        expect(match?.text).not.toContain('__oai_logHTML');
        expect(match?.text).not.toContain('window.');
    });

    it('match.text on a div with an inline <style> child is the visible text only', () => {
        const needle = 'masthead';
        const style = new FakeElement('style', {
            textContent: '#masthead-section-label, .masthead-foo { display: none }',
        });
        const target = new FakeElement('div', { textContent: 'masthead is hidden' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fixture mutates readonly children for nested tree setup
        (target as any).children = [style];

        const doc = makeNestedDoc([target, style]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });
        const match = result.matches.find(m => m.tagName === 'DIV');
        expect(match).toBeDefined();
        expect(match?.text).toBe('masthead is hidden');
        expect(match?.text).not.toContain('display:');
        expect(match?.text).not.toContain('section-label');
    });

    it('match.text on a custom element with <style> child is the visible text only (MDN pattern)', () => {
        // `<mdn-button><style>:host{display:contents}</style>Click me</mdn-button>`
        const needle = 'Click me';
        const style = new FakeElement('style', {
            textContent: ':host{display:contents}',
        });
        const target = new FakeElement('mdn-button', { textContent: 'Click me' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fixture mutates readonly children for nested tree setup
        (target as any).children = [style];

        const doc = makeNestedDoc([target, style]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });
        const match = result.matches.find(m => m.tagName === 'MDN-BUTTON');
        expect(match).toBeDefined();
        expect(match?.text).toBe('Click me');
        expect(match?.text).not.toContain(':host');
    });

    it('score is computed against visible text — script needle alone does not score the ancestor', () => {
        // Pre-fix, an ancestor of a <script> whose source contained the
        // needle would score positive via `el.textContent`. Now the score
        // comes from visible-text only.
        const needle = 'secret_token_42';
        const script = new FakeElement('script', {
            textContent: 'const apiKey = "secret_token_42";',
        });
        const target = new FakeElement('div', { textContent: 'unrelated visible text' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fixture mutates readonly children for nested tree setup
        (target as any).children = [script];

        const doc = makeNestedDoc([target, script]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });
        // No match — the needle only appears inside the <script> child.
        expect(result.matches).toHaveLength(0);
        expect(result.total).toBe(0);
    });

    it('preserves visible text from non-script/style descendants (regression guard)', () => {
        // Sanity: nested non-script elements still aggregate normally.
        const needle = 'inner-outer';
        const inner = new FakeElement('span', { textContent: 'inner-' });
        const target = new FakeElement('div', { textContent: '' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fixture mutates readonly children for nested tree setup
        (target as any).children = [inner];
        // Stage descendant text so the aggregated visible text includes both
        // pieces. We push the suffix as a second text node by piggybacking on
        // a second span with inheritedTextContent.
        const outerSuffix = new FakeElement('span', { textContent: 'outer' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test fixture mutates readonly children for nested tree setup
        (target as any).children = [inner, outerSuffix];

        const doc = makeNestedDoc([target, inner, outerSuffix]);
        restore = installDocument(doc);

        const result = findInjected({ query: needle, limit: 20, hwm: 0 });
        const match = result.matches.find(m => m.tagName === 'DIV');
        expect(match).toBeDefined();
        // Visible aggregated text contains both descendant text nodes.
        expect(match?.text).toContain('inner-');
        expect(match?.text).toContain('outer');
    });
});

describe('findInjected — tagName casing contract', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('emits match tagName verbatim (UPPER-case), not lower-cased', () => {
        // Contract: a `find` match carries `tagName` exactly as the DOM reports
        // it — UPPER-case for HTML elements (BUTTON, A) — so a case-sensitive
        // chrome-trained client matches. The walker MUST NOT lower-case it.
        const button = new FakeElement('button', { attrs: { type: 'submit' }, textContent: 'Sign in' });
        const anchor = new FakeElement('a', { attrs: { href: '/sign-in' }, textContent: 'Sign in' });
        const doc = makeDoc([button, anchor]);
        restore = installDocument(doc);

        const result = findInjected({ query: 'Sign in', limit: 20, hwm: 0 });

        expect(result.matches.length).toBeGreaterThan(0);
        // Every emitted tagName is UPPER-case; none are the lower-case spelling.
        for(const m of result.matches) {
            expect(m.tagName).toBe(m.tagName.toUpperCase());
        }
        expect(result.matches.some(m => m.tagName === 'BUTTON')).toBe(true);
        expect(result.matches.some(m => m.tagName === 'button')).toBe(false);
    });

    it('keeps role lower-case even though tagName is UPPER-case', () => {
        // role falls back to the lower-cased tag name when there is no explicit
        // `role` attribute. Only `tagName` was un-lower-cased; role stays
        // lower-case. A <button> → tagName 'BUTTON', role 'button'.
        const button = new FakeElement('button', { textContent: 'Sign in' });
        const doc = makeDoc([button]);
        restore = installDocument(doc);

        const result = findInjected({ query: 'Sign in', limit: 20, hwm: 0 });
        const match = result.matches.find(m => m.tagName === 'BUTTON');
        expect(match).toBeDefined();
        expect(match?.tagName).toBe('BUTTON');
        expect(match?.role).toBe('button');
    });
});
