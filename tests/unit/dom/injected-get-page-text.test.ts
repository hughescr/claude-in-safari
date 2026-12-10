/**
 * Direct unit tests for `getPageTextInjected`. The handler-level tests in
 * `tests/unit/handlers/get-page-text.test.ts` stub `executeScript` and never
 * run the injected body — these run the function directly against a small
 * fake document so the byte-level truncation and `innerText` semantics are
 * observable.
 *
 * **L-03 fix.** The injected function now reads `body.innerText` (was
 * TreeWalker over text nodes). The fakes here just expose an `innerText`
 * property; the layout-aware visibility filtering is the browser's job. We
 * focus on:
 *   - byte-bounded UTF-8 truncation (the existing review-pass #12/#13 invariants)
 *   - chrome / script / SSR-JSON bleed-through (the L-03/L-04 regression
 *     surfaces — fakes inject those strings via innerText to confirm the
 *     production call site delegates correctly)
 *
 * Pin point: review pass #12 fix #2. Before the fix the truncation used
 * `.length` (UTF-16 code units), which let pages with mostly emoji or
 * 4-byte CJK content smuggle 2-4× the apparent budget through the cap. The
 * fix uses TextEncoder for byte-level truncation and walks back past UTF-8
 * continuation bytes when the cut lands mid-character.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { getPageTextInjected } from '@/extension/dom/injected-get-page-text';

interface FakeBody {
    innerText: string
}

interface FakeDocument {
    body:  FakeBody | null
    URL:   string
    title: string
}

function makeDoc(innerText: string, url = 'https://example.com/', title = 'Test'): FakeDocument {
    return {
        body: { innerText },
        URL:  url,
        title,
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

    it('returns the page text from body.innerText', () => {
        const doc = makeDoc('Hello, world!');
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100 });
        expect(result.text).toBe('Hello, world!');
        expect(result.truncated).toBe(false);
        expect(result.url).toBe('https://example.com/');
        expect(result.title).toBe('Test');
    });

    it('reports truncation when byte budget is exhausted (ASCII)', () => {
        const doc = makeDoc('x'.repeat(100));
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 50 });
        expect(result.truncated).toBe(true);
        // ASCII: byte length = char length.
        expect(result.text.length).toBe(50);
    });

    it('truncates by BYTES, not UTF-16 code units (rocket emoji = 4 UTF-8 bytes each)', () => {
        // 100 rocket emoji = 400 UTF-8 bytes (and 200 UTF-16 code units).
        // With a budget of 16 bytes we should get exactly 4 rockets.
        const doc = makeDoc('🚀'.repeat(100));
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
        const doc = makeDoc('中文测试'.repeat(50));
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 10 });
        expect(result.truncated).toBe(true);
        const captureBytes = new TextEncoder().encode(result.text).length;
        expect(captureBytes).toBeLessThanOrEqual(10);
        // Cleanly truncated, no replacement chars.
        expect(result.text.includes('\u{FFFD}')).toBe(false);
    });

    it('truncates a large innerText to the byte budget', () => {
        // 1 MB of content; budget is 100 bytes.
        const doc = makeDoc('z'.repeat(1_000_000));
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100 });
        expect(result.truncated).toBe(true);
        expect(result.text.length).toBe(100);
    });

    it('returns empty text when innerText is empty', () => {
        const doc = makeDoc('');
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100 });
        expect(result.text).toBe('');
        expect(result.truncated).toBe(false);
    });

    it('does not flag truncation when text fits exactly in the budget', () => {
        const doc = makeDoc('x'.repeat(50));
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 50 });
        // Exact-fit cases should still report truncated:false (no overflow).
        expect(result.truncated).toBe(false);
        expect(result.text.length).toBe(50);
    });

    it('handles a 0 maxChars budget by returning empty truncated=true', () => {
        const doc = makeDoc('hello');
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 0 });
        expect(result.text).toBe('');
        // Any non-empty document with a 0-byte budget must mark truncated.
        expect(result.truncated).toBe(true);
    });

    it('returns an empty result when document.body is null (non-HTML doc)', () => {
        const doc: FakeDocument = {
            body:  null,
            URL:   'about:blank',
            title: 'No Body',
        };
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100 });
        expect(result.text).toBe('');
        expect(result.truncated).toBe(false);
        expect(result.url).toBe('about:blank');
        expect(result.title).toBe('No Body');
    });

    // ─── UTF-8 trim correctness (review pass #13 fix #1) ───
    //
    // The clean-cut helper preserves a complete trailing multi-byte character
    // when the cut lands exactly on a codepoint boundary, and drops a
    // partial trailing character when the cut lands mid-codepoint.

    it('keeps a complete trailing 4-byte emoji when cut lands on its boundary', () => {
        // Each `🎉` = 4 UTF-8 bytes. Budget is exactly 8 → 2 emoji fit.
        const doc = makeDoc('🎉🎉🎉🎉');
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
        const doc = makeDoc('🎉🎉🎉🎉');
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 9 });
        expect(result.truncated).toBe(true);
        // Only complete emoji survive.
        expect(result.text).toBe('🎉🎉');
        expect(result.text.includes('\u{FFFD}')).toBe(false);
    });

    it('keeps a complete trailing 2-byte char when cut lands on its boundary', () => {
        // `é` = 2 bytes. Budget 4 → exactly 2 `é` fit.
        const doc = makeDoc('éééé');
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 4 });
        expect(result.truncated).toBe(true);
        expect(result.text).toBe('éé');
    });

    it('keeps a complete trailing 3-byte CJK char when cut lands on its boundary', () => {
        // `中` = 3 bytes. Budget 6 → exactly 2 `中` fit.
        const doc = makeDoc('中中中中');
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 6 });
        expect(result.truncated).toBe(true);
        expect(result.text).toBe('中中');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// L-03 / L-04: chrome / script / SSR bleed-through
//
// The L-03 fix swaps the TreeWalker walk for `body.innerText`. The browser's
// layout engine is responsible for filtering script/style/noscript/template
// content and CSS-hidden subtrees. These tests simulate that responsibility:
// the fake `innerText` returns ONLY what the browser would surface to a
// sighted user. We verify the injected function passes the visible string
// through unchanged.
//
// The motivating regression (from the 2026-05-20 E2E test pass): civitai
// was surfacing the signed-in user's email address via the `__NEXT_DATA__`
// SSR JSON blob in a `<script type="application/json">` tag. With innerText,
// that tag is invisible to the rendered text — the leak is closed.
// ─────────────────────────────────────────────────────────────────────────────

describe('getPageTextInjected — chrome/script/SSR bleed-through (L-03/L-04)', () => {
    let restore: (() => void) | undefined;

    beforeEach(() => {
        restore = undefined;
    });

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('does not surface <script> JSON content (Next.js __NEXT_DATA__ pattern)', () => {
        // Simulated browser behavior: the visible body text contains only
        // the article copy; the SSR JSON blob embedded in a <script type=
        // "application/json"> tag does NOT appear in innerText. (If it
        // did — as the pre-fix TreeWalker walk made it — `user@example.com`
        // would leak.)
        const visibleText = 'Article title\n\nArticle body paragraph one.\n\nFooter.';
        const doc = makeDoc(visibleText);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 100_000 });
        expect(result.text).toBe(visibleText);
        // Explicitly assert the PII pattern doesn't appear (defense in depth):
        expect(result.text).not.toContain('user@example.com');
        expect(result.text).not.toContain('__NEXT_DATA__');
        expect(result.text).not.toContain('"email":');
    });

    it('does not surface <style> CSS rules', () => {
        // innerText skips <style> content entirely.
        const visibleText = 'Welcome to Example.com\nLearn more about us.';
        const doc = makeDoc(visibleText);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 1000 });
        expect(result.text).toBe(visibleText);
        expect(result.text).not.toContain('body { font-family');
        expect(result.text).not.toContain('display: none');
        expect(result.text).not.toContain('@media');
    });

    it('does not surface <noscript> content for JS-enabled pages', () => {
        // <noscript> content is only rendered when JS is disabled. innerText
        // returns the rendered text for JS-enabled context — empty for
        // <noscript> when our extension is running.
        const visibleText = 'Wikipedia | The Free Encyclopedia\n\nArticle: Universe';
        const doc = makeDoc(visibleText);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 10_000 });
        expect(result.text).toBe(visibleText);
        // The <noscript>Please enable JavaScript</noscript> banner is invisible.
        expect(result.text).not.toContain('Please enable JavaScript');
    });

    it('does not surface hidden chrome (CSS display:none)', () => {
        // Simulated Wikipedia-style mobile nav: the hamburger menu items are
        // present in the DOM but display:none on desktop. innerText reflects
        // the layout — hidden text does not appear.
        const visibleText = 'Main article\n\nIntroduction\n\nReferences';
        const doc = makeDoc(visibleText);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 1000 });
        expect(result.text).toBe(visibleText);
        // The CSS-hidden mobile-only nav items don't appear.
        expect(result.text).not.toContain('Hamburger menu');
        expect(result.text).not.toContain('Mobile nav');
    });

    it('does not surface canvas-rendered editor backing text (Google Docs pattern)', () => {
        // Google Docs renders the doc into a <canvas>. The fallback / a11y
        // text sometimes appears in the DOM but is positioned offscreen or
        // covered. innerText reflects what the user sees — for a
        // canvas-rendered editor that's effectively empty body text.
        const visibleText = '';
        const doc = makeDoc(visibleText);
        restore = installDocument(doc);
        const result = getPageTextInjected({ maxChars: 1000 });
        // Canvas editors surface as empty text — caller should use screenshot.
        expect(result.text).toBe('');
        expect(result.truncated).toBe(false);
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

        // Minimal fake document with body.innerText.
        const root = globalThis as Record<string, unknown>;
        const hadDoc = Object.hasOwn(root, 'document');
        const prevDoc = root.document;
        root.document = {
            body:  { innerText: 'hello world' },
            URL:   'https://example.com/',
            title: 'Test',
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

    it('truncation path (utf8CleanCut) works in isolated scope without ReferenceError', () => {
        // This exercises the path that calls utf8CleanCut — the code hits
        // it when the encoded bytes exceed the budget. Pre-fix this was the
        // crashing code path.
        const src = getPageTextInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof getPageTextInjected;

        const root = globalThis as Record<string, unknown>;
        const hadDoc = Object.hasOwn(root, 'document');
        const prevDoc = root.document;
        // Four rocket emoji = 16 UTF-8 bytes. Budget of 8 forces truncation.
        root.document = {
            body:  { innerText: '🚀🚀🚀🚀' },
            URL:   'https://example.com/',
            title: 'Test',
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

describe('getPageTextInjected — full-output side channel (fullMaxBytes)', () => {
    let restore: (() => void) | undefined;

    afterEach(() => {
        restore?.();
        restore = undefined;
    });

    it('returns no full text when the page fits the inline cap', () => {
        restore = installDocument(makeDoc('short'));
        const result = getPageTextInjected({ maxChars: 100, fullMaxBytes: 1000 });
        expect(result.truncated).toBe(false);
        expect(result.full).toBeUndefined();
    });

    it('returns no full text when fullMaxBytes is absent', () => {
        restore = installDocument(makeDoc('x'.repeat(50)));
        const result = getPageTextInjected({ maxChars: 10 });
        expect(result.truncated).toBe(true);
        expect(result.full).toBeUndefined();
    });

    it('returns the whole text when it fits fullMaxBytes', () => {
        const text = 'abc🚀def'.repeat(10);
        restore = installDocument(makeDoc(text));
        const result = getPageTextInjected({ maxChars: 10, fullMaxBytes: 10_000 });
        expect(result.truncated).toBe(true);
        expect(result.full).toEqual({ text, truncated: false });
    });

    it('cuts the full text cleanly at fullMaxBytes and flags it', () => {
        // 10 rockets = 40 bytes; a 13-byte cap keeps 3 whole rockets.
        restore = installDocument(makeDoc('🚀'.repeat(10)));
        const result = getPageTextInjected({ maxChars: 4, fullMaxBytes: 13 });
        expect(result.text).toBe('🚀');
        expect(result.full).toEqual({ text: '🚀🚀🚀', truncated: true });
    });
});
