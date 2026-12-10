/**
 * Worst-case wire-size accounting for the extension → app response frame.
 *
 * Every tool response travels from the appex to the app as one JSON frame
 * capped at {@link FRAME_MAX_BYTES} (`MailboxFraming.maxFrameBytes` on the
 * Swift side). Raw character counts do not bound the frame: JSON escaping can
 * grow one UTF-16 code unit to six bytes (`\u0001`). So budgets that must keep
 * a response inside the frame are in *worst-case wire bytes*
 * ({@link wireWeight}): an upper bound on the bytes any JSON encoder on the
 * path (JS `JSON.stringify`, Swift `JSONEncoder`, which also escapes `/`) can
 * emit for a string.
 *
 * Shared by `ext-dom` (the full-output side channel of `read_page` /
 * `get_page_text`) and `ext-batch` (which keeps a whole `browser_batch`
 * response inside one frame).
 */

/** `MailboxFraming.maxFrameBytes` on the Swift side. */
export const FRAME_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Room kept free in the frame for everything a budget does not measure: the
 * envelope (`id`, `mcpUuid`, `tool`, `ok`), the `_fullOutput` wrapper keys,
 * the `browser_batch` wrapper, and key sorting/whitespace differences.
 */
export const FRAME_HEADROOM_BYTES = 512 * 1024;

/**
 * Reserved result field carrying a read's complete output to the Swift side
 * (see `src/extension/dom/full-output.ts`). The app always strips it.
 */
export const FULL_OUTPUT_FIELD = '_fullOutput';

/**
 * Code units with a 2-byte JSON escape in both JS `JSON.stringify` and Swift
 * `JSONEncoder`: `\b \t \n \f \r`, plus `"`, `\` and `/` (Swift escapes `/`).
 */
function hasTwoByteEscape(c: number): boolean {
    const shortControl = c === 0x08 || c === 0x09 || c === 0x0A || c === 0x0C || c === 0x0D;
    return shortControl || c === 0x22 || c === 0x5C || c === 0x2F;
}

/**
 * Code units an encoder may write as `\uXXXX` (6 bytes): the other control
 * characters, DEL, the JS line separators, and surrogates (a lone one is
 * escaped; a valid pair is 4 UTF-8 bytes over 2 units, so 6 per unit
 * over-counts it safely).
 */
function mayHaveSixByteEscape(c: number): boolean {
    return c < 0x20 || c === 0x7F || c === 0x20_28 || c === 0x20_29 || (c >= 0xD8_00 && c <= 0xDF_FF);
}

/** Worst-case encoded bytes for one UTF-16 code unit. */
function unitWeight(c: number): number {
    if(hasTwoByteEscape(c)) {
        return 2;
    }
    if(mayHaveSixByteEscape(c)) {
        return 6;
    }
    if(c < 0x80) {
        return 1;
    }
    return c < 0x8_00 ? 2 : 3;
}

/**
 * Upper bound on the bytes `s` can take once JSON-encoded and UTF-8 encoded
 * by any encoder on the extension → app path. No JSON escape is longer than
 * six bytes and no BMP code unit takes more than three UTF-8 bytes, so the
 * per-unit weights bound every encoder's output.
 */
export function wireWeight(s: string): number {
    let total = 0;
    for(let i = 0; i < s.length; i++) {
        // eslint-disable-next-line unicorn/prefer-code-point -- weights are per UTF-16 code unit (surrogates included), not per code point
        total += unitWeight(s.charCodeAt(i));
    }
    return total;
}

/** Worst-case bytes for any JSON number (JS and Swift spell them differently). */
const NUMBER_WEIGHT = 24;

/** `[a,b,…]`: brackets, commas, and each element (`undefined` encodes as `null`). */
function arrayWireWeight(items: readonly unknown[]): number {
    let total = 2 + Math.max(0, items.length - 1);
    for(const item of items) {
        total += item === undefined ? 4 : jsonWireWeight(item);
    }
    return total;
}

/** `{"k":v,…}`: braces, commas, and each key/value (`undefined` values are omitted). */
function objectWireWeight(obj: object): number {
    const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
    let total = 2 + Math.max(0, entries.length - 1);
    for(const [key, v] of entries) {
        // Quoted key, colon, value.
        total += wireWeight(key) + 3 + jsonWireWeight(v);
    }
    return total;
}

/**
 * Worst-case wire bytes of `value` encoded as one JSON value (no whitespace)
 * by any encoder on the path: structural characters exactly, every string
 * (keys included) by {@link wireWeight} plus its quotes, every number at
 * {@link NUMBER_WEIGHT}. Measures the value itself, never its
 * `JSON.stringify` text, so string content is not counted twice.
 */
export function jsonWireWeight(value: unknown): number {
    switch(typeof value) {
        case 'string': {
            return wireWeight(value) + 2;
        }
        case 'number':
        case 'bigint': {
            return NUMBER_WEIGHT;
        }
        case 'boolean': {
            return 5;
        }
        case 'object': {
            if(value === null) {
                return 4;
            }
            return Array.isArray(value) ? arrayWireWeight(value) : objectWireWeight(value);
        }
        case 'undefined':
        case 'function':
        case 'symbol': {
            // JSON omits them.
            return 0;
        }
    }
}

/**
 * Longest prefix of `s` whose {@link wireWeight} is at most `budget`. Never
 * splits a surrogate pair.
 */
export function trimStringToWireBudget(s: string, budget: number): { text: string, truncated: boolean } {
    let total = 0;
    for(let i = 0; i < s.length; i++) {
        // eslint-disable-next-line unicorn/prefer-code-point -- weights are per UTF-16 code unit (surrogates included), not per code point
        total += unitWeight(s.charCodeAt(i));
        if(total > budget) {
            let end = i;
            // eslint-disable-next-line unicorn/prefer-code-point -- surrogate test needs the raw code unit
            const prev = end > 0 ? s.charCodeAt(end - 1) : 0;
            if(prev >= 0xD8_00 && prev <= 0xDB_FF) {
                end -= 1;
            }
            return { text: s.slice(0, end), truncated: true };
        }
    }
    return { text: s, truncated: false };
}
