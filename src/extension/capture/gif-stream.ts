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
 *      this, and none once the stream is sealed, closed or failed. A screen
 *      that did not change but whose PNG differs is decoded, and the encoder
 *      folds the identical pixels into the delay instead
 *      (`wasm/gif-encoder/src/stream.rs`); the shortcut only saves the work.
 *   2. **Room in the queue?** Captures waiting for the worker are bounded by
 *      their PNG bytes ({@link MAX_QUEUED_CAPTURE_BYTES}). A capture that does
 *      not fit is skipped and counted ({@link GifStreamStats.skipped}); the
 *      frame before it stays on screen until the next capture that is added,
 *      or, when none is, until the skipped capture's time plus one capture
 *      interval, so the GIF's timing stays true.
 *   3. **Queued**, as a PNG `Blob` with its sizes ({@link GifFrameImage}),
 *      then handed to the worker in capture order, one at a time: the worker
 *      decodes and scales it and adds it to the growing GIF (or, for a worker
 *      without the image APIs, the page decodes it with the same drawing
 *      code, `gif-pixels.ts`, and sends the pixels). Nothing of it is kept
 *      once the worker has added it.
 *
 * Every time is on the recording's clock (ms since it started) and is
 * clamped to {@link GifStreamDeps.maxEndMs}, the recording's duration cap; so
 * is the GIF's end, one capture interval after the last capture.
 *
 * Every call to the worker — the start of the GIF, each capture, each finish —
 * goes through one chain, in the order it was asked for, so a finish comes
 * after every capture offered before it.
 *
 * ## Finishing
 *
 * {@link GifRecordingStream.finish} is a snapshot: the frame count, the
 * identical and skipped counts and the end time are the ones that stood when
 * it was asked for, and the GIF holds exactly those captures. Only what
 * happened to those captures on their way to the worker can change it (a
 * refusal for the GIF's size, a failure). A terminal finish (the recording
 * stopped) also seals the stream: a capture offered after it, or still being
 * prepared when it was asked for, is left out and not counted.
 *
 * ## Ending
 *
 * A frame the encoder refuses because the finished GIF would pass its size
 * limit ends the stream as full ({@link GifStreamDeps.onFull}): it and every
 * capture after it are left out, and the GIF ends at that capture's time. A
 * failure of the worker (whether or not a request was in flight) or of a
 * decode ends it as failed ({@link GifStreamDeps.onFailure}); the stream
 * releases the worker, and {@link GifRecordingStream.finish} throws the
 * failure, naming what was being done (`data.phase`). Closing the stream is
 * not a failure: what is queued is dropped and a finish has no GIF.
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

/** A capture: its PNG data URL and when it was taken (ms on the recording's clock). */
export interface Capture {
    dataUrl: string
    at:      number
}

/** A capture ready to queue: the PNG `Blob` with its sizes, and the GIF's size. */
export interface PreparedCapture {
    image: GifFrameImage
    gif:   PixelSize
}

/** A GIF finished from the stream, with the counts of the captures in it as they stood when it was asked for. */
export interface FinishedGif {
    /** The GIF's bytes; `undefined` when no frame was added (or the stream was closed). */
    gif:        Uint8Array | undefined
    /** Captures in the GIF: added, and byte-identical ones; not skipped or refused ones. */
    frameCount: number
    /** When the GIF ends, ms on the recording's clock. */
    endMs:      number
    /** Captures byte-identical to the one before. */
    identical:  number
    /** Captures left out because the queue was full. */
    skipped:    number
    /** The encoder refused one of its captures for the GIF's size: the GIF ends at that capture's time. */
    full:       boolean
}

export interface GifStreamDeps {
    session:        GifEncodeSession
    frames:         GifFramesApi
    /** How long the last frame is shown after it was captured (ms). */
    lastFrameMs:    number
    /** The latest time a frame or the GIF's end may have (ms on the recording's clock): the recording's duration cap. */
    maxEndMs:       number
    /** {@link MAX_QUEUED_CAPTURE_BYTES}; a test seam. */
    maxQueuedBytes: number
    /**
     * Bound a wait that is not a request to the worker (the page-side
     * decode): it rejects with a failure naming `phase` when `work` does not
     * settle in time.
     */
    within:         <T>(work: Promise<T>, phase: string) => Promise<T>
    /** The encoder refused a frame: the GIF is as large as it may be. */
    onFull:         () => void
    /** The worker or a decode failed: the recording has no GIF. */
    onFailure:      (failure: InternalError) => void
}

/** A queued capture: `seq` is how many captures were counted before it. */
interface Queued {
    image: GifFrameImage
    atCs:  number
    bytes: number
    seq:   number
}

/** Where a refusal cut the GIF: the refused capture's place in the count and its time. */
interface Cut {
    seq:  number
    atCs: number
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

    readonly #deps:     GifStreamDeps;
    /** How long the last frame is shown, in hundredths of a second. */
    readonly #lastCs:   number;
    /** The latest time, in hundredths of a second. */
    readonly #maxEndCs: number;
    #chain:             Promise<unknown> = Promise.resolve();
    /** The text of the last capture that was queued, for the byte-identical comparison. */
    #previous:          string | undefined;
    #gif:               PixelSize | undefined;
    #queuedBytes = 0;
    /** Captures counted: queued and byte-identical ones. */
    #counted = 0;
    #added = 0;
    #started = false;
    #endCs = 0;
    #cut:               Cut | undefined;
    #sealed = false;
    #closed = false;
    #failure:           InternalError | undefined;

