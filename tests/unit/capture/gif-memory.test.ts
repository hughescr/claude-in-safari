import { beforeAll, describe, expect, it } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { zlibPng } from '../../helpers/png';
import { WASM_PAGE_BYTES, initialPages, withMemoryMaximum } from '../../helpers/wasm-memory-cap';
import { InternalError } from '@/errors';
import { loadWasmGifModule } from '@/extension/capture/gif-wasm';

/**
 * The encoder module with its memory capped, from just what it starts with to
 * more than a recording needs: every call either succeeds or returns a
 * status (the module never traps), and a recording that succeeds is the GIF of
 * the same recording with no cap, byte for byte, frames in the carried palette
 * and in a patched one included (the module never lets the carried palette
 * go). In the middle the capture pass's kept rows are let go (no rows are
 * skipped) and the recording still succeeds.
 */

/** The GIF's size; the captures are twice it on each side. */
const W = 1024;
const H = 512;
const SCALE = 2;

/** The module's statuses this test expects (`lib.rs`). */
const OK = 0;
const ERR_SIZE = 1;
const ERR_MEMORY = 9;

interface Exports {
    memory:               WebAssembly.Memory
    enc_new:              (width: number, height: number, speed: number, maxBytes: number) => number
    enc_png_ptr:          (length: number) => number
    enc_add_png:          (length: number, scale: number, atCs: number) => number
    enc_finish:           (endCs: number) => number
    enc_output_ptr:       () => number
    enc_output_len:       () => number
    enc_carried_palettes: () => number
    enc_patched_palettes: () => number
    enc_unchanged_rows:   () => number
}

/**
 * `rgba` (`width` wide) with the rectangle at (`x0`, `y0`) of `w × h` in shades up to 3 levels off `rgb` on each channel, one per 2 × 2
 * block (so the capture pass's 2× box average keeps every shade): more colours than a palette holds, all close to `rgb`.
 */
function speckled(rgba: Uint8Array, width: number, [x0, y0, w, h]: readonly number[], rgb: readonly number[]): Uint8Array {
    const out = Uint8Array.from(rgba);
    for(let y = y0 ?? 0; y < (y0 ?? 0) + (h ?? 0); y++) {
        for(let x = x0 ?? 0; x < (x0 ?? 0) + (w ?? 0); x++) {
            const block = Math.floor(x / 2) * 7919 + Math.floor(y / 2) * 104_729;
            out.set(rgb.map((c, k) => c - 3 + (Math.floor(block / 7 ** k) % 7)), (y * width + x) * 4);
        }
    }
    return out;
}

/** `rgba` (`width × height`) as a PNG whose rows are all stored with filter None. */
function noneFilteredPng(rgba: Uint8Array, width: number, height: number): Uint8Array<ArrayBuffer> {
    const stride = width * 4;
    const raw = new Uint8Array((stride + 1) * height);
    for(let y = 0; y < height; y++) {
        raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }
    return zlibPng(deflateSync(raw), width, height);
}

/** `rgba` (`width` wide) with the rectangle at (`x0`, `y0`) of `w × h` one colour. */
function painted(rgba: Uint8Array, width: number, [x0, y0, w, h]: readonly number[], rgb: readonly number[]): Uint8Array {
    const out = Uint8Array.from(rgba);
    for(let y = y0 ?? 0; y < (y0 ?? 0) + (h ?? 0); y++) {
        for(let x = x0 ?? 0; x < (x0 ?? 0) + (w ?? 0); x++) {
            out.set(rgb, (y * width + x) * 4);
        }
    }
    return out;
}

/** How a recording of the captures went under one cap. */
type Outcome
    = | { done: true, gif: Uint8Array, unchangedRows: number, carriedPalettes: number, patchedPalettes: number }
      | { done: false, step: string, status: number };

/** Record `pngs` (captured 10 hundredths apart) and finish, on `wasm`, stopping at the first call that does not succeed. */
function record(wasm: Uint8Array<ArrayBuffer>, pngs: readonly Uint8Array[]): Outcome {
    const x = new WebAssembly.Instance(new WebAssembly.Module(wasm), {}).exports as unknown as Exports;
    const opened = x.enc_new(W, H, 10, 50_000_000);
    if(opened !== OK) {
        return { done: false, step: 'enc_new', status: opened };
    }
    for(const [i, png] of pngs.entries()) {
        const at = x.enc_png_ptr(png.length);
        if(at === 0) {
            return { done: false, step: `enc_png_ptr ${i.toString()}`, status: -1 };
        }
        new Uint8Array(x.memory.buffer, at, png.length).set(png);
        const status = x.enc_add_png(png.length, SCALE, 10 * i);
        if(status !== OK) {
            return { done: false, step: `enc_add_png ${i.toString()}`, status };
        }
    }
    const finished = x.enc_finish(10 * pngs.length);
    if(finished !== OK) {
        return { done: false, step: 'enc_finish', status: finished };
    }
    const gif = new Uint8Array(x.memory.buffer, x.enc_output_ptr(), x.enc_output_len()).slice();
    return { done: true, gif, unchangedRows: x.enc_unchanged_rows(), carriedPalettes: x.enc_carried_palettes(), patchedPalettes: x.enc_patched_palettes() };
}

