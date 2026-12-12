import { beforeAll, describe, expect, it } from 'bun:test';
import { decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { type ImageFakeOptions, withImageFakes } from '../../helpers/image-fakes';
import { paletteSampleIndices } from '@/extension/capture/gif-frames';
import type { GifFrameImage } from '@/extension/capture/gif-pixels';
import {
    type GifWorkerReply,
    type GifWorkerRequest,
    MAX_RETAINED_SAMPLE_BYTES,
    installGifWorker
} from '@/extension/capture/gif-worker';
import type { PixelSize } from '@/extension/capture/screenshot-scale';

/**
 * The GIF worker's body, through a fake scope, with the real WebAssembly
 * module: one reply per request, in order.
 */

const W = 64;
const H = 40;

let wasm: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    wasm = await gifEncoderWasm();
}, GIF_WASM_BUILD_TIMEOUT_MS);

interface Scope {
    /** Deliver `data` as a message; the worker answers it in order, later. */
    send:      (data: unknown) => void
    /** Resolves once every message sent so far has been answered. */
    whenIdle:  () => Promise<void>
    replies:   GifWorkerReply[]
    transfers: (ArrayBuffer[] | undefined)[]
}

/** A scope with the worker installed; `moduleBytes` stands for the module embedded in the shipped bundle (none: the worker's own, which the source tree's stub leaves empty). */
function workerScope(moduleBytes?: () => Uint8Array<ArrayBuffer>, retainBytes?: number): Scope {
    let handler: ((ev: { data?: unknown }) => void) | undefined;
    const scope: Scope = {
        replies:   [],
        transfers: [],
        send:      (data) => {
            handler?.({ data });
        },
        whenIdle: async () => undefined,
    };
    const host = {
        addEventListener: (_type: 'message', h: (ev: { data?: unknown }) => void) => {
            handler = h;
        },
        postMessage: (reply: GifWorkerReply, transfer?: ArrayBuffer[]) => {
            scope.replies.push(reply);
            scope.transfers.push(transfer);
        },
    };
    const installed = moduleBytes === undefined ? installGifWorker(host) : installGifWorker(host, moduleBytes, retainBytes);
    scope.whenIdle = installed.whenIdle;
    return scope;
}

/** Send `requests` in order and wait for their replies. */
async function run(scope: Scope, ...requests: unknown[]): Promise<void> {
    for(const request of requests) {
        scope.send(request);
    }
    await scope.whenIdle();
}

function openRequest(sampleFrames = 0): GifWorkerRequest {
    return { type: 'open', width: W, height: H, quality: 10, sampleFrames };
}

/** A kept frame: `png` is a stand-in (the image fakes decode nothing), `size` its device size, drawn at `fit`. */
function keptFrame(size?: PixelSize, fit?: PixelSize): GifFrameImage {
    return { png: new Blob([new Uint8Array([1, 2, 3])]), size: size ?? { width: 2 * W, height: 2 * H }, fit: fit ?? { width: W, height: H } };
}

const IMAGES: ImageFakeOptions = { bitmap: { width: 2 * W, height: 2 * H } };

