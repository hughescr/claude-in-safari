/**
 * The background page's side of the GIF encoder: each `gif_creator` export
 * starts a dedicated `gif-worker.js` Worker, which holds the encoder's
 * WebAssembly module (embedded in the bundle), and feeds it one frame at a
 * time (`gif-worker.ts` has the protocol). The worker is terminated when the
 * export ends, however it ends.
 *
 * The worker script is resolved with `runtime.getURL`, called as a method of
 * `runtime` (a detached `getURL` returns a wrong URL on Safari), and is listed
 * in the manifest's `web_accessible_resources`; the build smoke test runs the
 * built script as a Worker. Compiling the module needs the manifest's
 * `'wasm-unsafe-eval'`.
 *
 * Failures: anything that stops the encoder from starting — no
 * `runtime.getURL` or `Worker`, a worker that fails to load, a module that is
 * missing from the bundle, is not WebAssembly or cannot be compiled (no
 * `'wasm-unsafe-eval'`), or will not start the GIF — is `not_supported` with
 * `requires: 'gif_encoder_bundle'` (a misbuilt or misinstalled extension); a
 * failure once it runs is `internal_error`.
 *
 * Every request waits at most {@link GIF_WORKER_REQUEST_TIMEOUT_MS} for its
 * reply, a request that has the worker decode a frame included. A worker that
 * never answers fails the export with an `internal_error` naming what it was
 * asked to do, and the worker is terminated. The limit is per request (one
 * frame's work), never per export, so a long recording cannot reach it. It is
 * far above the slowest legitimate request, the first frame (it learns the
 * palette: about 1 s at the best quality for a 2056 × 1238 page, 5 s for a
 * 4112 × 2476 one). The whole export of a long recording takes minutes, which
 * is why the app gives `export` its own, longer reply limit.
 *
 * Who decodes a kept frame is the worker's answer to `open`
 * ({@link GifEncodeSession.decodesImages}); how it answered is logged once per
 * encoder with the host's `log` (the background page's console), and is not
 * part of any result.
 */

import { InternalError, NotSupportedError } from '../../errors';
import type { GifFrameImage } from './gif-pixels';
import type { GifEncodeOptions } from './gif-wasm';
import type { DecodeSupport, GifWorkerReply, GifWorkerRequest } from './gif-worker';

/** One GIF being encoded: palette samples first, then frames, then `finish`. */
export interface GifEncodeSession {
    /**
     * Whether the worker decodes kept frames itself
     * ({@link GifEncodeSession.addPaletteImage}, {@link GifEncodeSession.addFrameImage});
     * when it cannot, the page decodes and sends pixels.
     */
    readonly decodesImages: boolean
    /** Add one frame's RGBA pixels to the palette sample (before any frame). */
    addPaletteSample:       (rgba: Uint8Array) => Promise<void>
    /** Add a frame of RGBA pixels shown for `delayCs` hundredths of a second. */
    addFrame:               (rgba: Uint8Array, delayCs: number) => Promise<void>
    /** Worker decodes: add kept frame number `index` of the recording to the palette sample. */
    addPaletteImage:        (image: GifFrameImage, index: number) => Promise<void>
    /** Worker decodes: add kept frame number `index`, shown for `delayCs` hundredths of a second. */
    addFrameImage:          (image: GifFrameImage, index: number, delayCs: number) => Promise<void>
    /** The GIF's bytes. */
    finish:                 () => Promise<Uint8Array>
    /** Release the encoder; idempotent, and safe after a failure. */
    close:                  () => void
}

/** Starts GIF encodings. Production: {@link buildWorkerGifEncoder}; tests inject their own. */
export interface GifEncoderApi {
    open: (options: GifEncodeOptions) => Promise<GifEncodeSession>
}

/** The slice of a `Worker` the session uses. */
export interface GifWorkerLike {
    postMessage:      (message: GifWorkerRequest, transfer?: ArrayBuffer[]) => void
    terminate:        () => void
    addEventListener: (type: 'message' | 'error' | 'messageerror', handler: (ev: { data?: unknown, message?: unknown }) => void) => void
}

/** What the encoder needs from the background page; tests inject their own. */
export interface GifWorkerHost {
    /** The extension URL of a packaged file. */
    getResourceUrl: (path: string) => string
    /** Start a dedicated Worker running the script at `url`. */
    createWorker:   (url: string) => GifWorkerLike
    /** Call `callback` once after `ms` milliseconds; the returned function cancels it. */
    startTimeout:   (callback: () => void, ms: number) => () => void
    /** Say something once to whoever debugs the extension (the background page's console); none: nothing is logged. */
    log?:           (message: string) => void
}

/** How long one request to the worker may wait for its reply (20 s); see the file comment. */
export const GIF_WORKER_REQUEST_TIMEOUT_MS = 20_000;

function bundleError(detail: string): NotSupportedError {
    return new NotSupportedError(
        `gif_creator: the GIF encoder is not available in this extension (${detail}).`,
        { tool: 'gif_creator', action: 'export', requires: 'gif_encoder_bundle' }
    );
}