/**
 * The caps tried, in pages: from the pages the module starts with to 48 MiB a
 * mebibyte (16 pages) at a time, and every page across a band where the kept
 * rows compete with what the encoder needs.
 */
function capsFrom(first: number): number[] {
    const caps = new Set<number>();
    for(let pages = first; pages <= 48 * 16; pages += 16) {
        caps.add(pages);
    }
    for(let pages = 11 * 16; pages <= 19 * 16; pages++) {
        caps.add(pages);
    }
    return [...caps].toSorted((p, q) => p - q);
}

/** The outcome a refused call may have: `enc_new` refuses the size, `enc_png_ptr` makes no room, any other call is out of memory. */
function allowedRefusal(step: string): number {
    if(step === 'enc_new') {
        return ERR_SIZE;
    }
    return step.startsWith('enc_png_ptr') ? -1 : ERR_MEMORY;
}

/** Record under a cap of `pages`, failing the test if the module traps. */
function recordCapped(wasm: Uint8Array<ArrayBuffer>, pages: number, pngs: readonly Uint8Array[]): Outcome {
    try {
        return record(withMemoryMaximum(wasm, pages), pngs);
    } catch (err) {
        throw new Error(`trapped at a cap of ${pages.toString()} pages (${(pages * WASM_PAGE_BYTES).toString()} bytes)`, { cause: err });
    }
}

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

describe('the GIF encoder module under a memory cap', () => {
    it('succeeds byte for byte or refuses with a status at every cap, never trapping', () => {
        const [width, height] = [W * SCALE, H * SCALE];
        const a = pageFrame(width, height, 0);
        const b = painted(a, width, [100, 900, 300, 60], [200, 30, 40]);
        const [green, blue] = [[20, 160, 60], [30, 60, 200]];
        const c = painted(painted(b, width, [1500, 40, 200, 200], green), width, [1500, 300, 200, 100], blue);
        // The two panels' colours swapped: written in the palette c was written in, carried.
        const d = painted(painted(c, width, [1500, 40, 200, 200], blue), width, [1500, 300, 200, 100], green);
        // A colour that palette cannot show: a new one.
        const e = painted(d, width, [400, 400, 120, 80], [200, 40, 200]);
        // The new colour's panel in hundreds of shades of it, with a green badge: the palette it was written in, carried, patched.
        const f = painted(speckled(e, width, [400, 400, 120, 80], [200, 40, 200]), width, [430, 420, 40, 30], [0, 255, 0]);
        const pngs = [a, b, b, c, d, e, f].map(rgba => noneFilteredPng(rgba, width, height));
        const reference = record(wasm, pngs);
        if(!reference.done) {
            throw new Error(`the recording with no cap failed at ${reference.step}: ${reference.status.toString()}`);
        }
        expect(reference.unchangedRows).toBeGreaterThan(H);
        expect(reference.carriedPalettes).toBe(1);
        expect(reference.patchedPalettes).toBe(1);
        const outcomes = new Map<string, number>();
        let middle = 0;
        for(const pages of capsFrom(initialPages(wasm))) {
            const outcome = recordCapped(wasm, pages, pngs);
            const step = outcome.done ? 'done' : outcome.step;
            outcomes.set(step, (outcomes.get(step) ?? 0) + 1);
            if(outcome.done) {
                expect({ pages, same: Buffer.compare(outcome.gif, reference.gif) === 0 }).toEqual({ pages, same: true });
                middle += outcome.unchangedRows === 0 ? 1 : 0;
            } else {
                expect({ pages, step, status: outcome.status }).toEqual({ pages, step, status: allowedRefusal(step) });
            }
        }
        // Some caps refuse, some succeed without the kept rows, and enough
        // memory succeeds with them.
        expect(outcomes.get('done') ?? 0).toBeGreaterThan(0);
        expect([...outcomes.keys()].some(step => step !== 'done')).toBe(true);
        expect(middle).toBeGreaterThan(0);
        const most = record(withMemoryMaximum(wasm, 48 * 16), pngs);
        expect(most.done && most.unchangedRows).toBe(reference.unchangedRows);
    }, 120_000);

    it('fails a frame it has no memory for with an internal error that says so, through the glue', () => {
        // Room for the GIF's input frame (2 MiB), not for what its first frame needs beside it.
        const encoder = loadWasmGifModule(withMemoryMaximum(wasm, 4 * 16)).start({ width: W, height: H, quality: 10, maxBytes: 50_000_000 });
        let thrown: unknown;
        try {
            encoder.addFrame(pageFrame(W, H, 0), 0);
        } catch (err) {
            thrown = err;
        }
        expect(thrown).toBeInstanceOf(InternalError);
        expect(String(thrown)).toContain('could not add a frame: memory could not grow');
        expect(thrown instanceof InternalError ? thrown.data : undefined).toMatchObject({ tool: 'gif_creator', status: 9 });
    });
});