describe('the GIF worker', () => {
    it('encodes a GIF from pixels: opened for open, ok for each sample and frame, then done with the GIF transferred', async () => {
        const scope = workerScope(() => wasm);
        await run(
            scope,
            openRequest(1),
            { type: 'sample', rgba: pageFrame(W, H, 0).buffer },
            { type: 'frame', rgba: pageFrame(W, H, 0).buffer, delayCs: 12 },
            { type: 'frame', rgba: pageFrame(W, H, 1).buffer, delayCs: 34 },
            { type: 'finish' }
        );
        expect(scope.replies[0]?.type).toBe('opened');
        expect(scope.replies.slice(1, 4)).toEqual([{ type: 'ok' }, { type: 'ok' }, { type: 'ok' }]);
        const done = scope.replies[4];
        if(done?.type !== 'done') {
            throw new Error(`expected done, got ${JSON.stringify(done)}`);
        }
        expect(scope.transfers[4]).toEqual([done.gif]);
        const gif = decodeGif(new Uint8Array(done.gif));
        expect([gif.width, gif.height]).toEqual([W, H]);
        expect(gif.frames.map(f => f.delayCs)).toEqual([12, 34]);
    });

    it('replies error to a frame before open, and to a malformed request', async () => {
        const scope = workerScope(() => wasm);
        await run(scope, { type: 'frame', rgba: pageFrame(W, H).buffer, delayCs: 10 }, { type: 'bogus' }, 'not a request');
        expect(scope.replies).toEqual([
            { type: 'error', message: 'gif_creator: the GIF worker has no open GIF' },
            { type: 'error', message: 'malformed gif-worker request' },
            { type: 'error', message: 'malformed gif-worker request' },
        ]);
    });

    it('replies error to a failed call and drops the GIF', async () => {
        const scope = workerScope(() => wasm);
        await run(scope, openRequest(), { type: 'frame', rgba: new ArrayBuffer(8), delayCs: 10 }, { type: 'finish' });
        expect(scope.replies[0]?.type).toBe('opened');
        expect(scope.replies[1]).toMatchObject({ type: 'error', message: expect.stringContaining('8 bytes') });
        expect(scope.replies[2]).toEqual({ type: 'error', message: 'gif_creator: the GIF worker has no open GIF' });
    });

    it('replies error when the module cannot start the GIF', async () => {
        const scope = workerScope(() => wasm);
        await run(scope, { ...openRequest(), width: 0 });
        expect(scope.replies).toEqual([{ type: 'error', message: expect.stringContaining('could not start a GIF') }]);
    });

    it('replies error to open when its bundle holds no module (the source tree\'s stub), then to every frame', async () => {
        const scope = workerScope();
        await run(scope, openRequest(), { type: 'frame', rgba: pageFrame(W, H).buffer, delayCs: 10 });
        expect(scope.replies).toEqual([
            { type: 'error', message: 'gif_creator: the GIF encoder module is not in this build of the worker' },
            { type: 'error', message: 'gif_creator: the GIF worker has no open GIF' },
        ]);
    });

    describe('what open says about decoding', () => {
        /** What a worker without the global `missing` answers to `open`. */
        async function openWithout(missing: 'createImageBitmap' | 'OffscreenCanvas'): Promise<GifWorkerReply[]> {
            return withImageFakes({ ...IMAGES, without: [missing] }, async () => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest());
                return scope.replies;
            });
        }

        it('names the API a worker lacks, so the page decodes', async () => {
            expect(await openWithout('createImageBitmap')).toEqual([{ type: 'opened', decode: { available: false, missing: 'createImageBitmap' } }]);
            expect(await openWithout('OffscreenCanvas')).toEqual([{ type: 'opened', decode: { available: false, missing: 'OffscreenCanvas' } }]);
        });

        it('names a missing 2d context', async () => {
            await withImageFakes({ ...IMAGES, noContext: true }, async () => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest());
                expect(scope.replies).toEqual([{ type: 'opened', decode: { available: false, missing: 'an OffscreenCanvas 2d context' } }]);
            });
        });

        it('says resize options are honoured when createImageBitmap scales while decoding', async () => {
            await withImageFakes(IMAGES, async () => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest());
                expect(scope.replies).toEqual([{ type: 'opened', decode: { available: true, resize: true } }]);
            });
        });

        it('says they are not when createImageBitmap ignores them', async () => {
            await withImageFakes({ ...IMAGES, honoursResize: false }, async () => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest());
                expect(scope.replies).toEqual([{ type: 'opened', decode: { available: true, resize: false } }]);
            });
        });

        it('treats a context that throws as a missing one, and a probe that fails as no resize support', async () => {
            await withImageFakes({ ...IMAGES, contextThrows: true }, async () => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest());
                expect(scope.replies).toEqual([{ type: 'opened', decode: { available: false, missing: 'an OffscreenCanvas 2d context' } }]);
            });
            await withImageFakes({ ...IMAGES, canvasSourceFails: true }, async () => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest());
                expect(scope.replies).toEqual([{ type: 'opened', decode: { available: true, resize: false } }]);
            });
        });

        it('closes the probe\'s bitmap', async () => {
            await withImageFakes(IMAGES, async (calls) => {
                await run(workerScope(() => wasm), openRequest());
                expect(calls.made).toBe(1);
                expect(calls.closed).toBe(1);
            });
        });
    });

    describe('decoding frames in the worker', () => {
        /** Open a GIF with `samples` palette samples and feed it frames `0 … count - 1`, the samples being the frames in `sampleAt`. */
        async function encodeImages(scope: Scope, count: number, sampleAt: readonly number[], frame: (i: number) => GifFrameImage = () => keptFrame()): Promise<void> {
            await run(scope, openRequest(sampleAt.length));
            for(const index of sampleAt) {
                scope.send({ type: 'sampleImage', index, image: frame(index) });
            }
            for(let index = 0; index < count; index++) {
                scope.send({ type: 'frameImage', index, image: frame(index), delayCs: 10 + index });
            }
            scope.send({ type: 'finish' });
            await scope.whenIdle();
        }

        it('decodes each frame once, scaling to its fit size while decoding, and reads each back once', async () => {
            await withImageFakes(IMAGES, async (calls) => {
                const scope = workerScope(() => wasm);
                await encodeImages(scope, 5, [0, 2, 4]);
                // The probe, then one decode per frame: the palette samples' pixels are reused for their frames.
                const decodes = calls.bitmaps.filter(b => b.source === 'blob');
                expect(decodes).toHaveLength(5);
                expect(decodes.every(b => JSON.stringify(b.options) === JSON.stringify({ resizeWidth: W, resizeHeight: H, resizeQuality: 'high' }))).toBe(true);
                expect(calls.readbacks).toBe(5);
                expect(calls.closed).toBe(calls.made);
                const expected: GifWorkerReply['type'][] = ['opened', ...Array.from({ length: 8 }, (): 'ok' => 'ok')];
                expect(scope.replies.slice(0, -1).map(r => r.type)).toEqual(expected);
                const done = scope.replies.at(-1);
                if(done?.type !== 'done') {
                    throw new Error(`expected done, got ${JSON.stringify(done)}`);
                }
                const gif = decodeGif(new Uint8Array(done.gif));
                expect([gif.width, gif.height]).toEqual([W, H]);
                expect(gif.frames.length).toBeGreaterThan(0);
            });
        });

        it('decodes a palette sample again when the retained samples would pass the byte budget', async () => {
            await withImageFakes(IMAGES, async (calls) => {
                // Room for exactly one of the three samples (W × H × 4 bytes each).
                const scope = workerScope(() => wasm, W * H * 4);
                await encodeImages(scope, 5, [0, 2, 4]);
                // 5 frames and the 2 samples that did not fit.
                expect(calls.bitmaps.filter(b => b.source === 'blob')).toHaveLength(7);
                expect(scope.replies.at(-1)?.type).toBe('done');
            });
        });

        it('retains nothing with a budget of 0, and the default budget is 200 MB', async () => {
            expect(MAX_RETAINED_SAMPLE_BYTES).toBe(200_000_000);
            await withImageFakes(IMAGES, async (calls) => {
                const scope = workerScope(() => wasm, 0);
                await encodeImages(scope, 3, [0, 1, 2]);
                expect(calls.bitmaps.filter(b => b.source === 'blob')).toHaveLength(6);
            });
        });

        it('decodes a frame at its own size with no resize options, and draws it as it is', async () => {
            await withImageFakes({ bitmap: { width: W, height: H } }, async (calls) => {
                const scope = workerScope(() => wasm);
                const own = keptFrame({ width: W, height: H }, { width: W, height: H });
                await run(scope, openRequest(), { type: 'frameImage', index: 0, image: own, delayCs: 10 });
                expect(calls.bitmaps.filter(b => b.source === 'blob')).toEqual([{ source: 'blob', options: undefined }]);
                expect(calls.draws).toEqual([{ from: 'bitmap', x: 0, y: 0, width: W, height: H }]);
            });
        });

        it('centres a frame drawn smaller than the GIF over black', async () => {
            await withImageFakes({ bitmap: { width: 2 * W, height: 2 * H } }, async (calls) => {
                const scope = workerScope(() => wasm);
                const narrow = keptFrame({ width: 2 * W, height: 2 * H }, { width: 32, height: H });
                await run(scope, openRequest(), { type: 'frameImage', index: 0, image: narrow, delayCs: 10 });
                expect(calls.fills).toContainEqual([W, H, '#000']);
                expect(calls.draws).toEqual([{ from: 'bitmap', x: 16, y: 0, width: 32, height: H }]);
            });
        });

        it('scales with canvas draws, from the decoded size, when createImageBitmap ignores resize options', async () => {
            await withImageFakes({ ...IMAGES, honoursResize: false }, async (calls) => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest(), { type: 'frameImage', index: 0, image: keptFrame(), delayCs: 10 });
                expect(calls.bitmaps.filter(b => b.source === 'blob')).toEqual([{ source: 'blob', options: undefined }]);
                // 128 × 80 to 64 × 40: one canvas draw, then the GIF's canvas.
                expect(calls.canvases).toContainEqual([W, H]);
                expect(calls.draws.at(-1)).toEqual({ from: 'canvas', x: 0, y: 0, width: W, height: H });
                expect(scope.replies.at(-1)).toEqual({ type: 'ok' });
            });
        });

        describe('a colour that appears halfway through the recording', () => {
            const COUNT = 16;
            const SAMPLES = paletteSampleIndices(COUNT);
            /** The frame's pixels: the page, and from frame 8 on a panel in two colours the earlier frames do not have. */
            const pixelsFor = (tag: number, width: number, height: number): Uint8Array => {
                const rgba = pageFrame(width, height, tag % 4);
                if(tag >= COUNT / 2) {
                    for(let y = 4; y < 16; y++) {
                        for(let x = 4; x < 40; x++) {
                            rgba.set(x < 22 ? [245, 190, 20, 255] : [120, 20, 200, 255], (y * width + x) * 4);
                        }
                    }
                }
                return rgba;
            };
            const numbered = (i: number): GifFrameImage => ({ ...keptFrame(), png: new Blob([new Uint8Array([i])]) });

            /** The recording through the worker with the palette learned from frames `samples` (quality 1: every pixel of them). */
            async function encode(retainBytes: number | undefined, samples: readonly number[] = SAMPLES): Promise<{ gif: Uint8Array, bitmaps: number }> {
                return withImageFakes({ ...IMAGES, pixelsFor }, async (calls) => {
                    const scope = workerScope(() => wasm, retainBytes);
                    await run(scope, { ...openRequest(samples.length), quality: 1 });
                    for(const index of samples) {
                        scope.send({ type: 'sampleImage', index, image: numbered(index) });
                    }
                    for(let index = 0; index < COUNT; index++) {
                        scope.send({ type: 'frameImage', index, image: numbered(index), delayCs: 10 });
                    }
                    await run(scope, { type: 'finish' });
                    const done = scope.replies.at(-1);
                    if(done?.type !== 'done') {
                        throw new Error(`expected done, got ${JSON.stringify(done)}`);
                    }
                    return { gif: new Uint8Array(done.gif), bitmaps: calls.bitmaps.filter(b => b.source === 'blob').length };
                });
            }

            /** The mean per-channel error of the last frame's panel in `gif`. */
            function panelError(gif: Uint8Array): number {
                const last = decodeGif(gif).frames.at(-1);
                const expected = pixelsFor(COUNT - 1, W, H);
                let total = 0;
                let count = 0;
                for(let y = 4; y < 16; y++) {
                    for(let x = 4; x < 40; x++) {
                        for(let channel = 0; channel < 3; channel++) {
                            total += Math.abs((last?.picture[(y * W + x) * 3 + channel] ?? 0) - (expected[(y * W + x) * 4 + channel] ?? 0));
                            count += 1;
                        }
                    }
                }
                return total / count;
            }

            it('is in the palette when the samples are spread over the recording, and is not when only the first frame is sampled', async () => {
                const spreadSamples = await encode(undefined);
                const firstSample = await encode(undefined, [0]);
                const spread = panelError(spreadSamples.gif);
                const firstOnly = panelError(firstSample.gif);
                // Measured: 0 with the spread samples (the panel's two colours are exact palette entries), 67 with the first frame only.
                expect(spread).toBeLessThan(4);
                expect(firstOnly).toBeGreaterThan(20);
            });

            it('gives the same GIF, byte for byte, with the samples retained (N decodes) and without (N + 8)', async () => {
                const retained = await encode(undefined);
                const decodedAgain = await encode(0);
                expect(retained.bitmaps).toBe(COUNT);
                expect(decodedAgain.bitmaps).toBe(COUNT + SAMPLES.length);
                expect(Buffer.from(retained.gif).equals(Buffer.from(decodedAgain.gif))).toBe(true);
            });
        });

        it('replies error naming the step and the frame when a frame cannot be decoded, and drops the GIF', async () => {
            await withImageFakes({ ...IMAGES, decodeFails: true }, async () => {
                const scope = workerScope(() => wasm);
                await run(
                    scope,
                    openRequest(1),
                    { type: 'sampleImage', index: 6, image: keptFrame() },
                    { type: 'frameImage', index: 1, image: keptFrame(), delayCs: 10 }
                );
                expect(scope.replies.slice(1)).toEqual([
                    { type: 'error', message: 'gif_creator: could not decode a palette sample (frame 7 of the recording): the image could not be decoded' },
                    { type: 'error', message: 'gif_creator: the GIF worker has no open GIF' },
                ]);
            });
        });

        it('closes the bitmap when drawing fails', async () => {
            await withImageFakes(IMAGES, async (calls) => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest());
                (globalThis as Record<string, unknown>).OffscreenCanvas = class {
                    public getContext(): null {
                        return null;
                    }
                };
                const before = calls.closed;
                await run(scope, { type: 'frameImage', index: 0, image: keptFrame(), delayCs: 10 });
                expect(scope.replies.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('could not decode a frame (frame 1 of the recording)') });
                expect(calls.closed).toBe(before + 1);
            });
        });

        it('replies error to an image request when the worker cannot decode images', async () => {
            const scope = workerScope(() => wasm);
            await run(scope, openRequest(), { type: 'frameImage', index: 0, image: keptFrame(), delayCs: 10 });
            expect(scope.replies[0]).toEqual({ type: 'opened', decode: { available: false, missing: 'createImageBitmap' } });
            expect(scope.replies[1]).toEqual({ type: 'error', message: 'gif_creator: the GIF worker cannot decode images' });
        });

        it('answers requests in the order they arrived although decoding is asynchronous', async () => {
            await withImageFakes(IMAGES, async () => {
                const scope = workerScope(() => wasm);
                await encodeImages(scope, 3, [0]);
                const expected: GifWorkerReply['type'][] = ['opened', 'ok', 'ok', 'ok', 'ok', 'done'];
                expect(scope.replies.map(r => r.type)).toEqual(expected);
            });
        });
    });
});
