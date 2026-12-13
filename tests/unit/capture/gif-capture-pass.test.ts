import { beforeAll, describe, expect, it } from 'bun:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { DISTANCE, furthestCopies, randomRows, storedZlib } from '../../helpers/deflate';
import { decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { capturePassReference, changedRect, chunkTypes, encodePng, nearestColour, randomBytes, SAFARI_CAPTURE_CHUNKS, unfilterReference, zlibPng } from '../../helpers/png';
import { MAX_QUEUED_CAPTURE_BYTES } from '@/extension/capture/gif-stream';
import { loadWasmGifModule } from '@/extension/capture/gif-wasm';

/**
 * The encoder's capture pass (`enc_add_png`, `wasm/gif-encoder/src/capture.rs`)
 * in the module as built, with `+simd128`: the host's `cargo test` runs only
 * the scalar kernels, so these tests are where the SIMD kernels (RGB to RGBA,
 * the opacity check, the 2 × 2 box average, the row diff, the nearest-colour
 * search) are checked, against results computed here from their definitions.
 */

/** The module's exports these tests drive directly (`wasm/gif-encoder/src/lib.rs`). */
interface RawExports {
    memory:        WebAssembly.Memory
    enc_new:       (width: number, height: number, speed: number, maxBytes: number) => number
    enc_input_ptr: () => number
    enc_png_ptr:   (length: number) => number
    enc_add_png:   (length: number, scale: number, atCs: number) => number
}

const NO_LIMIT = 4_000_000_000;

/** The module's `ERR_PNG_FORMAT`. */
const PNG_FORMAT = 6;

/** The capture pass's inflater window (`WINDOW_BYTES` in `wasm/gif-encoder/src/png_file.rs`). */
const INFLATER_WINDOW_BYTES = 256 * 1024;

let wasm: Uint8Array<ArrayBuffer>;
let module: WebAssembly.Module;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
    module = new WebAssembly.Module(wasm);
}, GIF_WASM_BUILD_TIMEOUT_MS);

function raw(width: number, height: number): RawExports {
    const exports = new WebAssembly.Instance(module, {}).exports as unknown as RawExports;
    expect(exports.enc_new(width, height, 10, NO_LIMIT)).toBe(0);
    return exports;
}

/** Give the module `png` at `scale`; the status, and the frame the pass wrote (the module's input buffer). */
function addPng(exports: RawExports, png: Uint8Array, scale: number, frameBytes: number): { status: number, frame: Uint8Array } {
    const at = exports.enc_png_ptr(png.length);
    new Uint8Array(exports.memory.buffer, at, png.length).set(png);
    const status = exports.enc_add_png(png.length, scale, 0);
    return { status, frame: new Uint8Array(exports.memory.buffer, exports.enc_input_ptr(), frameBytes).slice() };
}

/** Random RGBA pixels, one in eight of them not fully opaque. */
function randomPixels(seed: number, width: number, height: number): Uint8Array {
    const pixels = randomBytes(seed)(width * height * 4);
    for(let i = 3; i < pixels.length; i += 4) {
        pixels[i] = (pixels[i] ?? 0) % 8 === 0 ? pixels[i] ?? 0 : 255;
    }
    return pixels;
}

/** A filter type picker that answers 0 … 4 at random (seeded), and differently each time it is asked. */
function randomFilters(seed: number): (y: number) => number {
    const random = randomBytes(seed);
    return () => (random(1)[0] ?? 0) % 5;
}

/**
 * `zlib` inflates (by node's zlib) to the image data `stored`, and the pass's
 * frame (k = 1) for it, in IDATs of 1, 7, 16,384 bytes and in one, is their
 * pixels.
 */
function decodesInIdatsOfAnySize(zlib: Uint8Array, stored: Uint8Array, width: number, height: number, channels: 3 | 4): void {
    expect(new Uint8Array(inflateSync(zlib))).toEqual(new Uint8Array(stored));
    const expected = capturePassReference(unfilterReference(stored, width, height, channels), width, height, 1, channels);
    for(const idatBytes of [1, 7, 16_384, zlib.length]) {
        const png = zlibPng(zlib, width, height, { channels, idatBytes });
        const { status, frame } = addPng(raw(width, height), png, 1, width * height * 4);
        expect(status).toBe(0);
        expect(frame).toEqual(expected);
    }
}

