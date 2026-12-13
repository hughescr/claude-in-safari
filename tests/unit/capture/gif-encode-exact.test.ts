import { beforeAll, describe, expect, it } from 'bun:test';
import { type DecodedGifFrame, decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { loadWasmGifModule } from '@/extension/capture/gif-wasm';

/**
 * The encode side of the GIF encoder module as built, checked pixel by pixel.
 * Every pixel a frame changes shows the colour of the frame's palette (its own
 * table, else the global one) nearest to it, the lowest index among equals;
 * every other pixel shows what it showed before. That holds whichever pixels
 * the encoder writes transparent because the GIF already shows their colour,
 * so it checks, in the module's WebAssembly SIMD build, the colour cells'
 * scoring, the map of changed pixels and the LZW encoder's run scan, which the
 * crate's own tests run only in their scalar versions.
 */

const W = 203;
const H = 121;

/** No test GIF reaches it. */
const NO_LIMIT = 4_000_000_000;

/** Index 255 is the transparent index, never a colour. */
const COLOURS = 255;

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

/** A deterministic generator (xorshift32). */
function random(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state ^ (state << 13)) >>> 0; // eslint-disable-line no-bitwise -- xorshift
        state = (state ^ (state >>> 17)) >>> 0; // eslint-disable-line no-bitwise -- xorshift
        state = (state ^ (state << 5)) >>> 0; // eslint-disable-line no-bitwise -- xorshift
        return state;
    };
}

/** `frame` with its rows moved up by `rows`, the bottom filled from `fill`. */
function scrolled(frame: Uint8Array, rows: number, fill: Uint8Array): Uint8Array {
    const out = Uint8Array.from(fill);
    out.set(frame.subarray(rows * W * 4));
    return out;
}

/** `frame` with random colours in the rectangle `x0, y0, w, h`. */
function noisy(frame: Uint8Array, [x0, y0, w, h]: readonly [number, number, number, number], seed: number): Uint8Array {
    const out = Uint8Array.from(frame);
    const draw = random(seed);
    for(let y = y0; y < y0 + h; y++) {
        for(let x = x0; x < x0 + w; x++) {
            out.set([draw() % 256, draw() % 256, draw() % 256], (y * W + x) * 4);
        }
    }
    return out;
}

/** `frame` one level brighter in red wherever it can be. */
function nudged(frame: Uint8Array): Uint8Array {
    const out = Uint8Array.from(frame);
    for(let i = 0; i < out.length; i += 4) {
        out[i] = Math.min(255, (out[i] ?? 0) + 1);
    }
    return out;
}

/** `frame` with the rectangle `x0, y0, w, h` all one colour. */
function painted(frame: Uint8Array, [x0, y0, w, h]: readonly [number, number, number, number], rgb: readonly [number, number, number]): Uint8Array {
    const out = Uint8Array.from(frame);
    for(let y = y0; y < y0 + h; y++) {
        for(let x = x0; x < x0 + w; x++) {
            out.set(rgb, (y * W + x) * 4);
        }
    }
    return out;
}

/** `frame` with the rows `y0` to `y0 + h` all one colour: long runs of one index. */
function band(frame: Uint8Array, y0: number, h: number, rgb: readonly [number, number, number]): Uint8Array {
    const out = Uint8Array.from(frame);
    for(let i = y0 * W; i < (y0 + h) * W; i++) {
        out.set(rgb, i * 4);
    }
    return out;
}

/** The colour of `palette` (its first 255 entries) nearest to `rgba[at]`, the lowest index among equals. */
function nearest(palette: Uint8Array, rgba: Uint8Array, at: number): number[] {
    let best = 0;
    let least = Number.POSITIVE_INFINITY;
    for(let i = 0; i < COLOURS; i++) {
        let distance = 0;
        for(let c = 0; c < 3; c++) {
            distance += ((palette[i * 3 + c] ?? 0) - (rgba[at * 4 + c] ?? 0)) ** 2;
        }
        if(distance < least) {
            [best, least] = [i, distance];
        }
    }
    return [...palette.subarray(best * 3, best * 3 + 3)];
}

