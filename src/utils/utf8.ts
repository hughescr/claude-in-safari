/**
 * UTF-8 helpers shared by the console and network capture shims (page-world
 * bundle) and the `get_page_text` injected function (`findCleanCutPoint`,
 * pasted into it by the inline-injected-helpers transform,
 * `tools/inline-injected-helpers.ts`).
 */

/** Stateless, so one module-level instance of each is fine. */
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

/** UTF-8 byte length of a string. */
export function utf8ByteLength(str: string): number {
    return utf8Encoder.encode(str).length;
}

/**
 * Truncate `str` so its UTF-8 encoding fits within `maxBytes`, never
 * breaking mid-character. Encodes once and uses {@link findCleanCutPoint} to
 * land on a complete-codepoint boundary. Returns a string whose
 * {@link utf8ByteLength} is guaranteed `<= maxBytes`. (A non-fatal
 * `TextDecoder`'s "drop invalid sequence" trick is deliberately not used: it
 * substitutes U+FFFD, 3 bytes, for the partial sequence, which can push the
 * result back over `maxBytes`.)
 */
export function truncateToUtf8Bytes(str: string, maxBytes: number): string {
    const encoded = utf8Encoder.encode(str);
    if(encoded.length <= maxBytes) {
        return str;
    }
    const cut = findCleanCutPoint(encoded, maxBytes);
    return utf8Decoder.decode(encoded.slice(0, cut));
}

/**
 * Find the largest valid UTF-8 prefix `<= cut` bytes of `buf` that ends on a
 * complete codepoint boundary. Walks back across continuation bytes
 * (`10xxxxxx`) only as needed to expose the preceding lead byte; if the lead
 * byte's full multi-byte sequence is intact, all of it is kept. Used to
 * trim a truncated buffer without dropping a complete trailing character —
 * the naive "walk continuations then drop the lead byte" pattern dropped a
 * full character whenever the cut landed exactly on a codepoint boundary.
 *
 * Algorithm:
 *   1. Walk back from `cut` while `buf[i-1]` is a continuation byte
 *      (0x80-0xBF). After the walk, `buf[i-1]` is either ASCII (`0xxxxxxx`)
 *      or a UTF-8 lead byte (`11xxxxxx`).
 *   2. If `buf[i-1]` is ASCII, keep through `buf[i-1]` (return `i`).
 *   3. If `buf[i-1]` is a multi-byte lead, decode the expected continuation
 *      count from the high bits:
 *      - `110xxxxx` → 1 continuation byte
 *      - `1110xxxx` → 2 continuation bytes
 *      - `11110xxx` → 3 continuation bytes
 *   4. If the number of continuation bytes we walked over equals the
 *      expected count, the sequence is complete — keep through `cut`.
 *      Otherwise (truncated mid-character), drop the lead byte and return
 *      `i - 1`.
 */
export function findCleanCutPoint(buf: Uint8Array, cut: number): number {
    if(cut <= 0) {
        return 0;
    }
    const upperBound = Math.min(cut, buf.length);
    // Walk back over continuation bytes.
    let i = upperBound;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 continuation-byte test
    while(i > 0 && (buf[i - 1]! & 0xC0) === 0x80) {
        i -= 1;
    }
    if(i === 0) {
        return 0;
    }
    // `buf[i-1]` is either ASCII (high bit clear) or a UTF-8 lead byte.
    const lead = buf[i - 1]!;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 ASCII test
    if((lead & 0x80) === 0) {
        // ASCII byte — keep everything through `buf[i-1]`.
        return i;
    }
    // Multi-byte lead — determine the expected continuation count.
    let needed: number;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    if((lead & 0xE0) === 0xC0) {
        needed = 1;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    } else if((lead & 0xF0) === 0xE0) {
        needed = 2;
    // eslint-disable-next-line no-bitwise -- standard UTF-8 lead-byte test
    } else if((lead & 0xF8) === 0xF0) {
        needed = 3;
    } else {
        // Invalid lead byte — drop it.
        return i - 1;
    }
    const haveContinuations = upperBound - i;
    if(haveContinuations === needed) {
        // Full sequence is intact — keep everything through `upperBound`.
        return upperBound;
    }
    // Truncated mid-character — drop the lead byte (and any partial
    // continuations already walked past).
    return i - 1;
}
