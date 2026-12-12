/**
 * The GIF encoder's WebAssembly module for tests: built by the same step the
 * extension build runs (`tools/build-wasm.ts`; cargo does nothing when the
 * module is current), so the tests drive the module that ships. Built once
 * per test run; call it from a `beforeAll` with a timeout that allows a first
 * build.
 */

import { buildGifEncoderWasm } from '../../tools/build-wasm';

/** Allow a first, cold cargo build. */
export const GIF_WASM_BUILD_TIMEOUT_MS = 180_000;

let wasm: Promise<Uint8Array<ArrayBuffer>> | undefined;

/** The module's bytes. */
export function gifEncoderWasm(): Promise<Uint8Array<ArrayBuffer>> {
    wasm ??= buildGifEncoderWasm().then(async file => new Uint8Array(await Bun.file(file).arrayBuffer()));
    return wasm;
}

/**
 * A deterministic page-like RGBA image: a light page, a dark header bar,
 * coloured blocks, rows of "text" strokes, and a gradient; `step` moves a
 * block and changes a counter so consecutive frames differ in a small area.
 */
export function pageFrame(width: number, height: number, step = 0): Uint8Array<ArrayBuffer> {
    const rgba = new Uint8Array(width * height * 4);
    const paint = (x0: number, y0: number, w: number, h: number, rgb: readonly [number, number, number]): void => {
        for(let y = Math.max(0, y0); y < Math.min(height, y0 + h); y++) {
            for(let x = Math.max(0, x0); x < Math.min(width, x0 + w); x++) {
                rgba.set([rgb[0], rgb[1], rgb[2], 255], (y * width + x) * 4);
            }
        }
    };
    paint(0, 0, width, height, [250, 250, 248]);
    paint(0, 0, width, Math.round(height / 12), [33, 37, 41]);
    paint(Math.round(width / 10), Math.round(height / 6), Math.round(width / 6), Math.round(height / 8), [13, 110, 253]);
    paint(Math.round(width / 3), Math.round(height / 6), Math.round(width / 6), Math.round(height / 8), [25, 135, 84]);
    for(let line = 0; line < 8; line++) {
        const y = Math.round(height / 3) + line * 6;
        for(let x = Math.round(width / 10); x < width * 0.8; x += 5) {
            paint(x, y, 2, 4, [40 + (x % 60), 40 + (x % 60), 40 + (x % 60)]);
        }
    }
    for(let y = Math.round(height * 0.7); y < height; y++) {
        for(let x = Math.round(width * 0.6); x < width; x++) {
            rgba.set([(x * 3) % 256, (y * 5) % 256, ((x + y) * 2) % 256, 255], (y * width + x) * 4);
        }
    }
    paint(10 + step * 7, Math.round(height / 2), 24, 24, [220, 53, 69]);
    paint(width - 60, 2, 8 + (step % 5) * 8, Math.max(2, Math.round(height / 24)), [200, 200, 200]);
    return rgba;
}
