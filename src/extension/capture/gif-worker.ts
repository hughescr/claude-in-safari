/**
 * Dedicated Web Worker that encodes a `gif_creator` recording while it runs:
 * it runs the GIF encoder's WebAssembly module (`gif-wasm.ts`) off the
 * background page's main thread and, when it can, has the captures decoded
 * and scaled there too.
 *
 * ## Protocol
 *
 * One worker encodes one recording. The background page (`gif-encoder.ts`)
 * sends one {@link GifWorkerRequest} at a time and waits for its one
 * {@link GifWorkerReply} before sending the next:
 *
 *   1. `open` — the recording's quality and GIF size limit; reply `opened`
 *      once the module (embedded in this bundle) is compiled, saying whether
 *      this worker can decode captures ({@link DecodeSupport}).
 *   2. `start` — the GIF's size, once the recording's first capture fixed it;
 *      reply `ok`.
 *   3. Frames, as they are captured, in one of two forms: `frameImage` (a
 *      capture, `GifFrameImage`, its PNG's buffer transferred: the worker
 *      decodes it) or `frame` (RGBA the page decoded), each with its capture
 *      time; reply `added`, saying whether the frame fit under the size
 *      limit, how the GIF has grown, and who decoded it ({@link FrameDecoder}).
 *   4. `finish`, at any point — reply `done` with the GIF's bytes as they
 *      would be if the recording ended at the time given (transferred) and
 *      how long that GIF plays (`durationCs`, the sum of its delays); frames
 *      may follow.
 *
 * The page sends captures when `opened` says the worker can decode them and
 * pixels when it cannot.
 *
 * Any failure is the reply `error` with a message (and `fusedMiss`, the
 * capture pass's reason, when it refused a capture the browser's decoder then
 * failed on), and the GIF is dropped; the
 * page then terminates the worker. Requests are handled in arrival order,
 * each to its end.
 *
 * ## Decoding in the worker
 *
 * A capture that fills the GIF at exactly 1, 2 or 3 times its size
 * (`boxScale`, `gif-pixels.ts`: a 2× display's capture of the viewport, the
 * usual case) goes to the encoder's capture pass first
 * (`WasmGifEncoder.addPng`): one pass in WebAssembly that inflates and
 * unfilters the PNG a row at a time, makes each GIF pixel the mean of its
 * `k × k` block, and compares each finished row with the frame before; the
 * full-resolution image is never held. Every other capture, and one the pass
 * refuses (a PNG it does not take, e.g. colour-managed; the reason rides on
 * the reply as `fusedMiss`), takes the browser's decoder: decoded and scaled
 * to the size it is drawn at in one native call, `createImageBitmap(png, {
 * resizeWidth, resizeHeight, resizeQuality: 'high' })` (no resize options
 * when it is drawn at its own size), then drawn centred on a black
 * `OffscreenCanvas` of the GIF's size and read back once with `getImageData`
 * (`frameToRgba`, `gif-pixels.ts`, the same code the page runs on the
 * fallback path). A bitmap that comes back at its own size, because the
 * engine ignores resize options, is scaled by canvas draws instead; the
 * worker checks at `open` which of the two it has ({@link DecodeSupport}).
 * Every bitmap is closed, and nothing of a capture is kept once its frame is
 * added.
 *
 * ## Bundling
 *
 * Built by `tools/build-extension.ts` as a standalone IIFE, `gif-worker.js`,
 * and spawned by the background page with
 * `new Worker(runtime.getURL('gif-worker.js'))` (listed in
 * `web_accessible_resources`, like every resource resolved that way). The
 * encoder module's bytes are embedded in the bundle at build time
 * (`gif-wasm-bytes.ts`), so the worker, and the page, load no other file.
 */

import { InternalError } from '../../errors';
import { type GifFrameImage, boxScale, frameToRgba, pngBlob, sameSize } from './gif-pixels';
import { type GifEncoderStats, type WasmGifEncoder, type WasmGifModule, decodeEmbeddedWasm, loadWasmGifModule } from './gif-wasm';
import { GIF_ENCODER_WASM_BASE64 } from './gif-wasm-bytes';
import type { PixelSize } from './screenshot-scale';

/**
 * What the worker can do with images, as `open` found out.
 * `available: false`: the worker lacks an API (`missing` names it) and the
 * page decodes. `resize`: `createImageBitmap` honours resize options.
 */
export type DecodeSupport
    = | { available: true, resize: boolean }
      | { available: false, missing: string };

/** A request from the background page. Pixel buffers hold exactly width × height × 4 bytes; times are hundredths of a second on the recording's clock. */
export type GifWorkerRequest
    = | { type: 'open', quality: number, maxBytes: number }
      | { type: 'start', width: number, height: number }
      | { type: 'frame', rgba: ArrayBuffer, atCs: number }
      | { type: 'frameImage', image: GifFrameImage, atCs: number }
      | { type: 'finish', endCs: number };

/**
 * Who turned a frame into pixels: the encoder's capture pass (`fused`), the
 * worker's use of the browser's image decoder (`image`), or the page (`page`:
 * a `frame` request).
 */
