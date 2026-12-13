import { beforeAll, describe, expect, it } from 'bun:test';
import { decodeGif, meanChannelError } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { type ImageFakeOptions, withImageFakes } from '../../helpers/image-fakes';
import { type PngOptions, capturePassReference, encodePng } from '../../helpers/png';
import type { GifFrameImage } from '@/extension/capture/gif-pixels';
import { type GifWorkerReply, type GifWorkerRequest, installGifWorker } from '@/extension/capture/gif-worker';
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
function workerScope(moduleBytes?: () => Uint8Array<ArrayBuffer>): Scope {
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
    const installed = moduleBytes === undefined ? installGifWorker(host) : installGifWorker(host, moduleBytes);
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

function openRequest(quality = 10, maxBytes = 1_000_000_000): GifWorkerRequest {
    return { type: 'open', quality, maxBytes };
}

const START: GifWorkerRequest = { type: 'start', width: W, height: H };

/**
 * A capture: `png` is a stand-in, one byte (the image fakes decode nothing;
 * the capture pass refuses it as damaged), `size` its device size, drawn at
 * `fit`.
 */
function capture(size?: PixelSize, fit?: PixelSize, tag = 1): GifFrameImage {
    return { png: new Uint8Array([tag]), size: size ?? { width: 2 * W, height: 2 * H }, fit: fit ?? { width: W, height: H } };
}

/** The capture pass's answer to a stand-in PNG. */
const DAMAGED = 'the PNG is damaged or cut short';

/** A real PNG of `pageFrame` at twice the GIF's size, which the capture pass takes. */
function realCapture(step = 0, options: PngOptions = {}): GifFrameImage {
    return { png: encodePng(pageFrame(2 * W, 2 * H, step), 2 * W, 2 * H, options), size: { width: 2 * W, height: 2 * H }, fit: { width: W, height: H } };
}

/** The last reply, which must be `done`: the GIF. */
function doneGif(scope: Scope): Uint8Array {
    const done = scope.replies.at(-1);
    if(done?.type !== 'done') {
        throw new Error(`expected done, got ${JSON.stringify(done)}`);
    }
    return new Uint8Array(done.gif);
}

const IMAGES: ImageFakeOptions = { bitmap: { width: 2 * W, height: 2 * H } };

describe('the GIF worker', () => {
    it('encodes a recording from pixels: opened, ok for start, added for each frame, done with the GIF transferred', async () => {
        const scope = workerScope(() => wasm);
        await run(
            scope,
            openRequest(),
            START,
            { type: 'frame', rgba: pageFrame(W, H, 0).buffer, atCs: 0 },
            { type: 'frame', rgba: pageFrame(W, H, 1).buffer, atCs: 12 },
            { type: 'finish', endCs: 46 }
        );
        expect(scope.replies[0]?.type).toBe('opened');
        expect(scope.replies[1]).toEqual({ type: 'ok' });
        expect(scope.replies.slice(2, 4)).toEqual([
            { type: 'added', fits: true, stats: { gifBytes: expect.any(Number), folded: 0, localPalettes: 0, carriedPalettes: 0, patchedPalettes: 0, unchangedRows: 0 }, decodedBy: 'page' },
            { type: 'added', fits: true, stats: { gifBytes: expect.any(Number), folded: 0, localPalettes: 0, carriedPalettes: 0, patchedPalettes: 0, unchangedRows: 0 }, decodedBy: 'page' },
        ]);
        const gif = doneGif(scope);
        expect(scope.transfers[4]?.[0]?.byteLength).toBe(gif.byteLength);
        const decoded = decodeGif(gif);
        expect([decoded.width, decoded.height]).toEqual([W, H]);
        expect(decoded.frames.map(f => f.delayCs)).toEqual([12, 34]);
        expect(scope.replies.at(-1)).toMatchObject({ type: 'done', durationCs: 46 });
    });

    it('finishes as often as asked, and adds frames after a finish', async () => {
        const scope = workerScope(() => wasm);
        await run(scope, openRequest(), START, { type: 'frame', rgba: pageFrame(W, H, 0).buffer, atCs: 0 }, { type: 'finish', endCs: 20 });
        expect(decodeGif(doneGif(scope)).frames).toHaveLength(1);
        await run(scope, { type: 'frame', rgba: pageFrame(W, H, 1).buffer, atCs: 20 }, { type: 'finish', endCs: 40 });
        expect(decodeGif(doneGif(scope)).frames.map(f => f.delayCs)).toEqual([20, 20]);
    });

    it('says a frame does not fit when it would take the GIF past its limit', async () => {
        const probe = workerScope(() => wasm);
        await run(probe, openRequest(), START, { type: 'frame', rgba: pageFrame(W, H, 0).buffer, atCs: 0 });
        const first = probe.replies.at(-1);
        const limit = (first?.type === 'added' ? first.stats.gifBytes : 0) + 100;
        const scope = workerScope(() => wasm);
        await run(scope, openRequest(10, limit), START, { type: 'frame', rgba: pageFrame(W, H, 0).buffer, atCs: 0 }, { type: 'frame', rgba: pageFrame(W, H, 3).buffer, atCs: 10 });
        expect(scope.replies.slice(2).map(r => (r.type === 'added' ? r.fits : r.type))).toEqual([true, false]);
        await run(scope, { type: 'finish', endCs: 30 });
        const gif = doneGif(scope);
        expect(gif.byteLength).toBeLessThanOrEqual(limit);
        expect(decodeGif(gif).frames).toHaveLength(1);
    });

    it('replies error to a frame before open or before start, and to a malformed request', async () => {
        const scope = workerScope(() => wasm);
        await run(scope, { type: 'frame', rgba: pageFrame(W, H).buffer, atCs: 0 }, { type: 'bogus' }, 'not a request');
        await run(scope, openRequest(), { type: 'frame', rgba: pageFrame(W, H).buffer, atCs: 0 });
        expect(scope.replies.map(r => (r.type === 'error' ? r.message : r.type))).toEqual([
            'gif_creator: the GIF worker has no open recording',
            'malformed gif-worker request',
            'malformed gif-worker request',
            'opened',
            'gif_creator: the GIF worker was given a frame before the GIF\'s size',
        ]);
    });

    it('replies error to a failed call and drops the recording', async () => {
        const scope = workerScope(() => wasm);
        await run(scope, openRequest(), START, { type: 'frame', rgba: new ArrayBuffer(8), atCs: 0 }, { type: 'finish', endCs: 10 });
        expect(scope.replies[2]).toMatchObject({ type: 'error', message: expect.stringContaining('8 bytes') });
        expect(scope.replies[3]).toEqual({ type: 'error', message: 'gif_creator: the GIF worker has no open recording' });
    });

    it('replies error when the module cannot start the GIF', async () => {
        const scope = workerScope(() => wasm);
        await run(scope, openRequest(), { ...START, width: 0 });
        expect(scope.replies[1]).toEqual({ type: 'error', message: expect.stringContaining('could not start a GIF') });
    });

    it('replies error to open when its bundle holds no module (the source tree\'s stub), then to every frame', async () => {
        const scope = workerScope();
        await run(scope, openRequest(), START);
        expect(scope.replies).toEqual([
            { type: 'error', message: 'gif_creator: the GIF encoder module is not in this build of the worker' },
            { type: 'error', message: 'gif_creator: the GIF worker has no open recording' },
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

    describe('decoding captures in the worker', () => {
        /** Open, start and feed captures `0 … count - 1`, then finish. */
        async function encodeCaptures(scope: Scope, count: number, image: (i: number) => GifFrameImage = () => capture()): Promise<void> {
            await run(scope, openRequest(), START);
            for(let index = 0; index < count; index++) {
                scope.send({ type: 'frameImage', image: image(index), atCs: 10 * index });
            }
            scope.send({ type: 'finish', endCs: 10 * count + 10 });
            await scope.whenIdle();
        }

        it('decodes each capture once, scaling to its fit size while decoding, and reads each back once', async () => {
            await withImageFakes(IMAGES, async (calls) => {
                const scope = workerScope(() => wasm);
                await encodeCaptures(scope, 5);
                const decodes = calls.bitmaps.filter(b => b.source === 'blob');
                expect(decodes).toHaveLength(5);
                expect(decodes.every(b => JSON.stringify(b.options) === JSON.stringify({ resizeWidth: W, resizeHeight: H, resizeQuality: 'high' }))).toBe(true);
                expect(calls.readbacks).toBe(5);
                expect(calls.closed).toBe(calls.made);
                expect(scope.replies.map(r => r.type)).toEqual(['opened', 'ok', 'added', 'added', 'added', 'added', 'added', 'done']);
                // The fakes draw every capture alike: one frame, the other four folded into it.
                const gif = decodeGif(doneGif(scope));
                expect([gif.width, gif.height]).toEqual([W, H]);
                expect(gif.frames.map(f => f.delayCs)).toEqual([60]);
                expect(scope.replies[6]).toMatchObject({ type: 'added', stats: { folded: 4 } });
            });
        });

        it('takes a capture that fills the GIF at twice its size through the capture pass, with no image API call', async () => {
            await withImageFakes(IMAGES, async (calls) => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest(), START, { type: 'frameImage', image: realCapture(0), atCs: 0 }, { type: 'frameImage', image: realCapture(3), atCs: 10 });
                expect(scope.replies.slice(2)).toEqual([
                    { type: 'added', fits: true, stats: expect.any(Object), decodedBy: 'fused' },
                    { type: 'added', fits: true, stats: expect.any(Object), decodedBy: 'fused' },
                ]);
                const probe = calls.bitmaps.length;
                expect(probe).toBe(1);
                expect(calls.readbacks).toBe(0);
                await run(scope, { type: 'finish', endCs: 20 });
                const gif = decodeGif(doneGif(scope));
                expect(gif.frames).toHaveLength(2);
                // The first frame is the box average of the capture, in the GIF's palette.
                const expected = capturePassReference(pageFrame(2 * W, 2 * H, 0), 2 * W, 2 * H, 2);
                expect(meanChannelError(gif.frames[0]?.picture ?? new Uint8Array(0), expected)).toBeLessThan(4);
            });
        });

        it('decodes a capture the capture pass refuses with the browser\'s decoder, saying why', async () => {
            await withImageFakes(IMAGES, async (calls) => {
                const scope = workerScope(() => wasm);
                const profiled = realCapture(0, { chunks: [{ type: 'gAMA', data: new Uint8Array([0, 0, 0xB1, 0x8F]) }] });
                await run(scope, openRequest(), START, { type: 'frameImage', image: profiled, atCs: 0 }, { type: 'frameImage', image: capture(), atCs: 10 });
                expect(scope.replies.slice(2)).toEqual([
                    { type: 'added', fits: true, stats: expect.any(Object), decodedBy: 'image', fusedMiss: expect.stringContaining('colour-managed') },
                    { type: 'added', fits: true, stats: expect.any(Object), decodedBy: 'image', fusedMiss: DAMAGED },
                ]);
                expect(calls.bitmaps.filter(b => b.source === 'blob')).toHaveLength(2);
            });
        });

        it('sends a capture drawn smaller than the GIF, or at another scale, straight to the browser\'s decoder', async () => {
            await withImageFakes(IMAGES, async () => {
                const scope = workerScope(() => wasm);
                const centred = realCapture(0);
                centred.fit = { width: 32, height: H };
                const fourTimes = capture({ width: 4 * W, height: 4 * H }, { width: W, height: H });
                await run(scope, openRequest(), START, { type: 'frameImage', image: centred, atCs: 0 }, { type: 'frameImage', image: fourTimes, atCs: 10 });
                expect(scope.replies.slice(2)).toEqual([
                    { type: 'added', fits: true, stats: expect.any(Object), decodedBy: 'image' },
                    { type: 'added', fits: true, stats: expect.any(Object), decodedBy: 'image' },
                ]);
            });
        });

        it('decodes a capture at its own size with no resize options, and draws it as it is', async () => {
            await withImageFakes({ bitmap: { width: W, height: H } }, async (calls) => {
                const scope = workerScope(() => wasm);
                const own = capture({ width: W, height: H }, { width: W, height: H });
                await run(scope, openRequest(), START, { type: 'frameImage', image: own, atCs: 0 });
                expect(calls.bitmaps.filter(b => b.source === 'blob')).toEqual([{ source: 'blob', options: undefined }]);
                expect(calls.draws).toEqual([{ from: 'bitmap', x: 0, y: 0, width: W, height: H }]);
            });
        });

        it('centres a capture drawn smaller than the GIF over black', async () => {
            await withImageFakes({ bitmap: { width: 2 * W, height: 2 * H } }, async (calls) => {
                const scope = workerScope(() => wasm);
                const narrow = capture({ width: 2 * W, height: 2 * H }, { width: 32, height: H });
                await run(scope, openRequest(), START, { type: 'frameImage', image: narrow, atCs: 0 });
                expect(calls.fills).toContainEqual([W, H, '#000']);
                expect(calls.draws).toEqual([{ from: 'bitmap', x: 16, y: 0, width: 32, height: H }]);
            });
        });

        it('scales with canvas draws, from the decoded size, when createImageBitmap ignores resize options', async () => {
            await withImageFakes({ ...IMAGES, honoursResize: false }, async (calls) => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest(), START, { type: 'frameImage', image: capture(), atCs: 0 });
                expect(calls.bitmaps.filter(b => b.source === 'blob')).toEqual([{ source: 'blob', options: undefined }]);
                // 128 × 80 to 64 × 40: one canvas draw, then the GIF's canvas.
                expect(calls.canvases).toContainEqual([W, H]);
                expect(calls.draws.at(-1)).toEqual({ from: 'canvas', x: 0, y: 0, width: W, height: H });
                expect(scope.replies.at(-1)).toMatchObject({ type: 'added', fits: true });
            });
        });

        describe('a colour that appears halfway through the recording', () => {
            const COUNT = 16;
            /** The capture's pixels: the page, and from capture 8 on a panel in two colours the earlier captures do not have. */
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

            /** The recording through the worker, encoded as it is captured at `quality`. */
            async function encode(quality: number): Promise<Uint8Array> {
                return withImageFakes({ ...IMAGES, pixelsFor }, async () => {
                    const scope = workerScope(() => wasm);
                    await run(scope, openRequest(quality), START);
                    for(let index = 0; index < COUNT; index++) {
                        scope.send({ type: 'frameImage', image: capture(undefined, undefined, index), atCs: 10 * index });
                    }
                    await run(scope, { type: 'finish', endCs: 10 * COUNT + 10 });
                    return doneGif(scope);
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

            it('comes in a palette of its own on the frame that brings it, so the panel is as exact as a palette sampled over the recording made it', async () => {
                for(const quality of [1, 10]) {
                    const gif = await encode(quality);
                    const frames = decodeGif(gif).frames;
                    // The global palette is learned from the first capture, which lacks the panel's colours.
                    expect(frames[0]?.localPalette).toBe(false);
                    expect(frames.find(f => f.localPalette)).toBeDefined();
                    // Measured: 0 (the panel's two colours are exact entries of the local palette). A palette
                    // sampled from 8 captures spread over the recording gave 0; the first capture's alone, 67.
                    expect(panelError(gif)).toBeLessThan(4);
                }
            });
        });

        it('replies error when a capture cannot be decoded, saying why the capture pass refused it, and drops the recording', async () => {
            await withImageFakes({ ...IMAGES, decodeFails: true }, async () => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest(), START, { type: 'frameImage', image: capture(), atCs: 0 }, { type: 'frameImage', image: capture(), atCs: 10 });
                expect(scope.replies.slice(2)).toEqual([
                    { type: 'error', message: 'gif_creator: could not decode a capture: the image could not be decoded', fusedMiss: DAMAGED },
                    { type: 'error', message: 'gif_creator: the GIF worker has no open recording' },
                ]);
            });
        });

        it('replies error with no refusal when a capture the capture pass never saw cannot be decoded', async () => {
            await withImageFakes({ ...IMAGES, decodeFails: true }, async () => {
                const scope = workerScope(() => wasm);
                // Drawn at another size than a whole multiple of the GIF's: straight to the browser's decoder.
                await run(scope, openRequest(), START, { type: 'frameImage', image: capture({ width: 100, height: 70 }), atCs: 0 });
                expect(scope.replies.slice(2)).toEqual([
                    { type: 'error', message: 'gif_creator: could not decode a capture: the image could not be decoded' },
                ]);
            });
        });

        it('closes the bitmap when drawing fails', async () => {
            await withImageFakes(IMAGES, async (calls) => {
                const scope = workerScope(() => wasm);
                await run(scope, openRequest(), START);
                (globalThis as Record<string, unknown>).OffscreenCanvas = class {
                    public getContext(): null {
                        return null;
                    }
                };
                const before = calls.closed;
                await run(scope, { type: 'frameImage', image: capture(), atCs: 0 });
                expect(scope.replies.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('could not decode a capture') });
                expect(calls.closed).toBe(before + 1);
            });
        });

        it('replies error to a capture when the worker cannot decode images', async () => {
            const scope = workerScope(() => wasm);
            await run(scope, openRequest(), START, { type: 'frameImage', image: capture(), atCs: 0 });
            expect(scope.replies[0]).toEqual({ type: 'opened', decode: { available: false, missing: 'createImageBitmap' } });
            expect(scope.replies[2]).toEqual({ type: 'error', message: 'gif_creator: the GIF worker cannot decode images', fusedMiss: DAMAGED });
        });

        it('answers requests in the order they arrived although decoding is asynchronous', async () => {
            await withImageFakes(IMAGES, async () => {
                const scope = workerScope(() => wasm);
                await encodeCaptures(scope, 3);
                expect(scope.replies.map(r => r.type)).toEqual(['opened', 'ok', 'added', 'added', 'added', 'done']);
            });
        });
    });
});