describe('the capture pass', () => {
    it('decodes, puts over black and box-averages exactly as defined, at every scale, for RGB and RGBA, at widths that leave SIMD tails', () => {
        let seed = 1;
        for(const k of [1, 2, 3]) {
            for(const channels of [3, 4] as const) {
                for(const width of [1, 2, 3, 5, 8, 17, 33]) {
                    for(const height of [1, 2, 7]) {
                        seed += 1;
                        const pixels = randomPixels(seed, width * k, height * k);
                        const exports = raw(width, height);
                        const png = encodePng(pixels, width * k, height * k, { channels, filter: randomFilters(seed) });
                        const { status, frame } = addPng(exports, png, k, width * height * 4);
                        expect(status).toBe(0);
                        expect(frame).toEqual(capturePassReference(pixels, width * k, height * k, k, channels));
                    }
                }
            }
        }
    });

    it('unfilters each filter type alone, on page-like rows (flat above, for Paeth\'s shortcut) and random ones, at widths that fill whole vectors and leave tails', () => {
        let seed = 100;
        for(const k of [1, 2, 3]) {
            for(const channels of [3, 4] as const) {
                for(const filter of [0, 1, 2, 3, 4]) {
                    for(const width of [1, 4, 5, 9, 16, 17, 31]) {
                        seed += 1;
                        const height = 3;
                        for(const pixels of [pageFrame(width * k, height * k, seed % 7), randomPixels(seed, width * k, height * k)]) {
                            const png = encodePng(pixels, width * k, height * k, { channels, filter: () => filter });
                            const { status, frame } = addPng(raw(width, height), png, k, width * height * 4);
                            expect(status).toBe(0);
                            expect(frame).toEqual(capturePassReference(pixels, width * k, height * k, k, channels));
                        }
                    }
                }
            }
        }
    });

    it('unfilters Paeth exactly for every left, above and above-left value drawn from a spread of bytes', () => {
        const values = [0, 1, 2, 3, 4, 17, 63, 64, 65, 126, 127, 128, 129, 130, 191, 192, 193, 200, 250, 251, 252, 253, 254, 255];
        const n = values.length;
        // Rows in pairs, a grey row (filter None) above a Paeth row. The grey row is every ordered
        // pair of the values side by side, so each pixel of the Paeth row sees every above-left and
        // above value; the Paeth row's three colour channels are one value each all along (the
        // pixel to the left), values g, g + 8 and g + 16 in pair g, so every left value is seen.
        const above = Array.from({ length: n * n }, (_, k) => [values[Math.floor(k / n)] ?? 0, values[k % n] ?? 0]).flat();
        const width = above.length;
        const height = 2 * Math.ceil(n / 3);
        const pixels = new Uint8Array(width * height * 4);
        for(let g = 0; g < height / 2; g++) {
            const left = [0, 8, 16].map(offset => values[(g + offset) % n] ?? 0);
            for(const [x, value] of above.entries()) {
                pixels.set([value, value, value, 255], (2 * g * width + x) * 4);
                pixels.set([...left, 255], ((2 * g + 1) * width + x) * 4);
            }
        }
        const png = encodePng(pixels, width, height, { filter: y => (y % 2 === 0 ? 0 : 4) });
        const { status, frame } = addPng(raw(width, height), png, 1, pixels.length);
        expect(status).toBe(0);
        expect(frame).toEqual(pixels);
    });

    it('writes the changed rectangle the reference diff finds, and every pixel in the nearest palette colour', () => {
        const [w, h] = [96, 60];
        const before = pageFrame(2 * w, 2 * h, 0);
        const after = new Uint8Array(before);
        const random = randomBytes(9);
        for(const [x, y] of [[17, 9], [150, 101], [40, 77]] as const) {
            after.set(random(3), (y * 2 * w + x) * 4);
        }
        const encoder = loadWasmGifModule(wasm).start({ width: w, height: h, quality: 10, maxBytes: NO_LIMIT });
        expect(encoder.addPng(encodePng(before, 2 * w, 2 * h), 2, 0)).toEqual({ added: true, fits: true });
        expect(encoder.addPng(encodePng(after, 2 * w, 2 * h), 2, 10)).toEqual({ added: true, fits: true });
        const gif = decodeGif(encoder.finish(20).gif);
        const first = capturePassReference(before, 2 * w, 2 * h, 2);
        const second = capturePassReference(after, 2 * w, 2 * h, 2);
        expect(gif.frames[1]).toMatchObject(changedRect(second, first, w) ?? {});
        const picture = gif.frames[0]?.picture ?? new Uint8Array(0);
        for(let p = 0; p < w * h; p++) {
            const rgb = [first[p * 4] ?? 0, first[p * 4 + 1] ?? 0, first[p * 4 + 2] ?? 0] as const;
            expect([picture[p * 3], picture[p * 3 + 1], picture[p * 3 + 2]]).toEqual(nearestColour(gif.palette, 255, rgb));
        }
    });

    it('refuses a PNG it does not take, saying why, and changes nothing', () => {
        const pixels = pageFrame(64, 40, 0);
        const encoder = loadWasmGifModule(wasm).start({ width: 32, height: 20, quality: 10, maxBytes: NO_LIMIT });
        // An ICC profile named "p", compressed (method 0).
        const profile = new Uint8Array([0x70, 0, 0, ...deflateSync(new Uint8Array(128))]);
        const profiled = encodePng(pixels, 64, 40, { chunks: [{ type: 'iCCP', data: profile }] });
        expect(encoder.addPng(profiled, 2, 0)).toEqual({ added: false, reason: expect.stringContaining('colour-managed') });
        expect(encoder.addPng(encodePng(pixels, 64, 40), 3, 0)).toEqual({ added: false, reason: expect.stringContaining('scale times') });
        expect(encoder.addPng(new Uint8Array([1, 2, 3]), 2, 0)).toEqual({ added: false, reason: 'the PNG is damaged or cut short' });
        expect(() => encoder.finish(10)).toThrow(/no frame was added/);
        expect(encoder.addPng(encodePng(pixels, 64, 40), 2, 0)).toEqual({ added: true, fits: true });
    });

    it('says a capture does not fit when it would take the GIF past its size limit', () => {
        const encoder = loadWasmGifModule(wasm).start({ width: 32, height: 20, quality: 10, maxBytes: 100 });
        expect(encoder.addPng(encodePng(pageFrame(64, 40, 0), 64, 40), 2, 0)).toEqual({ added: true, fits: false });
    });

    it('takes a capture laid out as Safari\'s are: 8-bit RGBA, IHDR sRGB eXIf IDAT IEND', () => {
        const pixels = randomPixels(77, 64, 40);
        const png = encodePng(pixels, 64, 40, { chunks: SAFARI_CAPTURE_CHUNKS });
        expect(chunkTypes(png)).toEqual(['IHDR', 'sRGB', 'eXIf', 'IDAT', 'IEND']);
        // Bit depth and colour type (6: RGBA), after the width and height in IHDR.
        expect([png[24], png[25]]).toEqual([8, 6]);
        const { status, frame } = addPng(raw(32, 20), png, 2, 32 * 20 * 4);
        expect(status).toBe(0);
        expect(frame).toEqual(capturePassReference(pixels, 64, 40, 2));
    });

    it('refuses an iCCP chunk by its presence, a malformed or huge one too, without inflating it', () => {
        const pixels = pageFrame(64, 40, 0);
        const exports = raw(32, 20);
        const before = exports.memory.buffer.byteLength;
        for(const data of [new Uint8Array([1, 2, 3, 4]), new Uint8Array([0x70, 0, 0, ...deflateSync(new Uint8Array(64 * 1024 * 1024 + 1))])]) {
            expect(addPng(exports, encodePng(pixels, 64, 40, { chunks: [{ type: 'iCCP', data }] }), 2, 32 * 20 * 4).status).toBe(PNG_FORMAT);
        }
        // Room for the PNGs themselves (tens of kilobytes), nothing for an inflated profile.
        expect(exports.memory.buffer.byteLength - before).toBeLessThan(1024 * 1024);
    });

    it('makes no room for a PNG over the capture queue\'s bound, refuses it through the wrapper, and goes on', () => {
        const exports = raw(32, 20);
        expect(exports.enc_png_ptr(MAX_QUEUED_CAPTURE_BYTES + 1)).toBe(0);
        expect(exports.enc_png_ptr(2 ** 31)).toBe(0);
        expect(exports.enc_png_ptr(2 ** 32 - 1)).toBe(0);
        expect(exports.enc_png_ptr(MAX_QUEUED_CAPTURE_BYTES)).not.toBe(0);
        expect(addPng(exports, encodePng(pageFrame(64, 40, 0), 64, 40), 2, 32 * 20 * 4).status).toBe(0);
        const encoder = loadWasmGifModule(wasm).start({ width: 32, height: 20, quality: 10, maxBytes: NO_LIMIT });
        expect(encoder.addPng(new Uint8Array(MAX_QUEUED_CAPTURE_BYTES + 1), 2, 0)).toEqual({
            added:  false,
            reason: `the PNG is over ${MAX_QUEUED_CAPTURE_BYTES.toLocaleString('en-US')} bytes, or memory could not grow to hold it`,
        });
        expect(encoder.addPng(encodePng(pageFrame(64, 40, 0), 64, 40), 2, 0)).toEqual({ added: true, fits: true });
    });

    it('refuses every cut-short PNG, answers every damaged one without a trap, and goes on', () => {
        const pixels = pageFrame(64, 40, 1);
        const png = encodePng(pixels, 64, 40);
        const encoder = loadWasmGifModule(wasm).start({ width: 32, height: 20, quality: 10, maxBytes: NO_LIMIT });
        for(let len = 0; len < png.length; len++) {
            expect(encoder.addPng(png.subarray(0, len), 2, len)).toEqual({ added: false, reason: 'the PNG is damaged or cut short' });
        }
        const outcomes = new Set<string>();
        for(let at = 8; at < png.length; at += 3) {
            const damaged = new Uint8Array(png);
            // 255 - b is never b.
            damaged[at] = 255 - (damaged[at] ?? 0);
            outcomes.add(JSON.stringify(encoder.addPng(damaged, 2, png.length + at)));
        }
        expect(outcomes).toContain(JSON.stringify({ added: false, reason: 'the PNG is damaged or cut short' }));
        expect(encoder.addPng(png, 2, 10 * png.length)).toEqual({ added: true, fits: true });
        expect(decodeGif(encoder.finish(10 * png.length + 10).gif).width).toBe(32);
    });

    it('copies a back-reference from the furthest distance across the inflater window\'s slide, in IDATs of any size', () => {
        const { raw: stored, zlib } = furthestCopies(randomBytes(24));
        // Past the window, so it slides with copies from 32 KiB back still to come, one in flight as it fills.
        expect(stored.length).toBeGreaterThan(INFLATER_WINDOW_BYTES);
        expect((INFLATER_WINDOW_BYTES - DISTANCE) % 258).not.toBe(0);
        decodesInIdatsOfAnySize(zlib, stored, 5, 20_624, 3);
    });

    it('keeps the row in progress when stored blocks cross the inflater window\'s slide, in IDATs of any size', () => {
        const random = randomBytes(25);
        // 22-byte rows do not fill the window exactly, so a row is in progress when it slides; with
        // 70,001-byte rows the part of a row not yet handed out is longer than the 32 KiB lookback.
        for(const [width, height, channels] of [[7, 13_000, 3], [17_500, 6, 4]] as const) {
            const stride = width * channels + 1;
            expect(stride * height).toBeGreaterThan(INFLATER_WINDOW_BYTES);
            expect(INFLATER_WINDOW_BYTES % stride).not.toBe(0);
            const stored = randomRows(random, stride, height);
            decodesInIdatsOfAnySize(storedZlib(stored), stored, width, height, channels);
        }
        expect(INFLATER_WINDOW_BYTES % 70_001).toBeGreaterThan(DISTANCE);
    });

    it('skips rows stored as in the capture before and writes the GIF that decoding every row writes, through edits, a scroll, other pixels, a refused capture, pixels decoded elsewhere and other formats', () => {
        const [w, h] = [40, 24];
        const a = pageFrame(2 * w, 2 * h, 1);
        // Channel c of input row y's pixel x (default the first's red) changed.
        const edit = (pixels: Uint8Array, y: number, x = 0, c = 0): Uint8Array<ArrayBuffer> => {
            const edited = new Uint8Array(pixels);
            const at = (y * 2 * w + x) * 4 + c;
            edited[at] = 255 - (edited[at] ?? 0);
            return edited;
        };
        // The last byte of a stored row: past the comparison's whole vectors.
        const [lastAlpha, lastBlue] = [edit(a, h, 2 * w - 1, 3), edit(a, h, 2 * w - 1, 2)];
        const tall = pageFrame(2 * w, 2 * h + 12, 2);
        const b = randomPixels(41, 2 * w, 2 * h);
        const edited = edit(edit(a, 0), 2 * h - 1);
        type Step = { pixels: Uint8Array, k: number, channels?: 3 | 4, refused?: true } | { frame: Uint8Array };
        const steps: Step[] = [
            ...[a, a, edit(a, 0), edit(a, h - 1), edit(a, h), edit(a, 2 * h - 1), edit(a, h, 2 * w - 1), a, lastAlpha, a].map(pixels => ({ pixels, k: 2 })),
            ...[edit(a, h, 2 * w - 1), a, lastBlue, a].map(pixels => ({ pixels, k: 2, channels: 3 as const })),
            ...[tall.subarray(0, 2 * w * 2 * h * 4), tall.subarray(6 * 2 * w * 4), tall.subarray(12 * 2 * w * 4)].map(pixels => ({ pixels, k: 2 })),
            { pixels: b, k: 2 }, { pixels: a, k: 2 }, { pixels: b, k: 2 }, { pixels: b, k: 2 },
            { pixels: edited, k: 2, refused: true }, { pixels: edited, k: 2 }, { pixels: edited, k: 2 },
            { frame: capturePassReference(b, 2 * w, 2 * h, 2) }, { pixels: edited, k: 2 }, { pixels: edited, k: 2 },
            { pixels: edited, k: 2, channels: 3 }, { pixels: edited, k: 2, channels: 3 },
            { pixels: pageFrame(w, h, 3), k: 1 }, { pixels: pageFrame(w, h, 3), k: 1 },
            { pixels: randomPixels(42, 3 * w, 3 * h), k: 3 }, { pixels: randomPixels(42, 3 * w, 3 * h), k: 3 },
        ];
        // The same filter type for a row every time (rows can be skipped), or one that changes every capture (none can).
        const encode = (shifting: boolean): { gif: Uint8Array, unchangedRows: number } => {
            const encoder = loadWasmGifModule(wasm).start({ width: w, height: h, quality: 10, maxBytes: NO_LIMIT });
            for(const [i, step] of steps.entries()) {
                if('frame' in step) {
                    expect(encoder.addFrame(step.frame, 10 * i)).toBe(true);
                    continue;
                }
                const { k, channels = 4, refused } = step;
                const shift = shifting ? i : 0;
                // An unknown filter type in the last row of a refused capture.
                const filter = (y: number): number => (refused === true && y === k * h - 1 ? 9 : (y + shift) % 5);
                const outcome = encoder.addPng(encodePng(step.pixels, k * w, k * h, { channels, filter }), k, 10 * i);
                expect(outcome).toEqual(refused === true ? { added: false, reason: 'the PNG is damaged or cut short' } : { added: true, fits: true });
            }
            return { gif: encoder.finish(10 * steps.length).gif, unchangedRows: encoder.stats().unchangedRows };
        };
        const kept = encode(false);
        const whole = encode(true);
        expect(kept.gif).toEqual(whole.gif);
        expect(whole.unchangedRows).toBe(0);
        expect(kept.unchangedRows).toBeGreaterThan(10 * h);
    });

    it('asks the PNG helper\'s filter picker once a row, so a picker that answers differently each time still encodes the pixels', () => {
        const [width, height] = [9, 12];
        const pixels = randomPixels(31, width, height);
        let asked = 0;
        const png = encodePng(pixels, width, height, {
            filter: () => {
                asked += 1;
                return asked % 5;
            },
        });
        expect(asked).toBe(height);
        const { status, frame } = addPng(raw(width, height), png, 1, width * height * 4);
        expect(status).toBe(0);
        expect(frame).toEqual(capturePassReference(pixels, width, height, 1));
    });
});
