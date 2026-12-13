/**
 * The background page's side of the GIF encoder: each `gif_creator`
 * recording starts a dedicated `gif-worker.js` Worker when it starts, which
 * holds the encoder's WebAssembly module (embedded in the bundle), and feeds
 * it each frame as it is captured (`gif-worker.ts` has the protocol). The
 * worker lives as long as the recording can still add frames.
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
 * `'wasm-unsafe-eval'`) — is `not_supported` with `requires:
 * 'gif_encoder_bundle'` (a misbuilt or misinstalled extension); a failure
 * once it runs is `internal_error` naming what the worker was asked to do
 * (`data.phase`; `wait for the next frame` when it fails with no request in
 * flight), every later request fails with it, and the recording is told at
 * once ({@link GifEncodeSession.onFailure}). Releasing the worker on purpose
 * (`close`) is not a failure.
 *
 * Every request waits at most {@link GIF_WORKER_REQUEST_TIMEOUT_MS} for its
 * reply, a request that has the worker decode a capture included. A worker
 * that never answers fails with an `internal_error` naming what it was asked
 * to do, and is terminated. The limit is per request (one frame's work), so
 * the length of a recording never reaches it. It is far above the slowest
 * legitimate request, the first frame (it learns the global palette: about
 * 1 s at the best quality for a 2056 × 1238 page, 5 s for a 4112 × 2476 one).
 *
 * Who decodes a capture is the worker's answer to `open`
 * ({@link GifEncodeSession.decodesImages}); {@link GifEncodeSession.decodePath}
 * says how, for the background page's log, and each frame's outcome says who
 * decoded it ({@link GifFrameOutcome.decodedBy}).
 */

import { InternalError, NotSupportedError } from '../../errors';
import type { GifFrameImage } from './gif-pixels';
import type { FinishedGifBytes, GifEncoderStats } from './gif-wasm';
import type { DecodeSupport, FrameDecoder, GifWorkerReply, GifWorkerRequest } from './gif-worker';
import type { PixelSize } from './screenshot-scale';
import { extensionUrl, workerConstructor } from './worker-host';

/**
 * What the encoder did with one frame: whether it fit under the GIF's size
 * limit (else it was not added), how the GIF has grown, who decoded it, and,
 * when the encoder's capture pass refused it, why.
 */
export interface GifFrameOutcome {
    fits:       boolean
    stats:      GifEncoderStats
    decodedBy:  FrameDecoder
    fusedMiss?: string
}

/** What a recording's encoder needs before its first frame. */
export interface GifOpenOptions {
    /** `options.quality`, 1 (best, slowest) … 30 (fastest). */
    quality:  number
    /** The finished GIF never passes this many bytes. */
    maxBytes: number
}

/** One recording's GIF being encoded: `start` once, then frames as they are captured, and `finish` at any point. */
export interface GifEncodeSession {
    /**
     * Whether the worker decodes captures itself ({@link GifEncodeSession.addFrameImage});
     * when it cannot, the page decodes and sends pixels ({@link GifEncodeSession.addFrame}).
     */
    readonly decodesImages: boolean
    /** How captures are decoded, in words, for the background page's log. */
    readonly decodePath:    string
    /** Start the GIF at its size, fixed by the recording's first capture. */
    start:                  (size: PixelSize) => Promise<void>
    /** Add a frame of RGBA pixels captured at `atCs` hundredths of a second on the recording's clock. */
    addFrame:               (rgba: Uint8Array, atCs: number) => Promise<GifFrameOutcome>
    /**
     * Worker decodes: add a capture taken at `atCs`. Its PNG's buffer goes to
     * the worker without a copy (transferred: `image.png` is empty after) when
     * the PNG's bytes are the whole buffer, as `GifFramesApi.keep`
     * (`gif-frames.ts`) gives them; else a copy of them goes.
     */
    addFrameImage:          (image: GifFrameImage, atCs: number) => Promise<GifFrameOutcome>
    /** The GIF's bytes as they would be if the recording ended at `endCs`, and how long it plays; frames may follow. */
    finish:                 (endCs: number) => Promise<FinishedGifBytes>
    /** Release the encoder; idempotent, and safe after a failure. Releasing it is not a failure. */
    close:                  () => void
    /**
     * Have `listener` told, once, when the encoder fails, whether or not a
     * request was in flight (a worker that dies while waiting for the next
     * frame); at once when it has already failed.
     */
    onFailure:              (listener: (failure: InternalError) => void) => void
}

/** Starts recordings' encoders. Production: {@link buildWorkerGifEncoder}; tests inject their own. */
export interface GifEncoderApi {
    open: (options: GifOpenOptions) => Promise<GifEncodeSession>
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
}

/** How long one request to the worker may wait for its reply (20 s); see the file comment. */
export const GIF_WORKER_REQUEST_TIMEOUT_MS = 20_000;

function bundleError(detail: string): NotSupportedError {
    return new NotSupportedError(
        `gif_creator: the GIF encoder is not available in this extension (${detail}).`,
        { tool: 'gif_creator', action: 'start_recording', requires: 'gif_encoder_bundle' }
    );
}

