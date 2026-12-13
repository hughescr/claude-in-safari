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

/** A capture's PNG bytes, tagged with its fill byte. */
function prepared(capture: Capture): PreparedCapture {
    const fill = Buffer.from(capture.dataUrl.slice(capture.dataUrl.indexOf(',') + 1), 'base64')[0] ?? 0;
    return { image: { png: new Uint8Array([fill]), size: GIF, fit: GIF }, gif: GIF };
}

interface FakeSession extends GifEncodeSession {
    /** Each frame added: its tag (the capture's fill byte, or the first pixel byte) and capture time. */
    added:       { tag: number, atCs: number }[]
    started:     number
    finishes:    number[]
    /** How much longer than from 0 to its end the GIF a finish returns plays (as the encoder's shortest delay can make it). */
    extraCs:     number
    closed:      number
    /** Captures whose frame is still waiting for the test to release it. */
    waiting:     number
    /** Answer the oldest waiting frame. */
    release:     () => void
    /** Answer every waiting frame, and every later one, at once. */
    releaseAll:  () => void
    /** The worker dies with no request in flight: tell the failure listener. */
    dieIdle:     (failure: InternalError) => void
    /** Fail the next frame with this error. */
    failNext?:   Error
    /** Refuse frames from this tag on as not fitting. */
    fullFrom?:   number
    /** Captures (by tag) the worker's capture pass refuses, and why; it decodes the rest. */
    fusedMisses: Map<number, string>
}

/** The frames a {@link FakeSession} holds back until the test releases them. */
interface Gates {
    open:    boolean
    waiting: (() => void)[]
}

