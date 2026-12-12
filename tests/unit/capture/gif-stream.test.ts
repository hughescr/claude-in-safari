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
 * the queue can be watched.
 */

const GIF = { width: 100, height: 60 };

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
        release: () => {
            gates.waiting.shift()?.();
        },
        releaseAll: () => {
            gates.open = true;
            for(const gate of gates.waiting.splice(0)) {
                gate();
            }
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
        originMs:       1000,
        lastFrameMs:    200,
        maxQueuedBytes: opts.maxQueuedBytes ?? MAX_QUEUED_CAPTURE_BYTES,
        onFull:         () => {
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
        expect(await h.offer(10, 1, 1000)).toBe('queued');
        expect(await h.offer(10, 2, 1205)).toBe('queued');
        expect(await h.offer(10, 3, 1410)).toBe('queued');
        await flushMicrotasks();
        expect(h.session.started).toBe(1);
        expect(h.session.waiting).toBe(1);
        h.session.release();
        await flushMicrotasks();
        expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }]);
        h.session.releaseAll();
        expect(await h.stream.finish()).toBeInstanceOf(Uint8Array);
        // 0, 205, 410 ms → 0, 21 (20.5 rounds up), 41 hundredths; the last frame is shown one capture interval more.
        expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }, { tag: 2, atCs: 21 }, { tag: 3, atCs: 41 }]);
        expect(h.session.finishes).toEqual([61]);
        expect(h.stream.frameCount).toBe(3);
        expect(h.stream.stats).toMatchObject({ captures: 3, decoded: 3, identical: 0, skipped: 0 });
    });

    it('finishes only after every capture offered before has been added, however slow the worker', async () => {
        const h = harness();
        await h.offer(10, 1, 1000);
        await h.offer(10, 2, 1200);
        const finished = h.stream.finish();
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

    describe('the byte-identical shortcut', () => {
        it('does not queue or decode a capture byte-identical to the one before, and the frame before stays on screen', async () => {
            const h = harness({ decodesImages: false });
            h.session.releaseAll();
            expect(await h.offer(10, 1, 1000)).toBe('queued');
            expect(await h.offer(10, 1, 1200)).toBe('identical');
            expect(await h.offer(10, 1, 1400)).toBe('identical');
            await h.stream.finish();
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
            await h.offer(10, 1, 1000);
            expect(await h.offer(10, 2, 1200)).toBe('queued');
            await h.stream.finish();
            expect(h.frames.decodes).toBe(2);
            expect(h.stream.stats.identical).toBe(0);
        });

        it('never takes the first capture for a repeat', async () => {
            const h = harness();
            expect(await h.offer(0, 0, 1000)).toBe('queued');
        });

        it('compares with the last capture that went to the worker, not with one that was skipped', async () => {
            const h = harness({ maxQueuedBytes: 15 });
            await h.offer(10, 1, 1000);
            expect(await h.offer(10, 2, 1200)).toBe('skipped');
            h.session.releaseAll();
            await h.stream.finish();
            expect(await h.offer(10, 2, 1400)).toBe('queued');
        });
    });

    describe('the queue bound', () => {
        it('skips a capture that does not fit while the worker is behind, keeps the timing true, and counts it', async () => {
            const h = harness({ maxQueuedBytes: 25 });
            expect(await h.offer(10, 1, 1000)).toBe('queued');
            expect(await h.offer(10, 2, 1200)).toBe('queued');
            // 20 bytes wait: a third capture of 10 does not fit.
            expect(await h.offer(10, 3, 1400)).toBe('skipped');
            expect(h.stream.queuedBytes).toBe(20);
            h.session.release();
            await flushMicrotasks();
            expect(h.stream.queuedBytes).toBe(10);
            expect(await h.offer(10, 4, 1600)).toBe('queued');
            h.session.releaseAll();
            await h.stream.finish();
            // Capture 2 is shown until capture 4 (600 ms later), across the skipped one.
            expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }, { tag: 2, atCs: 20 }, { tag: 4, atCs: 60 }]);
            expect(h.session.finishes).toEqual([80]);
            expect(h.stream.stats.skipped).toBe(1);
            expect(h.stream.frameCount).toBe(3);
        });

        it('holds no capture once the worker has added it', async () => {
            const h = harness();
            h.session.releaseAll();
            for(let i = 0; i < 20; i++) {
                await h.offer(1000, i, 1000 + 200 * i);
            }
            await h.stream.finish();
            expect(h.stream.queuedBytes).toBe(0);
            expect(h.session.added).toHaveLength(20);
        });

        it('frees the bytes of a capture that could not be prepared, and lets the error through', async () => {
            const h = harness({ maxQueuedBytes: 10 });
            const capture = { dataUrl: dataUrl(10), at: 1000 };
            await expect(h.stream.offer(capture, () => Promise.reject(new Error('no PNG header')))).rejects.toThrow('no PNG header');
            expect(h.stream.queuedBytes).toBe(0);
            expect(h.stream.frameCount).toBe(0);
            expect(await h.offer(10, 1, 1200)).toBe('queued');
        });
    });

    it('decodes on the page when the worker cannot, and sends the pixels', async () => {
        const h = harness({ decodesImages: false });
        h.session.releaseAll();
        await h.offer(10, 7, 1000);
        await h.stream.finish();
        expect(h.frames.decodes).toBe(1);
        expect(h.session.added).toEqual([{ tag: 7, atCs: 0 }]);
    });

    describe('ending', () => {
        it('ends as full when the encoder refuses a frame: it and the captures after it are left out, and the GIF ends at its time', async () => {
            const h = harness();
            h.session.fullFrom = 3;
            await h.offer(10, 1, 1000);
            await h.offer(10, 2, 1200);
            await h.offer(10, 2, 1300);
            await h.offer(10, 3, 1400);
            await h.offer(10, 3, 1500);
            await h.offer(10, 4, 1600);
            expect(h.stream.frameCount).toBe(6);
            h.session.releaseAll();
            await h.stream.finish();
            expect(h.full).toBe(1);
            expect(h.stream.full).toBe(true);
            expect(h.session.added.map(a => a.tag)).toEqual([1, 2]);
            // Frames 1, 2 and the capture identical to 2; not 3, its repeat, or 4.
            expect(h.stream.frameCount).toBe(3);
            expect(h.session.finishes).toEqual([40]);
            expect(await h.offer(10, 5, 1800)).toBe('ended');
        });

        it('ends as failed when the worker fails: it says so once, releases the worker, and finish throws the failure naming the phase', async () => {
            const h = harness();
            const failure = new InternalError('gif_creator: the GIF worker did not reply within 20 s while trying to decode and add a frame', {
                tool: 'gif_creator', phase: 'decode and add a frame', timeoutMs: 20_000,
            });
            h.session.failNext = failure;
            await h.offer(10, 1, 1000);
            await h.offer(10, 2, 1200);
            h.session.releaseAll();
            await expect(h.stream.finish()).rejects.toBe(failure);
            expect(h.failures).toEqual([failure]);
            expect(h.session.closed).toBe(1);
            expect(h.stream.queuedBytes).toBe(0);
            expect(await h.offer(10, 3, 1400)).toBe('ended');
            await expect(h.stream.finish()).rejects.toBe(failure);
        });

        it('names the phase of a page-side decode that fails', async () => {
            const h = harness({ decodesImages: false });
            h.frames.decode = () => Promise.reject(new Error('2d context unavailable'));
            h.session.releaseAll();
            await h.offer(10, 1, 1000);
            const err = await h.stream.finish().catch((error: unknown) => error);
            expect(err).toBeInstanceOf(InternalError);
            expect((err as Error).message).toBe('gif_creator: the recording failed while trying to decode a capture on the background page: 2d context unavailable');
            expect((err as InternalError).data).toMatchObject({ phase: 'decode a capture on the background page' });
        });

        it('has no GIF when no frame was added', async () => {
            const h = harness();
            expect(await h.stream.finish()).toBeUndefined();
            expect(h.session.finishes).toEqual([]);
        });

        it('drops what is queued when closed, and refuses captures after', async () => {
            const h = harness();
            await h.offer(10, 1, 1000);
            await flushMicrotasks();
            await h.offer(10, 2, 1200);
            h.stream.close();
            h.session.releaseAll();
            await flushMicrotasks();
            expect(h.session.added.map(a => a.tag)).toEqual([1]);
            expect(h.session.closed).toBe(1);
            expect(h.stream.queuedBytes).toBe(0);
            expect(await h.offer(10, 3, 1400)).toBe('ended');
        });
    });
});
