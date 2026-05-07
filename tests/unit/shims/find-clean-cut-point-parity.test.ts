/**
 * Parity test for the two algorithmically-identical copies of
 * `findCleanCutPoint`.
 *
 * Background: review pass #14 (architectural improvement). Cycle #13 fixed
 * the UTF-8 trim correctness bug in two places:
 *
 *   1. `src/extension/shims/network.ts` — exported, used by the service
 *      worker's network capture path (fetch/XHR body truncation).
 *   2. `src/extension/dom/injected-get-page-text.ts` — was previously
 *      private, now exported for this test only. The page-world injected
 *      function must be self-contained because Safari MAIN-world content
 *      scripts can't `import` (the function is bundled into a single page
 *      script that re-evaluates the body in the page context). That
 *      constraint means we can't deduplicate the helper at module level;
 *      the algorithm has to be byte-for-byte identical in both files.
 *
 * Without this test, the two copies could drift silently — only one path
 * would get a corrected UTF-8 trim, and the other would keep dropping a
 * complete trailing character on every exact-boundary cut. This test runs
 * the same fixture table against both implementations and asserts the cut
 * value AND the decoded string are identical for every input.
 *
 * If a future change updates one copy and forgets the other, a failure
 * here is a clear "X has cut=Y, Z has cut=W" diff naming the offending
 * fixture.
 */
import { describe, expect, it } from 'bun:test';
import { findCleanCutPoint as findCleanCutPointDom } from '@/extension/dom/injected-get-page-text';
import { findCleanCutPoint as findCleanCutPointNet } from '@/extension/shims/network';

interface ParityFixture {
    name: string
    /** The buffer being trimmed. */
    buf:  Uint8Array
    /** The cut position requested by the caller. */
    cut:  number
}

const utf8 = new TextEncoder();

function bytes(...values: number[]): Uint8Array {
    return Uint8Array.from(values);
}

