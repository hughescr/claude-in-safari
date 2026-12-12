/**
 * One `gif_creator` recording's encoding pipeline: the captures waiting for
 * the GIF worker, and the order in which the worker gets them.
 *
 * ## A capture's way into the GIF
 *
 * The recorder offers each capture as it is taken ({@link GifRecordingStream.offer}):
 *
 *   1. **Byte-identical to the capture before it?** The capture's PNG (its
 *      data URL: the same text is the same bytes) is compared with the last
 *      capture that went to the worker — length first, then content, which is
 *      what string equality does. Identical: nothing is decoded or queued; the
 *      frame before simply stays on screen, because a frame's delay runs until
 *      the next frame's capture time. Exactly one capture's text is kept for
 *      this. A screen that did not change but whose PNG differs is decoded,
 *      and the encoder folds the identical pixels into the delay instead
 *      (`wasm/gif-encoder/src/stream.rs`); the shortcut only saves the work.
 *   2. **Room in the queue?** Captures waiting for the worker are bounded by
 *      their PNG bytes ({@link MAX_QUEUED_CAPTURE_BYTES}). A capture that does
 *      not fit is skipped and counted ({@link GifStreamStats.skipped}); the
 *      frame before it stays on screen until the next capture that is added,
 *      so the GIF's timing stays true.
 *   3. **Queued**, as a PNG `Blob` with its sizes ({@link GifFrameImage}),
 *      then handed to the worker in capture order, one at a time: the worker
 *      decodes and scales it and adds it to the growing GIF (or, for a worker
 *      without the image APIs, the page decodes it with the same drawing
 *      code, `gif-pixels.ts`, and sends the pixels). The `Blob` is released
 *      once the worker has added it.
 *
 * Every call to the worker — the start of the GIF, each capture, each finish —
 * goes through one chain, in the order it was asked for, so a finish comes
 * after every capture offered before it.
 *
 * ## Ending
 *
 * A frame the encoder refuses because the finished GIF would pass its size
 * limit ends the stream as full ({@link GifStreamDeps.onFull}): it and every
 * capture after it are left out, and the GIF ends at that capture's time. A
 * failure of the worker or of a decode ends it as failed
 * ({@link GifStreamDeps.onFailure}); the stream releases the worker, and
 * {@link GifRecordingStream.finish} throws the failure, naming what was being
 * done (`data.phase`).
 */

import { InternalError } from '../../errors';
import type { GifEncodeSession } from './gif-encoder';
import type { GifFramesApi } from './gif-frames';
import type { GifFrameImage } from './gif-pixels';
import type { GifEncoderStats } from './gif-wasm';
import type { PixelSize } from './screenshot-scale';

/**
 * The most bytes of captures (PNGs as captured) that may wait for the GIF
 * worker at once: 100 MB, about 50 captures of a 2056 × 1238 page at 2×
 * (about 2 MB each), ten seconds of recording at five captures a second. The
 * queue only fills while the worker is slower than the capture rate; a capture
 * that does not fit is skipped ({@link GifStreamStats.skipped}), which keeps a
 * recording's memory bounded whatever the page does.
 */
export const MAX_QUEUED_CAPTURE_BYTES = 100_000_000;

/** What became of a capture offered to the stream. */
export type CaptureOutcome = 'ended' | 'identical' | 'queued' | 'skipped';

/** What the stream did with a recording's captures, for the background page's log. */
export interface GifStreamStats extends GifEncoderStats {
    /** Captures offered. */
    captures:  number
    /** Captures byte-identical to the one before, never decoded. */
    identical: number
    /** Captures left out because the queue was full. */
    skipped:   number
    /** Captures decoded (by the worker or the page). */
    decoded:   number
}

/** A capture: its PNG data URL and when it was taken (ms, the recorder's clock). */
export interface Capture {
    dataUrl: string
    at:      number
}

/** A capture ready to queue: the PNG `Blob` with its sizes, and the GIF's size. */
export interface PreparedCapture {
    image: GifFrameImage
    gif:   PixelSize
}

