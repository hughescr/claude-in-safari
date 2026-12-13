/* eslint-disable no-bitwise -- GIF is a binary format: LSB-first LZW codes */
import { describe, expect, it } from 'bun:test';
import { decodeGif } from '../../helpers/gif-decode';

/**
 * The test GIF decoder is strict, so a GIF the encoder writes is checked, not
 * just read: these GIFs are built by hand, one 2 × 1 image of a two-colour
 * global table (minimum code size 2: clear 4, end 5, first table code 6), its
 * LZW codes given one by one.
 */

/** Codes packed LSB first, each `[code, width]`, padded with zero bits. */
function packCodes(codes: readonly (readonly [number, number])[]): number[] {
    const bytes: number[] = [];
    let bits = 0;
    let count = 0;
    for(const [code, width] of codes) {
        bits |= code << count;
        count += width;
        while(count >= 8) {
            bytes.push(bits & 0xFF);
            bits >>= 8;
            count -= 8;
        }
    }
    if(count > 0) {
        bytes.push(bits & 0xFF);
    }
    return bytes;
}

/** A GIF of one 2 × 1 image whose LZW data are `data` (one sub-block), with minimum code size `minCodeSize`. */
function gif(data: readonly number[], minCodeSize = 2): Uint8Array {
    return Uint8Array.from([
        ...new TextEncoder().encode('GIF89a'),
        2, 0, 1, 0, 0x80, 0, 0,
        0, 0, 0, 255, 255, 255,
        0x2C, 0, 0, 0, 0, 2, 0, 1, 0, 0,
        minCodeSize, data.length, ...data, 0,
        0x3B,
    ]);
}

/** The two pixels: index 1, then 0. */
const PIXELS: readonly (readonly [number, number])[] = [[4, 3], [1, 3], [0, 3]];

describe('the test GIF decoder', () => {
    it('reads a GIF whose codes end with the end-of-information code', () => {
        const decoded = decodeGif(gif(packCodes([...PIXELS, [5, 3]])));
        expect([...decoded.frames[0]?.picture ?? []]).toEqual([255, 255, 255, 0, 0, 0]);
    });

    it('refuses codes that end with a clear code in place of the end-of-information code', () => {
        // The padding after the clear reads as a pixel past the image.
        expect(() => decodeGif(gif(packCodes([...PIXELS, [4, 3]])))).toThrow(/beyond the image/);
        // Clears to the last bit of the last byte.
        const clears = Array.from({ length: 5 }, (): readonly [number, number] => [4, 3]);
        expect(() => decodeGif(gif(packCodes([...PIXELS, ...clears])))).toThrow(/no end-of-information code/);
    });

    it('refuses codes that run out with no end-of-information code', () => {
        // Eight codes of three bits (three whole bytes), the image's two pixels
        // in literals after clears.
        const codes: (readonly [number, number])[] = [[4, 3], [1, 3], [4, 3], [0, 3], [4, 3], [4, 3], [4, 3], [4, 3]];
        expect(() => decodeGif(gif(packCodes(codes)))).toThrow(/no end-of-information code/);
    });

    it('refuses data after the end-of-information code', () => {
        expect(() => decodeGif(gif([...packCodes([...PIXELS, [5, 3]]), 0]))).toThrow(/go on after/);
        // Bits set in the padding of the last byte. This asserts the zero
        // padding this encoder writes, its canonical output; GIF89a does not
        // require that padding to be zero, so a reader that ignores it would
        // accept this GIF.
        expect(() => decodeGif(gif(packCodes([...PIXELS, [5, 3], [1, 1]])))).toThrow(/go on after/);
    });

    it('refuses pixels beyond the image', () => {
        expect(() => decodeGif(gif(packCodes([...PIXELS, [1, 3], [5, 3]])))).toThrow(/beyond the image/);
    });

    it('refuses a code past the table\'s next one, and a table code with no code before it', () => {
        // After 1 the next code is 6; 7 is past it.
        expect(() => decodeGif(gif(packCodes([[4, 3], [1, 3], [7, 3], [5, 3]])))).toThrow(/past the table's next code/);
        expect(() => decodeGif(gif(packCodes([[4, 3], [6, 3], [5, 3]])))).toThrow(/past the table's next code/);
    });

    it('reads the code equal to the table\'s next one as the string before it and its first index', () => {
        const twoOnes = decodeGif(gif(packCodes([[4, 3], [1, 3], [1, 3], [5, 3]])));
        expect([...twoOnes.frames[0]?.picture ?? []]).toEqual([255, 255, 255, 255, 255, 255]);
        // After 1, code 6 (the next) is "1 1": with the 1 before it, three
        // pixels, one more than the image has.
        expect(() => decodeGif(gif(packCodes([[4, 3], [1, 3], [6, 3], [5, 3]])))).toThrow(/beyond the image/);
    });

    it('refuses a minimum code size of 1', () => {
        // Refused before the table is built, so the data do not matter here.
        expect(() => decodeGif(gif(packCodes([...PIXELS, [5, 3]]), 1))).toThrow(/minimum code size 1 is outside 2 to 8/);
    });

    it('refuses a minimum code size of 9', () => {
        expect(() => decodeGif(gif(packCodes([...PIXELS, [5, 3]]), 9))).toThrow(/minimum code size 9 is outside 2 to 8/);
    });

    it('refuses a colour index past the colour table', () => {
        // The table has two entries, so index 2 is the first past it.
        expect(() => decodeGif(gif(packCodes([[4, 3], [2, 3], [0, 3], [5, 3]])))).toThrow(/colour index 2 is past the colour table's 2 entries/);
    });
});