export type FrameDecoder = 'fused' | 'image' | 'page';

/**
 * The worker's reply to one request. `added`: `fits` is false for a frame the
 * size limit refused; `fusedMiss`, on a capture the capture pass refused, is
 * why. `error`: `fusedMiss` is there when the capture pass refused the capture
 * before the browser's decoder failed on it.
 */
export type GifWorkerReply
    = | { type: 'ok' }
      | { type: 'opened', decode: DecodeSupport }
      | { type: 'added', fits: boolean, stats: GifEncoderStats, decodedBy: FrameDecoder, fusedMiss?: string }
      | { type: 'done', gif: ArrayBuffer, durationCs: number }
      | { type: 'error', message: string, fusedMiss?: string };

/**
 * Narrow slice of the `DedicatedWorkerGlobalScope` the worker touches,
 * declared locally so the WebWorker lib is not needed.
 */
interface GifWorkerScope {
    addEventListener: (type: 'message', handler: (ev: { data?: unknown }) => void) => void
    postMessage:      (message: GifWorkerReply, transfer?: ArrayBuffer[]) => void
}

/** What {@link installGifWorker} hands back: for tests to wait until every request received has been answered. */
export interface InstalledGifWorker {
    whenIdle: () => Promise<void>
}

const REQUEST_TYPES: ReadonlySet<string> = new Set(['open', 'start', 'frame', 'frameImage', 'finish']);

function isRequest(value: unknown): value is GifWorkerRequest {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const type = (value as { type?: unknown }).type;
    return typeof type === 'string' && REQUEST_TYPES.has(type);
}

/** The image API this worker lacks, or `undefined` when it has what decoding needs. */
function missingImageApi(): string | undefined {
    const root = globalThis as { createImageBitmap?: unknown, OffscreenCanvas?: unknown };
    if(typeof root.createImageBitmap !== 'function') {
        return 'createImageBitmap';
    }
    if(typeof root.OffscreenCanvas !== 'function') {
        return 'OffscreenCanvas';
    }
    try {
        return new OffscreenCanvas(1, 1).getContext('2d') === null ? 'an OffscreenCanvas 2d context' : undefined;
    } catch{
        return 'an OffscreenCanvas 2d context';
    }
}

/** Whether `createImageBitmap` scales when it is given resize options (an engine that ignores them returns the source's size). */
async function resizeHonoured(): Promise<boolean> {
    try {
        const bitmap = await createImageBitmap(new OffscreenCanvas(2, 2), { resizeWidth: 1, resizeHeight: 1, resizeQuality: 'high' });
        const honoured = bitmap.width === 1 && bitmap.height === 1;
        bitmap.close();
        return honoured;
    } catch{
        return false;
    }
}

async function probeDecodeSupport(): Promise<DecodeSupport> {
    const missing = missingImageApi();
    return missing === undefined ? { available: true, resize: await resizeHonoured() } : { available: false, missing };
}

/**
 * `image` as RGBA at the GIF's size `gif`: decoded and, when it is drawn
 * at another size than its own and the engine scales while decoding
 * (`resize`), scaled in the same call.
 */
async function decodeImage(image: GifFrameImage, gif: PixelSize, resize: boolean): Promise<Uint8Array> {
    const scaleWhileDecoding = resize && !sameSize(image.size, image.fit);
    const png = pngBlob(image);
    const bitmap = scaleWhileDecoding
        ? await createImageBitmap(png, { resizeWidth: image.fit.width, resizeHeight: image.fit.height, resizeQuality: 'high' })
        : await createImageBitmap(png);
    try {
        return frameToRgba(bitmap, image.fit, gif);
    } finally {
        bitmap.close();
    }
}

/** The recording being encoded: what `open` set up, and the GIF once `start` began it. */
interface OpenRecording {
    module:   WasmGifModule
    quality:  number
    maxBytes: number
    decode:   DecodeSupport
    gif?:     { encoder: WasmGifEncoder, size: PixelSize }
}

function workerError(message: string): InternalError {
    return new InternalError(message, { tool: 'gif_creator' });
}

/** A capture the browser's decoder failed on after the capture pass refused it (`fusedMiss`: why). */
class DecodeAfterRefusalError extends InternalError {
    public readonly fusedMiss: string;

    public constructor(cause: Error, fusedMiss: string) {
        super(cause.message, { tool: 'gif_creator' });
        this.fusedMiss = fusedMiss;
    }
}

/** The `error` reply to a request that failed with `err`. */
function errorReply(err: unknown): GifWorkerReply {
    const reply = { type: 'error', message: err instanceof Error ? err.message : String(err) } as const;
    return err instanceof DecodeAfterRefusalError ? { ...reply, fusedMiss: err.fusedMiss } : reply;
}

/** The reply to a frame the encoder was given: whether it fit, how the GIF has grown, and who decoded it (and, after a refusal of the capture pass, why). */
function added(encoder: WasmGifEncoder, fits: boolean, decodedBy: FrameDecoder, fusedMiss?: string): GifWorkerReply {
    const reply = { type: 'added', fits, stats: encoder.stats(), decodedBy } as const;
    return fusedMiss === undefined ? reply : { ...reply, fusedMiss };
}