/**
 * A failure of the encoder while it was trying to do `phase`, keeping the
 * bare detail for {@link bundleError} during `open`, and `fusedMiss` when the
 * capture pass had refused the capture whose decode failed.
 */
class EncoderFailure extends InternalError {
    public readonly detail:     string;
    public readonly fusedMiss?: string;

    public constructor(phase: string, detail: string, fusedMiss?: string) {
        super(`gif_creator: the GIF encoder failed while trying to ${phase}: ${detail}`, { tool: 'gif_creator', phase });
        this.detail = detail;
        if(fusedMiss !== undefined) {
            this.fusedMiss = fusedMiss;
        }
    }
}

/**
 * The worker did not answer within {@link GIF_WORKER_REQUEST_TIMEOUT_MS}.
 * Not an {@link EncoderFailure}: `open` keeps it an `internal_error` rather
 * than turning it into a bundle error.
 */
class EncoderTimeout extends InternalError {
    public constructor(phase: string) {
        super(
            `gif_creator: the GIF worker did not reply within ${(GIF_WORKER_REQUEST_TIMEOUT_MS / 1000).toString()} s while trying to ${phase}`,
            { tool: 'gif_creator', phase, timeoutMs: GIF_WORKER_REQUEST_TIMEOUT_MS }
        );
    }
}

