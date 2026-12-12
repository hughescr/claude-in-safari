import { beforeAll, describe, expect, it } from 'bun:test';
import { decodeGif, meanChannelError } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { InternalError } from '@/errors';
import { type GifStartOptions, type WasmGifEncoder, decodeEmbeddedWasm, loadWasmGifModule, speedForQuality } from '@/extension/capture/gif-wasm';

/**
 * The GIF encoder's WebAssembly module as built (`wasm/gif-encoder/`), driven
 * through its JavaScript glue, and its output decoded by the test decoder.
 */

/** Big enough for the palette learner to see every colour at the fastest setting. */
const W = 320;
const H = 200;

/** No test GIF reaches it unless the test means it to. */
const NO_LIMIT = 4_000_000_000;

/** Mean per-channel error a 255-colour palette leaves on {@link pageFrame} (measured: under 2.1 at every quality). */
const MAX_MEAN_ERROR = 4;

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

function start(options: Partial<GifStartOptions> = {}): WasmGifEncoder {
    return loadWasmGifModule(wasm).start({ width: W, height: H, quality: 10, maxBytes: NO_LIMIT, ...options });
}

interface Encoded {
    bytes:  Uint8Array
    inputs: Uint8Array[]
}

/** Frames of {@link pageFrame} at `steps`, captured at `times` (hundredths), finished at `end`. */
function encode(steps: readonly number[], times: readonly number[], end: number, quality = 10): Encoded {
    const inputs = steps.map(step => pageFrame(W, H, step));
    const encoder = start({ quality });
    for(const [i, input] of inputs.entries()) {
        expect(encoder.addFrame(input, times[i] ?? 0)).toBe(true);
    }
    return { bytes: encoder.finish(end).gif, inputs };
}

/**
 * Every input colour comes out as one colour in every frame: a pixel left
 * over from an earlier frame where the input changed would break this.
 */
function colourMapIsAFunction(inputs: readonly Uint8Array[], pictures: readonly Uint8Array[]): boolean {
    const seen = new Map<number, number>();
    for(const [i, input] of inputs.entries()) {
        const picture = pictures[i] ?? new Uint8Array(0);
        for(let p = 0, q = 0; q < input.length; p += 3, q += 4) {
            const key = ((input[q] ?? 0) * 256 + (input[q + 1] ?? 0)) * 256 + (input[q + 2] ?? 0);
            const value = ((picture[p] ?? 0) * 256 + (picture[p + 1] ?? 0)) * 256 + (picture[p + 2] ?? 0);
            if((seen.get(key) ?? value) !== value) {
                return false;
            }
            seen.set(key, value);
        }
    }
    return true;
}