const FIXTURES: readonly ParityFixture[] = [
    // ── ASCII ──────────────────────────────────────────────────────────
    {
        name: 'pure ASCII, cut at exact byte boundary',
        buf:  utf8.encode('hello'),
        cut:  5,
    },
    {
        name: 'pure ASCII, cut mid-buffer',
        buf:  utf8.encode('hello world'),
        cut:  5,
    },
    {
        name: 'pure ASCII, cut beyond buffer length (clamps)',
        buf:  utf8.encode('abc'),
        cut:  1000,
    },
    {
        name: 'pure ASCII, cut of 1 on a single-byte buffer',
        buf:  bytes(0x61),
        cut:  1,
    },

    // ── Empty / negative cuts ─────────────────────────────────────────
    {
        name: 'empty buffer, cut=0',
        buf:  new Uint8Array(0),
        cut:  0,
    },
    {
        name: 'non-empty buffer, cut=0',
        buf:  utf8.encode('abc'),
        cut:  0,
    },
    {
        name: 'non-empty buffer, negative cut',
        buf:  utf8.encode('abc'),
        cut:  -5,
    },

    // ── 2-byte char (`é` = 0xC3 0xA9) ─────────────────────────────────
    {
        name: '2-byte char (é) at end, cut at exact boundary',
        buf:  utf8.encode('hé'), // [0x68, 0xC3, 0xA9]
        cut:  3,
    },
    {
        name: '2-byte char (é) at end, cut after lead byte only (1 of 2)',
        buf:  utf8.encode('hé'),
        cut:  2,
    },

    // ── 3-byte char (`漢` = 0xE6 0xBC 0xA2) ────────────────────────────
    {
        name: '3-byte char (漢) at end, cut at exact boundary',
        buf:  utf8.encode('a漢'), // [0x61, 0xE6, 0xBC, 0xA2]
        cut:  4,
    },
    {
        name: '3-byte char (漢) at end, cut after lead only (1 of 3)',
        buf:  utf8.encode('a漢'),
        cut:  2,
    },
    {
        name: '3-byte char (漢) at end, cut after lead+1 cont (2 of 3)',
        buf:  utf8.encode('a漢'),
        cut:  3,
    },
    {
        name: '3-byte CJK (中) at end, cut at exact boundary',
        buf:  utf8.encode('a中'), // [0x61, 0xE4, 0xB8, 0xAD]
        cut:  4,
    },
    {
        name: '3-byte CJK (中) at end, cut after 1 of 3',
        buf:  utf8.encode('a中'),
        cut:  2,
    },
    {
        name: '3-byte CJK (中) at end, cut after 2 of 3',
        buf:  utf8.encode('a中'),
        cut:  3,
    },

    // ── 4-byte emoji (`🎉` = 0xF0 0x9F 0x8E 0x89) ──────────────────────
    {
        name: '4-byte emoji (🎉) at end, cut at exact boundary',
        buf:  utf8.encode('a🎉'), // [0x61, 0xF0, 0x9F, 0x8E, 0x89]
        cut:  5,
    },
    {
        name: '4-byte emoji (🎉) at end, cut after 1 of 4',
        buf:  utf8.encode('a🎉'),
        cut:  2,
    },
    {
        name: '4-byte emoji (🎉) at end, cut after 2 of 4',
        buf:  utf8.encode('a🎉'),
        cut:  3,
    },
    {
        name: '4-byte emoji (🎉) at end, cut after 3 of 4',
        buf:  utf8.encode('a🎉'),
        cut:  4,
    },
    {
        name: 'all-emoji, cut at exact boundary after 2 of 3',
        buf:  utf8.encode('🎉🎉🎉'), // 12 bytes
        cut:  8, // exactly 2 emoji
    },
    {
        name: 'all-emoji, cut at exact boundary after 4 of 5',
        buf:  utf8.encode('🎉🎉🎉🎉🎉'), // 20 bytes
        cut:  16, // exactly 4 emoji
    },
    {
        name: 'all-emoji, cut mid-third-emoji (1 of 4)',
        buf:  utf8.encode('🎉🎉🎉'),
        cut:  9,
    },
    {
        name: 'all-emoji, cut mid-third-emoji (2 of 4)',
        buf:  utf8.encode('🎉🎉🎉'),
        cut:  10,
    },
    {
        name: 'all-emoji, cut mid-third-emoji (3 of 4)',
        buf:  utf8.encode('🎉🎉🎉'),
        cut:  11,
    },

    // ── Invalid lead byte ─────────────────────────────────────────────
    {
        // 0xF8 (`11111xxx`) is not a valid UTF-8 lead byte. Both copies
        // must drop it.
        name: 'invalid 5-byte-style lead byte (0xF8) at end',
        buf:  bytes(0x61, 0xF8, 0x80),
        cut:  3,
    },
    {
        // Just the invalid lead with no trailing context.
        name: 'invalid lead byte (0xF8) alone after ASCII',
        buf:  bytes(0x61, 0xF8),
        cut:  2,
    },

    // ── Continuation byte at start (no preceding lead) ────────────────
    {
        // 0x80-0xBF without a preceding lead is a stray continuation
        // byte. Both copies walk back across it; with no lead byte to
        // anchor on, they should reduce to 0.
        name: 'stray continuation byte at buffer start',
        buf:  bytes(0x80),
        cut:  1,
    },
    {
        name: 'multiple stray continuation bytes',
        buf:  bytes(0x80, 0x80, 0x80),
        cut:  3,
    },

    // ── Mixed content ─────────────────────────────────────────────────
    {
        name: 'mixed ASCII + 2-byte + emoji, cut at end',
        buf:  utf8.encode('hello é world 🎉'),
        cut:  utf8.encode('hello é world 🎉').length,
    },
    {
        name: 'mixed content, cut mid-emoji at end',
        buf:  utf8.encode('hi 🎉'), // [0x68, 0x69, 0x20, 0xF0, 0x9F, 0x8E, 0x89]
        cut:  5, // 2 of 4 emoji bytes
    },
];

describe('findCleanCutPoint parity (network.ts vs injected-get-page-text.ts)', () => {
    for(const fixture of FIXTURES) {
        it(`agrees on: ${fixture.name}`, () => {
            const cutNet = findCleanCutPointNet(fixture.buf, fixture.cut);
            const cutDom = findCleanCutPointDom(fixture.buf, fixture.cut);
            expect(cutDom).toBe(cutNet);

            // Decoded strings after slicing must match too — the cut value
            // is necessary but not sufficient. If the algorithms ever
            // disagree on byte semantics in a way that yields the same
            // cut but different decode results (impossible today, but a
            // useful belt-and-braces check), this catches it.
            const decoder = new TextDecoder('utf-8', { fatal: false });
            const decodedNet = decoder.decode(fixture.buf.subarray(0, cutNet));
            const decodedDom = decoder.decode(fixture.buf.subarray(0, cutDom));
            expect(decodedDom).toBe(decodedNet);

            // No U+FFFD replacement char should appear in the decoded
            // output — that would indicate a half-decoded codepoint
            // survived the trim. Both implementations promise to never
            // produce that.
            expect(decodedNet.includes('\u{FFFD}')).toBe(false);
            expect(decodedDom.includes('\u{FFFD}')).toBe(false);
        });
    }

    it('runs across enough fixtures to cover every UTF-8 boundary case', () => {
        // Sanity: keep the suite from silently shrinking. Update this
        // assertion if you add fixtures.
        expect(FIXTURES.length).toBeGreaterThanOrEqual(25);
    });
});