/** Whether pixel `at` of `now` differs from `before` (any of its four bytes). */
function changed(now: Uint8Array, before: Uint8Array | undefined, at: number): boolean {
    return before === undefined || [0, 1, 2, 3].some(c => now[at * 4 + c] !== before[at * 4 + c]);
}

/** The pixels of `frame`'s picture that are not what the module should show, as `[pixel, shown, wanted]`. */
function wrongPixels(frame: DecodedGifFrame, input: Uint8Array, before: Uint8Array | undefined, shownBefore: Uint8Array | undefined): unknown[] {
    const wrong: unknown[] = [];
    const memo = new Map<string, number[]>();
    for(let at = 0; at < W * H; at++) {
        const shown = [...frame.picture.subarray(at * 3, at * 3 + 3)];
        let wanted = [...shownBefore?.subarray(at * 3, at * 3 + 3) ?? []];
        if(changed(input, before, at)) {
            const key = input.subarray(at * 4, at * 4 + 3).join(',');
            wanted = memo.get(key) ?? nearest(frame.palette, input, at);
            memo.set(key, wanted);
        }
        if(shown.join(',') !== wanted.join(',') && wrong.length < 5) {
            wrong.push([at, shown, wanted]);
        }
    }
    return wrong;
}

/** When each frame starts: the sum of the delays of the frames before it (hundredths). */
function frameStarts(frames: readonly DecodedGifFrame[]): number[] {
    let start = 0;
    return frames.map((frame) => {
        const at = start;
        start += frame.delayCs;
        return at;
    });
}

/**
 * A `width × height` change from one grey to another one level redder,
 * with whole columns pure red where `stripe(x)`: the frames the sample once
 * missed, as RGBA.
 */
function greyThenRedStripes(width: number, height: number, stripe: (x: number) => boolean): [Uint8Array, Uint8Array] {
    const grey = new Uint8Array(width * height * 4);
    const next = new Uint8Array(width * height * 4);
    // Little-endian RGBA words.
    new Uint32Array(grey.buffer).fill(0xFF_55_55_55);
    const row = Uint32Array.from({ length: width }, (_, x) => (stripe(x) ? 0xFF_00_00_FF : 0xFF_55_55_56));
    const words = new Uint32Array(next.buffer);
    for(let y = 0; y < height; y++) {
        words.set(row, y * width);
    }
    return [grey, next];
}

/** The RGB of `rgba`. */
function rgbOf(rgba: Uint8Array): Uint8Array {
    return rgba.filter((_, i) => i % 4 !== 3);
}

/** The encoder's `LOCAL_PALETTE_MSE` (`stream.rs`). */
const LOCAL_PALETTE_MSE = 36;

/** The encoder's `FAR_ERROR` and `FAR_PIXELS` (`patch.rs`): a palette that is good enough leaves at most 16 pixels whose squared error is above 3 × 64². */
const FAR_ERROR = 3 * 64 * 64;
const FAR_PIXELS = 16;

/** Each pixel of `rgba` as its nearest colour in `palette` (RGB). */
function inPalette(palette: Uint8Array, rgba: Uint8Array): Uint8Array {
    const out = new Uint8Array(rgba.length / 4 * 3);
    const pixels = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length / 4);
    const memo = new Map<number, number[]>();
    for(const [at, key] of pixels.entries()) {
        const colour = memo.get(key) ?? nearest(palette, rgba, at);
        memo.set(key, colour);
        out[at * 3] = colour[0] ?? 0;
        out[at * 3 + 1] = colour[1] ?? 0;
        out[at * 3 + 2] = colour[2] ?? 0;
    }
    return out;
}

/**
 * Whether `palette` is good enough for `rgba` (every pixel changed), each pixel as its nearest colour: a mean squared error per
 * channel within {@link LOCAL_PALETTE_MSE}, and at most {@link FAR_PIXELS} pixels whose squared error is above {@link FAR_ERROR}.
 */
