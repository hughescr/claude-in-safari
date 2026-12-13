/**
 * The GIF encoder's WebAssembly module (`wasm/gif-encoder/`, embedded in
 * `gif-worker.js` as base64: `gif-wasm-bytes.ts`) driven from JavaScript. It
 * runs in the GIF worker (`gif-worker.ts`); the unit tests drive the same code
 * over the module the build produces.
 *
 * {@link loadWasmGifModule} compiles and instantiates the module from its
 * bytes; {@link WasmGifModule.start} starts the recording's GIF. Each frame is
 * copied into the module with its capture time as the recording goes on:
 * either a capture's PNG, which the module's capture pass decodes, scales and
 * compares with the frame before in one pass ({@link WasmGifEncoder.addPng}),
 * or RGBA pixels ({@link WasmGifEncoder.addFrame}); {@link WasmGifEncoder.finish} copies out the GIF as it
 * would end at a given time, with how long it plays, and frames may follow. One instance encodes one
 * GIF. The module's memory may grow during any call, so a view of it is taken
 * afresh for every copy, after the last call into the module.
 *
 * The module is compiled from its bytes (`new WebAssembly.Module`, which is
 * small and runs in the worker), never with `instantiateStreaming`: the bytes
 * are not a served file, so there is no response to stream. Compiling needs
 * the manifest's `'wasm-unsafe-eval'` (see `manifest.ts`).
 */

import { InternalError } from '../../errors';

/** What the encoder needs to start a GIF. */
export interface GifStartOptions {
    /** Frame width and height in pixels; every frame is exactly this size. */
    width:    number
    height:   number
    /** `options.quality`, 1 (best, slowest) … 30 (fastest). */
    quality:  number
    /** The finished GIF never passes this many bytes: a frame that would take it past is refused. */
    maxBytes: number
}

/** How the GIF has grown, after a frame. */
export interface GifEncoderStats {
    /** The GIF's size if it ended just after the last frame. */
    gifBytes:        number
    /** Frames identical to the frame before, folded into its delay. */
    folded:          number
    /** Frames written with a colour table of their own. */
    localPalettes:   number
    /** Of those, the frames written in the carried palette (the last local palette a frame was written in). */
    carriedPalettes: number
    /** Of those, the frames written in a palette patched for them (the global, the carried or a learned palette with the colours it lacked put in); the rest were written in a new palette made for them. */
    patchedPalettes: number
    /** GIF rows of the frames the encoder took (not one it refused) that the capture pass skipped as unchanged since the capture before (not decoded again). */
    unchangedRows:   number
}

/** A finished GIF: its bytes and how long it plays (the sum of its delays, hundredths of a second). */
export interface FinishedGifBytes {
    gif:        Uint8Array<ArrayBuffer>
    durationCs: number
}

/**
 * What became of a capture's PNG ({@link WasmGifEncoder.addPng}): added (`fits`
 * false: refused for the GIF's size limit, as for pixels), or refused by the
 * capture pass, which changed nothing (`reason` says why), so it is decoded
 * another way.
 */
export type PngFrameOutcome
    = | { added: true, fits: boolean }
      | { added: false, reason: string };

/** The module's exports (`wasm/gif-encoder/src/lib.rs`). */
interface GifEncoderExports {
    memory:               WebAssembly.Memory
    enc_new:              (width: number, height: number, speed: number, maxBytes: number) => number
    enc_input_ptr:        () => number
    enc_add_frame:        (atCs: number) => number
    enc_png_ptr:          (length: number) => number
    enc_add_png:          (length: number, scale: number, atCs: number) => number
    enc_finish:           (endCs: number) => number
    enc_output_ptr:       () => number
    enc_output_len:       () => number
    enc_output_cs:        () => number
    enc_gif_len:          () => number
    enc_folded:           () => number
    enc_local_palettes:   () => number
    enc_carried_palettes: () => number
    enc_patched_palettes: () => number
    enc_unchanged_rows:   () => number
}

