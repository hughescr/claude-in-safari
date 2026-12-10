/**
 * Fixture table for `findCleanCutPoint` (`src/utils/utf8.ts`), the UTF-8 cut
 * used by both the network capture path (`src/extension/shims/network.ts`,
 * an ordinary import) and `get_page_text` (`getPageTextInjected`, which
 * carries its own copy, pasted in by the inline-injected-helpers transform).
 *
 * Every fixture runs against the shared function. Every fixture that is
 * valid UTF-8 text also runs through `getPageTextInjected` evaluated from its
 * serialized source in a scope without its module (as `executeScript` does),
 * and the text it returns must be exactly the shared function's cut — so the
 * copy that ships in the page agrees with the one the capture path uses.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { getPageTextInjected } from '@/extension/dom/injected-get-page-text';
import { findCleanCutPoint } from '@/utils';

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

/** `text`, if `buf` is valid UTF-8 (so a page's `innerText` could carry it). */
function validText(buf: Uint8Array): string | undefined {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch{
        return undefined;
    }
}

/** `getPageTextInjected` evaluated from its serialized source, without its module. */
function detachedGetPageText(): typeof getPageTextInjected {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates executeScript's page-world evaluation of the serialized function; the source is our own module's
    return new Function(`return (${getPageTextInjected.toString()})`)() as typeof getPageTextInjected;
}

describe('findCleanCutPoint fixtures (shared helper and get_page_text\'s inlined copy)', () => {
    const root = globalThis as Record<string, unknown>;
    const hadDoc = Object.hasOwn(root, 'document');
    const prevDoc = root.document;
    afterEach(() => {
        if(hadDoc) {
            root.document = prevDoc;
        } else {
            delete root.document;
        }
    });

    for(const fixture of FIXTURES) {
        it(`cuts cleanly: ${fixture.name}`, () => {
            const cut = findCleanCutPoint(fixture.buf, fixture.cut);
            expect(cut).toBeGreaterThanOrEqual(0);
            expect(cut).toBeLessThanOrEqual(Math.max(0, Math.min(fixture.cut, fixture.buf.length)));

            // No U+FFFD replacement char should appear in the decoded
            // output — that would indicate a half-decoded codepoint
            // survived the trim.
            const decoded = new TextDecoder('utf-8', { fatal: false }).decode(fixture.buf.subarray(0, cut));
            expect(decoded.includes('\u{FFFD}')).toBe(false);

            const text = validText(fixture.buf);
            if(text === undefined) {
                return;
            }
            root.document = { body: { innerText: text }, URL: 'https://example.test/', title: 'T' };
            const result = detachedGetPageText()({ maxChars: fixture.cut });
            const fits = fixture.buf.length <= Math.max(0, fixture.cut);
            expect(result.text).toBe(fits ? text : decoded);
            expect(result.truncated).toBe(!fits);
        });
    }

    it('runs across enough fixtures to cover every UTF-8 boundary case', () => {
        // Sanity: keep the suite from silently shrinking. Update this
        // assertion if you add fixtures.
        expect(FIXTURES.length).toBeGreaterThanOrEqual(25);
    });
});