export interface GifStreamDeps {
    session:        GifEncodeSession
    frames:         GifFramesApi
    /** The recorder's time (ms) that is 0 on the recording's clock. */
    originMs:       number
    /** How long the last frame is shown after it was captured (ms). */
    lastFrameMs:    number
    /** {@link MAX_QUEUED_CAPTURE_BYTES}; a test seam. */
    maxQueuedBytes: number
    /** The encoder refused a frame: the GIF is as large as it may be. */
    onFull:         () => void
    /** The worker or a decode failed: the recording has no GIF. */
    onFailure:      (failure: InternalError) => void
}

/** A queued capture, and how many byte-identical captures followed it while it waited. */
interface Queued {
    image:     GifFrameImage
    atCs:      number
    bytes:     number
    followers: number
}

/** The bytes a base64 `data:` URL holds. */
export function dataUrlByteLength(dataUrl: string): number {
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const padding = (base64.endsWith('=') ? 1 : 0) + (base64.endsWith('==') ? 1 : 0);
    return Math.floor(base64.length * 3 / 4) - padding;
}

/** `err` as the failure of the recording while it tried to do `phase`. */
function asFailure(err: unknown, phase: string): InternalError {
    if(err instanceof InternalError && isObjectWithPhase(err.data)) {
        return err;
    }
    const cause = err instanceof Error ? err.message : String(err);
    return new InternalError(`gif_creator: the recording failed while trying to ${phase}: ${cause}`, { tool: 'gif_creator', phase });
}

function isObjectWithPhase(data: unknown): boolean {
    return typeof data === 'object' && data !== null && typeof (data as { phase?: unknown }).phase === 'string';
}

/** One recording's captures on their way into its GIF. See the file comment. */
export class GifRecordingStream {
    readonly stats: GifStreamStats = { captures: 0, identical: 0, skipped: 0, decoded: 0, gifBytes: 0, folded: 0, localPalettes: 0 };

    readonly #deps:   GifStreamDeps;
    /** How long the last frame is shown, in hundredths of a second. */
    readonly #lastCs: number;
    #chain:           Promise<unknown> = Promise.resolve();
    #previous:        string | undefined;
    #last:            Queued | undefined;
    #gif:             PixelSize | undefined;
    #queuedBytes = 0;
    #frameCount = 0;
    #added = 0;
    #started = false;
    #endCs = 0;
    #full = false;
    #closed = false;
    #failure:         InternalError | undefined;

    public constructor(deps: GifStreamDeps) {
        this.#deps = deps;
        this.#lastCs = Math.round(deps.lastFrameMs / 10);
    }

    /** Captures in the recording: queued or added, and byte-identical ones; not skipped or refused ones. */
    public get frameCount(): number {
        return this.#frameCount;
    }

    /** Bytes of captures waiting for the worker. */
    public get queuedBytes(): number {
        return this.#queuedBytes;
    }

    /** Whether the encoder refused a frame for the GIF's size. */
    public get full(): boolean {
        return this.#full;
    }

    /** How the captures are decoded, in words. */
    public get decodePath(): string {
        return this.#deps.session.decodePath;
    }

    /**
     * Offer `capture` (see the file comment). `prepare` keeps it and works out
     * its sizes; it is called only for a capture that is queued, and a
     * rejection (a capture whose PNG header cannot be read) leaves it out.
     * Offers come one at a time: the recorder's captures do not overlap.
     */
    public async offer(capture: Capture, prepare: () => Promise<PreparedCapture>): Promise<CaptureOutcome> {
        if(this.#ended()) {
            return 'ended';
        }
        this.stats.captures += 1;
        const atCs = this.#centis(capture.at);
        if(capture.dataUrl === this.#previous) {
            this.stats.identical += 1;
            this.#frameCount += 1;
            if(this.#last !== undefined) {
                this.#last.followers += 1;
            }
            this.#endCs = atCs + this.#lastCs;
            return 'identical';
        }
        const bytes = dataUrlByteLength(capture.dataUrl);
        if(this.#queuedBytes + bytes > this.#deps.maxQueuedBytes) {
            this.stats.skipped += 1;
            return 'skipped';
        }
        this.#queuedBytes += bytes;
        let prepared: PreparedCapture;
        try {
            prepared = await prepare();
        } catch (err) {
            this.#queuedBytes -= bytes;
            throw err;
        }
        if(this.#ended()) {
            this.#queuedBytes -= bytes;
            return 'ended';
        }
        this.#queue({ image: prepared.image, atCs, bytes, followers: 0 }, prepared.gif, capture.dataUrl);
        return 'queued';
    }

