import { beforeAll, describe, expect, it } from 'bun:test';
import { decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { capturePassReference, encodePng, nearestColour } from '../../helpers/png';
import { loadWasmGifModule } from '@/extension/capture/gif-wasm';

/**
 * The module as built, from captures' PNGs to the GIF's pictures: the capture
 * pass (decode, box average, row skip) and the encoder (palette choice,
 * nearest colour, pixels already shown written transparent, LZW) together.
 * Every frame's picture is what the definitions give: each GIF pixel the mean
 * of its 2 × 2 block, a pixel that changed since the frame before shown as its
 * frame palette's nearest colour, every other pixel as before; a frame folded
 * into the one before changes no colour shown.
 */

const W = 120;
const H = 80;
const K = 2;

/** No test GIF reaches it. */
const NO_LIMIT = 4_000_000_000;

/** Index 255 is the transparent index, never a colour. */
const COLOURS = 255;

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

/** A photo-like capture: smooth gradients and noise, far more than 255 colours. */
function photo(seed: number): Uint8Array<ArrayBuffer> {
    const [width, height] = [K * W, K * H];
    const out = new Uint8Array(width * height * 4);
    let state = seed;
    for(let i = 0; i < width * height; i++) {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        const [x, y, noise] = [i % width, Math.floor(i / width), state % 23];
        out.set([(x + noise) % 256, (y * 2 + noise) % 256, ((x + y) * 3 + noise) % 256, 255], i * 4);
    }
    return out;
}

/** `capture` with its rows moved up by `rows`, the bottom from `fill`. */
function scrolled(capture: Uint8Array, rows: number, fill: Uint8Array): Uint8Array<ArrayBuffer> {
    const out = Uint8Array.from(fill);
    out.set(capture.subarray(rows * K * W * 4));
    return out;
}

/** `capture` with its left half from `other`. */
function mixed(capture: Uint8Array, other: Uint8Array): Uint8Array<ArrayBuffer> {
    const out = Uint8Array.from(capture);
    for(let y = 0; y < K * H; y++) {
        const start = y * K * W * 4;
        out.set(other.subarray(start, start + K * W * 2), start);
    }
    return out;
}

/** `capture` one level brighter in red wherever it can be. */
function nudged(capture: Uint8Array): Uint8Array<ArrayBuffer> {
    const out = Uint8Array.from(capture);
    for(let i = 0; i < out.length; i += 4) {
        out[i] = Math.min(255, (out[i] ?? 0) + 1);
    }
    return out;
}

/**
 * `capture` with the red of each 2 × 2 block one level up where `palette`
 * (the GIF's global one) writes the block's mean as it wrote it before:
 * changed pixels, none of which changes a colour the GIF shows.
 */
function unshowable(capture: Uint8Array, palette: Uint8Array): Uint8Array<ArrayBuffer> {
    const out = Uint8Array.from(capture);
    const reference = capturePassReference(capture, K * W, K * H, K);
    for(let at = 0; at < W * H; at++) {
        const rgb: [number, number, number] = [reference[at * 4] ?? 0, reference[at * 4 + 1] ?? 0, reference[at * 4 + 2] ?? 0];
        const up: [number, number, number] = [rgb[0] + 1, rgb[1], rgb[2]];
        const written = nearestColour(palette, COLOURS, rgb);
        const close = written.every((value, c) => Math.abs(value - (up[c] ?? 0)) <= 3);
        if(rgb[0] < 255 && close && nearestColour(palette, COLOURS, up).join(',') === written.join(',')) {
            const [x, y] = [(at % W) * K, Math.floor(at / W) * K];
            for(const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
                const i = ((y + dy) * K * W + x + dx) * 4;
                out[i] = (out[i] ?? 0) + 1;
            }
        }
    }
    return out;
}

/** `capture` with one input row's first pixel inverted. */
function edited(capture: Uint8Array, y: number): Uint8Array<ArrayBuffer> {
    const out = Uint8Array.from(capture);
    out.set([255 - (out[y * K * W * 4] ?? 0)], y * K * W * 4);
    return out;
}

/** The pixels of `picture` that are not `wanted` at the GIF pixels of `reference` that changed since `before` (else `shownBefore`), as `[pixel, shown, wanted]`. */
function wrongPixels(picture: Uint8Array, palette: Uint8Array, reference: Uint8Array, before: Uint8Array | undefined, shownBefore: Uint8Array | undefined): unknown[] {
    const wrong: unknown[] = [];
    for(let at = 0; at < W * H && wrong.length < 5; at++) {
        const changed = before === undefined || [0, 1, 2, 3].some(c => reference[at * 4 + c] !== before[at * 4 + c]);
        const rgb: [number, number, number] = [reference[at * 4] ?? 0, reference[at * 4 + 1] ?? 0, reference[at * 4 + 2] ?? 0];
        const wanted = changed ? nearestColour(palette, COLOURS, rgb) : [...shownBefore?.subarray(at * 3, at * 3 + 3) ?? []];
        const shown = [...picture.subarray(at * 3, at * 3 + 3)];
        if(shown.join(',') !== wanted.join(',')) {
            wrong.push([at, shown, wanted]);
        }
    }
    return wrong;
}

describe('the GIF encoder module, from capture PNGs to pictures', () => {
    it('shows every frame of edits, a scroll, a photo, a mix, a re-encoded and an unshowable capture as the definitions do, with rows kept or not', () => {
        const page = pageFrame(K * W, K * H, 0);
        const edit = pageFrame(K * W, K * H, 1);
        const scroll = scrolled(edit, 18, pageFrame(K * W, K * H, 2));
        const picture = photo(7);
        const mix = mixed(scroll, photo(8));
        // The global palette is learned from the first capture alone.
        const first = loadWasmGifModule(wasm).start({ width: W, height: H, quality: 10, maxBytes: NO_LIMIT });
        expect(first.addPng(encodePng(page, K * W, K * H), K, 0)).toEqual({ added: true, fits: true });
        const global = decodeGif(first.finish(10).gif).palette;
        const captures: Uint8Array<ArrayBuffer>[] = [
            page,
            edit,
            // Changes no colour shown: folded; the capture after it is compared with it.
            unshowable(edit, global),
            scroll,
            picture,
            // The same pixels again (stored the same, or re-encoded below).
            picture,
            mix,
            edited(mix, 5),
            // Changes the palette may not show, then a real one after them.
            nudged(edited(mix, 5)),
            edited(nudged(edited(mix, 5)), K * H - 1),
        ];
        // The same filter type for a row every capture (rows can be skipped), or one that shifts each capture (none can).
        const encode = (shifting: boolean): { gif: Uint8Array, folded: boolean[], unchangedRows: number, localPalettes: number } => {
            const encoder = loadWasmGifModule(wasm).start({ width: W, height: H, quality: 10, maxBytes: NO_LIMIT });
            const folded = captures.map((pixels, i) => {
                const was = encoder.stats().gifBytes;
                const filter = (y: number): number => (y + (shifting ? i : 0)) % 5;
                expect(encoder.addPng(encodePng(pixels, K * W, K * H, { filter }), K, 10 * i)).toEqual({ added: true, fits: true });
                return encoder.stats().gifBytes === was;
            });
            const { unchangedRows, localPalettes } = encoder.stats();
            return { gif: encoder.finish(10 * captures.length).gif, folded, unchangedRows, localPalettes };
        };
        const kept = encode(false);
        const whole = encode(true);
        expect(kept.gif).toEqual(whole.gif);
        expect(kept.folded).toEqual(whole.folded);
        expect(whole.unchangedRows).toBe(0);
        // The repeated photo skips every row; the edits skip all but theirs.
        expect(kept.unchangedRows).toBeGreaterThan(2 * H);
        expect(kept.localPalettes).toBeGreaterThan(0);
        expect(kept.folded[2]).toBe(true);
        expect(kept.folded[5]).toBe(true);

        const gif = decodeGif(kept.gif);
        expect(gif.frames).toHaveLength(kept.folded.filter(f => !f).length);
        const references = captures.map(pixels => capturePassReference(pixels, K * W, K * H, K));
        let written = 0;
        let shown: Uint8Array | undefined;
        for(const [i, reference] of references.entries()) {
            const before = references[i - 1];
            if(kept.folded[i] === true) {
                // Folded: every changed pixel would be written as the colour shown.
                expect({ capture: i, wrong: wrongPixels(shown ?? new Uint8Array(), gif.palette, reference, before, shown) }).toEqual({ capture: i, wrong: [] });
                continue;
            }
            const frame = gif.frames[written];
            expect(frame).toBeDefined();
            if(frame !== undefined) {
                expect({ capture: i, wrong: wrongPixels(frame.picture, frame.palette, reference, before, shown) }).toEqual({ capture: i, wrong: [] });
                shown = frame.picture;
            }
            written += 1;
        }
        expect(written).toBe(gif.frames.length);
    });
});
