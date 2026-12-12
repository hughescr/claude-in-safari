/**
 * Dedicated Web Worker that encodes a `gif_creator` export: it runs the GIF
 * encoder's WebAssembly module (`gif-wasm.ts`) off the background page's
 * main thread, which keeps decoding the next frame meanwhile.
 *
 * ## Protocol
 *
 * One worker encodes one GIF. The background page (`gif-encoder.ts`) sends
 * one {@link GifWorkerRequest} at a time and waits for its one
 * {@link GifWorkerReply} before sending the next:
 *
 *   1. `open` — the GIF's size, quality and number of palette samples; reply
 *      `ok` once the module (embedded in this bundle) runs.
 *   2. `sample` — one frame's RGBA pixels for the palette, before any frame;
 *      reply `ok`.
 *   3. `frame` — one frame's RGBA pixels and its delay; reply `ok`.
 *   4. `finish` — reply `done` with the GIF's bytes (transferred).
 *
 * Any failure is the reply `error` with a message; the page then terminates
 * the worker. Each request is handled synchronously, in arrival order.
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
import { type WasmGifEncoder, decodeEmbeddedWasm, openWasmGifEncoder } from './gif-wasm';
import { GIF_ENCODER_WASM_BASE64 } from './gif-wasm-bytes';

/** A request from the background page. Pixel buffers hold exactly width × height × 4 bytes. */
export type GifWorkerRequest
    = | { type: 'open', width: number, height: number, quality: number, sampleFrames: number }
      | { type: 'sample', rgba: ArrayBuffer }
      | { type: 'frame', rgba: ArrayBuffer, delayCs: number }
      | { type: 'finish' };

/** The worker's reply to one request. */
export type GifWorkerReply
    = | { type: 'ok' }
      | { type: 'done', gif: ArrayBuffer }
      | { type: 'error', message: string };

/**
 * Narrow slice of the `DedicatedWorkerGlobalScope` the worker touches,
 * declared locally so the WebWorker lib is not needed.
 */
interface GifWorkerScope {
    addEventListener: (type: 'message', handler: (ev: { data?: unknown }) => void) => void
    postMessage:      (message: GifWorkerReply, transfer?: ArrayBuffer[]) => void
}

function isRequest(value: unknown): value is GifWorkerRequest {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const type = (value as { type?: unknown }).type;
    return type === 'open' || type === 'sample' || type === 'frame' || type === 'finish';
}

/**
 * Wire the worker scope's messages to the encoder. Exported and called with
 * the live scope at module load, so the unit tests can drive it through a
 * fake scope with the real module. `wasm` gives the encoder module's bytes
 * when a GIF is opened: the embedded ones, unless a test supplies its own.
 */
export function installGifWorker(
    scope: GifWorkerScope,
    wasm: () => Uint8Array<ArrayBuffer> = () => decodeEmbeddedWasm(GIF_ENCODER_WASM_BASE64)
): void {
    let encoder: WasmGifEncoder | undefined;

    const encoderOrThrow = (): WasmGifEncoder => {
        if(encoder === undefined) {
            throw new InternalError('gif_creator: the GIF worker has no open GIF', { tool: 'gif_creator', action: 'export' });
        }
        return encoder;
    };

    const handle = (request: GifWorkerRequest): void => {
        switch(request.type) {
            case 'open': {
                encoder = openWasmGifEncoder(wasm(), request);
                scope.postMessage({ type: 'ok' });
                return;
            }
            case 'sample': {
                encoderOrThrow().addSample(new Uint8Array(request.rgba));
                scope.postMessage({ type: 'ok' });
                return;
            }
            case 'frame': {
                encoderOrThrow().addFrame(new Uint8Array(request.rgba), request.delayCs);
                scope.postMessage({ type: 'ok' });
                return;
            }
            case 'finish': {
                const gif = encoderOrThrow().finish();
                encoder = undefined;
                scope.postMessage({ type: 'done', gif: gif.buffer }, [gif.buffer]);
            }
        }
    };

    // Every request is handled synchronously, so replies go out in request order.
    scope.addEventListener('message', (ev: { data?: unknown }): void => {
        if(!isRequest(ev.data)) {
            scope.postMessage({ type: 'error', message: 'malformed gif-worker request' });
            return;
        }
        try {
            handle(ev.data);
        } catch (err) {
            encoder = undefined;
            scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        }
    });
}

// Install against the worker global when run as a worker, where `self` is the
// global. Only `gif-worker.js` bundles this module's code (the background page
// imports its types only). Bun's global is its own `self` too, so importing it
// in a test installs on that global, where nothing posts messages.
const workerSelf = (globalThis as { self?: unknown }).self;
if(workerSelf !== undefined && workerSelf === globalThis) {
    installGifWorker(globalThis);
}
