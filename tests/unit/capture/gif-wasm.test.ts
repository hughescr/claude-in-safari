import { beforeAll, describe, expect, it } from 'bun:test';
import { decodeGif, meanChannelError } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { InternalError } from '@/errors';
import { decodeEmbeddedWasm, openWasmGifEncoder, speedForQuality } from '@/extension/capture/gif-wasm';

/**
 * The GIF encoder's WebAssembly module as built (`wasm/gif-encoder/`), driven
 * through its JavaScript glue, and its output decoded by the test decoder.
 */

/** Big enough for the palette learner to see every colour at the fastest setting. */
const W = 320;
const H = 200;

/** Mean per-channel error a 255-colour palette leaves on {@link pageFrame} (measured: under 2.1 at every quality). */
const MAX_MEAN_ERROR = 4;

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

interface Encoded {
    bytes:  Uint8Array
    inputs: Uint8Array[]
}

function encode(steps: readonly number[], delays: readonly number[], sampleFrames = steps.length, quality = 10): Encoded {
    const inputs = steps.map(step => pageFrame(W, H, step));
    const encoder = openWasmGifEncoder(wasm, { width: W, height: H, quality, sampleFrames });
    for(const input of inputs.slice(0, sampleFrames)) {
        encoder.addSample(input);
    }
    for(const [i, input] of inputs.entries()) {
        encoder.addFrame(input, delays[i] ?? 10);
    }
    return { bytes: encoder.finish(), inputs };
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
    it('writes a looping GIF89a of the frame size with a 256-entry global palette', () => {
        const gif = decodeGif(encode([0, 1, 2], [20, 20, 20]).bytes);
        expect(gif.version).toBe('GIF89a');
        expect([gif.width, gif.height]).toEqual([W, H]);
        expect(gif.paletteSize).toBe(256);
        expect(gif.loopCount).toBe(0);
        expect(gif.frames.map(f => f.delayCs)).toEqual([20, 20, 20]);
    });

    it('writes the first frame whole and later frames as the changed rectangle, unchanged pixels transparent', () => {
        const gif = decodeGif(encode([0, 1], [10, 10]).bytes);
        const [first, second] = gif.frames;
        expect(first).toMatchObject({ left: 0, top: 0, width: W, height: H, transparent: undefined, disposal: 1 });
        expect(second?.transparent).toBe(255);
        expect(second?.disposal).toBe(1);
        expect((second?.width ?? W) * (second?.height ?? H)).toBeLessThan(W * H);
    });

    it('composites each frame to its input, within the palette\'s error', () => {
        const { bytes, inputs } = encode([0, 1, 2, 3], [10, 10, 10, 10]);
        const gif = decodeGif(bytes);
        const pictures = gif.frames.map(f => f.picture);
        expect(gif.frames).toHaveLength(4);
        expect(colourMapIsAFunction(inputs, pictures)).toBe(true);
        for(const [i, input] of inputs.entries()) {
            expect(meanChannelError(pictures[i] ?? new Uint8Array(0), input)).toBeLessThan(MAX_MEAN_ERROR);
        }
    });

    it('adds an unchanged frame\'s delay to the frame before it', () => {
        const gif = decodeGif(encode([0, 0, 0, 1, 1], [10, 20, 5, 30, 7]).bytes);
        expect(gif.frames.map(f => f.delayCs)).toEqual([35, 37]);
    });

    it('keeps a delay past what one GIF frame holds, in transparent continuation frames', () => {
        const gif = decodeGif(encode([0, 0, 1], [60_000, 70_000, 20]).bytes);
        expect(gif.frames.map(f => f.delayCs)).toEqual([65_535, 64_465, 20]);
        expect(gif.frames[1]).toMatchObject({ width: 1, height: 1, transparent: 255 });
    });

    it('learns the palette from the first frame when no sample is given', () => {
        const gif = decodeGif(encode([0, 1], [10, 10], 0).bytes);
        expect(gif.frames).toHaveLength(2);
    });

    it('encodes at every quality the schema allows', () => {
        for(const quality of [1, 10, 30]) {
            const { bytes, inputs } = encode([0], [10], 1, quality);
            const gif = decodeGif(bytes);
            expect(meanChannelError(gif.frames[0]?.picture ?? new Uint8Array(0), inputs[0] ?? new Uint8Array(0))).toBeLessThan(MAX_MEAN_ERROR);
        }
    });

    it('refuses pixels of the wrong size, a size it cannot hold, and a finish with no frame', () => {
        const encoder = openWasmGifEncoder(wasm, { width: W, height: H, quality: 10, sampleFrames: 0 });
        expect(() => {
            encoder.addFrame(new Uint8Array(4), 10);
        }).toThrow(InternalError);
        expect(() => encoder.finish()).toThrow(/no frame was added/);
        expect(() => openWasmGifEncoder(wasm, { width: 0, height: H, quality: 10, sampleFrames: 0 }))
            .toThrow(/could not start a GIF: the frame size is zero/);
        expect(() => openWasmGifEncoder(wasm, { width: 70_000, height: 1, quality: 10, sampleFrames: 0 }))
            .toThrow(/could not start a GIF/);
    });

    it('refuses a palette sample after the first frame', () => {
        const encoder = openWasmGifEncoder(wasm, { width: W, height: H, quality: 10, sampleFrames: 1 });
        encoder.addFrame(pageFrame(W, H), 10);
        expect(() => {
            encoder.addSample(pageFrame(W, H));
        }).toThrow(/could not add a palette sample: a call came out of order/);
    });

    it('refuses a WebAssembly module that is not the encoder', () => {
        const empty = new Uint8Array([0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00]);
        expect(() => openWasmGifEncoder(empty, { width: W, height: H, quality: 10, sampleFrames: 0 }))
            .toThrow(/not the GIF encoder/);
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