/** Production {@link GifWorkerHost}: the background page's globals. */
const defaultGifWorkerHost: GifWorkerHost = {
    getResourceUrl: (path) => {
        const url = extensionUrl(path);
        if(url === undefined) {
            throw bundleError('runtime.getURL is unavailable');
        }
        return url;
    },
    createWorker: (url) => {
        const WorkerCtor = workerConstructor<GifWorkerLike>();
        if(WorkerCtor === undefined) {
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
};

/** How a worker that answered `open` with `support` decodes captures, in words. */
function describeDecodeSupport(support: DecodeSupport): string {
    if(!support.available) {
        return `the GIF worker has no ${support.missing}, so the background page decodes the captures and sends the worker their pixels`;
    }
    const browser = support.resize
        ? 'one createImageBitmap call decodes and scales it'
        : 'createImageBitmap decodes it and canvas draws scale it (createImageBitmap ignores resize options there)';
    const fused = 'one that fills the GIF at 1, 2 or 3 times its size in the encoder\'s WebAssembly capture pass';
    return `the GIF worker decodes the captures: ${fused}, any other (or one the pass refuses) with the browser's decoder, where ${browser}`;
}

/** The bytes of `bytes` as a buffer of their own, so they can be transferred. */
function ownBuffer(bytes: Uint8Array): ArrayBuffer {
    const { buffer } = bytes;
    if(buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === buffer.byteLength) {
        return buffer;
    }
    return new Uint8Array(bytes).buffer;
}

const REPLY_TYPES: ReadonlySet<unknown> = new Set(['ok', 'opened', 'added', 'done', 'error']);

function isReply(value: unknown): value is GifWorkerReply {
    return REPLY_TYPES.has((value as { type?: unknown } | null)?.type);
}

/** What a worker that fails with no request in flight was doing, for the failure's message. */
const IDLE_PHASE = 'wait for the next frame';

/** The request in flight: how its reply, or its failure, settles the caller's promise. */
interface PendingRequest {
    phase:   string
    resolve: (reply: GifWorkerReply) => void
    reject:  (err: Error) => void
}

/** The reply's type, or a failure naming `phase` when it is another. */
function expectReply<T extends GifWorkerReply['type']>(reply: GifWorkerReply, type: T, phase: string): Extract<GifWorkerReply, { type: T }> {
    if(reply.type !== type) {
        throw new EncoderFailure(phase, `the GIF worker answered ${reply.type}, not ${type}`);
    }
    return reply as Extract<GifWorkerReply, { type: T }>;
}

/**
 * One worker, one request in flight at a time (the caller sends the next once
 * the one before has settled), each waiting at most
 * {@link GIF_WORKER_REQUEST_TIMEOUT_MS}. A worker `error` or `messageerror`
 * event, an `error` reply, or a request that gets no reply in time, fails the
 * request in flight and every later one, terminates the worker, and tells the
 * {@link GifEncodeSession.onFailure} listener.
 */
class WorkerSession implements GifEncodeSession {
    readonly #worker:       GifWorkerLike;
    readonly #startTimeout: GifWorkerHost['startTimeout'];

    #pending:  PendingRequest | undefined;
    #failure:  InternalError | undefined;
    #listener: ((failure: InternalError) => void) | undefined;
    #closed = false;
    #terminated = false;
    #decode:   DecodeSupport = { available: false, missing: 'an answer to open' };

    public constructor(worker: GifWorkerLike, startTimeout: GifWorkerHost['startTimeout']) {
        this.#worker = worker;
        this.#startTimeout = startTimeout;
        worker.addEventListener('message', (ev) => {
            const pending = this.#pending;
            if(pending === undefined) {
                return;
            }
            this.#pending = undefined;
            if(isReply(ev.data)) {
                pending.resolve(ev.data);
            } else {
                this.#fail(new EncoderFailure(pending.phase, 'the GIF worker sent a malformed reply'), pending);
            }
        });
        worker.addEventListener('error', (ev) => {
            const detail = typeof ev.message === 'string' && ev.message !== '' ? `the GIF worker failed (${ev.message})` : 'the GIF worker failed';
            this.#fail(new EncoderFailure(this.#pending?.phase ?? IDLE_PHASE, detail));
        });
        worker.addEventListener('messageerror', () => {
            this.#fail(new EncoderFailure(this.#pending?.phase ?? IDLE_PHASE, 'a reply from the GIF worker could not be read'));
        });
    }

    /**
     * Send `request` (`phase` says what it asks for, for a failure's message)
     * and wait for its reply; an `error` reply rejects.
     */
    public async request(request: GifWorkerRequest, phase: string, transfer: ArrayBuffer[] = []): Promise<GifWorkerReply> {
        if(this.#failure !== undefined) {
            throw this.#failure;
        }
        if(this.#closed) {
            throw new EncoderFailure(phase, 'the recording\'s encoder was already released');
        }
        const reply = await new Promise<GifWorkerReply>((resolve, reject) => {
            const cancelTimeout = this.#startTimeout(() => {
                this.#fail(new EncoderTimeout(phase));
            }, GIF_WORKER_REQUEST_TIMEOUT_MS);
            this.#pending = {
                phase,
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
            const failure = new EncoderFailure(phase, reply.message, reply.fusedMiss);
            this.#fail(failure);
            throw failure;
        }
        return reply;
    }

    /** Compile the module in the worker; what it says about decoding decides {@link GifEncodeSession.decodesImages}. */
    public async open(options: GifOpenOptions): Promise<void> {
        const phase = 'start the encoder';
        const reply = expectReply(await this.request({ type: 'open', ...options }, phase), 'opened', phase);
        this.#decode = reply.decode;
    }

    public get decodesImages(): boolean {
        return this.#decode.available;
    }

    public get decodePath(): string {
        return describeDecodeSupport(this.#decode);
    }

    public async start(size: PixelSize): Promise<void> {
        const phase = 'start the GIF';
        expectReply(await this.request({ type: 'start', width: size.width, height: size.height }, phase), 'ok', phase);
    }

    public async addFrameImage(image: GifFrameImage, atCs: number): Promise<GifFrameOutcome> {
        const phase = 'decode and add a frame';
        const buffer = ownBuffer(image.png);
        const png = new Uint8Array(buffer, 0, image.png.byteLength);
        return expectReply(await this.request({ type: 'frameImage', image: { ...image, png }, atCs }, phase, [buffer]), 'added', phase);
    }

    public async addFrame(rgba: Uint8Array, atCs: number): Promise<GifFrameOutcome> {
        const phase = 'add a frame';
        const buffer = ownBuffer(rgba);
        return expectReply(await this.request({ type: 'frame', rgba: buffer, atCs }, phase, [buffer]), 'added', phase);
    }

    public async finish(endCs: number): Promise<FinishedGifBytes> {
        const phase = 'finish the GIF';
        const reply = expectReply(await this.request({ type: 'finish', endCs }, phase), 'done', phase);
        return { gif: new Uint8Array(reply.gif), durationCs: reply.durationCs };
    }

    public close(): void {
        if(this.#closed) {
            return;
        }
        this.#closed = true;
        const pending = this.#pending;
        this.#pending = undefined;
        pending?.reject(new EncoderFailure(pending.phase, 'the recording\'s encoder was released'));
        this.#terminate();
    }

    public onFailure(listener: (failure: InternalError) => void): void {
        this.#listener = listener;
        if(this.#failure !== undefined) {
            listener(this.#failure);
        }
    }

    /**
     * Make `failure` what every later request fails with, fail the request in
     * flight with it, stop the worker, and tell the listener, unless the
     * encoder was released on purpose first.
     */
    #fail(failure: InternalError, pending: PendingRequest | undefined = this.#pending): void {
        const first = this.#failure === undefined && !this.#closed;
        this.#failure ??= failure;
        this.#pending = undefined;
        pending?.reject(failure);
        this.#terminate();
        if(first) {
            this.#listener?.(failure);
        }
    }

    #terminate(): void {
        if(!this.#terminated) {
            this.#terminated = true;
            this.#worker.terminate();
        }
    }
}

/** The production {@link GifEncoderApi}: a `gif-worker.js` Worker per recording. */
export function buildWorkerGifEncoder(host: GifWorkerHost = defaultGifWorkerHost): GifEncoderApi {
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
                await session.open(options);
            } catch (err) {
                session.close();
                throw err instanceof EncoderFailure ? bundleError(`the GIF worker could not start: ${err.detail}`) : err;
            }
            return session;
        },
    };
}