/** The fake's answer to frame `tag` taken at `atCs`, once its gate opens; `image`: a capture the worker decodes (else pixels from the page). */
async function answerFrame(session: FakeSession, gates: Gates, tag: number, atCs: number, image: boolean): Promise<GifFrameOutcome> {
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
    const stats = { gifBytes: 100 * session.added.length, folded: 0, localPalettes: 0, carriedPalettes: 0, patchedPalettes: 0, unchangedRows: 0 };
    if(!image) {
        return { fits, stats, decodedBy: 'page' };
    }
    const fusedMiss = session.fusedMisses.get(tag);
    return fusedMiss === undefined ? { fits, stats, decodedBy: 'fused' } : { fits, stats, decodedBy: 'image', fusedMiss };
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
        extraCs:    0,
        closed:     0,
        waiting:    0,
        start:      () => {
            session.started += 1;
            return Promise.resolve();
        },
        addFrameImage: async (image, atCs) => answerFrame(session, gates, image.png[0] ?? -1, atCs, true),
        addFrame:      async (rgba, atCs) => answerFrame(session, gates, rgba[0] ?? -1, atCs, false),
        fusedMisses:   new Map(),
        finish:        (endCs) => {
            session.finishes.push(endCs);
            return Promise.resolve({ gif: new Uint8Array([0x47, 0x49, 0x46]), durationCs: endCs + session.extraCs });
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
        decode:  (image: GifFrameImage) => {
            frames.decodes += 1;
            return Promise.resolve(new Uint8Array([image.png[0] ?? -1]));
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
        const finished = await h.stream.finish(false, 610);
        expect(finished.gif).toBeInstanceOf(Uint8Array);
        // 0, 205, 410 ms → 0, 21 (20.5 rounds up), 41 hundredths; the last frame is shown until the end asked for.
        expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }, { tag: 2, atCs: 21 }, { tag: 3, atCs: 41 }]);
        expect(h.session.finishes).toEqual([61]);
        expect(finished.durationMs).toBe(610);
        expect(h.stream.frameCount).toBe(3);
        expect(h.stream.stats).toMatchObject({ captures: 3, decoded: 3, identical: 0, skipped: 0 });
    });

    it('counts who decoded each capture, and why the capture pass refused the first it refused', async () => {
        const h = harness();
        h.session.fusedMisses.set(2, 'the PNG is damaged or cut short');
        h.session.fusedMisses.set(3, 'another reason');
        h.session.releaseAll();
        for(const tag of [1, 2, 3, 4]) {
            await h.offer(10, tag, 100 * tag);
        }
        await h.stream.finish(false, 600);
        expect(h.stream.stats).toMatchObject({
            decoded:     4,
            fused:       2,
            fallback:    2,
            fusedMisses: 2,
            fusedMiss:   'the PNG is damaged or cut short',
        });
    });

    it('counts the capture pass\'s refusal of a capture whose fallback decode failed, and no decode', async () => {
        const h = harness();
        h.session.failNext = Object.assign(new Error('the image could not be decoded'), { fusedMiss: 'the PNG is damaged or cut short' });
        h.session.releaseAll();
        await h.offer(10, 1, 0);
        await expect(h.stream.finish(true, 100)).rejects.toThrow('the image could not be decoded');
        expect(h.stream.stats).toMatchObject({ decoded: 0, fused: 0, fallback: 0, fusedMisses: 1, fusedMiss: 'the PNG is damaged or cut short' });
    });

    it('counts a capture the page decoded as a fallback decode, not a refusal of the capture pass', async () => {
        const h = harness({ decodesImages: false });
        h.session.releaseAll();
        await h.offer(10, 1, 0);
        await h.stream.finish(false, 100);
        expect(h.stream.stats).toMatchObject({ decoded: 1, fused: 0, fallback: 1, fusedMisses: 0, fusedMiss: undefined });
    });

    it('finishes only after every capture offered before has been added, however slow the worker', async () => {
        const h = harness();
        await h.offer(10, 1, 0);
        await h.offer(10, 2, 200);
        const finished = h.stream.finish(false, 400);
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
        await h.offer(10, 2, MAX_END_MS - 100);
        await h.offer(10, 3, MAX_END_MS + 5000);
        const finished = await h.stream.finish(false, MAX_END_MS + 6000);
        expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }, { tag: 2, atCs: 990 }, { tag: 3, atCs: 1000 }]);
        expect(h.session.finishes).toEqual([1000]);
        expect(finished.durationMs).toBe(MAX_END_MS);
    });

    describe('the GIF\'s time is the recording\'s', () => {
        it('starts the GIF at the recording\'s start: the first frame queued is given time 0, whenever it was captured', async () => {
            const h = harness();
            h.session.releaseAll();
            await h.offer(10, 1, 3000);
            await h.offer(10, 2, 3200);
            const finished = await h.stream.finish(false, 4000);
            expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }, { tag: 2, atCs: 320 }]);
            expect(h.session.finishes).toEqual([400]);
            expect(finished.durationMs).toBe(4000);
        });

        it('holds the last frame to the end asked for, however long before it was captured', async () => {
            const h = harness();
            h.session.releaseAll();
            await h.offer(10, 1, 0);
            const finished = await h.stream.finish(true, 9000);
            expect(h.session.finishes).toEqual([900]);
            expect(finished.durationMs).toBe(9000);
        });

        it('reports the GIF\'s duration as the encoder played it, not as the end asked for', async () => {
            const h = harness();
            h.session.releaseAll();
            h.session.extraCs = 2;
            await h.offer(10, 1, 0);
            await h.offer(10, 2, 500);
            const finished = await h.stream.finish(false, 500);
            expect(finished.durationMs).toBe(520);
        });

        it('with no GIF, reports the time it was to end at', async () => {
            const h = harness();
            const finished = await h.stream.finish(true, 1230);
            expect(finished).toMatchObject({ gif: undefined, durationMs: 1230, uncapturedMs: 0 });
        });

        it('adds up the stretches with nothing captured: from a missed attempt to the next capture offered, an open one to the end', async () => {
            const h = harness({ maxQueuedBytes: 15 });
            // Nothing captured from the start (the tab was hidden) until 3000 ms.
            h.stream.missed(0);
            h.stream.missed(200);
            await h.offer(10, 1, 3000);
            // A skipped or identical capture was captured all the same.
            h.stream.missed(3200);
            expect(await h.offer(10, 2, 3400)).toBe('skipped');
            h.stream.missed(3600);
            h.session.releaseAll();
            await flushMicrotasks();
            expect(await h.offer(10, 1, 4000)).toBe('identical');
            // Then nothing until the end.
            h.stream.missed(5000);
            const finished = await h.stream.finish(true, 8000);
            expect(finished.uncapturedMs).toBe(3000 + 200 + 400 + 3000);
            expect(finished.durationMs).toBe(8000);
        });

        it('a finish counts the stretches as they stood when it was asked for, up to its own end', async () => {
            const h = harness();
            await h.offer(10, 1, 0);
            h.stream.missed(1000);
            const snapshot = h.stream.finish(false, 1500);
            await h.offer(10, 2, 2000);
            h.stream.missed(2500);
            h.session.releaseAll();
            const early = await snapshot;
            expect(early.uncapturedMs).toBe(500);
            const later = await h.stream.finish(false, 3000);
            expect(later.uncapturedMs).toBe(1000 + 500);
        });

        it('counts no stretch past the capture the encoder refused, where the GIF ends', async () => {
            const h = harness();
            h.session.fullFrom = 2;
            await h.offer(10, 1, 0);
            h.stream.missed(100);
            await h.offer(10, 2, 300);
            h.stream.missed(400);
            await h.offer(10, 3, 900);
            h.session.releaseAll();
            const finished = await h.stream.finish(true, 2000);
            expect(finished).toMatchObject({ full: true, durationMs: 300, uncapturedMs: 200 });
        });

        it('ignores a missed attempt once the stream takes no more captures', async () => {
            const h = harness();
            h.session.releaseAll();
            await h.offer(10, 1, 0);
            const finishing = h.stream.finish(true, 1000);
            h.stream.missed(500);
            const finished = await finishing;
            expect(finished.uncapturedMs).toBe(0);
        });
    });

    describe('a finish is a snapshot', () => {
        it('reports the counts of the moment it was asked for, not of captures offered while it waited', async () => {
            const h = harness({ maxQueuedBytes: 25 });
            await h.offer(10, 1, 0);
            await h.offer(10, 1, 200);
            await h.offer(10, 2, 400);
            expect(await h.offer(10, 3, 600)).toBe('skipped');
            const snapshot = h.stream.finish(false, 800);
            // While the worker is still busy, the recording goes on.
            expect(await h.offer(10, 2, 800)).toBe('identical');
            h.session.release();
            await flushMicrotasks();
            expect(await h.offer(10, 4, 1000)).toBe('queued');
            expect(await h.offer(10, 5, 1200)).toBe('skipped');
            h.session.release();
            const finished = await snapshot;
            expect(finished).toMatchObject({ frameCount: 3, identical: 1, skipped: 1, durationMs: 800, full: false });
            expect(h.session.finishes).toEqual([80]);
            expect(h.stream.frameCount).toBe(5);
        });

        it('takes off a capture of its own that the encoder refused, and ends at its time', async () => {
            const h = harness();
            h.session.fullFrom = 2;
            await h.offer(10, 1, 0);
            await h.offer(10, 2, 200);
            await h.offer(10, 2, 400);
            const snapshot = h.stream.finish(false, 600);
            h.session.releaseAll();
            const finished = await snapshot;
            expect(finished).toMatchObject({ frameCount: 1, durationMs: 200, full: true });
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
            const finished = h.stream.finish(true, 200);
            keep();
            expect(await late).toBe('ended');
            expect(await finished).toMatchObject({ frameCount: 1, durationMs: 200 });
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
            await h.stream.finish(false, 0);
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
            const finished = await h.stream.finish(false, 600);
            expect(h.prepared).toBe(1);
            expect(h.frames.decodes).toBe(1);
            expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }]);
            // The one frame is shown from 0 to the end.
            expect(h.session.finishes).toEqual([60]);
            expect(finished.durationMs).toBe(600);
            expect(h.stream.frameCount).toBe(3);
            expect(h.stream.stats).toMatchObject({ captures: 3, identical: 2, decoded: 1 });
        });

        it('decodes a capture of the same length whose bytes differ', async () => {
            const h = harness({ decodesImages: false });
            h.session.releaseAll();
            await h.offer(10, 1, 0);
            expect(await h.offer(10, 2, 200)).toBe('queued');
            await h.stream.finish(false, 400);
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
            await h.stream.finish(false, 400);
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
            await h.stream.finish(false, 800);
            // Capture 2 is shown until capture 4 (400 ms later), across the skipped one.
            expect(h.session.added).toEqual([{ tag: 1, atCs: 0 }, { tag: 2, atCs: 20 }, { tag: 4, atCs: 60 }]);
            expect(h.session.finishes).toEqual([80]);
            expect(h.stream.stats.skipped).toBe(1);
            expect(h.stream.frameCount).toBe(3);
        });

        it('a skipped capture with no frame after it leaves the last frame shown to the end, and is not a stretch with nothing captured', async () => {
            const h = harness({ maxQueuedBytes: 15 });
            await h.offer(10, 1, 0);
            expect(await h.offer(10, 2, 5000)).toBe('skipped');
            const finished = h.stream.finish(true, 5200);
            h.session.releaseAll();
            expect(await finished).toMatchObject({ frameCount: 1, skipped: 1, durationMs: 5200, uncapturedMs: 0 });
            expect(h.session.finishes).toEqual([520]);
        });

        it('holds no capture once the worker has added it', async () => {
            const h = harness();
            h.session.releaseAll();
            for(let i = 0; i < 20; i++) {
                await h.offer(1000, i, 200 * i);
            }
            await h.stream.finish(false, 4000);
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
        await h.stream.finish(false, 200);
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
            const finished = await h.stream.finish(false, 800);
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
            await expect(h.stream.finish(false, 400)).rejects.toBe(failure);
            expect(h.failures).toEqual([failure]);
            expect(h.session.closed).toBe(1);
            expect(h.stream.queuedBytes).toBe(0);
            expect(h.stream.holdsCaptureText).toBe(false);
            expect(await h.offer(10, 3, 400)).toBe('ended');
            await expect(h.stream.finish(false, 400)).rejects.toBe(failure);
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
            await expect(h.stream.finish(true, 0)).rejects.toBe(failure);
        });

        it('names the phase of a page-side decode that fails', async () => {
            const h = harness({ decodesImages: false });
            h.frames.decode = () => Promise.reject(new Error('2d context unavailable'));
            h.session.releaseAll();
            await h.offer(10, 1, 0);
            const err = await h.stream.finish(false, 200).catch((error: unknown) => error);
            expect(err).toBeInstanceOf(InternalError);
            expect((err as Error).message).toBe('gif_creator: the recording failed while trying to decode a capture on the background page: 2d context unavailable');
            expect((err as InternalError).data).toMatchObject({ phase: 'decode a capture on the background page' });
        });

        it('has no GIF when no frame was added', async () => {
            const h = harness();
            const finished = await h.stream.finish(false, 0);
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
            const finished = await h.stream.finish(true, 400);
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