    public constructor(deps: GifStreamDeps) {
        this.#deps = deps;
        this.#lastCs = Math.round(deps.lastFrameMs / 10);
        this.#maxEndCs = Math.round(deps.maxEndMs / 10);
        deps.session.onFailure((failure) => {
            this.#fail(failure, 'wait for the next frame');
        });
    }

    /** Captures in the recording: queued or added, and byte-identical ones; not skipped or refused ones. */
    public get frameCount(): number {
        return Math.min(this.#counted, this.#cut?.seq ?? Number.POSITIVE_INFINITY);
    }

    /** Bytes of captures waiting for the worker. */
    public get queuedBytes(): number {
        return this.#queuedBytes;
    }

    /** Whether the encoder refused a frame for the GIF's size. */
    public get full(): boolean {
        return this.#cut !== undefined;
    }

    /** The recording's failure, once it failed. */
    public get failure(): InternalError | undefined {
        return this.#failure;
    }

    /** Whether the stream holds a capture's text for the byte-identical comparison. */
    public get holdsCaptureText(): boolean {
        return this.#previous !== undefined;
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
        const endCs = Math.min(atCs + this.#lastCs, this.#maxEndCs);
        if(capture.dataUrl === this.#previous) {
            this.stats.identical += 1;
            this.#counted += 1;
            this.#endCs = endCs;
            return 'identical';
        }
        const bytes = dataUrlByteLength(capture.dataUrl);
        if(this.#queuedBytes + bytes > this.#deps.maxQueuedBytes) {
            this.stats.skipped += 1;
            this.#endCs = endCs;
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
        this.#previous = capture.dataUrl;
        this.#gif ??= prepared.gif;
        this.#endCs = endCs;
        const item: Queued = { image: prepared.image, atCs, bytes, seq: this.#counted };
        this.#counted += 1;
        this.#enqueue(async () => this.#add(item)).catch((err: unknown) => {
            // `#add` settles every failure itself; nothing reaches here.
            const _settled = err;
        });
        return 'queued';
    }

    /**
     * The GIF of the captures offered so far, once the worker has added every
     * one of them, with their counts as they stand now (see the file comment).
     * `terminal`: the recording stopped; the stream is sealed first, and takes
     * no capture after. Throws the recording's failure. Otherwise the stream
     * goes on.
     */
    public async finish(terminal: boolean): Promise<FinishedGif> {
        if(terminal) {
            this.#sealed = true;
            this.#previous = undefined;
        }
        const snapshot = { counted: this.#counted, endCs: this.#endCs, identical: this.stats.identical, skipped: this.stats.skipped };
        return this.#enqueue(async () => {
            if(this.#failure !== undefined) {
                throw this.#failure;
            }
            // Every capture before this finish has been handled, and none after it yet: a cut is in its captures.
            const cut = this.#cut;
            const endCs = cut === undefined ? snapshot.endCs : cut.atCs;
            const finished: FinishedGif = {
                gif:        undefined,
                frameCount: Math.min(snapshot.counted, cut?.seq ?? Number.POSITIVE_INFINITY),
                endMs:      endCs * 10,
                identical:  snapshot.identical,
                skipped:    snapshot.skipped,
                full:       cut !== undefined,
            };
            if(this.#added === 0 || this.#closed) {
                return finished;
            }
            try {
                finished.gif = await this.#deps.session.finish(endCs);
            } catch (err) {
                // Closed while it finished: the worker was released on purpose.
                if(this.#isClosed()) {
                    return finished;
                }
                throw this.#fail(err, 'finish the GIF');
            }
            return finished;
        });
    }

    /** Release the worker; captures still queued are dropped, and a finish has no GIF. Idempotent. */
    public close(): void {
        this.#closed = true;
        this.#previous = undefined;
        this.#deps.session.close();
    }

    /** Whether the stream was closed (read afresh after a wait). */
    #isClosed(): boolean {
        return this.#closed;
    }

    /** No capture may be offered any more. */
    #ended(): boolean {
        return this.#sealed || this.#halted();
    }

    /** No capture may be added any more. */
    #halted(): boolean {
        return this.#closed || this.#cut !== undefined || this.#failure !== undefined;
    }

    #centis(at: number): number {
        return Math.min(Math.max(0, Math.round(at / 10)), this.#maxEndCs);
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
            if(this.#halted()) {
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
                this.#cut = { seq: item.seq, atCs: item.atCs };
                this.#previous = undefined;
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
        const phase = 'decode a capture on the background page';
        let rgba: Uint8Array;
        try {
            rgba = await this.#deps.within(this.#deps.frames.decode(item.image, size.width, size.height), phase);
        } catch (err) {
            throw asFailure(err, phase);
        }
        return session.addFrame(rgba, item.atCs);
    }

    /**
     * End the stream as failed with `err` (the first failure wins), release
     * the worker, and say so once. A closed stream does not fail: its worker
     * was released on purpose.
     */
    #fail(err: unknown, phase: string): InternalError {
        if(this.#failure !== undefined) {
            return this.#failure;
        }
        const failure = asFailure(err, phase);
        if(this.#closed) {
            return failure;
        }
        this.#failure = failure;
        this.#previous = undefined;
        this.#deps.session.close();
        this.#deps.onFailure(failure);
        return failure;
    }
}
