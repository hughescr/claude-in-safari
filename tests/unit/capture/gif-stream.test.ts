import { describe, expect, it } from 'bun:test';
import { flushMicrotasks } from '../../helpers/microtasks';
import { InternalError } from '@/errors';
import type { GifEncodeSession, GifFrameOutcome } from '@/extension/capture/gif-encoder';
import type { GifFramesApi } from '@/extension/capture/gif-frames';
import type { GifFrameImage } from '@/extension/capture/gif-pixels';
import {
    type Capture,
    type GifStreamDeps,
    GifRecordingStream,
    MAX_QUEUED_CAPTURE_BYTES,
    type PreparedCapture,
    dataUrlByteLength
} from '@/extension/capture/gif-stream';

/**
 * One recording's pipeline (`GifRecordingStream`) over a fake encoder
 * session whose replies the test releases one at a time, so the order and
 * the queue can be watched. Times are ms on the recording's clock.
 */

const GIF = { width: 100, height: 60 };

/** The recording's duration cap in these tests (ms). */
const MAX_END_MS = 10_000;

/** A PNG data URL of `bytes` bytes, every byte `fill`. */
function dataUrl(bytes: number, fill = 1): string {
    return `data:image/png;base64,${Buffer.from(new Uint8Array(bytes).fill(fill)).toString('base64')}`;
}

/** A capture's PNG `Blob`, tagged with its fill byte. */
function prepared(capture: Capture): PreparedCapture {
    const fill = Buffer.from(capture.dataUrl.slice(capture.dataUrl.indexOf(',') + 1), 'base64')[0] ?? 0;
    return { image: { png: new Blob([new Uint8Array([fill])]), size: GIF, fit: GIF }, gif: GIF };
}

interface FakeSession extends GifEncodeSession {
    /** Each frame added: its tag (the capture's fill byte, or the first pixel byte) and capture time. */
    added:      { tag: number, atCs: number }[]
    started:    number
    finishes:   number[]
    closed:     number
    /** Captures whose frame is still waiting for the test to release it. */
    waiting:    number
    /** Answer the oldest waiting frame. */
    release:    () => void
    /** Answer every waiting frame, and every later one, at once. */
    releaseAll: () => void
    /** The worker dies with no request in flight: tell the failure listener. */
    dieIdle:    (failure: InternalError) => void
    /** Fail the next frame with this error. */
    failNext?:  Error
    /** Refuse frames from this tag on as not fitting. */
    fullFrom?:  number
}

/** The frames a {@link FakeSession} holds back until the test releases them. */
interface Gates {
    open:    boolean
    waiting: (() => void)[]
}

/** The fake's answer to frame `tag` taken at `atCs`, once its gate opens. */
async function answerFrame(session: FakeSession, gates: Gates, tag: number, atCs: number): Promise<GifFrameOutcome> {
    if(!gates.open) {
        session.waiting += 1;
        await new Promise<void>((resolve) => {
            gates.waiting.push(resolve);
        });
        session.waiting -= 1;
    }
    const failure = session.failNext;
    if(failure !== undefined) {
        throw failure;
    }
    const fits = session.fullFrom === undefined || tag < session.fullFrom;
    if(fits) {
        session.added.push({ tag, atCs });
    }
    return { fits, stats: { gifBytes: 100 * session.added.length, folded: 0, localPalettes: 0 } };
}

function fakeSession(decodesImages = true): FakeSession {
    const gates: Gates = { open: false, waiting: [] };
    let listener: ((failure: InternalError) => void) | undefined;
    const session: FakeSession = {
        decodesImages,
        decodePath: 'the fake decodes',
        added:      [],
        started:    0,
        finishes:   [],
        closed:     0,
        waiting:    0,
        start:      () => {
            session.started += 1;
            return Promise.resolve();
        },
        addFrameImage: async (image, atCs) => answerFrame(session, gates, new Uint8Array(await image.png.arrayBuffer())[0] ?? -1, atCs),
        addFrame:      async (rgba, atCs) => answerFrame(session, gates, rgba[0] ?? -1, atCs),
        finish:        (endCs) => {
            session.finishes.push(endCs);
            return Promise.resolve(new Uint8Array([0x47, 0x49, 0x46]));
        },
        close: () => {
            session.closed += 1;
        },
        onFailure: (fn) => {
            listener = fn;
        },
        release: () => {
            gates.waiting.shift()?.();
        },
        releaseAll: () => {
            gates.open = true;
            for(const gate of gates.waiting.splice(0)) {
                gate();
            }
        },
        dieIdle: (failure) => {
            listener?.(failure);
        },
    };
    return session;
}