function goodEnough(palette: Uint8Array, rgba: Uint8Array): boolean {
    const shown = inPalette(palette, rgba);
    let total = 0;
    let far = 0;
    for(let at = 0; at < rgba.length / 4; at++) {
        let error = 0;
        for(let c = 0; c < 3; c++) {
            error += ((rgba[at * 4 + c] ?? 0) - (shown[at * 3 + c] ?? 0)) ** 2;
        }
        total += error;
        far += error > FAR_ERROR ? 1 : 0;
    }
    return total / (rgba.length / 4 * 3) <= LOCAL_PALETTE_MSE && far <= FAR_PIXELS;
}

describe('the GIF encoder module, pixel by pixel', () => {
    /**
     * A change of two colours whose red the first frame's palette lacks: when
     * the global palette is not good enough for the changed pixels (computed
     * here from the GIF's global table: a mean squared error per channel above
     * 36, or more than 16 pixels farther than 3 × 64², which a one-pixel red
     * column already is), the frame gets a palette of exactly its colours,
     * however its columns line up with the sample the palette is predicted
     * from, and its picture is the input's, every pixel exact; when it is, the
     * frame is in the global palette, each pixel its nearest colour. Either
     * way the second frame is written and shown for its time.
     */
    it('writes two-colour changes exactly, stripes that line up with the sample included', () => {
        const fourteen = (x: number): boolean => x >= 70 && (x - 70) % 158 < 80 && x < 70 + 14 * 158;
        const cases: [number, number, (x: number) => boolean][] = [
            [2208, 1238, fourteen],
            [358, 180, x => x >= 13 && x < 17],
            [720, 200, x => x >= 204 && x < 210],
            [1920, 1080, x => x === 711],
            [179, 180, x => x === 7],
        ];
        for(const period of [2, 7, 167, 333]) {
            for(const [width, height] of [[513, 252], [2056, 1238]] as const) {
                cases.push([width, height, x => x % period === 1]);
            }
        }
        for(const [width, height, stripe] of cases) {
            const [grey, next] = greyThenRedStripes(width, height, stripe);
            const encoder = loadWasmGifModule(wasm).start({ width, height, quality: 10, maxBytes: NO_LIMIT });
            expect(encoder.addFrame(grey, 0)).toBe(true);
            expect(encoder.addFrame(next, 100)).toBe(true);
            const gif = decodeGif(encoder.finish(200).gif);
            const delays = gif.frames.map(frame => frame.delayCs);
            const last = gif.frames.at(-1);
            const local = !goodEnough(gif.palette, next);
            const want = local ? rgbOf(next) : inPalette(gif.palette, next);
            const exact = last !== undefined && Buffer.compare(last.picture, want) === 0;
            // In the global palette every changed pixel may show the colour
            // already shown (red's nearest colour can be the grey): the
            // frame is then folded into the first.
            const folded = !local && delays.length === 1 && delays[0] === 200;
            expect({ width, height, delays: folded ? [100, 100] : delays, local: last?.localPalette === true && !folded, exact })
                .toEqual({ width, height, delays: [100, 100], local, exact: true });
        }
    }, 60_000);

    it('shows each changed pixel as its palette\'s nearest colour and every other pixel as before', () => {
        const page = pageFrame(W, H, 0);
        const next = pageFrame(W, H, 1);
        const scroll = scrolled(next, 9, pageFrame(W, H, 2));
        const noise = noisy(scroll, [20, 30, 120, 60], 7);
        const inputs = [
            page,
            next,
            scroll,
            noise,
            nudged(noise),
            band(nudged(noise), 40, 70, [250, 250, 248]),
            pageFrame(W, H, 3),
            // Colours the global palette writes as it wrote them: shown already.
            nudged(pageFrame(W, H, 3)),
            band(nudged(nudged(pageFrame(W, H, 3))), 100, 3, [13, 110, 253]),
        ];
        const encoder = loadWasmGifModule(wasm).start({ width: W, height: H, quality: 10, maxBytes: NO_LIMIT });
        for(const [k, input] of inputs.entries()) {
            expect(encoder.addFrame(input, 10 * k)).toBe(true);
        }
        const gif = decodeGif(encoder.finish(10 * inputs.length).gif);
        expect(gif.frames.some(frame => frame.localPalette)).toBe(true);
        // Which input each frame shows, from the GIF alone: input k is
        // captured at 10 k, and a frame starts when the frames before it end;
        // an input no frame starts at was folded into the frame before.
        const starts = frameStarts(gif.frames);
        expect(starts.every(start => start % 10 === 0 && start < 10 * inputs.length)).toBe(true);
        for(const [j, frame] of gif.frames.entries()) {
            const k = (starts[j] ?? 0) / 10;
            const input = inputs[k] ?? new Uint8Array(0);
            const wrong = wrongPixels(frame, input, inputs[k - 1], gif.frames[j - 1]?.picture);
            expect({ frame: k, wrong }).toEqual({ frame: k, wrong: [] });
        }
        // The last frame's nudged rows keep the colours shown: they are not
        // written, and the frame starts at the band.
        expect(gif.frames.at(-1)?.top).toBeGreaterThan(0);
    });

    /**
     * A two-colour panel the global palette lacks comes in a palette of exactly
     * its colours; the panel with its colours swapped, each a level off, and a
     * few dark pixels nearest neither (but nearer the table's unused entries,
     * were they black), comes in that palette again, carried: each changed
     * pixel shows its nearest colour of it. Then a colour it cannot show makes
     * a new palette, written exactly.
     */
    it('writes a frame in the carried palette, each changed pixel its nearest colour, and a novel colour in a new one', () => {
        const page = pageFrame(W, H, 0);
        const red = [220, 30, 40] as const;
        const green = [20, 160, 60] as const;
        const panel = painted(painted(page, [10, 10, 60, 30], red), [100, 50, 50, 30], green);
        const swapped = painted(painted(painted(panel, [10, 10, 60, 30], [21, 161, 60]), [100, 50, 50, 30], [221, 31, 40]), [12, 12, 2, 2], [12, 12, 12]);
        const novel = painted(swapped, [150, 90, 40, 20], [255, 0, 255]);
        const inputs = [page, panel, swapped, novel];
        const encoder = loadWasmGifModule(wasm).start({ width: W, height: H, quality: 10, maxBytes: NO_LIMIT });
        const written: { localPalettes: number, carriedPalettes: number }[] = [];
        for(const [k, input] of inputs.entries()) {
            expect(encoder.addFrame(input, 10 * k)).toBe(true);
            const { localPalettes, carriedPalettes } = encoder.stats();
            written.push({ localPalettes, carriedPalettes });
        }
        expect(written).toEqual([
            { localPalettes: 0, carriedPalettes: 0 },
            { localPalettes: 1, carriedPalettes: 0 },
            { localPalettes: 2, carriedPalettes: 1 },
            { localPalettes: 3, carriedPalettes: 1 },
        ]);
        const gif = decodeGif(encoder.finish(10 * inputs.length).gif);
        expect(gif.frames.map(frame => frame.localPalette)).toEqual([false, true, true, true]);
        for(const [k, frame] of gif.frames.entries()) {
            const wrong = wrongPixels(frame, inputs[k] ?? new Uint8Array(0), inputs[k - 1], gif.frames[k - 1]?.picture);
            expect({ frame: k, wrong }).toEqual({ frame: k, wrong: [] });
        }
        const dark = 12 * W + 12;
        expect([...gif.frames[2]?.picture.subarray(dark * 3, dark * 3 + 3) ?? []]).toEqual([...green]);
        const magenta = 100 * W + 160;
        expect([...gif.frames[3]?.picture.subarray(magenta * 3, magenta * 3 + 3) ?? []]).toEqual([255, 0, 255]);
    });
});