describe('the GIF encoder module', () => {
    it('writes a looping GIF89a of the frame size with a 256-entry global palette, timed by the capture times', () => {
        const gif = decodeGif(encode([0, 1, 2], [0, 20, 40], 60).bytes);
        expect(gif.version).toBe('GIF89a');
        expect([gif.width, gif.height]).toEqual([W, H]);
        expect(gif.paletteSize).toBe(256);
        expect(gif.loopCount).toBe(0);
        expect(gif.frames.map(f => f.delayCs)).toEqual([20, 20, 20]);
    });

    it('writes the first frame whole and later frames as the changed rectangle, unchanged pixels transparent', () => {
        const gif = decodeGif(encode([0, 1], [0, 10], 20).bytes);
        const [first, second] = gif.frames;
        expect(first).toMatchObject({ left: 0, top: 0, width: W, height: H, transparent: undefined, disposal: 1, localPalette: false });
        expect(second?.transparent).toBe(255);
        expect(second?.disposal).toBe(1);
        expect((second?.width ?? W) * (second?.height ?? H)).toBeLessThan(W * H);
    });

    it('composites each frame to its input, within the palette\'s error', () => {
        const { bytes, inputs } = encode([0, 1, 2, 3], [0, 10, 20, 30], 40);
        const gif = decodeGif(bytes);
        const pictures = gif.frames.map(f => f.picture);
        expect(gif.frames).toHaveLength(4);
        expect(colourMapIsAFunction(inputs, pictures)).toBe(true);
        for(const [i, input] of inputs.entries()) {
            expect(meanChannelError(pictures[i] ?? new Uint8Array(0), input)).toBeLessThan(MAX_MEAN_ERROR);
        }
    });

    it('adds an unchanged frame\'s time to the frame before it, and counts it as folded', () => {
        const encoder = start();
        for(const [step, at] of [[0, 0], [0, 10], [0, 30], [1, 35], [1, 65]] as const) {
            encoder.addFrame(pageFrame(W, H, step), at);
        }
        expect(encoder.stats().folded).toBe(3);
        const finished = encoder.finish(72);
        expect(decodeGif(finished.gif).frames.map(f => f.delayCs)).toEqual([35, 37]);
        expect(finished.durationCs).toBe(72);
    });

    it('keeps a delay past what one GIF frame holds, in transparent continuation frames', () => {
        const gif = decodeGif(encode([0, 0, 1], [0, 60_000, 130_000], 130_020).bytes);
        expect(gif.frames.map(f => f.delayCs)).toEqual([65_535, 64_465, 20]);
        expect(gif.frames[1]).toMatchObject({ width: 1, height: 1, transparent: 255 });
    });

    it('finishes as often as asked, each time a whole GIF, and goes on adding frames', () => {
        const encoder = start();
        encoder.addFrame(pageFrame(W, H, 0), 0);
        const early = encoder.finish(20);
        expect(decodeGif(early.gif).frames.map(f => f.delayCs)).toEqual([20]);
        expect(early.durationCs).toBe(20);
        encoder.addFrame(pageFrame(W, H, 1), 20);
        const later = encoder.finish(40);
        expect(decodeGif(later.gif).frames.map(f => f.delayCs)).toEqual([20, 20]);
        expect(later.durationCs).toBe(40);
        expect(encoder.stats().gifBytes).toBe(later.gif.length);
    });

    it('says how long the finished GIF plays: the sum of its delays, a frame closer than the shortest delay counting for it', () => {
        const encoder = start();
        encoder.addFrame(pageFrame(W, H, 0), 0);
        encoder.addFrame(pageFrame(W, H, 1), 30);
        // Ended where the last frame was captured: that frame still shows for the shortest delay.
        const finished = encoder.finish(30);
        const delays = decodeGif(finished.gif).frames.map(f => f.delayCs);
        expect(delays).toEqual([30, 2]);
        expect(finished.durationCs).toBe(32);
    });

    it('refuses a frame that would take the GIF past its size limit, and keeps the GIF it has', () => {
        const probe = start();
        probe.addFrame(pageFrame(W, H, 0), 0);
        const limit = probe.stats().gifBytes + 100;
        const encoder = start({ maxBytes: limit });
        expect(encoder.addFrame(pageFrame(W, H, 0), 0)).toBe(true);
        expect(encoder.addFrame(pageFrame(W, H, 3), 10)).toBe(false);
        const { gif } = encoder.finish(30);
        expect(gif.length).toBeLessThanOrEqual(limit);
        expect(decodeGif(gif).frames.map(f => f.delayCs)).toEqual([30]);
    });

    it('refuses a finish whose ending would take the GIF past its size limit, and finishes a shorter one', () => {
        const probe = start();
        probe.addFrame(pageFrame(W, H, 0), 0);
        const limit = probe.finish(196_605).gif.length;
        const encoder = start({ maxBytes: limit });
        expect(encoder.addFrame(pageFrame(W, H, 0), 0)).toBe(true);
        expect(() => encoder.finish(196_606)).toThrow('it would pass its size limit');
        expect(encoder.finish(196_605)).toMatchObject({ gif: { length: limit }, durationCs: 196_605 });
    });

    it('never ends a delay with a continuation frame shorter than browsers show: 65,536 is 65,534 + 2', () => {
        const encoder = start();
        encoder.addFrame(pageFrame(W, H, 0), 0);
        const finished = encoder.finish(65_536);
        expect(decodeGif(finished.gif).frames.map(f => f.delayCs)).toEqual([65_534, 2]);
        expect(finished.durationCs).toBe(65_536);
    });

    it('gives a frame in colours the first frame lacks a colour table of its own, and counts it', () => {
        const first = pageFrame(W, H, 0);
        const later = Uint8Array.from(first);
        for(let y = 20; y < 60; y++) {
            for(let x = 20; x < 120; x++) {
                later.set([245, 190, 20, 255], (y * W + x) * 4);
            }
        }
        const encoder = start({ quality: 1 });
        encoder.addFrame(first, 0);
        encoder.addFrame(later, 10);
        expect(encoder.stats().localPalettes).toBe(1);
        const gif = decodeGif(encoder.finish(20).gif);
        expect(gif.frames[1]?.localPalette).toBe(true);
        expect(meanChannelError(gif.frames[1]?.picture ?? new Uint8Array(0), later)).toBeLessThan(MAX_MEAN_ERROR);
    });

    it('encodes at every quality the schema allows', () => {
        for(const quality of [1, 10, 30]) {
            const { bytes, inputs } = encode([0], [0], 10, quality);
            const gif = decodeGif(bytes);
            expect(meanChannelError(gif.frames[0]?.picture ?? new Uint8Array(0), inputs[0] ?? new Uint8Array(0))).toBeLessThan(MAX_MEAN_ERROR);
        }
    });

    it('refuses pixels of the wrong size, a size it cannot hold, and a finish with no frame', () => {
        const encoder = start();
        expect(() => {
            encoder.addFrame(new Uint8Array(4), 10);
        }).toThrow(InternalError);
        expect(() => encoder.finish(10)).toThrow(/no frame was added/);
        expect(() => start({ width: 0 })).toThrow(/could not start a GIF: the frame size is zero/);
        expect(() => start({ width: 70_000, height: 1 })).toThrow(/could not start a GIF/);
    });

    it('refuses a WebAssembly module that is not the encoder', () => {
        const empty = new Uint8Array([0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00]);
        expect(() => loadWasmGifModule(empty)).toThrow(/not the GIF encoder/);
    });
});

describe('decodeEmbeddedWasm', () => {
    it('gives back the bytes of a module from its base64 text', () => {
        expect(decodeEmbeddedWasm(Buffer.from(wasm).toString('base64'))).toEqual(wasm);
    });

    it('refuses no text (a worker built without the module) and bytes that are not a WebAssembly module', () => {
        expect(() => decodeEmbeddedWasm('')).toThrow('the GIF encoder module is not in this build of the worker');
        expect(() => decodeEmbeddedWasm(Buffer.from('<html>404</html>').toString('base64')))
            .toThrow('the embedded GIF encoder is not a WebAssembly module (16 bytes)');
        expect(() => decodeEmbeddedWasm(Buffer.from([0, 0x61]).toString('base64'))).toThrow(/not a WebAssembly module \(2 bytes\)/);
    });
});

describe('speedForQuality', () => {
    it('is the quality itself, a whole number from 1 to 30', () => {
        expect(speedForQuality(1)).toBe(1);
        expect(speedForQuality(10)).toBe(10);
        expect(speedForQuality(30)).toBe(30);
        expect(speedForQuality(7.4)).toBe(7);
        expect(speedForQuality(7.5)).toBe(8);
        expect(speedForQuality(0.2)).toBe(1);
        expect(speedForQuality(31)).toBe(30);
    });
});