/** A failure of the encoder, keeping the bare detail for {@link bundleError} during `open`. */
class EncoderFailure extends InternalError {
    public readonly detail: string;

    public constructor(detail: string) {
        super(`gif_creator: the GIF encoder failed: ${detail}`, { tool: 'gif_creator', action: 'export' });
        this.detail = detail;
    }
}

function encoderError(detail: string): EncoderFailure {
    return new EncoderFailure(detail);
}

/**
 * The worker did not answer within {@link GIF_WORKER_REQUEST_TIMEOUT_MS}.
 * Not an {@link EncoderFailure}: `open` keeps it an `internal_error` rather
 * than turning it into a bundle error.
 */
class EncoderTimeout extends InternalError {
    /** What went wrong, without the `gif_creator:` prefix (what later requests report). */
    public readonly detail: string;

    public constructor(phase: string) {
        const detail = `the GIF worker did not reply within ${(GIF_WORKER_REQUEST_TIMEOUT_MS / 1000).toString()} s while trying to ${phase}`;
        super(`gif_creator: ${detail}`, { tool: 'gif_creator', action: 'export', phase, timeoutMs: GIF_WORKER_REQUEST_TIMEOUT_MS });
        this.detail = detail;
    }
}

interface RuntimeLike {
    getURL: (path: string) => string
}

/** `runtime` of whichever extension global the page has. */
function extensionRuntime(): RuntimeLike | undefined {
    const root = globalThis as { browser?: { runtime?: RuntimeLike }, chrome?: { runtime?: RuntimeLike } };
    const runtime = root.browser?.runtime ?? root.chrome?.runtime;
    return typeof runtime?.getURL === 'function' ? runtime : undefined;
}

/** Production {@link GifWorkerHost}: the background page's globals. */
const defaultGifWorkerHost: GifWorkerHost = {
    getResourceUrl: (path) => {
        const runtime = extensionRuntime();
        if(runtime === undefined) {
            throw bundleError('runtime.getURL is unavailable');
        }
        return runtime.getURL(path);
    },
    createWorker: (url) => {
        const WorkerCtor = (globalThis as { Worker?: new (scriptUrl: string) => GifWorkerLike }).Worker;
        if(typeof WorkerCtor !== 'function') {
            throw bundleError('Worker is unavailable');
        }
        return new WorkerCtor(url);
    },
    startTimeout: (callback, ms) => {
        const handle = globalThis.setTimeout(callback, ms);
        return () => {
            globalThis.clearTimeout(handle);
        };
    },
    log: (message) => {
        // ast-grep-ignore: no-raw-console
        console.info(`[claude-in-safari] ${message}`); // eslint-disable-line no-console -- the background page inspector is the only log sink in the extension
    },
};

/** What the log line says about how the worker decodes frames. */
function describeDecodeSupport(support: DecodeSupport): string {
    if(!support.available) {
        return `gif_creator: the GIF worker has no ${support.missing}, so the background page decodes the frames and sends the worker their pixels`;
    }
    return support.resize
        ? 'gif_creator: the GIF worker decodes and scales each frame in one createImageBitmap call'
        : 'gif_creator: the GIF worker decodes the frames; createImageBitmap ignores resize options there, so it scales them with canvas draws';
}

/** The bytes of `rgba` as a buffer of their own, so they can be transferred. */
function ownBuffer(rgba: Uint8Array): ArrayBuffer {
    const { buffer } = rgba;
    if(buffer instanceof ArrayBuffer && rgba.byteOffset === 0 && rgba.byteLength === buffer.byteLength) {
        return buffer;
    }
    return new Uint8Array(rgba).buffer;
}

function isReply(value: unknown): value is GifWorkerReply {
    const type = (value as { type?: unknown } | null)?.type;
    return type === 'ok' || type === 'opened' || type === 'done' || type === 'error';
}

/** The request in flight: how its reply, or its failure, settles the caller's promise. */
interface PendingRequest {
    resolve: (reply: GifWorkerReply) => void
    reject:  (err: Error) => void
}

/**
 * One worker, one request in flight at a time, each waiting at most
 * {@link GIF_WORKER_REQUEST_TIMEOUT_MS}. A worker `error` or `messageerror`
 * event, or a request that gets no reply in time, fails the request in flight
 * and every later one, and terminates the worker.
 */
class WorkerSession implements GifEncodeSession {
    readonly #worker:       GifWorkerLike;
    readonly #startTimeout: GifWorkerHost['startTimeout'];

    #pending: PendingRequest | undefined;
    #failure: string | undefined;
    #closed = false;
    #terminated = false;
    #decodesImages = false;