/** A frames API whose page-side decode returns pixels whose first byte is the capture's tag, and counts its calls. */
function pageFrames(): GifFramesApi & { decodes: number } {
    const frames = {
        decodes: 0,
        keep:    () => Promise.reject(new Error('the stream never keeps captures itself')),
        decode:  async (image: GifFrameImage) => {
            frames.decodes += 1;
            return new Uint8Array([new Uint8Array(await image.png.arrayBuffer())[0] ?? -1]);
        },
    };
    return frames;
}

interface Harness {
    stream:   GifRecordingStream
    session:  FakeSession
    frames:   ReturnType<typeof pageFrames>
    full:     number
    failures: InternalError[]
    /** How many captures `prepare` was asked to keep. */
    prepared: number
    /** The phases `within` was asked to bound. */
    bounded:  string[]
    /** Offer a capture of `bytes` bytes filled with `fill`, taken at `at` ms. */
    offer:    (bytes: number, fill: number, at: number) => Promise<string>
}

function harness(opts: { decodesImages?: boolean, maxQueuedBytes?: number } = {}): Harness {
    const session = fakeSession(opts.decodesImages);
    const frames = pageFrames();
    const h: Harness = {
        session,
        frames,
        full:     0,
        failures: [],
        prepared: 0,
        bounded:  [],
        stream:   undefined as unknown as GifRecordingStream,
        offer:    async (bytes, fill, at) => {
            const capture = { dataUrl: dataUrl(bytes, fill), at };
            return h.stream.offer(capture, () => {
                h.prepared += 1;
                return Promise.resolve(prepared(capture));
            });
        },
    };
    const deps: GifStreamDeps = {
        session,
        frames,
        lastFrameMs:    200,
        maxEndMs:       MAX_END_MS,
        maxQueuedBytes: opts.maxQueuedBytes ?? MAX_QUEUED_CAPTURE_BYTES,
        within:         async (work, phase) => {
            h.bounded.push(phase);
            return work;
        },
        onFull: () => {
            h.full += 1;
        },
        onFailure: (failure) => {
            h.failures.push(failure);
        },
    };
    h.stream = new GifRecordingStream(deps);
    return h;
}

describe('dataUrlByteLength', () => {
    it('is the bytes the base64 text holds, padding or none', () => {
        for(const bytes of [0, 1, 2, 3, 4, 5, 300]) {
            expect(dataUrlByteLength(dataUrl(bytes))).toBe(bytes);
        }
    });
});