/** `total` RGBA pixels, pixel `i` opaque `colour(i)`. */
function opaquePixels(total: number, colour: (i: number) => readonly number[]): Uint8Array {
    const out = new Uint8Array(total * 4);
    for(let i = 0; i < total; i++) {
        out.set([...colour(i), 255], i * 4);
    }
    return out;
}

/** A `width × height` page of blue-grey shades along a line, each 0 to 2 bluer: more colours than a palette holds, which one fits closely. */
function shadedPage(width: number, height: number, seed: number): Uint8Array {
    const draw = random(seed);
    return opaquePixels(width * height, (i) => {
        const t = ((i % width) + Math.floor(i / width)) % 160;
        return [40 + t, 40 + t, 60 + t + (draw() % 3)];
    });
}

/** Exactly 255 colours, `[k, k, 128]` for each `k` below 255, over `total` pixels in turn. */
function every255(total: number): Uint8Array {
    return opaquePixels(total, (i) => {
        const k = i % 255;
        return [k, k, 128];
    });
}

/**
 * The pixels the decision sample takes of a change of 32,768 pixels: one of each pair (a stride of 2), the one SplitMix64's hash of
 * the pair's number picks (`stratum_offset` in `stream.rs`).
 */
function pairsSampled(total: number): Set<number> {
    const sampled = new Set<number>();
    const mask = 0xFF_FF_FF_FF_FF_FF_FF_FFn;
    for(let pair = 0; pair < total / 2; pair++) {
        let z = (BigInt(pair) + 0x9E_37_79_B9_7F_4A_7C_15n) & mask; // eslint-disable-line no-bitwise -- SplitMix64
        z = ((z ^ (z >> 30n)) * 0xBF_58_47_6D_1C_E4_E5_B9n) & mask; // eslint-disable-line no-bitwise -- SplitMix64
        z = ((z ^ (z >> 27n)) * 0x94_D0_49_BB_13_31_11_EBn) & mask; // eslint-disable-line no-bitwise -- SplitMix64
        sampled.add(2 * pair + Number((z ^ (z >> 31n)) >> 63n)); // eslint-disable-line no-bitwise -- SplitMix64
    }
    return sampled;
}