const EXPORTED_FUNCTIONS = [
    'enc_new',
    'enc_input_ptr',
    'enc_add_frame',
    'enc_png_ptr',
    'enc_add_png',
    'enc_finish',
    'enc_output_ptr',
    'enc_output_len',
    'enc_output_cs',
    'enc_gif_len',
    'enc_folded',
    'enc_local_palettes',
    'enc_carried_palettes',
    'enc_patched_palettes',
    'enc_unchanged_rows',
] as const;

/** The module's `ERR_FULL`: the frame (or the finish) would take the GIF past its size limit; nothing changed. */
const STATUS_FULL = 5;

/** The module's status codes other than `OK` (0) and `ERR_FULL`, as `lib.rs` defines them. */
const STATUS_MEANINGS: ReadonlyMap<number, string> = new Map([
    [1, 'the frame size is zero, over 65,535 pixels on a side, or too large for memory'],
    [2, 'a call came out of order'],
    [3, 'the GIF writer failed'],
    [4, 'no frame was added'],
    [9, 'memory could not grow to hold what the frame or the GIF needs'],
]);

/** The capture pass's refusals (`ERR_PNG_*` in `lib.rs`): the PNG changed nothing. */
const PNG_REFUSALS: ReadonlyMap<number, string> = new Map([
    [6, 'the PNG is not 8-bit RGB or RGBA, or is interlaced, colour-managed (an ICC profile, cICP, or gamma or chromaticities without sRGB), has tRNS, is animated or has an unknown critical chunk'],
    [7, 'the PNG is not exactly the scale times the GIF\'s size'],
    [8, 'the PNG is damaged or cut short'],
]);

/**
 * The most PNG bytes the module makes room for (`MAX_PNG_BYTES` in `lib.rs`):
 * the capture queue's bound, `MAX_QUEUED_CAPTURE_BYTES` (`gif-stream.ts`); a
 * test checks the module against it.
 */
const MAX_PNG_BYTES = 100_000_000;

/** The capture pass's refusal of a PNG the module made no room for (`enc_png_ptr` null with a GIF open). */
const NO_ROOM_FOR_PNG = `the PNG is over ${MAX_PNG_BYTES.toLocaleString('en-US')} bytes, or memory could not grow to hold it`;

/** The NeuQuant sampling factor for `options.quality`: the same number, a whole number in 1 … 30. */
export function speedForQuality(quality: number): number {
    return Math.min(30, Math.max(1, Math.round(quality)));
}

