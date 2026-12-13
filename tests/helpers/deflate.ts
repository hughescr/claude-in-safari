/* eslint-disable no-bitwise -- deflate is a bit stream: codes, header fields and extra bits */
/**
 * Zlib streams written by hand, for the capture pass's tests of image data
 * larger than its inflater's window (`wasm/gif-encoder/src/png_file.rs`):
 * the same streams `wasm/gif-encoder/src/capture/png_tests.rs` builds.
 */

/** The furthest a deflate back-reference reaches. */
export const DISTANCE = 32_768;

/** The longest deflate copy. */
const LONGEST = 258;

/** The most bytes a stored block holds. */
const STORED_MAX = 65_535;

/** A deflate stream, written a bit at a time. */
class Bits {
    readonly bytes: number[] = [];
    private bit = 0;

    /** The low `count` bits of `value`, least significant first (header fields and extra bits). */
    put(value: number, count: number): void {
        for(let i = 0; i < count; i++) {
            if(this.bit % 8 === 0) {
                this.bytes.push(0);
            }
            this.bytes[this.bytes.length - 1] = (this.bytes.at(-1) ?? 0) | (((value >>> i) & 1) << (this.bit % 8));
            this.bit += 1;
        }
    }

    /** A Huffman code of `count` bits, most significant first. */
    code(code: number, count: number): void {
        for(let i = count - 1; i >= 0; i--) {
            this.put(code >>> i, 1);
        }
    }

    /** Whole bytes, from the next byte boundary. */
    aligned(data: Iterable<number>): void {
        this.bytes.push(...data);
        this.bit = this.bytes.length * 8;
    }

    /** `data` as stored blocks; the last is the stream's last block when `last`. */
    stored(data: Uint8Array, last: boolean): void {
        for(let at = 0; at < data.length; at += STORED_MAX) {
            const block = data.subarray(at, at + STORED_MAX);
            this.put(last && at + STORED_MAX >= data.length ? 1 : 0, 1);
            this.put(0b00, 2);
            const len = block.length;
            this.aligned([len & 0xFF, len >>> 8, ~len & 0xFF, (~len >>> 8) & 0xFF]);
            for(const byte of block) {
                this.bytes.push(byte);
            }
            this.bit = this.bytes.length * 8;
        }
    }

    /** The stream as a zlib stream of `raw`, whose Adler-32 it ends with. */
    zlib(raw: Uint8Array): Uint8Array {
        let [a, b] = [1, 0];
        for(const byte of raw) {
            a = (a + byte) % 65_521;
            b = (b + a) % 65_521;
        }
        return new Uint8Array([0x78, 0x01, ...this.bytes, b >>> 8, b & 0xFF, a >>> 8, a & 0xFF]);
    }
}

/** `random` residuals for `rows` rows of `stride` bytes, each with a filter type byte of 0 to 4. */
export function randomRows(random: (count: number) => Uint8Array, stride: number, rows: number): Uint8Array {
    const raw = random(stride * rows);
    for(let at = 0; at < raw.length; at += stride) {
        raw[at] = (raw[at] ?? 0) % 5;
    }
    return raw;
}

/** `raw` as a zlib stream of stored blocks. */
export function storedZlib(raw: Uint8Array): Uint8Array {
    const bits = new Bits();
    bits.stored(raw, true);
    return bits.zlib(raw);
}

/**
 * The image data of a 5 × 20,624 RGB image (16-byte rows) and a zlib stream
 * of them whose back-references all reach exactly {@link DISTANCE} back: the
 * first 32,768 bytes stored, then a fixed-Huffman block of 1,152 copies of
 * 258 bytes from 32,768 back, so the data repeat every 32,768 bytes.
 */
export function furthestCopies(random: (count: number) => Uint8Array): { raw: Uint8Array, zlib: Uint8Array } {
    const first = randomRows(random, 16, DISTANCE / 16);
    const raw = new Uint8Array(16 * 20_624);
    for(let at = 0; at < raw.length; at += DISTANCE) {
        raw.set(first.subarray(0, raw.length - at), at);
    }
    const bits = new Bits();
    bits.stored(first, false);
    // The last block, fixed Huffman codes (BTYPE 01).
    bits.put(1, 1);
    bits.put(0b01, 2);
    for(let copied = DISTANCE; copied < raw.length; copied += LONGEST) {
        // Length code 285 (258 bytes): 8 bits, 1100_0101.
        bits.code(0b1100_0101, 8);
        // Distance code 29 (24,577 to 32,768): 5 bits, then 13 extra bits.
        bits.code(29, 5);
        bits.put(DISTANCE - 24_577, 13);
    }
    // End of block: code 256, 7 bits of 0.
    bits.code(0, 7);
    return { raw, zlib: bits.zlib(raw) };
}