    /**
     * The GIF as it would be if the recording ended after the captures offered
     * so far, once the worker has added every one of them; `undefined` when no
     * frame was added. Throws the recording's failure. The stream goes on.
     */
    public async finish(): Promise<Uint8Array | undefined> {
        return this.#enqueue(async () => {
            if(this.#failure !== undefined) {
                throw this.#failure;
            }
            if(this.#added === 0) {
                return undefined;
            }
            try {
                return await this.#deps.session.finish(this.#endCs);
            } catch (err) {
                throw this.#fail(err, 'finish the GIF');
            }
        });
    }

    /** Release the worker; captures still queued are dropped. Idempotent. */
    public close(): void {
        this.#closed = true;
        this.#deps.session.close();
    }

    #ended(): boolean {
        return this.#closed || this.#full || this.#failure !== undefined;
    }

    #centis(at: number): number {
        return Math.max(0, Math.round((at - this.#deps.originMs) / 10));
    }

    #queue(item: Queued, gif: PixelSize, dataUrl: string): void {
        this.#previous = dataUrl;
        this.#last = item;
        this.#gif ??= gif;
        this.#frameCount += 1;
        this.#endCs = item.atCs + this.#lastCs;
        this.#enqueue(async () => this.#add(item)).catch((err: unknown) => {
            // `#add` settles every failure itself; nothing reaches here.
            const _settled = err;
        });
    }

    /** Run `op` after every call to the worker asked for before it. */
    async #enqueue<T>(op: () => Promise<T>): Promise<T> {
        const result = this.#chain.then(op);
        this.#chain = result.catch((err: unknown) => err);
        return result;
    }

    /** Hand `item` to the worker (decoding it on the page when the worker cannot). */
    async #add(item: Queued): Promise<void> {
        try {
            if(this.#ended()) {
                this.#frameCount -= 1 + item.followers;
                return;
            }
            const outcome = await this.#send(item);
            this.stats.decoded += 1;
            this.stats.gifBytes = outcome.stats.gifBytes;
            this.stats.folded = outcome.stats.folded;
            this.stats.localPalettes = outcome.stats.localPalettes;
            if(outcome.fits) {
                this.#added += 1;
            } else {
                this.#full = true;
                this.#frameCount -= 1 + item.followers;
                this.#endCs = item.atCs;
                this.#deps.onFull();
            }
        } catch (err) {
            this.#fail(err, 'add a frame');
        } finally {
            this.#queuedBytes -= item.bytes;
        }
    }

    async #send(item: Queued): Promise<{ fits: boolean, stats: GifEncoderStats }> {
        const { session } = this.#deps;
        if(!this.#started) {
            await session.start(this.#gif ?? item.image.fit);
            this.#started = true;
        }
        if(session.decodesImages) {
            return session.addFrameImage(item.image, item.atCs);
        }
        const size = this.#gif ?? item.image.fit;
        let rgba: Uint8Array;
        try {
            rgba = await this.#deps.frames.decode(item.image, size.width, size.height);
        } catch (err) {
            throw asFailure(err, 'decode a capture on the background page');
        }
        return session.addFrame(rgba, item.atCs);
    }

    /** End the stream as failed with `err` (the first failure wins), release the worker, and say so once. */
    #fail(err: unknown, phase: string): InternalError {
        if(this.#failure === undefined) {
            this.#failure = asFailure(err, phase);
            this.#deps.session.close();
            this.#deps.onFailure(this.#failure);
        }
        return this.#failure;
    }
}
