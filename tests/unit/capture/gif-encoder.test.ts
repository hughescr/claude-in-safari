import { beforeAll, describe, expect, it } from 'bun:test';
import { decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { type FakeGifWorker, type FakeTimeouts, fakeTimeouts, inProcessGifWorker } from '../../helpers/gif-worker-fake';
import { type ImageFakeOptions, withImageFakes } from '../../helpers/image-fakes';
import { flushMicrotasks } from '../../helpers/microtasks';
import { InternalError, NotSupportedError } from '@/errors';
import { GIF_WORKER_REQUEST_TIMEOUT_MS, type GifWorkerHost, type GifWorkerLike, buildWorkerGifEncoder } from '@/extension/capture/gif-encoder';
import type { GifFrameImage } from '@/extension/capture/gif-pixels';
import { decodeEmbeddedWasm } from '@/extension/capture/gif-wasm';
import type { GifWorkerReply } from '@/extension/capture/gif-worker';

/**
 * The background page's side of the GIF encoder (`buildWorkerGifEncoder`)
 * over an in-process worker running the real worker body and module.
 */

const W = 64;
const H = 40;
const OPTIONS = { width: W, height: H, quality: 10, sampleFrames: 0 };

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

interface FakeHost extends GifWorkerHost {
    urls:     string[]
    workers:  FakeGifWorker[]
    timeouts: FakeTimeouts
    /** Everything the encoder logged. */
    logs:     string[]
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
        urls:         [],
        workers:      [],
        logs:         [],
        timeouts,
        startTimeout: timeouts.startTimeout,
        log:          (message) => {
            host.logs.push(message);
        },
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

describe('buildWorkerGifEncoder', () => {
    it('encodes through a gif-worker.js Worker and terminates it at close', async () => {
        const host = makeHost();
        const session = await buildWorkerGifEncoder(host).open({ ...OPTIONS, sampleFrames: 1 });
        await session.addPaletteSample(pageFrame(W, H, 0));
        await session.addFrame(pageFrame(W, H, 0), 15);
        await session.addFrame(pageFrame(W, H, 1), 25);
        const gif = decodeGif(await session.finish());
        session.close();
        session.close();
        expect(gif.frames.map(f => f.delayCs)).toEqual([15, 25]);
        // Only the worker script is resolved: the module is embedded in it.
        expect(host.urls).toEqual(['gif-worker.js']);
        const worker = onlyWorker(host);
        expect(worker.posted.map(r => r.type)).toEqual(['open', 'sample', 'frame', 'frame', 'finish']);
        expect(worker.posted[0]).toEqual({ type: 'open', ...OPTIONS, sampleFrames: 1 });
        expect(worker.terminated).toBe(true);
    });

    it('transfers each frame\'s pixels, copying a view of a larger buffer first', async () => {
        const host = makeHost();
        const session = await buildWorkerGifEncoder(host).open(OPTIONS);
        const own = pageFrame(W, H, 0);
        const inLarger = new Uint8Array(own.byteLength + 8).subarray(4, 4 + own.byteLength);
        inLarger.set(pageFrame(W, H, 1));
        await session.addFrame(own, 10);
        await session.addFrame(inLarger, 10);
        await session.finish();
        session.close();
        const [, first, second] = onlyWorker(host).transfers;
        expect(first).toEqual([own.buffer]);
        expect(second?.[0]?.byteLength).toBe(own.byteLength);
        expect(second?.[0]).not.toBe(inLarger.buffer);
    });

    it('starts a worker of its own for each export', async () => {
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
        expect((err as NotSupportedError).data).toMatchObject({ requires: 'gif_encoder_bundle' });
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

    it('is not_supported when the module will not start the GIF', async () => {
        const err = await buildWorkerGifEncoder(makeHost()).open({ ...OPTIONS, width: 0 }).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(NotSupportedError);
        expect((err as Error).message).toContain('could not start a GIF');
    });

    it('is internal_error when encoding fails, and every later request fails too', async () => {
        const host = makeHost();
        const session = await buildWorkerGifEncoder(host).open(OPTIONS);
        onlyWorker(host).fail();
        expect(onlyWorker(host).terminated).toBe(true);
        const err = await session.addFrame(pageFrame(W, H), 10).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as Error).message).toBe('gif_creator: the GIF encoder failed: the GIF worker failed');
        await expect(session.finish()).rejects.toThrow('the GIF worker failed');
        session.close();
    });

    describe('frames decoded by the worker', () => {
        const IMAGES: ImageFakeOptions = { bitmap: { width: 2 * W, height: 2 * H } };
        const image: GifFrameImage = { png: new Blob([new Uint8Array([1])]), size: { width: 2 * W, height: 2 * H }, fit: { width: W, height: H } };

        it('sends each kept frame as it is, with its place in the recording, and the GIF is made from what the worker decoded', async () => {
            await withImageFakes(IMAGES, async () => {
                const host = makeHost();
                const session = await buildWorkerGifEncoder(host).open({ ...OPTIONS, sampleFrames: 1 });
                expect(session.decodesImages).toBe(true);
                await session.addPaletteImage(image, 0);
                await session.addFrameImage(image, 0, 15);
                await session.addFrameImage(image, 1, 25);
                const gif = decodeGif(await session.finish());
                session.close();
                // The fakes draw every frame alike, so the encoder folds the second into the first's delay.
                expect(gif.frames.map(f => f.delayCs)).toEqual([40]);
                const worker = onlyWorker(host);
                expect(worker.posted.map(r => r.type)).toEqual(['open', 'sampleImage', 'frameImage', 'frameImage', 'finish']);
                expect(worker.posted[1]).toEqual({ type: 'sampleImage', index: 0, image });
                expect(worker.posted[3]).toEqual({ type: 'frameImage', index: 1, image, delayCs: 25 });
                // The PNG travels as a Blob: nothing to transfer.
                expect(worker.transfers[1]).toEqual([]);
            });
        });

        it('says once, in the log, that the worker decodes and scales in one call', async () => {
            await withImageFakes(IMAGES, async () => {
                const host = makeHost();
                const encoder = buildWorkerGifEncoder(host);
                const first = await encoder.open(OPTIONS);
                first.close();
                const second = await encoder.open(OPTIONS);
                second.close();
                expect(host.logs).toEqual(['gif_creator: the GIF worker decodes and scales each frame in one createImageBitmap call']);
            });
        });

        it('logs that scaling is by canvas draws when createImageBitmap ignores resize options', async () => {
            await withImageFakes({ ...IMAGES, honoursResize: false }, async () => {
                const host = makeHost();
                const session = await buildWorkerGifEncoder(host).open(OPTIONS);
                expect(session.decodesImages).toBe(true);
                session.close();
                expect(host.logs).toEqual([
                    'gif_creator: the GIF worker decodes the frames; createImageBitmap ignores resize options there, so it scales them with canvas draws',
                ]);
            });
        });

        it('has the page decode when the worker lacks an image API, and logs which', async () => {
            await withImageFakes({ ...IMAGES, without: ['OffscreenCanvas'] }, async () => {
                const host = makeHost();
                const session = await buildWorkerGifEncoder(host).open(OPTIONS);
                expect(session.decodesImages).toBe(false);
                await session.addFrame(pageFrame(W, H, 0), 10);
                expect(decodeGif(await session.finish()).frames).toHaveLength(1);
                session.close();
                expect(host.logs).toEqual([
                    'gif_creator: the GIF worker has no OffscreenCanvas, so the background page decodes the frames and sends the worker their pixels',
                ]);
            });
        });

        it('fails a decode with an internal_error naming the step and the frame', async () => {
            await withImageFakes({ ...IMAGES, decodeFails: true }, async () => {
                const session = await buildWorkerGifEncoder(makeHost()).open(OPTIONS);
                const err = await session.addFrameImage(image, 2, 10).catch((error: unknown) => error);
                expect(err).toBeInstanceOf(InternalError);
                expect((err as Error).message).toBe(
                    'gif_creator: the GIF encoder failed: gif_creator: could not decode a frame (frame 3 of the recording): the image could not be decoded'
                );
                session.close();
            });
        });

        it('waits at most the limit for a decode, and names the step when the worker never answers', async () => {
            await withImageFakes(IMAGES, async () => {
                const silence = { on: false };
                const host = makeHost({ silence });
                const session = await buildWorkerGifEncoder(host).open({ ...OPTIONS, sampleFrames: 1 });
                silence.on = true;
                const sample = session.addPaletteImage(image, 0).catch((error: unknown) => error);
                await flushMicrotasks();
                const waiting = host.timeouts.started.at(-1);
                expect(waiting?.ms).toBe(GIF_WORKER_REQUEST_TIMEOUT_MS);
                host.timeouts.advancePastLimit();
                const err = await sample;
                expect(err).toBeInstanceOf(InternalError);
                expect((err as InternalError).data).toMatchObject({ phase: 'decode a palette sample', timeoutMs: 20_000 });
                await expect(session.addFrameImage(image, 0, 10)).rejects.toThrow('while trying to decode a palette sample');
                session.close();

                silence.on = false;
                const second = await buildWorkerGifEncoder(host).open(OPTIONS);
                silence.on = true;
                const frame = second.addFrameImage(image, 0, 10).catch((error: unknown) => error);
                await flushMicrotasks();
                host.timeouts.advancePastLimit();
                expect(((await frame) as Error).message).toContain('while trying to decode and add a frame');
                second.close();
            });
        });
    });

    describe('reply timeout', () => {
        it('starts one timeout of the limit per request and cancels it on the reply, so a long export never reaches it', async () => {
            const host = makeHost();
            const session = await buildWorkerGifEncoder(host).open({ ...OPTIONS, sampleFrames: 1 });
            await session.addPaletteSample(pageFrame(W, H, 0));
            for(let i = 0; i < 40; i++) {
                await session.addFrame(pageFrame(W, H, i), 10);
            }
            await session.finish();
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
            const session = await buildWorkerGifEncoder(host).open(OPTIONS);
            silence.on = true;
            const frame = session.addFrame(pageFrame(W, H), 10);
            const outcome = frame.catch((error: unknown) => error);
            await flushMicrotasks();
            host.timeouts.advancePastLimit();
            const err = await outcome;
            expect(err).toBeInstanceOf(InternalError);
            expect((err as Error).message).toBe('gif_creator: the GIF worker did not reply within 20 s while trying to add a frame');
            expect((err as InternalError).data).toMatchObject({ tool: 'gif_creator', action: 'export', phase: 'add a frame', timeoutMs: 20_000 });
            expect(host.workers).toHaveLength(1);
            expect(host.workers[0]?.terminated).toBe(true);
            await expect(session.finish()).rejects.toThrow(
                'gif_creator: the GIF encoder failed: the GIF worker did not reply within 20 s while trying to add a frame'
            );
            session.close();
        });

        it('names the phase for a palette sample and for finish', async () => {
            const silence = { on: false };
            const host = makeHost({ silence });
            const sampling = await buildWorkerGifEncoder(host).open({ ...OPTIONS, sampleFrames: 1 });
            silence.on = true;
            const sample = sampling.addPaletteSample(pageFrame(W, H)).catch((error: unknown) => error);
            await flushMicrotasks();
            host.timeouts.advancePastLimit();
            expect(((await sample) as Error).message).toContain('while trying to add a palette sample');

            silence.on = false;
            const finishing = await buildWorkerGifEncoder(host).open(OPTIONS);
            silence.on = true;
            const finish = finishing.finish().catch((error: unknown) => error);
            await flushMicrotasks();
            host.timeouts.advancePastLimit();
            expect(((await finish) as Error).message).toContain('while trying to finish the GIF');
            sampling.close();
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
            expect((err as Error).message).toBe('gif_creator: the GIF worker did not reply within 20 s while trying to start the GIF');
            expect(host.workers[0]?.terminated).toBe(true);
        });
    });

    it('is internal_error for an error reply, a malformed reply, and a finish without the GIF', async () => {
        const host = makeHost({ replyFilter: reply => (reply.type === 'done' ? { type: 'ok' } : reply) });
        const session = await buildWorkerGifEncoder(host).open(OPTIONS);
        await expect(session.addFrame(new Uint8Array(8), 10)).rejects.toThrow(/8 bytes/);
        await expect(session.finish()).rejects.toThrow('has no open GIF');
        session.close();

        const reopened = makeHost({ replyFilter: reply => (reply.type === 'done' ? { type: 'ok' } : reply) });
        const second = await buildWorkerGifEncoder(reopened).open(OPTIONS);
        await second.addFrame(pageFrame(W, H), 10);
        await expect(second.finish()).rejects.toThrow('finished without the GIF');
        second.close();

        const garbledAfterOpen = { value: false };
        const garbled = makeHost({ replyFilter: reply => (reply.type === 'ok' && garbledAfterOpen.value ? 'garbage' : reply) });
        const third = await buildWorkerGifEncoder(garbled).open(OPTIONS);
        garbledAfterOpen.value = true;
        await expect(third.addFrame(pageFrame(W, H), 10)).rejects.toThrow('malformed reply');
        third.close();
    });

    it('rejects a request in flight when the export is ended, and any request after', async () => {
        const host = makeHost();
        const session = await buildWorkerGifEncoder(host).open(OPTIONS);
        const inFlight = session.addFrame(pageFrame(W, H), 10);
        session.close();
        await expect(inFlight).rejects.toThrow('the export was ended');
        await expect(session.finish()).rejects.toThrow('the export was already ended');
    });

    it('in a page with no extension runtime, is not_supported (gif_encoder_bundle)', async () => {
        const err = await buildWorkerGifEncoder().open(OPTIONS).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(NotSupportedError);
        expect((err as Error).message).toContain('runtime.getURL is unavailable');
    });
});