/**
 * Wire the worker scope's messages to the encoder. Exported and called with
 * the live scope at module load, so the unit tests can drive it through a
 * fake scope with the real module. `wasm` gives the encoder module's bytes
 * when the recording opens: the embedded ones, unless a test supplies its own.
 */
export function installGifWorker(
    scope: GifWorkerScope,
    wasm: () => Uint8Array<ArrayBuffer> = () => decodeEmbeddedWasm(GIF_ENCODER_WASM_BASE64)
): InstalledGifWorker {
    let recording: OpenRecording | undefined;

    const openRecording = (): OpenRecording => {
        if(recording === undefined) {
            throw workerError('gif_creator: the GIF worker has no open recording');
        }
        return recording;
    };

    const startedGif = (): { encoder: WasmGifEncoder, size: PixelSize } => {
        const { gif } = openRecording();
        if(gif === undefined) {
            throw workerError('gif_creator: the GIF worker was given a frame before the GIF\'s size');
        }
        return gif;
    };

    const handleOpen = async (request: Extract<GifWorkerRequest, { type: 'open' }>): Promise<GifWorkerReply> => {
        const module = loadWasmGifModule(wasm());
        const decode = await probeDecodeSupport();
        recording = { module, quality: request.quality, maxBytes: request.maxBytes, decode };
        return { type: 'opened', decode };
    };

    const handleStart = (request: Extract<GifWorkerRequest, { type: 'start' }>): GifWorkerReply => {
        const open = openRecording();
        const size = { width: request.width, height: request.height };
        open.gif = { encoder: open.module.start({ ...size, quality: open.quality, maxBytes: open.maxBytes }), size };
        return { type: 'ok' };
    };

    /** The pixels of `image`, decoded here at the GIF's size `size`. */
    const decodeHere = async (image: GifFrameImage, size: PixelSize): Promise<Uint8Array> => {
        const { decode } = openRecording();
        if(!decode.available) {
            throw workerError('gif_creator: the GIF worker cannot decode images');
        }
        try {
            return await decodeImage(image, size, decode.resize);
        } catch (err) {
            const cause = err instanceof Error ? err.message : String(err);
            throw workerError(`gif_creator: could not decode a capture: ${cause}`);
        }
    };

    /** A capture into the GIF: through the capture pass when it fills the GIF at a whole scale, else (or when the pass refuses it) through the browser's decoder. */
    const handleImage = async (request: Extract<GifWorkerRequest, { type: 'frameImage' }>): Promise<GifWorkerReply> => {
        const { encoder, size } = startedGif();
        const scale = boxScale(request.image, size);
        let fusedMiss: string | undefined;
        if(scale !== undefined) {
            const outcome = encoder.addPng(request.image.png, scale, request.atCs);
            if(outcome.added) {
                return added(encoder, outcome.fits, 'fused');
            }
            fusedMiss = outcome.reason;
        }
        let rgba: Uint8Array;
        try {
            rgba = await decodeHere(request.image, size);
        } catch (err) {
            throw fusedMiss === undefined || !(err instanceof Error) ? err : new DecodeAfterRefusalError(err, fusedMiss);
        }
        return added(encoder, encoder.addFrame(rgba, request.atCs), 'image', fusedMiss);
    };

    const handle = async (request: GifWorkerRequest): Promise<GifWorkerReply> => {
        switch(request.type) {
            case 'open': {
                return handleOpen(request);
            }
            case 'start': {
                return handleStart(request);
            }
            case 'frame': {
                const { encoder } = startedGif();
                return added(encoder, encoder.addFrame(new Uint8Array(request.rgba), request.atCs), 'page');
            }
            case 'frameImage': {
                return handleImage(request);
            }
            case 'finish': {
                const { gif, durationCs } = startedGif().encoder.finish(request.endCs);
                return { type: 'done', gif: gif.buffer, durationCs };
            }
        }
    };

    const answer = async (data: unknown): Promise<void> => {
        if(!isRequest(data)) {
            scope.postMessage({ type: 'error', message: 'malformed gif-worker request' });
            return;
        }
        try {
            const reply = await handle(data);
            scope.postMessage(reply, reply.type === 'done' ? [reply.gif] : undefined);
        } catch (err) {
            recording = undefined;
            scope.postMessage(errorReply(err));
        }
    };

    // Requests are answered one after another in arrival order, so replies go
    // out in request order even though decoding is asynchronous.
    let queue: Promise<void> = Promise.resolve();
    scope.addEventListener('message', (ev: { data?: unknown }): void => {
        queue = queue.then(async () => answer(ev.data));
    });
    return { whenIdle: async () => queue };
}

// Install against the worker global when run as a worker, where `self` is the
// global. Only `gif-worker.js` bundles this module's code (the background page
// imports its types only). Bun's global is its own `self` too, so importing it
// in a test installs on that global, where nothing posts messages.
const workerSelf = (globalThis as { self?: unknown }).self;
if(workerSelf !== undefined && workerSelf === globalThis) {
    installGifWorker(globalThis);
}