/** Throw unless `status` is the module's `OK`. */
function checkStatus(status: number, what: string): void {
    if(status !== 0) {
        const meaning = STATUS_MEANINGS.get(status) ?? `status ${status.toString()}`;
        throw new InternalError(`gif_creator: the GIF encoder could not ${what}: ${meaning}`, { tool: 'gif_creator', status });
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

    /**
     * Add `rgba` (the frame size) as a frame captured at `atCs` hundredths of a
     * second on the recording's clock. `false`: the frame would take the GIF
     * past its size limit, and was not added.
     */
    public addFrame(rgba: Uint8Array, atCs: number): boolean {
        this.#write(rgba);
        const status = this.#exports.enc_add_frame(atCs);
        if(status === STATUS_FULL) {
            return false;
        }
        checkStatus(status, 'add a frame');
        return true;
    }

    /**
     * Add the capture whose PNG is `png`, captured at `atCs`: the module
     * decodes it, makes each GIF pixel the mean of a `scale × scale` block of
     * it, and compares it with the frame before, in one pass. A PNG the pass
     * does not take is refused, changing nothing (see {@link PngFrameOutcome}).
     */
    public addPng(png: Uint8Array, scale: number, atCs: number): PngFrameOutcome {
        const at = this.#exports.enc_png_ptr(png.byteLength);
        if(at === 0) {
            if(this.#exports.enc_input_ptr() === 0) {
                throw new InternalError('gif_creator: the GIF encoder has no open GIF', { tool: 'gif_creator' });
            }
            return { added: false, reason: NO_ROOM_FOR_PNG };
        }
        // The view comes after the call that made room, which may grow the memory.
        new Uint8Array(this.#exports.memory.buffer, at, png.byteLength).set(png);
        const status = this.#exports.enc_add_png(png.byteLength, scale, atCs);
        const refusal = PNG_REFUSALS.get(status);
        if(refusal !== undefined) {
            return { added: false, reason: refusal };
        }
        if(status === STATUS_FULL) {
            return { added: true, fits: false };
        }
        checkStatus(status, 'add a frame');
        return { added: true, fits: true };
    }

    /** How the GIF has grown. */
    public stats(): GifEncoderStats {
        return {
            gifBytes:        this.#exports.enc_gif_len(),
            folded:          this.#exports.enc_folded(),
            localPalettes:   this.#exports.enc_local_palettes(),
            carriedPalettes: this.#exports.enc_carried_palettes(),
            patchedPalettes: this.#exports.enc_patched_palettes(),
            unchangedRows:   this.#exports.enc_unchanged_rows(),
        };
    }

    /**
     * The GIF as it would be if the recording ended at `endCs` (a copy), and
     * how long it plays; frames may follow. Throws when that GIF would pass
     * its size limit (the stream is unchanged).
     */
    public finish(endCs: number): FinishedGifBytes {
        const status = this.#exports.enc_finish(endCs);
        if(status === STATUS_FULL) {
            throw new InternalError('gif_creator: the GIF encoder could not finish the GIF: it would pass its size limit', { tool: 'gif_creator', status });
        }
        checkStatus(status, 'finish the GIF');
        const length = this.#exports.enc_output_len();
        const at = this.#exports.enc_output_ptr();
        const durationCs = this.#exports.enc_output_cs();
        // The view comes after the last call into the module, which may grow its memory.
        return { gif: new Uint8Array(this.#exports.memory.buffer, at, length).slice(), durationCs };
    }

    #write(rgba: Uint8Array): void {
        if(rgba.byteLength !== this.#frameBytes) {
            throw new InternalError(
                `gif_creator: a frame of ${rgba.byteLength.toString()} bytes was given to an encoder of ${this.#frameBytes.toString()}-byte frames`,
                { tool: 'gif_creator' }
            );
        }
        const at = this.#exports.enc_input_ptr();
        if(at === 0) {
            throw new InternalError('gif_creator: the GIF encoder has no open GIF', { tool: 'gif_creator' });
        }
        new Uint8Array(this.#exports.memory.buffer, at, rgba.byteLength).set(rgba);
    }
}

/** The instantiated module, before its GIF starts. */
export class WasmGifModule {
    readonly #exports: GifEncoderExports;

    public constructor(exports: GifEncoderExports) {
        this.#exports = exports;
    }

    /** Start the GIF. Throws when the size is refused. */
    public start(options: GifStartOptions): WasmGifEncoder {
        checkStatus(
            this.#exports.enc_new(options.width, options.height, speedForQuality(options.quality), options.maxBytes),
            'start a GIF'
        );
        return new WasmGifEncoder(this.#exports, options.width * options.height * 4);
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
        throw new InternalError('gif_creator: the GIF encoder module is not in this build of the worker', { tool: 'gif_creator' });
    }
    const bytes = Uint8Array.from(atob(base64), ch => ch.codePointAt(0) ?? 0);
    if(bytes.length < WASM_MAGIC.length || WASM_MAGIC.some((byte, i) => bytes[i] !== byte)) {
        throw new InternalError(
            `gif_creator: the embedded GIF encoder is not a WebAssembly module (${bytes.length.toString()} bytes)`,
            { tool: 'gif_creator' }
        );
    }
    return bytes;
}

/** Compile and instantiate the encoder module from `wasm`. Throws when the bytes are not the encoder module. */
export function loadWasmGifModule(wasm: ArrayBuffer | Uint8Array<ArrayBuffer>): WasmGifModule {
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(wasm), {});
    if(!isEncoderExports(exports)) {
        throw new InternalError('gif_creator: the WebAssembly module is not the GIF encoder', { tool: 'gif_creator' });
    }
    return new WasmGifModule(exports);
}