describe('GifRecordingStream', () => {
    it('bounds the captures waiting for the worker at 100,000,000 bytes', () => {
        expect(MAX_QUEUED_CAPTURE_BYTES).toBe(100_000_000);
    });

    it('hands captures to the worker one at a time, in capture order, with their times on the recording\'s clock, the GIF started first', async () => {
        const h = harness();
        expect(await h.offer(10, 1, 0)).toBe('queued');
        expect(await h.offer(10, 2, 205)).toBe('queued');
        expect(await h.offer(10, 3, 410)).toBe('queued');
        await flushMicrotasks();
        expect(h.session.started).toBe(1);
        expect(h.session.waiting).toBe(1);
        h.session.release();
        await flushMicrotasks();
        expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }]);
        h.session.releaseAll();
        const finished = await h.stream.finish(false);
        expect(finished.gif).toBeInstanceOf(Uint8Array);
        // 0, 205, 410 ms → 0, 21 (20.5 rounds up), 41 hundredths; the last frame is shown one capture interval more.
        expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }, { tag: 2, atCs: 21 }, { tag: 3, atCs: 41 }]);
        expect(h.session.finishes).toEqual([61]);
        expect(h.stream.frameCount).toBe(3);
        expect(h.stream.stats).toMatchObject({ captures: 3, decoded: 3, identical: 0, skipped: 0 });
    });

    it('finishes only after every capture offered before has been added, however slow the worker', async () => {
        const h = harness();
        await h.offer(10, 1, 0);
        await h.offer(10, 2, 200);
        const finished = h.stream.finish(false);
        await flushMicrotasks();
        expect(h.session.finishes).toEqual([]);
        h.session.release();
        await flushMicrotasks();
        expect(h.session.finishes).toEqual([]);
        h.session.release();
        await finished;
        expect(h.session.added.map(a => a.tag)).toEqual([1, 2]);
        expect(h.session.finishes).toEqual([40]);
    });

    it('clamps every time, and the GIF\'s end, to the recording\'s duration cap', async () => {
        const h = harness();
        h.session.releaseAll();
        await h.offer(10, 1, MAX_END_MS - 100);
        await h.offer(10, 2, MAX_END_MS + 5000);
        const finished = await h.stream.finish(false);
        expect(h.session.added).toEqual([{ tag: 1, atCs: 990 }, { tag: 2, atCs: 1000 }]);
        expect(h.session.finishes).toEqual([1000]);
        expect(finished.endMs).toBe(MAX_END_MS);
    });

    describe('a finish is a snapshot', () => {
        it('reports the counts and the end of the moment it was asked for, not of captures offered while it waited', async () => {
            const h = harness({ maxQueuedBytes: 25 });
            await h.offer(10, 1, 0);
            await h.offer(10, 1, 200);
            await h.offer(10, 2, 400);
            expect(await h.offer(10, 3, 600)).toBe('skipped');
            const snapshot = h.stream.finish(false);
            // While the worker is still busy, the recording goes on.
            expect(await h.offer(10, 2, 800)).toBe('identical');
            h.session.release();
            await flushMicrotasks();
            expect(await h.offer(10, 4, 1000)).toBe('queued');
            expect(await h.offer(10, 5, 1200)).toBe('skipped');
            h.session.release();
            const finished = await snapshot;
            expect(finished).toMatchObject({ frameCount: 3, identical: 1, skipped: 1, endMs: 800, full: false });
            expect(h.session.finishes).toEqual([80]);
            expect(h.stream.frameCount).toBe(5);
        });

        it('takes off a capture of its own that the encoder refused, and ends at its time', async () => {
            const h = harness();
            h.session.fullFrom = 2;
            await h.offer(10, 1, 0);
            await h.offer(10, 2, 200);
            await h.offer(10, 2, 400);
            const snapshot = h.stream.finish(false);
            h.session.releaseAll();
            const finished = await snapshot;
            expect(finished).toMatchObject({ frameCount: 1, endMs: 200, full: true });
            expect(h.session.finishes).toEqual([20]);
        });
    });

    describe('a terminal finish seals the stream', () => {
        it('leaves out and does not count a capture still being prepared when it was asked for', async () => {
            const h = harness();
            h.session.releaseAll();
            await h.offer(10, 1, 0);
            let keep: () => void = () => undefined;
            const late = h.stream.offer({ dataUrl: dataUrl(10, 2), at: 200 }, async () => {
                await new Promise<void>((resolve) => {
                    keep = resolve;
                });
                return prepared({ dataUrl: dataUrl(10, 2), at: 200 });
            });
            const finished = h.stream.finish(true);
            keep();
            expect(await late).toBe('ended');
            expect(await finished).toMatchObject({ frameCount: 1, endMs: 200 });
            expect(h.session.added.map(a => a.tag)).toEqual([1]);
            expect(h.stream.frameCount).toBe(1);
            expect(h.stream.queuedBytes).toBe(0);
            expect(await h.offer(10, 3, 400)).toBe('ended');
            expect(h.stream.holdsCaptureText).toBe(false);
        });

        it('a finish that is not terminal leaves the stream open', async () => {
            const h = harness();
            h.session.releaseAll();
            await h.offer(10, 1, 0);
            await h.stream.finish(false);
            expect(h.stream.holdsCaptureText).toBe(true);
            expect(await h.offer(10, 2, 200)).toBe('queued');
        });
    });

    describe('the byte-identical shortcut', () => {
        it('does not queue or decode a capture byte-identical to the one before, and the frame before stays on screen', async () => {
            const h = harness({ decodesImages: false });
            h.session.releaseAll();
            expect(await h.offer(10, 1, 0)).toBe('queued');
            expect(await h.offer(10, 1, 200)).toBe('identical');
            expect(await h.offer(10, 1, 400)).toBe('identical');
            await h.stream.finish(false);
            expect(h.prepared).toBe(1);
            expect(h.frames.decodes).toBe(1);
            expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }]);
            // The one frame is shown from 0 until the last identical capture, plus one interval.
            expect(h.session.finishes).toEqual([60]);
            expect(h.stream.frameCount).toBe(3);
            expect(h.stream.stats).toMatchObject({ captures: 3, identical: 2, decoded: 1 });
        });

        it('decodes a capture of the same length whose bytes differ', async () => {
            const h = harness({ decodesImages: false });
            h.session.releaseAll();
            await h.offer(10, 1, 0);
            expect(await h.offer(10, 2, 200)).toBe('queued');
            await h.stream.finish(false);
            expect(h.frames.decodes).toBe(2);
            expect(h.stream.stats.identical).toBe(0);
        });

        it('never takes the first capture for a repeat', async () => {
            const h = harness();
            expect(await h.offer(0, 0, 0)).toBe('queued');
        });

        it('compares with the last capture that went to the worker, not with one that was skipped', async () => {
            const h = harness({ maxQueuedBytes: 15 });
            await h.offer(10, 1, 0);
            expect(await h.offer(10, 2, 200)).toBe('skipped');
            h.session.releaseAll();
            await h.stream.finish(false);
            expect(await h.offer(10, 2, 400)).toBe('queued');
        });
    });

    describe('the queue bound', () => {
        it('skips a capture that does not fit while the worker is behind, keeps the timing true, and counts it', async () => {
            const h = harness({ maxQueuedBytes: 25 });
            expect(await h.offer(10, 1, 0)).toBe('queued');
            expect(await h.offer(10, 2, 200)).toBe('queued');
            // 20 bytes wait: a third capture of 10 does not fit.
            expect(await h.offer(10, 3, 400)).toBe('skipped');
            expect(h.stream.queuedBytes).toBe(20);
            h.session.release();
            await flushMicrotasks();
            expect(h.stream.queuedBytes).toBe(10);
            expect(await h.offer(10, 4, 600)).toBe('queued');
            h.session.releaseAll();
            await h.stream.finish(false);
            // Capture 2 is shown until capture 4 (400 ms later), across the skipped one.
            expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }, { tag: 2, atCs: 20 }, { tag: 4, atCs: 60 }]);
            expect(h.session.finishes).toEqual([80]);
            expect(h.stream.stats.skipped).toBe(1);
            expect(h.stream.frameCount).toBe(3);
        });

        it('a skipped capture with no frame after it still extends the last frame to its time', async () => {
            const h = harness({ maxQueuedBytes: 15 });
            await h.offer(10, 1, 0);
            expect(await h.offer(10, 2, 5000)).toBe('skipped');
            const finished = h.stream.finish(true);
            h.session.releaseAll();
            expect(await finished).toMatchObject({ frameCount: 1, skipped: 1, endMs: 5200 });
            expect(h.session.finishes).toEqual([520]);
        });

        it('holds no capture once the worker has added it', async () => {
            const h = harness();
            h.session.releaseAll();
            for(let i = 0; i < 20; i++) {
                await h.offer(1000, i, 200 * i);
            }
            await h.stream.finish(false);
            expect(h.stream.queuedBytes).toBe(0);
            expect(h.session.added).toHaveLength(20);
        });

        it('frees the bytes of a capture that could not be prepared, and lets the error through', async () => {
            const h = harness({ maxQueuedBytes: 10 });
            const capture = { dataUrl: dataUrl(10), at: 0 };
            await expect(h.stream.offer(capture, () => Promise.reject(new Error('no PNG header')))).rejects.toThrow('no PNG header');
            expect(h.stream.queuedBytes).toBe(0);
            expect(h.stream.frameCount).toBe(0);
            expect(await h.offer(10, 1, 200)).toBe('queued');
        });
    });

    it('decodes on the page when the worker cannot, within the browser deadline, and sends the pixels', async () => {
        const h = harness({ decodesImages: false });
        h.session.releaseAll();
        await h.offer(10, 7, 0);
        await h.stream.finish(false);
        expect(h.frames.decodes).toBe(1);
        expect(h.bounded).toEqual(['decode a capture on the background page']);
        expect(h.session.added).toEqual([{ tag: 7, atCs: 0 }]);
    });

    describe('ending', () => {
        it('ends as full when the encoder refuses a frame: it and the captures after it are left out, and the GIF ends at its time', async () => {
            const h = harness();
            h.session.fullFrom = 3;
            await h.offer(10, 1, 0);
            await h.offer(10, 2, 200);
            await h.offer(10, 2, 300);
            await h.offer(10, 3, 400);
            await h.offer(10, 3, 500);
            await h.offer(10, 4, 600);
            expect(h.stream.frameCount).toBe(6);
            h.session.releaseAll();
            const finished = await h.stream.finish(false);
            expect(h.full).toBe(1);
            expect(h.stream.full).toBe(true);
            expect(h.session.added.map(a => a.tag)).toEqual([1, 2]);
            // Frames 1, 2 and the capture identical to 2; not 3, its repeat, or 4.
            expect(h.stream.frameCount).toBe(3);
            expect(finished.frameCount).toBe(3);
            expect(h.session.finishes).toEqual([40]);
            expect(await h.offer(10, 5, 800)).toBe('ended');
            expect(h.stream.holdsCaptureText).toBe(false);
        });

        it('ends as failed when the worker fails: it says so once, releases the worker, and finish throws the failure naming the phase', async () => {
            const h = harness();
            const failure = new InternalError('gif_creator: the GIF worker did not reply within 20 s while trying to decode and add a frame', {
                tool: 'gif_creator', phase: 'decode and add a frame', timeoutMs: 20_000,
            });
            h.session.failNext = failure;
            await h.offer(10, 1, 0);
            await h.offer(10, 2, 200);
            h.session.releaseAll();
            await expect(h.stream.finish(false)).rejects.toBe(failure);
            expect(h.failures).toEqual([failure]);
            expect(h.session.closed).toBe(1);
            expect(h.stream.queuedBytes).toBe(0);
            expect(h.stream.holdsCaptureText).toBe(false);
            expect(await h.offer(10, 3, 400)).toBe('ended');
            await expect(h.stream.finish(false)).rejects.toBe(failure);
        });

        it('ends as failed at once when the worker dies with no request in flight, before any frame', async () => {
            const h = harness();
            const failure = new InternalError('gif_creator: the GIF encoder failed while trying to wait for the next frame: the GIF worker failed (idle)', {
                tool: 'gif_creator', phase: 'wait for the next frame',
            });
            h.session.dieIdle(failure);
            expect(h.failures).toEqual([failure]);
            expect(h.stream.failure).toBe(failure);
            expect(h.session.closed).toBe(1);
            expect(await h.offer(10, 1, 0)).toBe('ended');
            await expect(h.stream.finish(true)).rejects.toBe(failure);
        });

        it('names the phase of a page-side decode that fails', async () => {
            const h = harness({ decodesImages: false });
            h.frames.decode = () => Promise.reject(new Error('2d context unavailable'));
            h.session.releaseAll();
            await h.offer(10, 1, 0);
            const err = await h.stream.finish(false).catch((error: unknown) => error);
            expect(err).toBeInstanceOf(InternalError);
            expect((err as Error).message).toBe('gif_creator: the recording failed while trying to decode a capture on the background page: 2d context unavailable');
            expect((err as InternalError).data).toMatchObject({ phase: 'decode a capture on the background page' });
        });

        it('has no GIF when no frame was added', async () => {
            const h = harness();
            const finished = await h.stream.finish(false);
            expect(finished.gif).toBeUndefined();
            expect(h.session.finishes).toEqual([]);
        });

        it('drops what is queued when closed, refuses captures after, keeps no capture, and a finish has no GIF and no failure', async () => {
            const h = harness();
            await h.offer(10, 1, 0);
            await flushMicrotasks();
            await h.offer(10, 2, 200);
            h.stream.close();
            h.session.releaseAll();
            await flushMicrotasks();
            expect(h.session.added.map(a => a.tag)).toEqual([1]);
            expect(h.session.closed).toBe(1);
            expect(h.stream.queuedBytes).toBe(0);
            expect(h.stream.holdsCaptureText).toBe(false);
            expect(await h.offer(10, 3, 400)).toBe('ended');
            const finished = await h.stream.finish(true);
            expect(finished.gif).toBeUndefined();
            expect(h.failures).toEqual([]);
        });

        it('a request the close cut short is not a failure', async () => {
            const h = harness();
            h.session.failNext = new InternalError('gif_creator: the GIF encoder failed while trying to decode and add a frame: the recording\'s encoder was released', {
                tool: 'gif_creator', phase: 'decode and add a frame',
            });
            await h.offer(10, 1, 0);
            await flushMicrotasks();
            h.stream.close();
            h.session.releaseAll();
            await flushMicrotasks();
            expect(h.failures).toEqual([]);
            expect(h.stream.failure).toBeUndefined();
        });
    });
});