/** The reviewed reproduction's last frame at pixel `i`: `count` reds a level up, near-white the sample does not take, else grey 129. */
function lastOfReproduction(i: number, count: number, sampled: Set<number>): readonly number[] {
    if(i < 2 * count && sampled.has(i)) {
        return [255, 0, 0];
    }
    return i >= 512 && i < 632 && !sampled.has(i) ? [254, 254, 254] : [129, 129, 129];
}

describe('far pixels and patched palettes, in the module as built', () => {
    /**
     * The reviewed reproductions at 256 × 128: a grey ramp; grey 128 with
     * `count` reds where the sample looks (a palette of the two, carried);
     * then the reds a level up, 60 near-white pixels where it does not, and
     * the rest grey 129. The carried palette meets the mean rule but leaves
     * the near-white pixels far from their colour, so it is not written: the
     * frame is written exactly, and not folded.
     */
    it('writes the far pixels a mean once hid exactly, folding no frame', () => {
        const [width, height] = [256, 128];
        const total = width * height;
        const sampled = pairsSampled(total);
        for(const count of [50, 100]) {
            const frames = [
                opaquePixels(total, i => [i % 256, i % 256, i % 256]),
                opaquePixels(total, i => (i < 2 * count && sampled.has(i) ? [254, 0, 0] : [128, 128, 128])),
                opaquePixels(total, i => lastOfReproduction(i, count, sampled)),
            ];
            const encoder = loadWasmGifModule(wasm).start({ width, height, quality: 10, maxBytes: NO_LIMIT });
            for(const [k, frame] of frames.entries()) {
                expect(encoder.addFrame(frame, 10 * k)).toBe(true);
            }
            const gif = decodeGif(encoder.finish(30).gif);
            const exact = Buffer.compare(gif.frames.at(-1)?.picture ?? new Uint8Array(0), rgbOf(frames[2] ?? new Uint8Array(0))) === 0;
            expect({ count, delays: gif.frames.map(frame => frame.delayCs), exact }).toEqual({ count, delays: [10, 10, 10], exact: true });
        }
    });

    /**
     * A page of more colours than a palette holds, then itself a level redder
     * with a red and a green badge it lacks: the global palette patched in
     * entries the frame does not use. Then exactly 255 colours (an exact
     * palette, carried), then those a level redder with a red block: the
     * carried palette, every entry used, patched by a merge. Each changed
     * pixel shows its nearest colour of the frame's palette, every other pixel
     * what it showed, and the badges are exact.
     */
    it('writes frames in patched palettes, each changed pixel its nearest colour of them', () => {
        const page = shadedPage(W, H, 3);
        const badges = painted(painted(nudged(page), [10, 10, 6, 4], [255, 0, 0]), [60, 40, 3, 3], [0, 200, 0]);
        const all = every255(W * H);
        const merge = painted(nudged(all), [100, 50, 5, 5], [255, 0, 0]);
        const inputs = [page, badges, all, merge];
        const encoder = loadWasmGifModule(wasm).start({ width: W, height: H, quality: 10, maxBytes: NO_LIMIT });
        const written: { localPalettes: number, patchedPalettes: number }[] = [];
        for(const [k, input] of inputs.entries()) {
            expect(encoder.addFrame(input, 10 * k)).toBe(true);
            const { localPalettes, patchedPalettes } = encoder.stats();
            written.push({ localPalettes, patchedPalettes });
        }
        expect(written).toEqual([
            { localPalettes: 0, patchedPalettes: 0 },
            { localPalettes: 1, patchedPalettes: 1 },
            { localPalettes: 2, patchedPalettes: 1 },
            { localPalettes: 3, patchedPalettes: 2 },
        ]);
        const gif = decodeGif(encoder.finish(10 * inputs.length).gif);
        for(const [k, frame] of gif.frames.entries()) {
            const wrong = wrongPixels(frame, inputs[k] ?? new Uint8Array(0), inputs[k - 1], gif.frames[k - 1]?.picture);
            expect({ frame: k, wrong }).toEqual({ frame: k, wrong: [] });
        }
        for(const [frame, at, rgb] of [[1, 11 * W + 12, [255, 0, 0]], [1, 41 * W + 61, [0, 200, 0]], [3, 52 * W + 102, [255, 0, 0]]] as const) {
            expect([...gif.frames[frame]?.picture.subarray(at * 3, at * 3 + 3) ?? []]).toEqual([...rgb]);
        }
    });

    /**
     * A red column one pixel wide on a 1920 × 1080 page of more colours than
     * a palette holds, which changes by a level everywhere: its 1,080 pixels
     * are diluted under the mean rule in the global palette, which has no
     * red, but are far from every colour of it, so the global palette is
     * patched with the red, and every pixel of the column is pure red.
     */
    it('keeps a red column one pixel wide red on a page that changes everywhere', () => {
        const [width, height] = [1920, 1080];
        const page = shadedPage(width, height, 5);
        const next = nudged(page);
        for(let y = 0; y < height; y++) {
            next.set([255, 0, 0, 255], (y * width + 1000) * 4);
        }
        const encoder = loadWasmGifModule(wasm).start({ width, height, quality: 10, maxBytes: NO_LIMIT });
        expect(encoder.addFrame(page, 0)).toBe(true);
        expect(encoder.addFrame(next, 10)).toBe(true);
        expect(encoder.stats().patchedPalettes).toBe(1);
        const picture = decodeGif(encoder.finish(20).gif).frames.at(-1)?.picture ?? new Uint8Array(0);
        const column = Array.from({ length: height }, (_, y) => [...picture.subarray((y * width + 1000) * 3, (y * width + 1000) * 3 + 3)].join(','));
        expect(new Set(column)).toEqual(new Set(['255,0,0']));
    }, 60_000);
});
