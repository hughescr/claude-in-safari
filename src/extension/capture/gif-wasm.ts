/**
 * The GIF encoder's WebAssembly module (`wasm/gif-encoder/`, embedded in
 * `gif-worker.js` as base64: `gif-wasm-bytes.ts`) driven from JavaScript. It
 * runs in the GIF worker (`gif-worker.ts`); the unit tests drive the same code
 * over the module the build produces.
 *
 * One instance encodes one GIF: {@link openWasmGifEncoder} compiles and
 * instantiates the module from its bytes and starts the GIF; each palette
 * sample and frame is copied into the module's input buffer;
 * {@link WasmGifEncoder.finish} copies the GIF out. The module's memory may
 * grow during any call, so a view of it is taken afresh for every copy, after
 * the last call into the module.
 *
 * The module is compiled from its bytes (`new WebAssembly.Module`, which is
 * small and runs in the worker), never with `instantiateStreaming`: the bytes
 * are not a served file, so there is no response to stream. Compiling needs
 * the manifest's `'wasm-unsafe-eval'` (see `manifest.ts`).
 */

import { InternalError } from '../../errors';

/** What the encoder needs to start a GIF. */
export interface GifEncodeOptions {
    /** Frame width and height in pixels; every frame and sample is exactly this size. */
    width:        number
    height:       number
    /** `options.quality`, 1 (best, slowest) … 30 (fastest). */
    quality:      number
    /** How many palette samples precede the frames (0: the palette is learned from the first frame). */
    sampleFrames: number
}

/** The module's exports (`wasm/gif-encoder/src/lib.rs`). */
interface GifEncoderExports {
    memory:         WebAssembly.Memory
    enc_new:        (width: number, height: number, speed: number, sampleFrames: number) => number
    enc_input_ptr:  () => number
    enc_add_sample: () => number
    enc_add_frame:  (delayCs: number) => number
    enc_finish:     () => number
    enc_output_ptr: () => number
    enc_output_len: () => number
}

const EXPORTED_FUNCTIONS = [
    'enc_new',
    'enc_input_ptr',
    'enc_add_sample',
    'enc_add_frame',
    'enc_finish',
    'enc_output_ptr',
    'enc_output_len',
] as const;

/** The module's status codes other than `OK` (0), as `lib.rs` defines them. */
const STATUS_MEANINGS: ReadonlyMap<number, string> = new Map([
    [1, 'the frame size is zero, over 65,535 pixels on a side, or too large for memory'],
    [2, 'a call came out of order'],
    [3, 'the GIF writer failed'],
    [4, 'no frame was added'],
]);

/** The NeuQuant sampling factor for `options.quality`: the same number, a whole number in 1 … 30. */
export function speedForQuality(quality: number): number {
    return Math.min(30, Math.max(1, Math.round(quality)));
}

/** Throw unless `status` is the module's `OK`. */
function checkStatus(status: number, what: string): void {
    if(status !== 0) {
        const meaning = STATUS_MEANINGS.get(status) ?? `status ${status.toString()}`;
        throw new InternalError(`gif_creator: the GIF encoder could not ${what}: ${meaning}`, { tool: 'gif_creator', action: 'export', status });
    }
}

function isEncoderExports(exports: WebAssembly.Exports): exports is WebAssembly.Exports & GifEncoderExports {
    const functions = EXPORTED_FUNCTIONS.every(name => typeof exports[name] === 'function');
    return functions && exports.memory instanceof WebAssembly.Memory;
}

/** One GIF being encoded by the WebAssembly module. */
export class WasmGifEncoder {
    readonly #exports:    GifEncoderExports;
    readonly #frameBytes: number;

    public constructor(exports: GifEncoderExports, frameBytes: number) {
        this.#exports = exports;
        this.#frameBytes = frameBytes;
    }

    /** Add `rgba` (the frame size) to the pixels the palette is learned from. */
    public addSample(rgba: Uint8Array): void {
        this.#write(rgba);
        checkStatus(this.#exports.enc_add_sample(), 'add a palette sample');
    }

    /** Add `rgba` (the frame size) as a frame shown for `delayCs` hundredths of a second. */
    public addFrame(rgba: Uint8Array, delayCs: number): void {
        this.#write(rgba);
        checkStatus(this.#exports.enc_add_frame(delayCs), 'add a frame');
    }

    /** Finish the GIF and return its bytes (a copy; the module can then be dropped). */
    public finish(): Uint8Array<ArrayBuffer> {
        checkStatus(this.#exports.enc_finish(), 'finish the GIF');
        const length = this.#exports.enc_output_len();
        const at = this.#exports.enc_output_ptr();
        // The view comes after the last call into the module, which may grow its memory.
        return new Uint8Array(this.#exports.memory.buffer, at, length).slice();
    }

    #write(rgba: Uint8Array): void {
        if(rgba.byteLength !== this.#frameBytes) {
            throw new InternalError(
                `gif_creator: a frame of ${rgba.byteLength.toString()} bytes was given to an encoder of ${this.#frameBytes.toString()}-byte frames`,
                { tool: 'gif_creator', action: 'export' }
            );
        }
        const at = this.#exports.enc_input_ptr();
        if(at === 0) {
            throw new InternalError('gif_creator: the GIF encoder has no open GIF', { tool: 'gif_creator', action: 'export' });
        }
        new Uint8Array(this.#exports.memory.buffer, at, rgba.byteLength).set(rgba);
    }
}

/** `\0asm`: the first four bytes of every WebAssembly module. */
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6D] as const;

/**
 * The module's bytes from their base64 text (`gif-wasm-bytes.ts`). Throws when
 * there is no text (a build that did not embed the module) or the bytes do not
 * begin a WebAssembly module.
 */
export function decodeEmbeddedWasm(base64: string): Uint8Array<ArrayBuffer> {
    if(base64 === '') {
        throw new InternalError('gif_creator: the GIF encoder module is not in this build of the worker', { tool: 'gif_creator', action: 'export' });
    }
    const bytes = Uint8Array.from(atob(base64), ch => ch.codePointAt(0) ?? 0);
    if(bytes.length < WASM_MAGIC.length || WASM_MAGIC.some((byte, i) => bytes[i] !== byte)) {
        throw new InternalError(
            `gif_creator: the embedded GIF encoder is not a WebAssembly module (${bytes.length.toString()} bytes)`,
            { tool: 'gif_creator', action: 'export' }
        );
    }
    return bytes;
}

/**
 * Compile and instantiate the encoder module from `wasm` and start a GIF.
 * Throws when the bytes are not the encoder module, or the size is refused.
 */
export function openWasmGifEncoder(wasm: ArrayBuffer | Uint8Array<ArrayBuffer>, options: GifEncodeOptions): WasmGifEncoder {
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(wasm), {});
    if(!isEncoderExports(exports)) {
        throw new InternalError('gif_creator: the WebAssembly module is not the GIF encoder', { tool: 'gif_creator', action: 'export' });
    }
    checkStatus(exports.enc_new(options.width, options.height, speedForQuality(options.quality), options.sampleFrames), 'start a GIF');
    return new WasmGifEncoder(exports, options.width * options.height * 4);
}
