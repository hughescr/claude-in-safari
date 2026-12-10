import { describe, expect, it } from 'bun:test';
import { jsonWireWeight, trimStringToWireBudget, wireWeight } from '@/shared';

const BACKSLASH = String.fromCodePoint(0x5C);
/** U+2028 LINE SEPARATOR + U+2029 PARAGRAPH SEPARATOR. */
const LINE_SEPARATORS = String.fromCodePoint(0x20_28, 0x20_29);
/** `\b \t \n \f \r`: the five controls with 2-byte JSON escapes. */
const SHORT_ESCAPES = String.fromCodePoint(0x08, 0x09, 0x0A, 0x0C, 0x0D);

/** Bytes JS actually emits for `value` as JSON, UTF-8 encoded. */
function jsWireBytes(value: unknown): number {
    return new TextEncoder().encode(JSON.stringify(value)).length;
}

describe('wireWeight', () => {
    it('weights each code unit by its worst-case encoded size', () => {
        expect(wireWeight('a')).toBe(1);
        expect(wireWeight('"')).toBe(2);
        expect(wireWeight(BACKSLASH)).toBe(2);
        expect(wireWeight('/')).toBe(2);
        expect(wireWeight('\u0001')).toBe(6);
        expect(wireWeight('\u001F')).toBe(6);
        expect(wireWeight('\u000B')).toBe(6); // vertical tab has no short escape
        expect(wireWeight('\u007F')).toBe(6);
        expect(wireWeight(LINE_SEPARATORS)).toBe(12);
        expect(wireWeight('é')).toBe(2);
        expect(wireWeight('中')).toBe(3);
        expect(wireWeight('🚀')).toBe(12); // two surrogate units, 6 each
        expect(wireWeight('\uD800')).toBe(6); // lone surrogate
    });

    it('weights the five short-escape controls (backspace, tab, newline, form feed, return) at 2', () => {
        for(const c of SHORT_ESCAPES) {
            expect(wireWeight(c)).toBe(2);
            // JS emits exactly the 2-byte escape (+2 for the quotes).
            expect(jsWireBytes(c)).toBe(4);
        }
    });

    it('is an upper bound on what JSON.stringify + UTF-8 emits, for adversarial strings', () => {
        const adversarial = [
            '\u0000\u0001\u001F'.repeat(100),
            SHORT_ESCAPES.repeat(100),
            `"${BACKSLASH}/`.repeat(100),
            '中文字'.repeat(100),
            '🚀'.repeat(100),
            '\uD800x\uDFFF'.repeat(100),
            `${LINE_SEPARATORS}\u007F`.repeat(100),
            'plain ascii text',
        ];
        for(const s of adversarial) {
            // +2 for the surrounding quotes JSON.stringify adds.
            expect(jsWireBytes(s)).toBeLessThanOrEqual(wireWeight(s) + 2);
        }
    });
});

describe('jsonWireWeight', () => {
    it('is the exact byte count for plain ASCII structures without escapes', () => {
        const value = { a: 'xy', list: ['p', 'q'], nested: { k: 'v' }, nil: null, yes: true };
        expect(jsonWireWeight(value)).toBe(jsWireBytes(value) + 1); // `true` is weighted 5
    });

    it('counts string content once, not its JSON.stringify escapes', () => {
        const quotes = '"'.repeat(1000);
        // 2 per quote + the two enclosing quotes; measuring the stringified text would give 4 per quote.
        expect(jsonWireWeight(quotes)).toBe(2002);
        expect(wireWeight(JSON.stringify(quotes))).toBeGreaterThan(4000);
    });

    it('omits undefined object values and encodes undefined array items as null', () => {
        expect(jsonWireWeight({ a: undefined, b: 'x' })).toBe(jsWireBytes({ b: 'x' }));
        expect(jsonWireWeight([undefined])).toBe(jsWireBytes([null]));
    });

    it('is an upper bound on what JSON.stringify emits, for an adversarial structure', () => {
        const value = {
            [`k${SHORT_ESCAPES}`]: ['\u0001"/', 12.345_678_9, -1e300, false, null, { 中: '🚀' }],
            results:               [{ ok: true, name: 'read_page', result: { text: `${BACKSLASH}\n`.repeat(50) } }],
        };
        expect(jsWireBytes(value)).toBeLessThanOrEqual(jsonWireWeight(value));
    });
});

describe('trimStringToWireBudget', () => {
    it('returns the string unchanged when it fits', () => {
        expect(trimStringToWireBudget('hello', 5)).toEqual({ text: 'hello', truncated: false });
    });

    it('cuts at the budget and flags truncation', () => {
        expect(trimStringToWireBudget('a"b', 2)).toEqual({ text: 'a', truncated: true });
    });

    it('never splits a surrogate pair', () => {
        // 'a' = 1, then the rocket's high surrogate would fit (7) but its low would not.
        expect(trimStringToWireBudget('a🚀', 8)).toEqual({ text: 'a', truncated: true });
    });

    it('keeps newline-heavy text at 2 bytes per newline', () => {
        const s = 'line\n'.repeat(1000); // 6 per line
        expect(trimStringToWireBudget(s, 6000)).toEqual({ text: s, truncated: false });
    });

    it('keeps a worst-case payload under the budget', () => {
        const budget = 5_000_000;
        const s = '\u0001'.repeat(1_000_000); // 6 MB worst case
        const out = trimStringToWireBudget(s, budget);
        expect(out.truncated).toBe(true);
        expect(wireWeight(out.text)).toBeLessThanOrEqual(budget);
        expect(jsWireBytes(out.text)).toBeLessThanOrEqual(budget + 2);
    });
});
