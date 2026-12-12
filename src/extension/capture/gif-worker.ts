/**
 * Dedicated Web Worker that encodes a `gif_creator` export: it runs the GIF
 * encoder's WebAssembly module (`gif-wasm.ts`) off the background page's
 * main thread and, when it can, decodes and scales the kept frames itself.
 *
 * ## Protocol
 *
 * One worker encodes one GIF. The background page (`gif-encoder.ts`) sends
 * one {@link GifWorkerRequest} at a time and waits for its one
 * {@link GifWorkerReply} before sending the next:
 *
 *   1. `open` — the GIF's size, quality and number of palette samples; reply
 *      `opened` once the module (embedded in this bundle) runs, saying
 *      whether this worker can decode frames ({@link DecodeSupport}).
 *   2. Palette samples, before any frame, in one of two forms: `sampleImage`
 *      (a kept frame, `GifFrameImage`: the worker decodes it) or `sample`
 *      (RGBA the page decoded); reply `ok`.
 *   3. Frames, in one of two forms: `frameImage` or `frame` (RGBA and its
 *      delay); reply `ok`.
 *   4. `finish` — reply `done` with the GIF's bytes (transferred).
 *
 * The page sends images when `opened` says the worker can decode them and
 * pixels when it cannot.
 *
 * Any failure is the reply `error` with a message; the page then terminates
 * the worker. Requests are handled in arrival order, each to its end.
 *
 * ## Decoding in the worker
 *
 * A frame is decoded and scaled to the size it is drawn at in one native call,
 * `createImageBitmap(png, { resizeWidth, resizeHeight, resizeQuality: 'high' })`
 * (no resize options when it is drawn at its own size), then drawn centred on
 * a black `OffscreenCanvas` of the GIF's size and read back once with
 * `getImageData` (`frameToRgba`, `gif-pixels.ts`, the same code the page runs
 * on the fallback path). A bitmap that comes back at its own size, because the
 * engine ignores resize options, is scaled by canvas draws instead; the worker
 * checks at `open` which of the two it has ({@link DecodeSupport}). Every
 * bitmap is closed.
 *
 * Each frame is decoded once. A palette sample's pixels are kept after they
 * go to the encoder, as many as fit in {@link MAX_RETAINED_SAMPLE_BYTES}, and
 * the frame request for the same frame uses them instead of decoding again;
 * a sample that did not fit is decoded a second time.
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
import { type GifFrameImage, frameToRgba, sameSize } from './gif-pixels';
import { type WasmGifEncoder, decodeEmbeddedWasm, openWasmGifEncoder } from './gif-wasm';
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

/** A request from the background page. Pixel buffers hold exactly width × height × 4 bytes. */
export type GifWorkerRequest
    = | { type: 'open', width: number, height: number, quality: number, sampleFrames: number }
      | { type: 'sample', rgba: ArrayBuffer }
      | { type: 'frame', rgba: ArrayBuffer, delayCs: number }
      | { type: 'sampleImage', index: number, image: GifFrameImage }
      | { type: 'frameImage', index: number, image: GifFrameImage, delayCs: number }
      | { type: 'finish' };

/** The worker's reply to one request. */
export type GifWorkerReply
    = | { type: 'ok' }
      | { type: 'opened', decode: DecodeSupport }
      | { type: 'done', gif: ArrayBuffer }
      | { type: 'error', message: string };

/**
 * The most bytes of decoded palette samples the worker keeps for the frame
 * requests that follow (200 MB: all 8 samples of a GIF up to 6.2 megapixels,
 * e.g. 2056 × 1238 is 2.5).
 */
export const MAX_RETAINED_SAMPLE_BYTES = 200_000_000;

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

const REQUEST_TYPES: ReadonlySet<string> = new Set(['open', 'sample', 'frame', 'sampleImage', 'frameImage', 'finish']);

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
    const bitmap = scaleWhileDecoding
        ? await createImageBitmap(image.png, { resizeWidth: image.fit.width, resizeHeight: image.fit.height, resizeQuality: 'high' })
        : await createImageBitmap(image.png);
    try {
        return frameToRgba(bitmap, image.fit, gif);
    } finally {
        bitmap.close();
    }
}

/** Decoded palette samples kept for the frames that follow them, within a byte budget. */
class RetainedSamples {
    readonly #budget: number;
    readonly #pixels = new Map<number, Uint8Array>();
    #bytes = 0;

    public constructor(budget: number) {
        this.#budget = budget;
    }

