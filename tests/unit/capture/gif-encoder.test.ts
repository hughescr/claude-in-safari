import { beforeAll, describe, expect, it } from 'bun:test';
import { decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { type FakeGifWorker, type FakeTimeouts, fakeTimeouts, inProcessGifWorker } from '../../helpers/gif-worker-fake';
import { type ImageFakeOptions, withImageFakes } from '../../helpers/image-fakes';
import { flushMicrotasks } from '../../helpers/microtasks';
import { InternalError, NotSupportedError } from '@/errors';
import {
    GIF_WORKER_REQUEST_TIMEOUT_MS,
    type GifEncodeSession,
    type GifWorkerHost,
    type GifWorkerLike,
    buildWorkerGifEncoder
} from '@/extension/capture/gif-encoder';
import type { GifFrameImage } from '@/extension/capture/gif-pixels';
import { decodeEmbeddedWasm } from '@/extension/capture/gif-wasm';
import type { GifWorkerReply } from '@/extension/capture/gif-worker';

/**
 * The background page's side of the GIF encoder (`buildWorkerGifEncoder`)
 * over an in-process worker running the real worker body and module.
 */

const W = 64;
const H = 40;
const OPTIONS = { quality: 10, maxBytes: 1_000_000_000 };
const SIZE = { width: W, height: H };

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

interface FakeHost extends GifWorkerHost {
    urls:     string[]
    workers:  FakeGifWorker[]
    timeouts: FakeTimeouts
}

interface HostOptions {
    /** The module bytes the in-process worker holds (default: the built module). */
    wasm?:         () => Uint8Array<ArrayBuffer>
    createWorker?: () => GifWorkerLike
    replyFilter?:  (reply: GifWorkerReply) => unknown
    /** While `on`, the in-process worker is sent requests and never answers them. */
    silence?:      { on: boolean }
}

function makeHost(opts: HostOptions = {}): FakeHost {
    const timeouts = fakeTimeouts();
    const host: FakeHost = {
        urls:           [],
        workers:        [],
        timeouts,
        startTimeout:   timeouts.startTimeout,
        getResourceUrl: (path) => {
            host.urls.push(path);
            return `safari-web-extension://test/${path}`;
        },
        createWorker: () => {
            if(opts.createWorker !== undefined) {
                return opts.createWorker();
            }
            const worker = inProcessGifWorker(opts.wasm ?? (() => wasm), opts.replyFilter);
            const { silence } = opts;
            if(silence !== undefined) {
                const post = worker.postMessage.bind(worker);
                worker.postMessage = (message, transfer) => {
                    if(silence.on) {
                        worker.posted.push(message);
                        return;
                    }
                    post(message, transfer);
                };
            }
            host.workers.push(worker);
            return worker;
        },
    };
    return host;
}

function onlyWorker(host: FakeHost): FakeGifWorker {
    const worker = host.workers[0];
    if(worker === undefined) {
        throw new Error('no worker was started');
    }
    return worker;
}

/** A session started at the GIF's size. */
async function started(host: FakeHost): Promise<GifEncodeSession> {
    const session = await buildWorkerGifEncoder(host).open(OPTIONS);
    await session.start(SIZE);
    return session;
}

describe('buildWorkerGifEncoder', () => {
    it('encodes through a gif-worker.js Worker as frames come, and terminates it at close', async () => {
        const host = makeHost();
        const session = await started(host);
        const first = await session.addFrame(pageFrame(W, H, 0), 0);
        const second = await session.addFrame(pageFrame(W, H, 1), 15);
        expect(first.fits).toBe(true);
        expect(second.stats.gifBytes).toBeGreaterThan(first.stats.gifBytes);
        const finished = await session.finish(40);
        const gif = decodeGif(finished.gif);
        session.close();
        session.close();
        expect(gif.frames.map(f => f.delayCs)).toEqual([15, 25]);
        expect(finished.durationCs).toBe(40);
        // Only the worker script is resolved: the module is embedded in it.
        expect(host.urls).toEqual(['gif-worker.js']);
        const worker = onlyWorker(host);
        expect(worker.posted.map(r => r.type)).toEqual(['open', 'start', 'frame', 'frame', 'finish']);
        expect(worker.posted[0]).toEqual({ type: 'open', ...OPTIONS });
        expect(worker.posted[1]).toEqual({ type: 'start', width: W, height: H });
        expect(worker.terminated).toBe(true);
    });

    it('finishes as often as asked, and goes on adding frames', async () => {
        const session = await started(makeHost());
        await session.addFrame(pageFrame(W, H, 0), 0);
        const early = await session.finish(20);
        expect(decodeGif(early.gif).frames).toHaveLength(1);
        await session.addFrame(pageFrame(W, H, 1), 20);
        const later = await session.finish(40);
        expect(decodeGif(later.gif).frames).toHaveLength(2);
        session.close();
    });

    it('says when a frame does not fit under the size limit', async () => {
        const host = makeHost();
        const session = await buildWorkerGifEncoder(host).open({ quality: 10, maxBytes: 100 });
        await session.start(SIZE);
        const outcome = await session.addFrame(pageFrame(W, H, 0), 0);
        expect(outcome.fits).toBe(false);
        session.close();
    });

    it('transfers each frame\'s pixels, copying a view of a larger buffer first', async () => {
        const host = makeHost();
        const session = await started(host);
        const own = pageFrame(W, H, 0);
        const inLarger = new Uint8Array(own.byteLength + 8).subarray(4, 4 + own.byteLength);
        inLarger.set(pageFrame(W, H, 1));
        await session.addFrame(own, 0);
        await session.addFrame(inLarger, 10);
        session.close();
        // After open and start: the two frames.
        const [first, second] = onlyWorker(host).transfers.slice(2);
        expect(first).toEqual([own.buffer]);
        expect(second?.[0]?.byteLength).toBe(own.byteLength);
        expect(second?.[0]).not.toBe(inLarger.buffer);
    });

    it('starts a worker of its own for each recording', async () => {
        const host = makeHost();
        const encoder = buildWorkerGifEncoder(host);
        const first = await encoder.open(OPTIONS);
        first.close();
        const second = await encoder.open(OPTIONS);
        second.close();
        expect(host.workers).toHaveLength(2);
        expect(host.workers.every(worker => worker.terminated)).toBe(true);
    });

    it('is not_supported (gif_encoder_bundle) when the worker\'s bundle holds no module', async () => {
        const host = makeHost({ wasm: () => decodeEmbeddedWasm('') });
        const err = await buildWorkerGifEncoder(host).open(OPTIONS).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(NotSupportedError);
        expect((err as NotSupportedError).data).toMatchObject({ action: 'start_recording', requires: 'gif_encoder_bundle' });
        expect((err as Error).message).toContain('the GIF worker could not start: gif_creator: the GIF encoder module is not in this build of the worker');
        expect(host.workers[0]?.terminated).toBe(true);
    });

    it('is not_supported when the bytes in the worker\'s bundle are not a WebAssembly module', async () => {
        const host = makeHost({ wasm: () => decodeEmbeddedWasm(Buffer.from('<html>404</html>').toString('base64')) });
        const err = await buildWorkerGifEncoder(host).open(OPTIONS).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(NotSupportedError);
        expect((err as Error).message).toContain('the embedded GIF encoder is not a WebAssembly module');
    });

    it('is not_supported when the worker cannot be started', async () => {
        const host = makeHost({
            createWorker: () => {
                throw new TypeError('blocked');
            },
        });
        const err = await buildWorkerGifEncoder(host).open(OPTIONS).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(NotSupportedError);
        expect((err as Error).message).toContain('gif-worker.js could not be started: blocked');
    });

    it('is not_supported when the worker fails while starting, and terminates it', async () => {
        const failing = inProcessGifWorker(() => wasm);
        const original = failing.postMessage.bind(failing);
        failing.postMessage = (message, transfer) => {
            original(message, transfer);
            failing.fail('SyntaxError: gif-worker.js');
        };
        const host = makeHost({ createWorker: () => failing });
        const err = await buildWorkerGifEncoder(host).open(OPTIONS).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(NotSupportedError);
        expect((err as Error).message).toContain('the GIF worker could not start: the GIF worker failed (SyntaxError: gif-worker.js)');
        expect(failing.terminated).toBe(true);
    });

    it('is internal_error naming the phase when the module will not start the GIF', async () => {
        const session = await buildWorkerGifEncoder(makeHost()).open(OPTIONS);
        const err = await session.start({ width: 0, height: H }).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).data).toMatchObject({ tool: 'gif_creator', phase: 'start the GIF' });
        expect((err as Error).message).toContain('could not start a GIF');
        session.close();
    });

    it('is internal_error naming the phase when the worker fails, and every later request fails with it', async () => {
        const host = makeHost();
        const session = await started(host);
        onlyWorker(host).fail();
        expect(onlyWorker(host).terminated).toBe(true);
        const err = await session.addFrame(pageFrame(W, H), 0).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as Error).message).toBe('gif_creator: the GIF encoder failed while trying to wait for the next frame: the GIF worker failed');
        await expect(session.finish(10)).rejects.toThrow('the GIF worker failed');
        session.close();
    });

    it('tells the failure listener at once when the worker fails with no request in flight, and only once', async () => {
        const host = makeHost();
        const session = await started(host);
        const told: InternalError[] = [];
        session.onFailure((failure) => {
            told.push(failure);
        });
        onlyWorker(host).fail('idle');
        onlyWorker(host).fail('again');
        expect(told).toHaveLength(1);
        expect(told[0]?.data).toMatchObject({ phase: 'wait for the next frame' });
        // A listener that comes later hears of the failure at once.
        const late: InternalError[] = [];
        session.onFailure((failure) => {
            late.push(failure);
        });
        expect(late).toEqual(told);
        session.close();
    });

    it('does not take releasing the worker for a failure', async () => {
        const host = makeHost();
        const session = await buildWorkerGifEncoder(host).open(OPTIONS);
        const told: InternalError[] = [];
        session.onFailure((failure) => {
            told.push(failure);
        });
        // A request in flight when the worker is released fails, but the encoder did not.
        const pending = session.start(SIZE).catch((error: unknown) => error);
        session.close();
        expect(await pending).toBeInstanceOf(InternalError);
        onlyWorker(host).fail('after close');
        expect(told).toEqual([]);
        expect(onlyWorker(host).terminated).toBe(true);
    });

    it('is internal_error naming the phase for an error reply, and every later request fails with it', async () => {
        const host = makeHost();
        const session = await started(host);
        const err = await session.addFrame(new Uint8Array(8), 0).catch((error: unknown) => error);
        expect((err as InternalError).data).toMatchObject({ phase: 'add a frame' });
        expect((err as Error).message).toMatch(/the GIF encoder failed while trying to add a frame: .*8 bytes/);
        expect(onlyWorker(host).terminated).toBe(true);
        await expect(session.finish(10)).rejects.toThrow('while trying to add a frame');
        session.close();
    });

    describe('captures decoded by the worker', () => {
        const IMAGES: ImageFakeOptions = { bitmap: { width: 2 * W, height: 2 * H } };
        /** A stand-in capture (one byte: the image fakes decode nothing, and the capture pass refuses it). */
        const image = (): GifFrameImage => ({ png: new Uint8Array([1]), size: { width: 2 * W, height: 2 * H }, fit: { width: W, height: H } });

        it('sends each capture\'s PNG with its capture time, its buffer transferred, and the GIF is made from what the worker decoded', async () => {
            await withImageFakes(IMAGES, async () => {
                const host = makeHost();
                const session = await started(host);
                expect(session.decodesImages).toBe(true);
                const first = image();
                const buffer = first.png.buffer;
                const added = await session.addFrameImage(first, 0);
                const second = await session.addFrameImage(image(), 15);
                const finished = await session.finish(40);
                const gif = decodeGif(finished.gif);
                session.close();
                // The fakes draw every capture alike, so the encoder folds the second into the first's delay.
                expect(gif.frames.map(f => f.delayCs)).toEqual([40]);
                expect(second.stats.folded).toBe(1);
                expect(added).toMatchObject({ decodedBy: 'image', fusedMiss: 'the PNG is damaged or cut short' });
                const worker = onlyWorker(host);
                expect(worker.posted.map(r => r.type)).toEqual(['open', 'start', 'frameImage', 'frameImage', 'finish']);
                expect(worker.posted[3]).toEqual({ type: 'frameImage', image: image(), atCs: 15 });
                // The PNG's own buffer is transferred, not copied.
                expect(worker.transfers[2]).toEqual([buffer]);
            });
        });

        it('copies the PNG for the transfer when its bytes are part of a larger buffer', async () => {
            await withImageFakes(IMAGES, async () => {
                const host = makeHost();
                const session = await started(host);
                const shared = new Uint8Array([9, 1, 9]);
                await session.addFrameImage({ ...image(), png: shared.subarray(1, 2) }, 0);
                session.close();
                const sent = onlyWorker(host).transfers[2]?.[0];
                expect(sent).not.toBe(shared.buffer);
                expect([...new Uint8Array(sent ?? new ArrayBuffer(0))]).toEqual([1]);
                expect([...shared]).toEqual([9, 1, 9]);
            });
        });

        it('says how it decodes: the capture pass, else one createImageBitmap call', async () => {
            await withImageFakes(IMAGES, async () => {
                const session = await buildWorkerGifEncoder(makeHost()).open(OPTIONS);
                expect(session.decodePath).toBe(
                    'the GIF worker decodes the captures: one that fills the GIF at 1, 2 or 3 times its size in the encoder\'s WebAssembly capture pass, '
                    + 'any other (or one the pass refuses) with the browser\'s decoder, where one createImageBitmap call decodes and scales it'
                );
                session.close();
            });
        });

        it('says scaling is by canvas draws when createImageBitmap ignores resize options', async () => {
            await withImageFakes({ ...IMAGES, honoursResize: false }, async () => {
                const session = await buildWorkerGifEncoder(makeHost()).open(OPTIONS);
                expect(session.decodesImages).toBe(true);
                expect(session.decodePath).toEndWith(
                    'with the browser\'s decoder, where createImageBitmap decodes it and canvas draws scale it (createImageBitmap ignores resize options there)'
                );
                session.close();
            });
        });

        it('has the page decode when the worker lacks an image API, and says which', async () => {
            await withImageFakes({ ...IMAGES, without: ['OffscreenCanvas'] }, async () => {
                const session = await started(makeHost());
                expect(session.decodesImages).toBe(false);
                expect(session.decodePath).toBe('the GIF worker has no OffscreenCanvas, so the background page decodes the captures and sends the worker their pixels');
                await session.addFrame(pageFrame(W, H, 0), 0);
                const finished = await session.finish(10);
                expect(decodeGif(finished.gif).frames).toHaveLength(1);
                session.close();
            });
        });

        it('fails a decode with an internal_error naming the phase', async () => {
            await withImageFakes({ ...IMAGES, decodeFails: true }, async () => {
                const session = await started(makeHost());
                const err = await session.addFrameImage(image(), 0).catch((error: unknown) => error);
                expect(err).toBeInstanceOf(InternalError);
                expect((err as Error).message).toBe(
                    'gif_creator: the GIF encoder failed while trying to decode and add a frame: gif_creator: could not decode a capture: the image could not be decoded'
                );
                session.close();
            });
        });

        it('waits at most the limit for a decode, and names the phase when the worker never answers', async () => {
            await withImageFakes(IMAGES, async () => {
                const silence = { on: false };
                const host = makeHost({ silence });
                const session = await started(host);
                silence.on = true;
                const frame = session.addFrameImage(image(), 0).catch((error: unknown) => error);
                await flushMicrotasks();
                const waiting = host.timeouts.started.at(-1);
                expect(waiting?.ms).toBe(GIF_WORKER_REQUEST_TIMEOUT_MS);
                host.timeouts.advancePastLimit();
                const err = await frame;
                expect(err).toBeInstanceOf(InternalError);
                expect((err as InternalError).data).toMatchObject({ phase: 'decode and add a frame', timeoutMs: 20_000 });
                await expect(session.finish(10)).rejects.toThrow('while trying to decode and add a frame');
                session.close();
            });
        });
    });

    describe('reply timeout', () => {
        it('starts one timeout of the limit per request and cancels it on the reply, so a long recording never reaches it', async () => {
            const host = makeHost();
            const session = await started(host);
            for(let i = 0; i < 40; i++) {
                await session.addFrame(pageFrame(W, H, i), i * 20);
            }
            await session.finish(820);
            session.close();
            expect(host.timeouts.started).toHaveLength(1 + 1 + 40 + 1);
            expect(host.timeouts.started.every(t => t.ms === GIF_WORKER_REQUEST_TIMEOUT_MS && t.cancelled && !t.fired)).toBe(true);
            host.timeouts.advancePastLimit();
            expect(onlyWorker(host).terminated).toBe(true);
            expect(host.timeouts.started.some(t => t.fired)).toBe(false);
        });

        it('fails a frame the worker never answers with an internal_error naming it, and terminates the worker', async () => {
            const silence = { on: false };
            const host = makeHost({ silence });
            const session = await started(host);
            silence.on = true;
            const outcome = session.addFrame(pageFrame(W, H), 0).catch((error: unknown) => error);
            await flushMicrotasks();
            host.timeouts.advancePastLimit();
            const err = await outcome;
            expect(err).toBeInstanceOf(InternalError);
            expect((err as Error).message).toBe('gif_creator: the GIF worker did not reply within 20 s while trying to add a frame');
            expect((err as InternalError).data).toMatchObject({ tool: 'gif_creator', phase: 'add a frame', timeoutMs: 20_000 });
            expect(host.workers).toHaveLength(1);
            expect(host.workers[0]?.terminated).toBe(true);
            await expect(session.finish(10)).rejects.toThrow('gif_creator: the GIF worker did not reply within 20 s while trying to add a frame');
            session.close();
        });

        it('names the phase for start and for finish', async () => {
            const silence = { on: false };
            const host = makeHost({ silence });
            const starting = await buildWorkerGifEncoder(host).open(OPTIONS);
            silence.on = true;
            const start = starting.start(SIZE).catch((error: unknown) => error);
            await flushMicrotasks();
            host.timeouts.advancePastLimit();
            expect(((await start) as Error).message).toContain('while trying to start the GIF');

            silence.on = false;
            const finishing = await started(host);
            await finishing.addFrame(pageFrame(W, H), 0);
            silence.on = true;
            const finish = finishing.finish(10).catch((error: unknown) => error);
            await flushMicrotasks();
            host.timeouts.advancePastLimit();
            expect(((await finish) as Error).message).toContain('while trying to finish the GIF');
            starting.close();
            finishing.close();
        });

        it('keeps an open the worker never answers an internal_error (not a bundle error), and terminates the worker', async () => {
            const silence = { on: true };
            const host = makeHost({ silence });
            const opening = buildWorkerGifEncoder(host).open(OPTIONS).catch((error: unknown) => error);
            await flushMicrotasks();
            host.timeouts.advancePastLimit();
            const err = await opening;
            expect(err).toBeInstanceOf(InternalError);
            expect(err).not.toBeInstanceOf(NotSupportedError);
            expect((err as Error).message).toBe('gif_creator: the GIF worker did not reply within 20 s while trying to start the encoder');
            expect(host.workers[0]?.terminated).toBe(true);
        });
    });

    it('is internal_error for a malformed reply and for a reply of the wrong kind', async () => {
        const wrongKind = makeHost({ replyFilter: reply => (reply.type === 'done' ? { type: 'ok' } : reply) });
        const first = await started(wrongKind);
        await first.addFrame(pageFrame(W, H), 0);
        await expect(first.finish(10)).rejects.toThrow('while trying to finish the GIF: the GIF worker answered ok, not done');
        first.close();

        const garbledAfterStart = { value: false };
        const garbled = makeHost({ replyFilter: reply => (reply.type === 'added' && garbledAfterStart.value ? 'garbage' : reply) });
        const second = await started(garbled);
        garbledAfterStart.value = true;
        await expect(second.addFrame(pageFrame(W, H), 0)).rejects.toThrow('while trying to add a frame: the GIF worker sent a malformed reply');
        expect(garbled.workers[0]?.terminated).toBe(true);
        second.close();
    });

    it('rejects a request in flight when the recording\'s encoder is released, and any request after', async () => {
        const host = makeHost();
        const session = await started(host);
        const inFlight = session.addFrame(pageFrame(W, H), 0);
        session.close();
        await expect(inFlight).rejects.toThrow('the recording\'s encoder was released');
        await expect(session.finish(10)).rejects.toThrow('the recording\'s encoder was already released');
    });

    it('in a page with no extension runtime, is not_supported (gif_encoder_bundle)', async () => {
        const err = await buildWorkerGifEncoder().open(OPTIONS).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(NotSupportedError);
        expect((err as Error).message).toContain('runtime.getURL is unavailable');
    });
});