    public constructor(worker: GifWorkerLike, startTimeout: GifWorkerHost['startTimeout']) {
        this.#worker = worker;
        this.#startTimeout = startTimeout;
        worker.addEventListener('message', (ev) => {
            const pending = this.#pending;
            this.#pending = undefined;
            if(isReply(ev.data)) {
                pending?.resolve(ev.data);
            } else {
                pending?.reject(encoderError('the GIF worker sent a malformed reply'));
            }
        });
        worker.addEventListener('error', (ev) => {
            this.#fail(typeof ev.message === 'string' && ev.message !== '' ? `the GIF worker failed (${ev.message})` : 'the GIF worker failed');
        });
        worker.addEventListener('messageerror', () => {
            this.#fail('a reply from the GIF worker could not be read');
        });
    }

    /**
     * Send `request` (`phase` says what it asks for, for the timeout's message)
     * and wait for its reply; an `error` reply rejects.
     */
    public async request(request: GifWorkerRequest, phase: string, transfer: ArrayBuffer[] = []): Promise<GifWorkerReply> {
        if(this.#closed) {
            throw encoderError('the export was already ended');
        }
        if(this.#failure !== undefined) {
            throw encoderError(this.#failure);
        }
        const reply = await new Promise<GifWorkerReply>((resolve, reject) => {
            const cancelTimeout = this.#startTimeout(() => {
                const timeout = new EncoderTimeout(phase);
                this.#fail(timeout.detail, timeout);
            }, GIF_WORKER_REQUEST_TIMEOUT_MS);
            this.#pending = {
                resolve: (answer) => {
                    cancelTimeout();
                    resolve(answer);
                },
                reject: (err) => {
                    cancelTimeout();
                    reject(err);
                },
            };
            try {
                this.#worker.postMessage(request, transfer);
            } catch (err) {
                this.#pending = undefined;
                cancelTimeout();
                throw err;
            }
        });
        if(reply.type === 'error') {
            throw encoderError(reply.message);
        }
        return reply;
    }

    /** Start the GIF; what the worker says about decoding decides {@link GifEncodeSession.decodesImages}. Returns that answer. */
    public async open(options: GifEncodeOptions): Promise<DecodeSupport> {
        const reply = await this.request({ type: 'open', ...options }, 'start the GIF');
        if(reply.type !== 'opened') {
            throw encoderError('the GIF worker started without saying whether it decodes images');
        }
        this.#decodesImages = reply.decode.available;
        return reply.decode;
    }

    public get decodesImages(): boolean {
        return this.#decodesImages;
    }

    public async addPaletteImage(image: GifFrameImage, index: number): Promise<void> {
        await this.request({ type: 'sampleImage', index, image }, 'decode a palette sample');
    }

    public async addFrameImage(image: GifFrameImage, index: number, delayCs: number): Promise<void> {
        await this.request({ type: 'frameImage', index, image, delayCs }, 'decode and add a frame');
    }

    public async addPaletteSample(rgba: Uint8Array): Promise<void> {
        const buffer = ownBuffer(rgba);
        await this.request({ type: 'sample', rgba: buffer }, 'add a palette sample', [buffer]);
    }

    public async addFrame(rgba: Uint8Array, delayCs: number): Promise<void> {
        const buffer = ownBuffer(rgba);
        await this.request({ type: 'frame', rgba: buffer, delayCs }, 'add a frame', [buffer]);
    }

    public async finish(): Promise<Uint8Array> {
        const reply = await this.request({ type: 'finish' }, 'finish the GIF');
        if(reply.type !== 'done') {
            throw encoderError('the GIF worker finished without the GIF');
        }
        return new Uint8Array(reply.gif);
    }

    public close(): void {
        if(this.#closed) {
            return;
        }
        this.#closed = true;
        this.#pending?.reject(encoderError('the export was ended'));
        this.#pending = undefined;
        this.#terminate();
    }

    /** Record `detail` as why every later request fails, fail the one in flight with `error`, and stop the worker. */
    #fail(detail: string, error: Error = encoderError(detail)): void {
        this.#failure = detail;
        const pending = this.#pending;
        this.#pending = undefined;
        pending?.reject(error);
        this.#terminate();
    }

    #terminate(): void {
        if(!this.#terminated) {
            this.#terminated = true;
            this.#worker.terminate();
        }
    }
}

/** The production {@link GifEncoderApi}: a `gif-worker.js` Worker per export. */
export function buildWorkerGifEncoder(host: GifWorkerHost = defaultGifWorkerHost): GifEncoderApi {
    let logged = false;
    return {
        open: async (options) => {
            const workerUrl = host.getResourceUrl('gif-worker.js');
            let worker: GifWorkerLike;
            try {
                worker = host.createWorker(workerUrl);
            } catch (err) {
                if(err instanceof NotSupportedError) {
                    throw err;
                }
                throw bundleError(`gif-worker.js could not be started: ${err instanceof Error ? err.message : String(err)}`);
            }
            const session = new WorkerSession(worker, host.startTimeout);
            try {
                const support = await session.open(options);
                if(!logged) {
                    logged = true;
                    host.log?.(describeDecodeSupport(support));
                }
            } catch (err) {
                session.close();
                throw err instanceof EncoderFailure ? bundleError(`the GIF worker could not start: ${err.detail}`) : err;
            }
            return session;
        },
    };
}
