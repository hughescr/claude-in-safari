/**
 * Direct unit tests for `getPageTextInjected`. The handler-level tests in
 * `tests/unit/handlers/get-page-text.test.ts` stub `executeScript` and never
 * run the injected body — these run the function directly against a small
 * fake document so the byte-level truncation and TreeWalker semantics are
 * observable.
 *
 * Pin point: review pass #12 fix #2. Before the fix the truncation used
 * `.length` (UTF-16 code units), which let pages with mostly emoji or
 * 4-byte CJK content smuggle 2-4× the apparent budget through the cap. The
 * fix uses TextEncoder for byte-level truncation and walks back past UTF-8
 * continuation bytes when the cut lands mid-character.
 *
 * Memory-bound walk: the fix also replaces `doc.body.textContent` (which
 * materialized the entire body string before slicing) with an incremental
 * TreeWalker that bails as soon as the byte cap is reached.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { getPageTextInjected } from '@/extension/dom/injected-get-page-text';

interface FakeTextNode {
    nodeValue: string
}

interface FakeWalker {
    nextNode: () => FakeTextNode | null
}

interface FakeDocument {
    body:             { textContent: string }
    URL:              string
    title:            string
    createTreeWalker: (root: unknown, whatToShow: number) => FakeWalker
}

function makeWalker(textNodes: string[]): FakeWalker {
    let i = 0;
    return {
        nextNode(): FakeTextNode | null {
            if(i >= textNodes.length) {
                return null;
            }
            const value = textNodes[i] ?? '';
            i += 1;
            return { nodeValue: value };
        },
    };
}

function makeDoc(textNodes: string[], url = 'https://example.com/', title = 'Test'): FakeDocument {
    return {
        body: { textContent: textNodes.join('') },
        URL:  url,
        title,
        createTreeWalker(root: unknown, whatToShow: number): FakeWalker {
            // Sanity: production calls SHOW_TEXT (= 4). Fail loudly if the
            // injected function ever passes something else by mistake.
            if(whatToShow !== 4) {
                throw new Error(`unexpected whatToShow: ${whatToShow.toString()}`);
            }
            return makeWalker(textNodes);
        },
    };
}

function installDocument(doc: FakeDocument): () => void {
    const root = globalThis as Record<string, unknown>;
    const had = Object.hasOwn(root, 'document');
    const prev = root.document;
    root.document = doc;
    return () => {
        if(had) {
            root.document = prev;
        } else {
            delete root.document;
        }
    };
}

describe('getPageTextInjected', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('returns the page text concatenated in tree order', () => {
        const doc = makeDoc(['Hello, ', 'world', '!']);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100 });
        expect(result.text).toBe('Hello, world!');
        expect(result.truncated).toBe(false);
        expect(result.url).toBe('https://example.com/');
        expect(result.title).toBe('Test');
    });

    it('reports truncation when byte budget is exhausted (ASCII)', () => {
        const doc = makeDoc(['x'.repeat(100)]);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 50 });
        expect(result.truncated).toBe(true);
        // ASCII: byte length = char length.
        expect(result.text.length).toBe(50);
    });

    it('truncates by BYTES, not UTF-16 code units (rocket emoji = 4 UTF-8 bytes each)', () => {
        // 100 rocket emoji = 400 UTF-8 bytes (and 200 UTF-16 code units).
        // With a budget of 16 bytes we should get exactly 4 rockets.
        const doc = makeDoc(['🚀'.repeat(100)]);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 16 });
        expect(result.truncated).toBe(true);
        const captureBytes = new TextEncoder().encode(result.text).length;
        expect(captureBytes).toBeLessThanOrEqual(16);
        // The boundary should land between rockets — no partial codepoint.
        // Each rocket is 2 UTF-16 code units.
        expect(result.text.length % 2).toBe(0);
        // Round-trip through encode/decode should be lossless (no U+FFFD).
        expect(result.text.includes('\u{FFFD}')).toBe(false);
    });

    it('truncates by BYTES on multi-byte CJK content (3 UTF-8 bytes each)', () => {
        // CJK chars encode to 3 bytes each in UTF-8. With a 10-byte budget
        // we should fit at most 3 CJK chars.
        const doc = makeDoc(['中文测试'.repeat(50)]);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 10 });
        expect(result.truncated).toBe(true);
        const captureBytes = new TextEncoder().encode(result.text).length;
        expect(captureBytes).toBeLessThanOrEqual(10);
        // Cleanly truncated, no replacement chars.
        expect(result.text.includes('\u{FFFD}')).toBe(false);
    });

    it('truncates a single huge text node without materializing the full string in our buffer', () => {
        // A single text node with 1 MB of content; budget is 100 bytes.
        // The cap should bound the captured text at 100 bytes.
        const doc = makeDoc(['z'.repeat(1_000_000)]);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100 });
        expect(result.truncated).toBe(true);
        expect(result.text.length).toBe(100);
    });

    it('crosses text-node boundaries when accumulating bytes', () => {
        // 4 nodes × 25 ASCII bytes each = 100 bytes total. Budget = 60.
        // We should collect the first 60 bytes (parts of two nodes plus a
        // bit of the third). Truncation flag must be set.
        const doc = makeDoc([
            'a'.repeat(25),
            'b'.repeat(25),
            'c'.repeat(25),
            'd'.repeat(25),
        ]);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 60 });
        expect(result.truncated).toBe(true);
        expect(result.text.length).toBe(60);
        // Contents: 25 a's + 25 b's + 10 c's = "aaa...aaabbb...bbbccccc...".
        expect(result.text.startsWith('a'.repeat(25))).toBe(true);
        expect(result.text.includes('b'.repeat(25))).toBe(true);
        expect(result.text.endsWith('c'.repeat(10))).toBe(true);
    });

    it('returns empty text when document has no text nodes', () => {
        const doc = makeDoc([]);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100 });
        expect(result.text).toBe('');
        expect(result.truncated).toBe(false);
    });

    it('does not flag truncation when text fits exactly in the budget', () => {
        const doc = makeDoc(['x'.repeat(50)]);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 50 });
        // Exact-fit cases should still report truncated:false (no overflow).
        expect(result.truncated).toBe(false);
        expect(result.text.length).toBe(50);
    });

    it('handles a 0 maxChars budget by returning empty truncated=true', () => {
        const doc = makeDoc(['hello']);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 0 });
        expect(result.text).toBe('');
        // Any non-empty document with a 0-byte budget must mark truncated.
        expect(result.truncated).toBe(true);
    });

    // ─── Fix #2 (review pass #13): null body on non-HTML documents ───
    //
    // XML, plain SVG, etc. expose a `null` body. `TreeWalker(null, …)`
    // throws, so the injected function must guard up front and return an
    // empty result rather than crashing the eval.

    it('returns an empty result when document.body is null (non-HTML doc)', () => {
        const doc: FakeDocument = {
            // Force-cast: the FakeDocument shape requires `body` to be
            // truthy in TS, but the runtime branch we want to test is
            // the null case for non-HTML documents.
            body:  null as unknown as { textContent: string },
            URL:   'about:blank',
            title: 'No Body',
            createTreeWalker(_root: unknown, _whatToShow: number): FakeWalker {
                throw new Error('createTreeWalker should not be called when body is null');
            },
        };
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100 });
        expect(result.text).toBe('');
        expect(result.truncated).toBe(false);
        expect(result.url).toBe('about:blank');
        expect(result.title).toBe('No Body');
    });

    // ─── Fix #1 (review pass #13): UTF-8 trim must keep complete trailing chars ───
    //
    // The previous implementation walked back continuation bytes and
    // unconditionally dropped the lead byte, which lost a complete
    // multi-byte character whenever the cut landed exactly on a codepoint
    // boundary. The fix uses findCleanCutPoint, which compares the lead's
    // expected continuation count against what's present.

    it('keeps a complete trailing 4-byte emoji when cut lands on its boundary', () => {
        // Each `🎉` = 4 UTF-8 bytes. Budget is exactly 8 → 2 emoji fit.
        const doc = makeDoc(['🎉🎉🎉🎉']);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 8 });
        expect(result.truncated).toBe(true);
        // Both emoji that fit MUST be preserved — the boundary cut should
        // not drop the trailing complete character.
        expect(result.text).toBe('🎉🎉');
        const captureBytes = new TextEncoder().encode(result.text).length;
        expect(captureBytes).toBe(8);
    });

    it('drops a partial trailing 4-byte emoji when cut lands mid-codepoint', () => {
        // Budget 9 → first 2 emoji fit (8 bytes), then we have 1 byte of
        // budget left for the 3rd emoji's lead — must drop.
        const doc = makeDoc(['🎉🎉🎉🎉']);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 9 });
        expect(result.truncated).toBe(true);
        // Only complete emoji survive.
        expect(result.text).toBe('🎉🎉');
        expect(result.text.includes('\u{FFFD}')).toBe(false);
    });

    it('keeps a complete trailing 2-byte char when cut lands on its boundary', () => {
        // `é` = 2 bytes. Budget 4 → exactly 2 `é` fit.
        const doc = makeDoc(['éééé']);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 4 });
        expect(result.truncated).toBe(true);
        expect(result.text).toBe('éé');
    });

    it('keeps a complete trailing 3-byte CJK char when cut lands on its boundary', () => {
        // `中` = 3 bytes. Budget 6 → exactly 2 `中` fit.
        const doc = makeDoc(['中中中中']);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 6 });
        expect(result.truncated).toBe(true);
        expect(result.text).toBe('中中');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Page-world self-containment regression tests
//
// `executeScript({ world: 'MAIN' })` serializes `getPageTextInjected` via
// `.toString()` for evaluation in the page's main world, which has NO access
// to the extension's module scope. `findCleanCutPoint` is a module-scope
// function called from inside `getPageTextInjected`; prior to the fix it was
// unreachable in the page world, causing a `ReferenceError` whenever the code
// hit the UTF-8 truncation path.
//
// The fix inlines a copy of `findCleanCutPoint` inside the function body so the
// serialized source is fully self-contained. The module-level export is kept
// solely for the parity test in `tests/unit/shims/find-clean-cut-point-parity.test.ts`.
// ─────────────────────────────────────────────────────────────────────────────

describe('getPageTextInjected page-world self-containment', () => {
    it('runs without ReferenceError in isolated scope (page-world simulation)', () => {
        // Reproduce executeScript({ world: 'MAIN' }) semantics: serialize to
        // string, evaluate in a context with no access to the module scope.
        // Pre-fix: findCleanCutPoint at module scope was unreachable here,
        // causing a ReferenceError on the truncation path.
        const src = getPageTextInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; function source is from our own module
        const detached = new Function(`return (${src})`)() as typeof getPageTextInjected;

        // Minimal fake document with a short text node and the TreeWalker
        // factory that the function depends on.
        const root = globalThis as Record<string, unknown>;
        const hadDoc = Object.hasOwn(root, 'document');
        const prevDoc = root.document;
        root.document = {
            body:  { textContent: 'hello world' },
            URL:   'https://example.com/',
            title: 'Test',
            createTreeWalker(_root: unknown, _whatToShow: number): unknown {
                const nodes = ['hello world'];
                let i = 0;
                return {
                    nextNode(): { nodeValue: string } | null {
                        if(i >= nodes.length) {
                            return null;
                        }
                        return { nodeValue: nodes[i++] ?? '' };
                    },
                };
            },
        };
        try {
            const result = detached({ maxChars: 100 });
            expect(result.text).toBe('hello world');
            expect(result.truncated).toBe(false);
        } finally {
            if(hadDoc) {
                root.document = prevDoc;
            } else {
                delete root.document;
            }
        }
    });

    it('truncation path (findCleanCutPoint) works in isolated scope without ReferenceError', () => {
        // This exercises the path that calls findCleanCutPoint — the code
        // hits it when the encoded bytes exceed the remaining budget. Pre-fix
        // this was the crashing code path.
        const src = getPageTextInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof getPageTextInjected;

        const root = globalThis as Record<string, unknown>;
        const hadDoc = Object.hasOwn(root, 'document');
        const prevDoc = root.document;
        // Four rocket emoji = 16 UTF-8 bytes. Budget of 8 forces truncation.
        const nodes = ['🚀🚀🚀🚀'];
        root.document = {
            body:  { textContent: nodes.join('') },
            URL:   'https://example.com/',
            title: 'Test',
            createTreeWalker(_root: unknown, _whatToShow: number): unknown {
                let i = 0;
                return {
                    nextNode(): { nodeValue: string } | null {
                        if(i >= nodes.length) {
                            return null;
                        }
                        return { nodeValue: nodes[i++] ?? '' };
                    },
                };
            },
        };
        try {
            const result = detached({ maxChars: 8 });
            // Should truncate cleanly at 2 rockets (8 bytes) without ReferenceError.
            expect(result.truncated).toBe(true);
            const captureBytes = new TextEncoder().encode(result.text).length;
            expect(captureBytes).toBeLessThanOrEqual(8);
            // No partial codepoint / replacement chars.
            expect(result.text.includes('\u{FFFD}')).toBe(false);
        } finally {
            if(hadDoc) {
                root.document = prevDoc;
            } else {
                delete root.document;
            }
        }
    });
});
