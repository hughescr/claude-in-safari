/**
 * `exceedsInlineLimit`: the extension's measure of the inline result limit,
 * the UTF-8 bytes of a result's JSON (the app counts the same bytes).
 */
import { describe, expect, it } from 'bun:test';
import { INLINE_RESULT_MAX_BYTES, exceedsInlineLimit } from '@/shared';

/** A `{ text }` result whose JSON is exactly `bytes` UTF-8 bytes of ASCII. */
function asciiResult(bytes: number): { text: string } {
    return { text: 'a'.repeat(bytes - '{"text":""}'.length) };
}

describe('exceedsInlineLimit', () => {
    it('mirrors the app\'s 50,000-byte limit', () => {
        expect(INLINE_RESULT_MAX_BYTES).toBe(50_000);
    });

    it('is false at exactly the limit and true one byte over', () => {
        expect(exceedsInlineLimit(asciiResult(INLINE_RESULT_MAX_BYTES))).toBe(false);
        expect(exceedsInlineLimit(asciiResult(INLINE_RESULT_MAX_BYTES + 1))).toBe(true);
    });

    it('counts UTF-8 bytes, not characters', () => {
        // '€' is 3 UTF-8 bytes: 20,000 of them are 60,000 bytes in 20,000 characters.
        expect(exceedsInlineLimit({ text: '€'.repeat(20_000) })).toBe(true);
        // 16,000 of them are 48,000 bytes plus the 11-byte shell: under.
        expect(exceedsInlineLimit({ text: '€'.repeat(16_000) })).toBe(false);
    });

    it('counts JSON escapes', () => {
        // Each U+0001 is 6 bytes of JSON (`\u0001`).
        expect(exceedsInlineLimit({ text: '\u0001'.repeat(9000) })).toBe(true);
    });

    it('is false for a value with no JSON form', () => {
        expect(exceedsInlineLimit(undefined)).toBe(false);
    });
});