    /** Keep `rgba` as frame `index`'s pixels if the budget holds it. */
    public retain(index: number, rgba: Uint8Array): void {
        if(!this.#pixels.has(index) && this.#bytes + rgba.byteLength <= this.#budget) {
            this.#pixels.set(index, rgba);
            this.#bytes += rgba.byteLength;
        }
    }

    /** The kept pixels of frame `index`, released from the store, or `undefined`. */
    public take(index: number): Uint8Array | undefined {
        const rgba = this.#pixels.get(index);
        if(rgba !== undefined) {
            this.#pixels.delete(index);
            this.#bytes -= rgba.byteLength;
        }
        return rgba;
    }

    public clear(): void {
        this.#pixels.clear();
        this.#bytes = 0;
    }
}

/** The GIF being encoded: its encoder and the settings the frame requests need. */
interface OpenGif {
    encoder: WasmGifEncoder
    size:    PixelSize
    resize:  boolean
}

/**
 * Wire the worker scope's messages to the encoder. Exported and called with
 * the live scope at module load, so the unit tests can drive it through a
 * fake scope with the real module. `wasm` gives the encoder module's bytes
 * when a GIF is opened: the embedded ones, unless a test supplies its own.
 * `retainBytes` is the budget of {@link MAX_RETAINED_SAMPLE_BYTES}.
 */
export function installGifWorker(
    scope: GifWorkerScope,
    wasm: () => Uint8Array<ArrayBuffer> = () => decodeEmbeddedWasm(GIF_ENCODER_WASM_BASE64),
    retainBytes: number = MAX_RETAINED_SAMPLE_BYTES
): InstalledGifWorker {
    let gif: OpenGif | undefined;
    let canDecode = false;
    const retained = new RetainedSamples(retainBytes);

    const openGif = (): OpenGif => {
        if(gif === undefined) {
            throw new InternalError('gif_creator: the GIF worker has no open GIF', { tool: 'gif_creator', action: 'export' });
        }
        return gif;
    };

    /** The pixels of frame `index`, decoded from `image` (`what` names the step for an error). */
    const decode = async (open: OpenGif, index: number, what: string, image: GifFrameImage): Promise<Uint8Array> => {
        if(!canDecode) {
            throw new InternalError('gif_creator: the GIF worker cannot decode images', { tool: 'gif_creator', action: 'export' });
        }
        try {
            return await decodeImage(image, open.size, open.resize);
        } catch (err) {
            const cause = err instanceof Error ? err.message : String(err);
            throw new InternalError(
                `gif_creator: could not decode ${what} (frame ${(index + 1).toString()} of the recording): ${cause}`,
                { tool: 'gif_creator', action: 'export', phase: what, frameIndex: index }
            );
        }
    };

    const handleOpen = async (request: Extract<GifWorkerRequest, { type: 'open' }>): Promise<GifWorkerReply> => {
        const encoder = openWasmGifEncoder(wasm(), request);
        const decodeSupport = await probeDecodeSupport();
        canDecode = decodeSupport.available;
        gif = { encoder, size: { width: request.width, height: request.height }, resize: decodeSupport.available && decodeSupport.resize };
        return { type: 'opened', decode: decodeSupport };
    };

    const handleFinish = (): Extract<GifWorkerReply, { type: 'done' }> => {
        const bytes = openGif().encoder.finish();
        gif = undefined;
        retained.clear();
        return { type: 'done', gif: bytes.buffer };
    };

    const handle = async (request: GifWorkerRequest): Promise<GifWorkerReply> => {
        switch(request.type) {
            case 'open': {
                return handleOpen(request);
            }
            case 'sample': {
                openGif().encoder.addSample(new Uint8Array(request.rgba));
                return { type: 'ok' };
            }
            case 'frame': {
                openGif().encoder.addFrame(new Uint8Array(request.rgba), request.delayCs);
                return { type: 'ok' };
            }
            case 'sampleImage': {
                const open = openGif();
                const rgba = await decode(open, request.index, 'a palette sample', request.image);
                open.encoder.addSample(rgba);
                retained.retain(request.index, rgba);
                return { type: 'ok' };
            }
            case 'frameImage': {
                const open = openGif();
                const rgba = retained.take(request.index) ?? await decode(open, request.index, 'a frame', request.image);
                open.encoder.addFrame(rgba, request.delayCs);
                return { type: 'ok' };
            }
            case 'finish': {
                return handleFinish();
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
            gif = undefined;
            retained.clear();
            scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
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
