import { afterEach, describe, expect, it } from 'bun:test';
import { decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { fakeTimeouts, inProcessGifWorker } from '../../helpers/gif-worker-fake';
import { withImageFakes } from '../../helpers/image-fakes';
import { flushMicrotasks } from '../../helpers/microtasks';
import {
    InternalError,
    InvalidParamsError,
    InvalidStateError,
    TabNotFoundError
} from '@/errors';
import {
    type GifEncodeSession,
    type GifEncoderApi,
    type GifFrameImage,
    type GifFramesApi,
    type GifTimerApi,
    buildGifCreatorHandler,
    dropTabFromGifState,
    GIF_EXPORT_MAX_BYTES,
    MAX_FRAMES,
    MAX_GIF_TABS,
    MAX_RECORDING_BYTES,
    MAX_RECORDING_MS,
    MAX_TOTAL_RECORDING_BYTES,
    resetGifStateForTesting
} from '@/extension/capture';
import { buildWorkerGifEncoder } from '@/extension/capture/gif-encoder';
import type { GifEncodeOptions } from '@/extension/capture/gif-wasm';

interface CaptureCall {
    windowId: number | undefined
    format:   string | undefined
}

interface FakeTab {
    id:       number
    windowId: number
    /** Whether the tab is the active tab of its window. Defaults to true. */
    active?:  boolean
}

interface PixelSizeLike {
    width:  number
    height: number
}
type Viewport = PixelSizeLike | undefined;

/** A `scripting` whose viewport-size script reports `viewport` (none: the page gave no size). */
function viewportScripting(viewport: () => Viewport = () => ({ width: 1000, height: 800 })): {
    executeScript: <T>(details: { target: { tabId: number } }) => Promise<{ result?: T }[]>
} {
    return {
        executeScript: <T>() => {
            const size = viewport();
            // boundary cast: the only script gif_creator runs is the viewport-size one
            return Promise.resolve([{ result: (size === undefined ? {} : { viewport: size }) as T }]);
        },
    };
}

/** A `data:image/png;base64,` URL whose header says `width` × `height` (all `pngDataUrlSize` reads), tagged `tag`. */
function pngDataUrl(width: number, height: number, tag: string): string {
    const header = new Uint8Array(24);
    header.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(header.buffer).setUint32(16, width);
    new DataView(header.buffer).setUint32(20, height);
    return `data:image/png;base64,${Buffer.from(header).toString('base64')}${tag}`;
}

interface FakeBrowser {
    tabs: {
        get:               (tabId: number) => Promise<{ windowId?: number, active?: boolean }>
        captureVisibleTab: (windowId: number | undefined, options: { format?: 'png' | 'jpeg' }) => Promise<string>
    }
    scripting:     ReturnType<typeof viewportScripting>
    captureCalls:  CaptureCall[]
    /** The browser's tabs; tests flip `active` / `windowId` to move them. */
    tabList:       FakeTab[]
    /** What the page reports as its viewport size; tests change it. */
    viewport:      Viewport
    /** How many times the viewport-size script ran. */
    viewportReads: number
    /** The capture's size in device pixels; tests change it (the window was resized). */
    captureSize:   { width: number, height: number }
}

interface MakeBrowserOpts {
    tabs?:                  FakeTab[]
    /** Fail every captureVisibleTab call. */
    captureFails?:          boolean
    /** Fail only the first captureVisibleTab call (the initial frame). */
    captureFailsFirstOnly?: boolean
    /** Fail only the last captureVisibleTab call (the final frame on stop). */
    captureFailsOnNthCall?: number
    /** Runs inside each captureVisibleTab call (e.g. switch tabs mid-capture). */
    duringCapture?:         () => void
    /** The capture's size in device pixels (default 2000 × 1600, a 2× capture of the default viewport). */
    captureSize?:           { width: number, height: number }
}

function makeBrowser(opts: MakeBrowserOpts = {}): FakeBrowser {
    const tabList = opts.tabs ?? [{ id: 1, windowId: 100 }];
    const captureCalls: CaptureCall[] = [];
    const browser: FakeBrowser = {
        tabList,
        viewport:      { width: 1000, height: 800 },
        viewportReads: 0,
        captureSize:   opts.captureSize ?? { width: 2000, height: 1600 },
        scripting:     viewportScripting(() => {
            browser.viewportReads += 1;
            return browser.viewport;
        }),
        tabs: {
            get(tabId) {
                const tab = tabList.find(t => t.id === tabId);
                if(tab === undefined) {
                    return Promise.reject(new Error(`Extension does not have access to tab ${tabId.toString()}`));
                }
                return Promise.resolve({ windowId: tab.windowId, active: tab.active ?? true });
            },
            captureVisibleTab(windowId, options) {
                captureCalls.push({ windowId, format: options.format });
                opts.duringCapture?.();
                if(opts.captureFails === true) {
                    return Promise.reject(new Error('capture failed'));
                }
                if(opts.captureFailsFirstOnly === true && captureCalls.length === 1) {
                    return Promise.reject(new Error('initial capture failed'));
                }
                if(typeof opts.captureFailsOnNthCall === 'number' && captureCalls.length === opts.captureFailsOnNthCall) {
                    return Promise.reject(new Error(`nth capture failed (call ${captureCalls.length.toString()})`));
                }
                return Promise.resolve(pngDataUrl(browser.captureSize.width, browser.captureSize.height, `frame${captureCalls.length.toString()}`));
            },
        },
        captureCalls,
    };
    return browser;
}

interface FakeTimer extends GifTimerApi {
    callbacks: (() => void)[]
    cleared:   Set<unknown>
    nowValue:  number
    fireOnce:  () => void
}

function makeTimer(): FakeTimer {
    const callbacks: (() => void)[] = [];
    const cleared = new Set<unknown>();
    let nowValue = 1000;
    return {
        callbacks,
        cleared,
        get nowValue() {
            return nowValue;
        },
        set nowValue(v: number) {
            nowValue = v;
        },
        setInterval(cb) {
            callbacks.push(cb);
            return callbacks.length;
        },
        clearInterval(handle) {
            cleared.add(handle);
        },
        now:      () => nowValue,
        fireOnce: () => {
            // Tests assert on a non-empty callback list. We assign to `runFn`
            // first so eslint's n/callback-return rule doesn't misread the
            // invocation as an "unreturned callback" (the rule is about Node
            // callback patterns; this is a synchronous test helper).
            const runFn = callbacks.at(-1);
            if(runFn === undefined) {
                return;
            }
            runFn();
        },
    };
}

/** Set the fake clock (the recorder reads it at each capture). */
function setClock(timer: FakeTimer, at: number): void {
    timer.nowValue = at;
}

/** The fake encoder's output: a GIF header and then `size - 6` bytes 0..255. */
function fakeGifBytes(size: number): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(size);
    bytes.set(new TextEncoder().encode('GIF89a'));
    for(let i = 6; i < size; i++) {
        bytes[i] = i % 256;
    }
    return bytes;
}

/** A frame the encoder stub was given as a kept image (the worker decodes it). */
interface ImageCall {
    /** The frame's place in the recording. */
    index:  number
    /** The number in the capture's tag (the stub's `keep` makes the PNG's bytes the tag). */
    tag:    number
    image:  GifFrameImage
    delay?: number
}

interface EncoderStub {
    api:          GifEncoderApi
    /** The options of every `open`, in order. */
    opened:       GifEncodeOptions[]
    /** The first pixel byte of each palette sample the page decoded (the decode stub writes the frame's tag there). */
    samples:      number[]
    /** Each frame the page decoded: its first pixel byte and delay. */
    frames:       [number, number][]
    /** Each palette sample given as a kept image. */
    imageSamples: ImageCall[]
    /** Each frame given as a kept image. */
    imageFrames:  ImageCall[]
    closed:       number
}

interface EncoderStubOpts {
    size?:          number
    /** Reject the nth `addFrame` / `addFrameImage` (1-based). */
    failFrame?:     number
    /** The session decodes images itself (default: false, the page decodes). */
    decodesImages?: boolean
}

/** The number in a kept PNG's bytes (the capture's tag, `frame12` → 12). */
async function tagOf(image: GifFrameImage): Promise<number> {
    return Number(/\d+/.exec(await image.png.text())?.[0] ?? -1);
}

/** Deterministic {@link GifEncoderApi} stub: records what it is fed and finishes with {@link fakeGifBytes}. */
function makeEncoderStub(opts: EncoderStubOpts = {}): EncoderStub {
    const stub: EncoderStub = {
        opened:       [],
        samples:      [],
        frames:       [],
        imageSamples: [],
        imageFrames:  [],
        closed:       0,
        api:          {
            open: (options) => {
                stub.opened.push(options);
                const added = (): number => stub.frames.length + stub.imageFrames.length;
                const frameResult = (): Promise<void> => (added() === opts.failFrame
                    ? Promise.reject(new InternalError('gif_creator: the GIF encoder failed: boom'))
                    : Promise.resolve());
                const session: GifEncodeSession = {
                    decodesImages:    opts.decodesImages === true,
                    addPaletteSample: (rgba) => {
                        stub.samples.push(rgba[0] ?? -1);
                        return Promise.resolve();
                    },
                    addFrame: (rgba, delayCs) => {
                        stub.frames.push([rgba[0] ?? -1, delayCs]);
                        return frameResult();
                    },
                    addPaletteImage: async (image, index) => {
                        stub.imageSamples.push({ index, tag: await tagOf(image), image });
                    },
                    addFrameImage: async (image, index, delay) => {
                        stub.imageFrames.push({ index, tag: await tagOf(image), image, delay });
                        await frameResult();
                    },
                    finish: () => Promise.resolve(fakeGifBytes(opts.size ?? 20_480)),
                    close:  () => {
                        stub.closed += 1;
                    },
                };
                return Promise.resolve(session);
            },
        },
    };
    return stub;
}

interface FramesStub {
    api:     GifFramesApi
    /** The tag of each capture `keep` was given, in order. */
    kept:    string[]
    /** Each `decode`: the frame's tag and the size asked for. */
    decoded: [string, number, number][]
}

/**
 * {@link GifFramesApi} stub: `keep` keeps the capture's tag (the text after
 * the PNG header) as the PNG's bytes; `decode` returns pixels whose first byte
 * is the number in the tag, or `rgbaFor`'s pixels.
 */
function makeFramesStub(rgbaFor?: (tag: string, width: number, height: number) => Uint8Array): FramesStub {
    const tags = new WeakMap<Blob, string>();
    const stub: FramesStub = {
        kept:    [],
        decoded: [],
        api:     {
            keep: (dataUrl) => {
                const tag = /frame\d+$/.exec(dataUrl)?.[0] ?? dataUrl;
                stub.kept.push(tag);
                const png = new Blob([tag]);
                tags.set(png, tag);
                return Promise.resolve(png);
            },
            decode: (frame: GifFrameImage, width, height) => {
                const tag = tags.get(frame.png) ?? '';
                stub.decoded.push([tag, width, height]);
                if(rgbaFor !== undefined) {
                    return Promise.resolve(rgbaFor(tag, width, height));
                }
                return Promise.resolve(new Uint8Array([Number(/\d+/.exec(tag)?.[0] ?? -1)]));
            },
        },
    };
    return stub;
}

/** Base64 of `bytes`, by Node's encoder (independent of the one under test). */
function referenceBase64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

describe('gif_creator', () => {
    afterEach(() => {
        resetGifStateForTesting();
    });

    it('start_recording schedules a periodic capture', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        const result = await handler({ action: 'start_recording', tabId: 1 });
        expect(result.action).toBe('start_recording');
        expect(timer.callbacks).toHaveLength(1);
    });

    it('stop_recording clears the timer and reports frameCount', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await handler({ action: 'start_recording', tabId: 1 });
        // Advance the clock so durationMs is non-zero.
        timer.nowValue = 1500;
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        expect(stopped.action).toBe('stop_recording');
        expect(stopped.durationMs).toBeGreaterThanOrEqual(500);
        expect(timer.cleared.size).toBe(1);
    });

    it('export encodes the captured frames and hands the GIF bytes to the app in _gifData', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const enc = makeEncoderStub({ size: 20_480 });
        const handler = buildGifCreatorHandler({
            browser,
            timerApi: timer,
            encoder:  enc.api,
            frames:   makeFramesStub().api,
        });
        await handler({ action: 'start_recording', tabId: 1 });
        await handler({ action: 'stop_recording', tabId: 1 });
        const result = await handler({ action: 'export', tabId: 1, download: true, filename: 'demo.gif' });
        expect(result.action).toBe('export');
        expect(result.gifSize).toBe(20_480);
        // The exact encoded bytes, base64: the app decodes and saves them.
        expect(result._gifData).toBe(referenceBase64(fakeGifBytes(20_480)));
        // The filename is the app's to apply (it reads it from the params).
        expect(Object.keys(result).toSorted((a, b) => a.localeCompare(b))).toEqual(['_gifData', 'action', 'durationMs', 'frameCount', 'gifSize', 'tabId']);
        // Every retained frame was fed to the encoder, in capture order, and the encoder was released.
        expect(enc.frames.map(([tag]) => tag)).toEqual([1, 2]);
        expect(result.frameCount).toBe(2);
        expect(enc.closed).toBe(1);
    });

    it('export without download delivers the GIF too (download defaults to true)', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({
            browser, timerApi: timer, encoder: makeEncoderStub({ size: 7 }).api, frames: makeFramesStub().api,
        });
        await handler({ action: 'start_recording', tabId: 1 });
        const result = await handler({ action: 'export', tabId: 1 });
        expect(result._gifData).toBe(referenceBase64(fakeGifBytes(7)));
    });

    it('export with no captured frames rejects invalid_state', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({
            browser,
            timerApi: timer,
            encoder:  makeEncoderStub().api,
            frames:   makeFramesStub().api,
        });
        // No start_recording → no frames retained.
        await expect(handler({ action: 'export', tabId: 1, download: true }))
            .rejects.toBeInstanceOf(InvalidStateError);
    });

    it('export with download:false returns gifSize and no GIF bytes', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({
            browser,
            timerApi: timer,
            encoder:  makeEncoderStub().api,
            frames:   makeFramesStub().api,
        });
        await handler({ action: 'start_recording', tabId: 1 });
        await handler({ action: 'stop_recording', tabId: 1 });
        const result = await handler({ action: 'export', tabId: 1, download: false });
        expect(result.gifSize).toBe(20_480);
        expect('_gifData' in result).toBe(false);
    });

    it('the export cap is 50,000,000 bytes', () => {
        expect(GIF_EXPORT_MAX_BYTES).toBe(50_000_000);
    });

    it('a GIF over the export cap is not sent: invalid_state, frames kept', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({
            browser,
            timerApi:    timer,
            encoder:     makeEncoderStub({ size: 101 }).api,
            frames:      makeFramesStub().api,
            maxGifBytes: 100,
        });
        await handler({ action: 'start_recording', tabId: 1 });
        await handler({ action: 'stop_recording', tabId: 1 });
        const err = await handler({ action: 'export', tabId: 1 }).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(InvalidStateError);
        expect((err as Error).message).toContain('101 bytes, over the 100-byte export limit');
        // The frames are still there: download:false still reports the size.
        const sized = await handler({ action: 'export', tabId: 1, download: false });
        expect(sized.gifSize).toBe(101);
        expect(sized.frameCount).toBe(2);
    });

    it('a GIF exactly at the export cap is sent', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({
            browser, timerApi: timer, encoder: makeEncoderStub({ size: 100 }).api, frames: makeFramesStub().api, maxGifBytes: 100,
        });
        await handler({ action: 'start_recording', tabId: 1 });
        const result = await handler({ action: 'export', tabId: 1 });
        expect(result._gifData).toBe(referenceBase64(fakeGifBytes(100)));
    });

    describe('captures are kept untouched, each with the size it is drawn at', () => {
        /** What a recording kept: each frame's own pixel size and the size it is drawn at, as the export hands them to the worker. */
        interface Kept {
            sizes: PixelSizeLike[]
            fits:  PixelSizeLike[]
        }

        /** A recording (the initial frame, one frame per entry of `after` at its capture size and viewport, the final frame), exported with a worker-decoding encoder. */
        async function record(
            browser: FakeBrowser,
            after: readonly { capture: PixelSizeLike, viewport: Viewport }[] = []
        ): Promise<Kept & { frames: FramesStub }> {
            const frames = makeFramesStub();
            const enc = makeEncoderStub({ decodesImages: true });
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, encoder: enc.api, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            for(const step of after) {
                browser.captureSize = step.capture;
                browser.viewport = step.viewport;
                timer.fireOnce();
                await flushMicrotasks();
            }
            await handler({ action: 'stop_recording', tabId: 1 });
            await handler({ action: 'export', tabId: 1, download: false });
            return { sizes: enc.imageFrames.map(f => f.image.size), fits: enc.imageFrames.map(f => f.image.fit), frames };
        }

        it('draws a 2× capture at the viewport\'s size in CSS pixels, keeping the capture at its own', async () => {
            const kept = await record(makeBrowser());
            expect(kept.sizes[0]).toEqual({ width: 2000, height: 1600 });
            expect(kept.fits[0]).toEqual({ width: 1000, height: 800 });
        });

        it('draws a capture already at the viewport\'s size as it is', async () => {
            const kept = await record(makeBrowser({ captureSize: { width: 1000, height: 800 } }));
            expect(kept.fits[0]).toEqual({ width: 1000, height: 800 });
            expect(kept.sizes[0]).toEqual(kept.fits[0]);
        });

        it('draws the capture as it is when the viewport\'s size cannot be read', async () => {
            const browser = makeBrowser();
            browser.viewport = undefined;
            const kept = await record(browser);
            expect(kept.fits[0]).toEqual({ width: 2000, height: 1600 });
        });

        it('draws the capture as it is when its aspect is not the viewport\'s', async () => {
            const kept = await record(makeBrowser({ captureSize: { width: 2000, height: 1200 } }));
            expect(kept.fits[0]).toEqual({ width: 2000, height: 1200 });
        });

        it('keeps the capture\'s bytes as they came, with no image work while recording', async () => {
            await withImageFakes({ bitmap: { width: 2000, height: 1600 } }, async (calls) => {
                const browser = makeBrowser();
                const timer = makeTimer();
                const handler = buildGifCreatorHandler({ browser, timerApi: timer });
                await handler({ action: 'start_recording', tabId: 1 });
                for(let i = 0; i < 3; i++) {
                    timer.fireOnce();
                    await flushMicrotasks();
                }
                const stopped = await handler({ action: 'stop_recording', tabId: 1 });
                expect(stopped.frameCount).toBe(5);
                // Five captures, each turned into bytes by one fetch of its data URL; nothing decoded, drawn or read back.
                expect(calls.fetches).toHaveLength(5);
                expect(calls.bitmaps).toEqual([]);
                expect(calls.canvases).toEqual([]);
                expect(calls.draws).toEqual([]);
                expect(calls.readbacks).toBe(0);
            });
        });

        it('does no decoding and no drawing through the frames API while recording, only keeps', async () => {
            const frames = makeFramesStub();
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser: makeBrowser(), timerApi: timer, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            for(let i = 0; i < 4; i++) {
                timer.fireOnce();
                await flushMicrotasks();
            }
            await handler({ action: 'stop_recording', tabId: 1 });
            expect(frames.kept).toHaveLength(6);
            expect(frames.decoded).toEqual([]);
        });

        it('skips a capture whose PNG header cannot be read, as a frame that failed', async () => {
            const browser = makeBrowser();
            browser.tabs.captureVisibleTab = () => Promise.resolve('data:image/png;base64,AAAA');
            const frames = makeFramesStub();
            const handler = buildGifCreatorHandler({ browser, timerApi: makeTimer(), encoder: makeEncoderStub().api, frames: frames.api });
            const started = await handler({ action: 'start_recording', tabId: 1 });
            expect(started.frameCount).toBe(0);
            expect(frames.kept).toEqual([]);
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
        });

        /** Record the first frame, then one frame per entry of `after` at its capture size (viewport as given), then stop. */
        async function recordResizing(
            browser: FakeBrowser,
            after: readonly { capture: PixelSizeLike, viewport: Viewport }[]
        ): Promise<Kept & { frames: FramesStub }> {
            return record(browser, after);
        }

        it('reads the viewport once for a recording whose capture size does not change', async () => {
            const browser = makeBrowser();
            const kept = await recordResizing(browser, Array.from({ length: 5 }, () => ({ capture: { width: 2000, height: 1600 }, viewport: { width: 1000, height: 800 } })));
            // The first frame, five ticks and the final frame.
            expect(kept.frames.kept).toHaveLength(7);
            expect(browser.viewportReads).toBe(1);
            expect(kept.fits.every(fit => fit.width === 1000 && fit.height === 800)).toBe(true);
        });

        it('does not read the viewport for a stable capture size even when the page\'s size changes (a zoom)', async () => {
            const browser = makeBrowser();
            const kept = await recordResizing(browser, [{ capture: { width: 2000, height: 1600 }, viewport: { width: 500, height: 400 } }]);
            expect(browser.viewportReads).toBe(1);
            expect(kept.fits).toEqual(Array.from({ length: 3 }, () => ({ width: 1000, height: 800 })));
        });

        it('reads the viewport again, once, when the capture\'s size (read from its PNG header) changes, and draws the frame fitted inside the GIF\'s size', async () => {
            const browser = makeBrowser();
            // The window was resized to a taller one (500 × 600 CSS pixels at 2×) and stays so.
            const resized = { capture: { width: 1000, height: 1200 }, viewport: { width: 500, height: 600 } };
            const kept = await recordResizing(browser, [resized, resized]);
            expect(browser.viewportReads).toBe(2);
            // 1000 × 800 is the GIF's size; 500 × 600 fits it, aspect kept, at 667 × 800.
            expect(kept.fits).toEqual([
                { width: 1000, height: 800 },
                { width: 667, height: 800 },
                { width: 667, height: 800 },
                { width: 667, height: 800 },
            ]);
            expect(kept.sizes.map(s => s.width)).toEqual([2000, 1000, 1000, 1000]);
        });

        it('fits a frame of another size inside the GIF\'s size whether it is larger or smaller', async () => {
            const browser = makeBrowser();
            const kept = await recordResizing(browser, [
                { capture: { width: 4000, height: 3200 }, viewport: { width: 2000, height: 1600 } },
                { capture: { width: 600, height: 400 }, viewport: { width: 300, height: 200 } },
            ]);
            expect(kept.fits).toEqual([
                { width: 1000, height: 800 },
                { width: 1000, height: 800 },
                { width: 1000, height: 667 },
                { width: 1000, height: 667 },
            ]);
            expect(kept.fits.every(fit => fit.width <= 1000 && fit.height <= 800)).toBe(true);
        });

        it('takes the capture\'s own size as the GIF\'s when the first frame\'s viewport cannot be read, and fits every later frame to it', async () => {
            const browser = makeBrowser();
            browser.viewport = undefined;
            const kept = await recordResizing(browser, [{ capture: { width: 1000, height: 800 }, viewport: { width: 500, height: 400 } }]);
            // The first capture (2000 × 1600) is drawn as it is; the next is smaller and is scaled up to it.
            expect(kept.fits).toEqual([{ width: 2000, height: 1600 }, { width: 2000, height: 1600 }, { width: 2000, height: 1600 }]);
        });

        it('opens the encoder at the recording\'s fixed size, and decodes every frame at that size, however the window was resized', async () => {
            const enc = makeEncoderStub();
            const browser = makeBrowser();
            const frames = makeFramesStub();
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, encoder: enc.api, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            browser.captureSize = { width: 1000, height: 1200 };
            browser.viewport = { width: 500, height: 600 };
            timer.fireOnce();
            await flushMicrotasks();
            await handler({ action: 'stop_recording', tabId: 1 });
            await handler({ action: 'export', tabId: 1 });
            expect(enc.opened[0]).toMatchObject({ width: 1000, height: 800 });
            expect(frames.decoded.every(([, w, h]) => w === 1000 && h === 800)).toBe(true);
            expect(frames.decoded.length).toBeGreaterThan(0);
        });

        it('starts a new recording with a new size', async () => {
            const enc = makeEncoderStub();
            const browser = makeBrowser();
            const frames = makeFramesStub();
            const handler = buildGifCreatorHandler({ browser, timerApi: makeTimer(), encoder: enc.api, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'stop_recording', tabId: 1 });
            browser.captureSize = { width: 1000, height: 1200 };
            browser.viewport = { width: 500, height: 600 };
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'export', tabId: 1, download: false });
            expect(enc.opened[0]).toMatchObject({ width: 500, height: 600 });
        });
    });

    describe('export', () => {
        /** A handler over `browser` with stub frames and encoder, and a timer at 1000 ms. */
        function exporter(enc: EncoderStub, frames = makeFramesStub(), browser = makeBrowser()): {
            handler: ReturnType<typeof buildGifCreatorHandler>
            timer:   FakeTimer
            frames:  FramesStub
        } {
            const timer = makeTimer();
            return { handler: buildGifCreatorHandler({ browser, timerApi: timer, encoder: enc.api, frames: frames.api }), timer, frames };
        }

        /** Initial frame at 1000 ms, ticks at the given times, final frame at `stopAt`. */
        async function record(handler: ReturnType<typeof buildGifCreatorHandler>, timer: FakeTimer, ticks: readonly number[], stopAt: number): Promise<void> {
            await handler({ action: 'start_recording', tabId: 1 });
            for(const at of ticks) {
                setClock(timer, at);
                timer.fireOnce();
                await flushMicrotasks();
            }
            setClock(timer, stopAt);
            await handler({ action: 'stop_recording', tabId: 1 });
        }

        it('times each frame from its capture to the next, the last for one capture interval', async () => {
            const enc = makeEncoderStub();
            const { handler, timer } = exporter(enc);
            // A gap from 1400 to 2400 ms (the tab was not active, say) lasts as long in the GIF.
            await record(handler, timer, [1200, 1400, 2400], 2550);
            await handler({ action: 'export', tabId: 1 });
            expect(enc.frames).toEqual([[1, 20], [2, 20], [3, 100], [4, 15], [5, 20]]);
        });

        it('encodes at the first frame\'s size, decoding every frame at that size', async () => {
            const enc = makeEncoderStub();
            const browser = makeBrowser();
            const { handler, timer, frames } = exporter(enc, makeFramesStub(), browser);
            await handler({ action: 'start_recording', tabId: 1 });
            browser.viewport = { width: 500, height: 400 };
            timer.fireOnce();
            await flushMicrotasks();
            await handler({ action: 'stop_recording', tabId: 1 });
            await handler({ action: 'export', tabId: 1 });
            expect(enc.opened[0]).toMatchObject({ width: 1000, height: 800 });
            expect(frames.decoded.every(([, w, h]) => w === 1000 && h === 800)).toBe(true);
        });

        it('learns the palette from every frame of a short recording, before any frame', async () => {
            const enc = makeEncoderStub();
            const { handler, timer } = exporter(enc);
            await record(handler, timer, [1200], 1400);
            await handler({ action: 'export', tabId: 1 });
            expect(enc.opened[0]?.sampleFrames).toBe(3);
            expect(enc.samples).toEqual([1, 2, 3]);
        });

        it('learns the palette from 8 frames spread over a long recording', async () => {
            const enc = makeEncoderStub();
            const { handler, timer } = exporter(enc);
            await record(handler, timer, Array.from({ length: 23 }, (_, i) => 1200 + i * 200), 6000);
            await handler({ action: 'export', tabId: 1 });
            expect(enc.opened[0]?.sampleFrames).toBe(8);
            expect(enc.samples).toEqual([1, 4, 8, 11, 15, 18, 22, 25]);
            expect(enc.frames).toHaveLength(25);
        });

        it('with a worker that decodes, sends each kept frame as it is with its place in the recording, and decodes nothing on the page', async () => {
            const enc = makeEncoderStub({ decodesImages: true });
            const { handler, timer, frames } = exporter(enc);
            await record(handler, timer, Array.from({ length: 23 }, (_, i) => 1200 + i * 200), 6000);
            await handler({ action: 'export', tabId: 1 });
            expect(enc.opened[0]).toMatchObject({ width: 1000, height: 800, sampleFrames: 8 });
            expect(enc.imageSamples.map(s => s.index)).toEqual([0, 3, 7, 10, 14, 17, 21, 24]);
            expect(enc.imageSamples.map(s => s.tag)).toEqual([1, 4, 8, 11, 15, 18, 22, 25]);
            expect(enc.imageFrames.map(f => f.index)).toEqual(Array.from({ length: 25 }, (_, i) => i));
            expect(enc.imageFrames.map(f => f.tag)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
            expect(enc.imageFrames.at(-1)?.delay).toBe(20);
            expect(enc.samples).toEqual([]);
            expect(enc.frames).toEqual([]);
            expect(frames.decoded).toEqual([]);
        });

        it('with a worker that cannot decode, the page decodes each frame at the GIF\'s size and sends pixels', async () => {
            const enc = makeEncoderStub({ decodesImages: false });
            const { handler, timer, frames } = exporter(enc);
            await record(handler, timer, [1200], 1400);
            await handler({ action: 'export', tabId: 1 });
            expect(enc.imageSamples).toEqual([]);
            expect(enc.imageFrames).toEqual([]);
            expect(enc.samples).toEqual([1, 2, 3]);
            expect(enc.frames.map(([tag]) => tag)).toEqual([1, 2, 3]);
            expect(frames.decoded.every(([, w, h]) => w === 1000 && h === 800)).toBe(true);
            // Three palette samples then three frames, each decoded by the page.
            expect(frames.decoded).toHaveLength(6);
        });

        it('fails when the worker cannot decode a frame, and releases the encoder', async () => {
            const enc = makeEncoderStub({ decodesImages: true, failFrame: 2 });
            const { handler } = exporter(enc);
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'stop_recording', tabId: 1 });
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toThrow('the GIF encoder failed: boom');
            expect(enc.closed).toBe(1);
        });

        it('passes options.quality to the encoder, 10 by default', async () => {
            const enc = makeEncoderStub();
            const { handler } = exporter(enc);
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'export', tabId: 1, download: false });
            await handler({ action: 'export', tabId: 1, download: false, options: { quality: 1 } });
            await handler({ action: 'export', tabId: 1, download: false, options: { quality: 30 } });
            expect(enc.opened.map(o => o.quality)).toEqual([10, 1, 30]);
        });

        it('rejects a quality outside 1-30 before encoding', async () => {
            const enc = makeEncoderStub();
            const { handler } = exporter(enc);
            await handler({ action: 'start_recording', tabId: 1 });
            await expect(handler({ action: 'export', tabId: 1, options: { quality: 0 } })).rejects.toBeInstanceOf(InvalidParamsError);
            await expect(handler({ action: 'export', tabId: 1, options: { quality: 31 } })).rejects.toBeInstanceOf(InvalidParamsError);
            expect(enc.opened).toEqual([]);
        });

        it('fails with the encoder\'s error and releases it, keeping the frames', async () => {
            const enc = makeEncoderStub({ failFrame: 2 });
            const { handler } = exporter(enc);
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'stop_recording', tabId: 1 });
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toThrow('the GIF encoder failed: boom');
            expect(enc.closed).toBe(1);
            const again = await handler({ action: 'export', tabId: 1, download: false });
            expect(again.frameCount).toBe(2);
        });

        it('fails when a frame cannot be decoded, and releases the encoder', async () => {
            const enc = makeEncoderStub();
            const frames = makeFramesStub((tag) => {
                if(tag === 'frame2') {
                    throw new InternalError('decode failed');
                }
                return new Uint8Array([1]);
            });
            const { handler } = exporter(enc, frames);
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'stop_recording', tabId: 1 });
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toThrow('decode failed');
            expect(enc.closed).toBe(1);
        });

        it('fails when the encoder cannot start', async () => {
            const enc = makeEncoderStub();
            enc.api.open = () => Promise.reject(new InternalError('no encoder'));
            const { handler } = exporter(enc);
            await handler({ action: 'start_recording', tabId: 1 });
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toThrow('no encoder');
        });

        it('encodes the frames there are when it was called, while the recording goes on', async () => {
            const enc = makeEncoderStub();
            const { handler, timer } = exporter(enc);
            await handler({ action: 'start_recording', tabId: 1 });
            const exporting = handler({ action: 'export', tabId: 1, download: false });
            timer.fireOnce();
            const result = await exporting;
            expect(result.frameCount).toBe(1);
            expect(enc.frames).toHaveLength(1);
        });

        it('refuses a second export of a tab while one is still encoding, and allows one when it has ended', async () => {
            const enc = makeEncoderStub();
            let release: (() => void) | undefined;
            const open = enc.api.open;
            let held = false;
            enc.api.open = async (options) => {
                if(!held) {
                    held = true;
                    await new Promise<void>((resolve) => {
                        release = resolve;
                    });
                }
                return open(options);
            };
            const { handler } = exporter(enc);
            await handler({ action: 'start_recording', tabId: 1 });
            const first = handler({ action: 'export', tabId: 1, download: false });
            await flushMicrotasks();
            const err = await handler({ action: 'export', tabId: 1, download: false }).catch((error: unknown) => error);
            expect(err).toBeInstanceOf(InvalidStateError);
            expect((err as Error).message).toContain('an export of this tab is still encoding');
            expect((err as InvalidStateError).data).toMatchObject({ tool: 'gif_creator', action: 'export', tabId: 1 });
            expect(enc.opened).toEqual([]);
            release?.();
            const firstResult = await first;
            expect(firstResult.frameCount).toBe(1);
            const again = await handler({ action: 'export', tabId: 1, download: false });
            expect(again.frameCount).toBe(1);
            expect(enc.opened).toHaveLength(2);
        });

        it('lets a failed export be followed by another, and exports of different tabs run side by side', async () => {
            const enc = makeEncoderStub({ failFrame: 1 });
            const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }, { id: 2, windowId: 200 }] });
            const { handler } = exporter(enc, makeFramesStub(), browser);
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'start_recording', tabId: 2 });
            await expect(handler({ action: 'export', tabId: 1, download: false })).rejects.toThrow('boom');
            const [again, other] = await Promise.all([
                handler({ action: 'export', tabId: 1, download: false }).catch((error: unknown) => error),
                handler({ action: 'export', tabId: 2, download: false }).catch((error: unknown) => error),
            ]);
            expect(again).not.toBeInstanceOf(InvalidStateError);
            expect(other).not.toBeInstanceOf(InvalidStateError);
        });

        it('encodes with the real encoder (WebAssembly in an in-process worker) to the GIF the frames make', async () => {
            const wasm = await gifEncoderWasm();
            const host = {
                getResourceUrl: (path: string) => path,
                createWorker:   () => inProcessGifWorker(() => wasm),
                startTimeout:   fakeTimeouts().startTimeout,
            };
            const frames = makeFramesStub((tag, width, height) => pageFrame(width, height, Number(/\d+/.exec(tag)?.[0] ?? 0)));
            const browser = makeBrowser({ captureSize: { width: 320, height: 200 } });
            browser.viewport = { width: 160, height: 100 };
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, encoder: buildWorkerGifEncoder(host), frames: frames.api });
            await record(handler, timer, [1200, 1400], 1550);
            const result = await handler({ action: 'export', tabId: 1 });
            const gif = decodeGif(Buffer.from(result._gifData ?? '', 'base64'));
            expect([gif.width, gif.height]).toEqual([160, 100]);
            expect(gif.loopCount).toBe(0);
            expect(gif.frames.map(f => f.delayCs)).toEqual([20, 20, 15, 20]);
            expect(result.gifSize).toBe(Buffer.from(result._gifData ?? '', 'base64').length);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('encodes with the real encoder and the worker decoding the kept captures, each once, scaled while decoding', async () => {
            const wasm = await gifEncoderWasm();
            await withImageFakes({ bitmap: { width: 320, height: 200 } }, async (calls) => {
                const host = {
                    getResourceUrl: (path: string) => path,
                    createWorker:   () => inProcessGifWorker(() => wasm),
                    startTimeout:   fakeTimeouts().startTimeout,
                };
                const browser = makeBrowser({ captureSize: { width: 320, height: 200 } });
                browser.viewport = { width: 160, height: 100 };
                const timer = makeTimer();
                const handler = buildGifCreatorHandler({ browser, timerApi: timer, encoder: buildWorkerGifEncoder(host) });
                await record(handler, timer, [1200, 1400], 1550);
                const result = await handler({ action: 'export', tabId: 1 });
                const gif = decodeGif(Buffer.from(result._gifData ?? '', 'base64'));
                expect([gif.width, gif.height]).toEqual([160, 100]);
                // The fakes draw every frame alike: one GIF frame carrying the four delays (20 + 20 + 15 + 20).
                expect(gif.frames.map(f => f.delayCs)).toEqual([75]);
                const decodes = calls.bitmaps.filter(b => b.source === 'blob');
                expect(decodes).toHaveLength(4);
                expect(decodes.every(d => JSON.stringify(d.options) === JSON.stringify({ resizeWidth: 160, resizeHeight: 100, resizeQuality: 'high' }))).toBe(true);
                expect(calls.closed).toBe(calls.made);
            });
        }, GIF_WASM_BUILD_TIMEOUT_MS);
    });

    describe('recording size cap', () => {
        it('is 2,000,000,000 bytes per recording and 4,000,000,000 over every tab', () => {
            expect(MAX_RECORDING_BYTES).toBe(2_000_000_000);
            expect(MAX_TOTAL_RECORDING_BYTES).toBe(4_000_000_000);
        });

        it('says which cap stopped a recording, in stop_recording and export, and not for one the caller stopped', async () => {
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({
                browser, timerApi: timer, frames: makeFramesStub().api, encoder: makeEncoderStub().api, maxRecordingBytes: 10,
            });
            await handler({ action: 'start_recording', tabId: 1 });
            timer.fireOnce();
            await flushMicrotasks();
            timer.fireOnce();
            const exported = await handler({ action: 'export', tabId: 1 });
            expect(exported.stoppedBy).toBe('max_bytes');
            expect(exported.limit).toBe(10);
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toMatchObject({ frameCount: 2, stoppedBy: 'max_bytes', limit: 10 });
            // Reported to the first stop only: the second is the no-op it always was.
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toEqual({
                tabId: 1, action: 'stop_recording', frameCount: 0, durationMs: 0, notStarted: true,
            });
            // A fresh recording the caller stops carries no reason.
            await handler({ action: 'start_recording', tabId: 1 });
            const explicit = await handler({ action: 'stop_recording', tabId: 1 });
            expect('stoppedBy' in explicit).toBe(false);
            expect('limit' in explicit).toBe(false);
        });

        it('stops the tab whose tick finds every recording\'s kept bytes at the total cap, with its own reason', async () => {
            const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100 }, { id: 2, windowId: 101 }] });
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({
                browser, timerApi: timer, frames: makeFramesStub().api, maxTotalRecordingBytes: 15,
            });
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'start_recording', tabId: 2 });
            // 6 + 6 = 12 bytes kept: tab 1's tick captures (18), tab 2's tick finds the total reached.
            timer.callbacks[0]?.();
            await flushMicrotasks();
            expect(timer.cleared.size).toBe(0);
            timer.callbacks[1]?.();
            expect(timer.cleared).toEqual(new Set([2]));
            const two = await handler({ action: 'stop_recording', tabId: 2 });
            expect(two).toMatchObject({ frameCount: 1, stoppedBy: 'max_total_bytes', limit: 15 });
            timer.callbacks[0]?.();
            const one = await handler({ action: 'stop_recording', tabId: 1 });
            expect(one).toMatchObject({ frameCount: 2, stoppedBy: 'max_total_bytes', limit: 15 });
        });

        it('auto-stops the recording at the next tick once the kept PNGs reach the cap, keeping the frames', async () => {
            const browser = makeBrowser();
            const timer = makeTimer();
            // Each stub capture is kept as its 6-byte tag ("frame1"): the cap of 10 bytes is passed by the second.
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api, maxRecordingBytes: 10 });
            await handler({ action: 'start_recording', tabId: 1 });
            timer.fireOnce();
            await flushMicrotasks();
            expect(timer.cleared.size).toBe(0);
            // 12 bytes are kept: this tick stops the recording before capturing.
            timer.fireOnce();
            expect(timer.cleared.size).toBe(1);
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped.frameCount).toBe(2);
            expect(browser.captureCalls).toHaveLength(2);
            expect(timer.cleared.size).toBe(1);
        });

        it('counts a new recording from zero', async () => {
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api, maxRecordingBytes: 10 });
            await handler({ action: 'start_recording', tabId: 1 });
            timer.fireOnce();
            await flushMicrotasks();
            timer.fireOnce();
            expect(timer.cleared.size).toBe(1);
            const restarted = await handler({ action: 'start_recording', tabId: 1 });
            expect(restarted.frameCount).toBe(1);
            timer.fireOnce();
            await flushMicrotasks();
            // Not stopped by the previous recording's bytes: 6 + 6 = 12 only now.
            expect(timer.cleared.size).toBe(1);
            timer.fireOnce();
            expect(timer.cleared.size).toBe(2);
        });
    });

    it('skips an interval tick while the previous tick\'s frame is still being captured', async () => {
        const browser = makeBrowser();
        let release: (() => void) | undefined;
        const frames = makeFramesStub();
        const keep = frames.api.keep;
        frames.api.keep = async (dataUrl) => {
            if(dataUrl.endsWith('frame2')) {
                await new Promise<void>((resolve) => {
                    release = resolve;
                });
            }
            return keep(dataUrl);
        };
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: frames.api });
        await handler({ action: 'start_recording', tabId: 1 });
        timer.fireOnce();
        await flushMicrotasks();
        timer.fireOnce();
        await flushMicrotasks();
        // The second tick found the first still in flight and captured nothing.
        expect(browser.captureCalls).toHaveLength(2);
        release?.();
        await flushMicrotasks();
        timer.fireOnce();
        await flushMicrotasks();
        expect(browser.captureCalls).toHaveLength(3);
    });

    it('clear drops the per-tab state', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await handler({ action: 'start_recording', tabId: 1 });
        const cleared = await handler({ action: 'clear', tabId: 1 });
        expect(cleared.action).toBe('clear');
        expect(cleared.frameCount).toBe(0);
    });

    it('L-05: double start_recording returns alreadyRecording:true with prior session state', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        // Lock the clock at 0 BEFORE the first start so durationMs math is
        // monotonic — makeTimer's default is 1000, which makes a follow-up
        // `nowValue = …` look like a clock rewind unless we anchor it.
        timer.nowValue = 0;
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        const first = await handler({ action: 'start_recording', tabId: 1 });
        // First call kicks off the recording; alreadyRecording is absent.
        expect(first.alreadyRecording).toBeUndefined();
        // Advance the clock so the second call's durationMs reflects the
        // pre-existing session's wall-clock progress, not a fresh 0.
        timer.nowValue = 750;
        const second = await handler({ action: 'start_recording', tabId: 1 });
        expect(second.alreadyRecording).toBe(true);
        expect(second.action).toBe('start_recording');
        // Counts mirror the in-flight recording, not a fresh start.
        expect(second.frameCount).toBe(first.frameCount);
        // durationMs moved forward (start was at t=0; now=750 → 750ms elapsed).
        expect(second.durationMs).toBeGreaterThanOrEqual(750);
        // No second interval was scheduled — the existing one continues.
        expect(timer.callbacks).toHaveLength(1);
    });

    it('L-05: stop_recording without a prior start returns notStarted:true', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        // No start_recording yet — straight to stop.
        const stopped = await handler({ action: 'stop_recording', tabId: 999 });
        expect(stopped.notStarted).toBe(true);
        expect(stopped.frameCount).toBe(0);
        expect(stopped.durationMs).toBe(0);
        // No timer was scheduled or cleared.
        expect(timer.callbacks).toHaveLength(0);
        expect(timer.cleared.size).toBe(0);
    });

    it('L-EB: stop_recording after a successful stop_recording returns notStarted:true with zeroed counts', async () => {
        // Pass-2 E2E observation: a caller that issues stop twice (e.g. a
        // safety belt-and-suspenders sequence, or a retry of a stop that
        // appeared to time out at the IPC layer) would previously see the
        // SECOND stop return the FIRST stop's cached `frameCount` and
        // `durationMs`. That's a lie — the second call is a no-op against
        // already-stopped state, but the response shape implies a successful
        // stop just happened. Surface that ambiguity explicitly via
        // `notStarted: true` so callers can distinguish a real stop from a
        // redundant one.
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await handler({ action: 'start_recording', tabId: 1 });
        // Fire one tick so the first stop reports a non-zero, non-cacheable
        // frameCount/durationMs.
        timer.fireOnce();
        await flushMicrotasks();
        timer.nowValue = 1500;
        const first = await handler({ action: 'stop_recording', tabId: 1 });
        // Sanity: first stop is a real stop, not a no-op.
        expect(first.notStarted).toBeUndefined();
        expect(first.frameCount).toBeGreaterThan(0);
        expect(first.durationMs).toBeGreaterThan(0);
        // Second stop: state slot still exists in the map (frames retained for
        // a potential export), but `recording === false`. Must NOT return the
        // first stop's frame/duration counts.
        const second = await handler({ action: 'stop_recording', tabId: 1 });
        expect(second.notStarted).toBe(true);
        expect(second.frameCount).toBe(0);
        expect(second.durationMs).toBe(0);
        expect(second.action).toBe('stop_recording');
        expect(second.tabId).toBe(1);
        // No additional clearInterval call from the second stop — the timer
        // was already cleared by the first stop, and the new guard short-
        // circuits before reaching `clearInterval`.
        expect(timer.cleared.size).toBe(1);
    });

    it('throws TabNotFoundError when start_recording targets a missing tab', async () => {
        const browser = makeBrowser({ tabs: [{ id: 5, windowId: 50 }] });
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await expect(handler({ action: 'start_recording', tabId: 99 }))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('throws InvalidParamsError for an unknown action', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await expect(handler({ action: 'bogus', tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('start_recording captures the initial frame immediately AND schedules the interval', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        const result = await handler({ action: 'start_recording', tabId: 1 });
        expect(result.action).toBe('start_recording');
        // The initial capture fires synchronously between tabs.get and
        // setInterval, so both side-effects are observable after the await.
        expect(browser.captureCalls).toHaveLength(1);
        expect(browser.captureCalls[0]?.windowId).toBe(100);
        expect(browser.captureCalls[0]?.format).toBe('png');
        // Frame 0 lands in the frames array — frameCount in the result is
        // computed AFTER the initial push.
        expect(result.frameCount).toBe(1);
        expect(timer.callbacks).toHaveLength(1);
    });

    it('stop_recording captures the final frame immediately before clearing the interval', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await handler({ action: 'start_recording', tabId: 1 });
        // Capture count after start: 1 (initial frame).
        expect(browser.captureCalls).toHaveLength(1);
        timer.nowValue = 1500;
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        // Final frame capture brings it to 2 (no interval fired in this
        // test, only the explicit start/stop frames).
        expect(browser.captureCalls).toHaveLength(2);
        expect(stopped.frameCount).toBe(2);
        expect(timer.cleared.size).toBe(1);
        // The timer is cleared before the final capture, so a long-running
        // captureVisibleTab can't race a late interval tick after stop.
        expect(stopped.action).toBe('stop_recording');
    });

    it('start_recording still starts when the initial captureVisibleTab fails', async () => {
        const browser = makeBrowser({ captureFailsFirstOnly: true });
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        const result = await handler({ action: 'start_recording', tabId: 1 });
        expect(result.action).toBe('start_recording');
        // The capture was attempted but failed; the loop is still scheduled
        // and the frames array is empty until a periodic capture lands.
        expect(browser.captureCalls).toHaveLength(1);
        expect(result.frameCount).toBe(0);
        expect(timer.callbacks).toHaveLength(1);
    });

    it('stop_recording still stops when the final captureVisibleTab fails', async () => {
        // Capture call 2 (the final one) fails.
        const browser = makeBrowser({ captureFailsOnNthCall: 2 });
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await handler({ action: 'start_recording', tabId: 1 });
        // Initial capture succeeded (call 1).
        expect(browser.captureCalls).toHaveLength(1);
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        // Final capture was attempted (call 2) but failed — frames stays at 1.
        expect(browser.captureCalls).toHaveLength(2);
        expect(stopped.frameCount).toBe(1);
        expect(timer.cleared.size).toBe(1);
    });

    it('start_recording REJECTS with InvalidStateError when clear races during the tabs.get await', async () => {
        // Fix-up #6 hazard: `start_recording` claims the slot pre-await and
        // then awaits `tabs.get`. If `clear` runs during that await it
        // deletes the map entry; without an ownership re-check the orphaned
        // `state` reference would still get `setInterval` scheduled and
        // nobody would ever clear it.
        //
        // Fix-up #8 hazard (Codex): the original ownership-check returned a
        // success-shaped envelope (`{action: 'start_recording', frameCount:
        // 0, ...}`) which lied to the caller — they thought the recording
        // was started. Now we throw `InvalidStateError` so the caller knows
        // their start was canceled and can decide whether to retry.
        let resolveTabsGet: ((value: { windowId?: number }) => void) | undefined;
        const captureCalls: { windowId: number | undefined, format: string | undefined }[] = [];
        const browser = {
            scripting: viewportScripting(),
            tabs:      {
                get(_tabId: number) {
                    return new Promise<{ windowId?: number }>((resolve) => {
                        resolveTabsGet = resolve;
                    });
                },
                captureVisibleTab(windowId: number | undefined, options: { format?: 'png' | 'jpeg' }) {
                    captureCalls.push({ windowId, format: options.format });
                    return Promise.resolve(`data:image/png;base64,frame${captureCalls.length.toString()}`);
                },
            },
        };
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        // Kick off start_recording; it will block on tabs.get. Attach the
        // catch handler immediately so an unhandled-rejection isn't flagged
        // before our assertions resolve.
        type Settlement = { ok: true, value: unknown } | { ok: false, err: unknown };
        const startSettled: Promise<Settlement> = handler({ action: 'start_recording', tabId: 1 })
            .then((value): Settlement => ({ ok: true, value }))
            .catch((err: unknown): Settlement => ({ ok: false, err }));
        // While start is awaiting, fire `clear` synchronously.
        const cleared = await handler({ action: 'clear', tabId: 1 });
        expect(cleared.action).toBe('clear');
        // Now resolve the tabs.get promise; the start path resumes and
        // must detect that its slot was cleared and THROW.
        if(resolveTabsGet === undefined) {
            throw new Error('precondition: tabs.get resolver not captured');
        }
        resolveTabsGet({ windowId: 100 });
        const settled = await startSettled;
        expect(settled.ok).toBe(false);
        if(!settled.ok) {
            expect(settled.err).toBeInstanceOf(InvalidStateError);
            expect((settled.err as Error).message).toMatch(/canceled by a concurrent/);
        }
        // CRITICAL: NO interval was scheduled.
        expect(timer.callbacks).toHaveLength(0);
        // No captureVisibleTab calls should have happened — the post-
        // tabs.get ownership check bails before the initial-frame capture.
        expect(captureCalls).toHaveLength(0);
    });

    it('start_recording REJECTS with InvalidStateError when clear races during the initial captureVisibleTab await', async () => {
        // Variant of the above: even after `tabs.get` resolves, the initial
        // captureVisibleTab is awaited; a `clear` during THAT await must
        // also be detected before the interval is scheduled — and the
        // start_recording call must reject with `InvalidStateError`, not
        // return a success-shaped envelope (fix-up #8).
        let resolveCapture: ((value: string) => void) | undefined;
        let captureInvoked = 0;
        const browser = {
            scripting: viewportScripting(),
            tabs:      {
                get(_tabId: number) {
                    return Promise.resolve({ windowId: 100, active: true });
                },
                captureVisibleTab(_windowId: number | undefined, _options: { format?: 'png' | 'jpeg' }) {
                    captureInvoked += 1;
                    return new Promise<string>((resolve) => {
                        resolveCapture = resolve;
                    });
                },
            },
        };
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        type Settlement = { ok: true, value: unknown } | { ok: false, err: unknown };
        const startSettled: Promise<Settlement> = handler({ action: 'start_recording', tabId: 1 })
            .then((value): Settlement => ({ ok: true, value }))
            .catch((err: unknown): Settlement => ({ ok: false, err }));
        // Microtask drain: the captureVisibleTab call needs to be in flight
        // before we issue clear.
        await flushMicrotasks();
        await handler({ action: 'clear', tabId: 1 });
        if(resolveCapture === undefined) {
            throw new Error('precondition: captureVisibleTab resolver not captured');
        }
        resolveCapture('data:image/png;base64,initial');
        const settled = await startSettled;
        expect(settled.ok).toBe(false);
        if(!settled.ok) {
            expect(settled.err).toBeInstanceOf(InvalidStateError);
            expect((settled.err as Error).message).toMatch(/canceled by a concurrent/);
        }
        // The initial frame WAS attempted (capture started before clear)
        // but the post-capture ownership check throws instead of pushing.
        expect(captureInvoked).toBe(1);
        // CRITICAL: NO interval is registered.
        expect(timer.callbacks).toHaveLength(0);
    });

    it('start_recording REJECTS with InvalidStateError when a fresh start_recording races (state-replacement)', async () => {
        // After fix-up #8: a concurrent start_recording that replaces the
        // session counter on our captured `state` reference also counts as
        // a "supersede" — the ownership check throws InvalidStateError so
        // the original caller knows their start was canceled.
        //
        // We can't easily fire two concurrent `start_recording`s and have
        // the second one bump the session BEFORE the first one finishes
        // (the inFlightStart promise serializes them). Instead, we use a
        // deferred captureVisibleTab and a manual session bump via
        // `clear` followed by `start_recording`. The test below already
        // exercises clear-during-tabs.get and clear-during-capture; this
        // case exercises clear-then-start during the capture window so the
        // map entry is replaced rather than just deleted.
        let resolveCapture: ((value: string) => void) | undefined;
        const captureWindowIds: (number | undefined)[] = [];
        const browser = {
            scripting: viewportScripting(),
            tabs:      {
                get(_tabId: number) {
                    return Promise.resolve({ windowId: 100, active: true });
                },
                captureVisibleTab(windowId: number | undefined, _options: { format?: 'png' | 'jpeg' }) {
                    captureWindowIds.push(windowId);
                    if(captureWindowIds.length === 1) {
                        return new Promise<string>((resolve) => {
                            resolveCapture = resolve;
                        });
                    }
                    return Promise.resolve(`data:image/png;base64,frame${captureWindowIds.length.toString()}`);
                },
            },
        };
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        type Settlement = { ok: true, value: unknown } | { ok: false, err: unknown };
        const start1Settled: Promise<Settlement> = handler({ action: 'start_recording', tabId: 1 })
            .then((value): Settlement => ({ ok: true, value }))
            .catch((err: unknown): Settlement => ({ ok: false, err }));
        // Drain microtasks until captureVisibleTab is in flight.
        await flushMicrotasks();
        // Clear (deletes entry + bumps session) then start fresh — the
        // fresh start gets a new state object and Call 1's captured state
        // is now neither the live map entry nor matching the live entry's
        // session.
        await handler({ action: 'clear', tabId: 1 });
        const start2 = handler({ action: 'start_recording', tabId: 1 });
        // Resolve Call 1's pending capture; its post-capture ownership
        // check should detect that it's superseded and throw.
        if(resolveCapture === undefined) {
            throw new Error('precondition: capture resolver not captured');
        }
        resolveCapture('data:image/png;base64,call1');
        const settled = await start1Settled;
        expect(settled.ok).toBe(false);
        if(!settled.ok) {
            expect(settled.err).toBeInstanceOf(InvalidStateError);
        }
        // Call 2 must have succeeded.
        const start2Result = await start2;
        expect(start2Result.action).toBe('start_recording');
    });

    it('concurrent start_recording calls share the in-flight setup promise (Pass #7 race fix)', async () => {
        // Pass #7 hazard (Codex review): start_recording sets
        // `state.recording = true` BEFORE awaiting `tabs.get`. If a second
        // start_recording call arrives during that await, the previous
        // implementation's `if (state.recording) return success` short-
        // circuit would tell Call 2 the recording was running — even
        // though Call 1 might fail at `tabs.get` and release the slot a
        // moment later. Net effect: Call 2's caller believes a recording
        // is running when no timer was ever scheduled.
        //
        // The fix attaches Call 2 to Call 1's `inFlightStart` promise.
        // When Call 1 rejects with TabNotFoundError, Call 2 sees the same
        // rejection and the caller knows nothing was actually started.
        let rejectTabsGet: ((reason: unknown) => void) | undefined;
        const browser = {
            scripting: viewportScripting(),
            tabs:      {
                get(_tabId: number) {
                    return new Promise<{ windowId?: number }>((_resolve, reject) => {
                        rejectTabsGet = reject;
                    });
                },
                captureVisibleTab(_windowId: number | undefined, _options: { format?: 'png' | 'jpeg' }) {
                    return Promise.resolve('data:image/png;base64,frame1');
                },
            },
        };
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        // Capture both call settlements as { ok, value | err } records.
        // We attach handlers IMMEDIATELY (not via `await expect(...).rejects`
        // later) so Bun's unhandled-rejection detector doesn't flag the
        // intermediate state. The actual assertions run after both have
        // settled.
        type Settlement = { ok: true, value: unknown } | { ok: false, err: unknown };
        const settle = (p: Promise<unknown>): Promise<Settlement> => p
            .then((value): Settlement => ({ ok: true, value }))
            .catch((err: unknown): Settlement => ({ ok: false, err }));
        // Call 1 — will block on the deferred tabs.get.
        const call1 = settle(handler({ action: 'start_recording', tabId: 1 }));
        // Microtask drain: ensure Call 1 has progressed into the await
        // window and set `state.recording = true` before Call 2 fires.
        await Promise.resolve();
        // Call 2 — concurrent. MUST attach to Call 1's promise rather
        // than returning success based on the transient `recording` flag.
        const call2 = settle(handler({ action: 'start_recording', tabId: 1 }));
        // Now reject Call 1's tabs.get. Both calls must observe the
        // rejection — neither should claim the recording started.
        if(rejectTabsGet === undefined) {
            throw new Error('precondition: tabs.get rejecter not captured');
        }
        rejectTabsGet(new Error('Extension does not have access to tab 1'));
        const [r1, r2] = await Promise.all([call1, call2]);
        expect(r1.ok).toBe(false);
        expect(r2.ok).toBe(false);
        if(!r1.ok) {
            expect(r1.err).toBeInstanceOf(TabNotFoundError);
        }
        if(!r2.ok) {
            expect(r2.err).toBeInstanceOf(TabNotFoundError);
        }
        // Belt-and-suspenders: NO interval was scheduled.
        expect(timer.callbacks).toHaveLength(0);
    });

    it('concurrent start_recording calls share the in-flight setup promise on success too', async () => {
        // Companion to the rejection-sharing test above. When Call 1 succeeds
        // (timer registered), Call 2 — which attached to Call 1's
        // `inFlightStart` promise — must observe the SAME success and not
        // double-register a second interval.
        let resolveTabsGet: ((value: { windowId?: number, active?: boolean }) => void) | undefined;
        let getCalls = 0;
        const browser = {
            scripting: viewportScripting(),
            tabs:      {
                // Only the existence check (the first call) is deferred; the
                // frame checks after it answer at once.
                get(_tabId: number) {
                    getCalls += 1;
                    if(getCalls > 1) {
                        return Promise.resolve({ windowId: 100, active: true });
                    }
                    return new Promise<{ windowId?: number, active?: boolean }>((resolve) => {
                        resolveTabsGet = resolve;
                    });
                },
                captureVisibleTab(_windowId: number | undefined, _options: { format?: 'png' | 'jpeg' }) {
                    return Promise.resolve('data:image/png;base64,frame1');
                },
            },
        };
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        const call1 = handler({ action: 'start_recording', tabId: 1 });
        await Promise.resolve();
        const call2 = handler({ action: 'start_recording', tabId: 1 });
        if(resolveTabsGet === undefined) {
            throw new Error('precondition: tabs.get resolver not captured');
        }
        resolveTabsGet({ windowId: 100, active: true });
        const [r1, r2] = await Promise.all([call1, call2]);
        expect(r1.action).toBe('start_recording');
        expect(r2.action).toBe('start_recording');
        // Belt-and-suspenders: exactly ONE interval was scheduled.
        expect(timer.callbacks).toHaveLength(1);
    });

    it('auto-stops the recording when frames reaches MAX_FRAMES', async () => {
        // Pass #9 bounded-buffer guard: if a recording is left running long
        // enough to hit the frame cap, the next interval tick must clear the
        // timer and flip `recording = false` instead of pushing another frame
        // (and unbounded-growing the heap). Existing frames are retained so a
        // subsequent stop_recording returns them cleanly.
        //
        // We don't actually drive MAX_FRAMES (=6000) interval ticks per test
        // — that would be slow and the cap-check is a single comparison
        // anyway. Driving the interval `count` times until the cap fires
        // proves the guard runs at the top of the callback as designed.
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await handler({ action: 'start_recording', tabId: 1 });
        // Drain the post-start microtasks so the initial frame push lands.
        await flushMicrotasks();
        // Fire the interval until the auto-stop trips. Each tick observes
        // the frames-length BEFORE its own push, so after K ticks we've
        // pushed K frames on top of the 1 initial frame, then the (K+1)th
        // tick that sees `length >= MAX_FRAMES` clears the timer.
        let ticks = 0;
        const maxTicks = MAX_FRAMES + 10; // safety bound; should fire well before this
        while(timer.cleared.size === 0 && ticks < maxTicks) {
            timer.fireOnce();
            // Drain the frame capture (active check, capture, re-check) and
            // its `.then(...)` handler so the push happens before the next tick.
            await flushMicrotasks();
            ticks += 1;
        }
        // Auto-stop fired.
        expect(timer.cleared.size).toBe(1);
        // Saturated to the cap (initial frame + (MAX_FRAMES - 1) interval
        // pushes; the auto-stop tick bailed before its own capture).
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        expect(stopped.frameCount).toBe(MAX_FRAMES);
        expect(stopped).toMatchObject({ stoppedBy: 'max_frames', limit: MAX_FRAMES });
        // No EXTRA timer.clearInterval call from stop_recording — the
        // auto-stop already cleared the timer and stop_recording observes
        // the already-stopped state via `state.recording === false`.
        expect(timer.cleared.size).toBe(1);
        // Auto-stop must not block a follow-up start: the state entry is
        // still in the map (frames retained until the next start_recording),
        // but `recording` is false, so a fresh start works without manual
        // cleanup. Per the Pass #10 fresh-slate contract the new session
        // resets frames; see the dedicated restart-after-auto-stop test.
        const restarted = await handler({ action: 'start_recording', tabId: 1 });
        expect(restarted.action).toBe('start_recording');
    });

    it('auto-stops the recording when wall-clock duration reaches MAX_RECORDING_MS', async () => {
        // Pass #9 belt-and-suspenders cap: even if the frame rate is slow
        // (e.g. service-worker throttled, capture failures), the wall-clock
        // ceiling kicks in. Faster to exercise than the frame cap because we
        // only need a single tick that observes `now() - startTime >=
        // MAX_RECORDING_MS`.
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        // start_recording sets `state.startTime = timer.now()` to 1000.
        await handler({ action: 'start_recording', tabId: 1 });
        // Drain microtasks to let the initial-frame push land.
        await flushMicrotasks();
        // Advance wall-clock past the ceiling.
        timer.nowValue = 1000 + MAX_RECORDING_MS + 1;
        // The next interval tick observes `now - startTime > MAX_RECORDING_MS`
        // and tears down.
        timer.fireOnce();
        expect(timer.cleared.size).toBe(1);
        // stop_recording short-circuits — no extra capture.
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        // Initial frame captured immediately at start; the auto-stop tick
        // bailed before its capture, so we keep just the initial frame.
        expect(stopped.frameCount).toBe(1);
        // durationMs reflects elapsed wall-clock through the auto-stop.
        expect(stopped.durationMs).toBeGreaterThanOrEqual(MAX_RECORDING_MS);
        expect(stopped).toMatchObject({ stoppedBy: 'max_duration', limit: MAX_RECORDING_MS });
    });

    it('start_recording after auto-stop is a clean slate (Pass #10 fix)', async () => {
        // Pass #10 hazard: the auto-stop guard sets `state.recording = false`
        // and clears the timer but RETAINS `state.frames` and `state.pausedMs`
        // so a follow-up `stop_recording`/`export` can return the collected
        // frames. Without an explicit reset, a subsequent `start_recording`
        // would re-enter the else-branch, claim the slot, and concatenate the
        // new session's frames onto the prior session's 6000-frame buffer —
        // inflating both `frameCount` and `durationMs` by up to MAX_FRAMES.
        //
        // The fix: `startRecording` resets `state.frames = []` +
        // `state.pausedMs = 0` BEFORE bumping the session. Callers who want
        // the prior session's frames must call `stop_recording`/`export`
        // first.
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        // Drive the recording to its frame cap so the auto-stop fires.
        await handler({ action: 'start_recording', tabId: 1 });
        await flushMicrotasks();
        let ticks = 0;
        const maxTicks = MAX_FRAMES + 10;
        while(timer.cleared.size === 0 && ticks < maxTicks) {
            timer.fireOnce();
            await flushMicrotasks();
            ticks += 1;
        }
        // Sanity: auto-stop tripped and frames are retained at the cap.
        expect(timer.cleared.size).toBe(1);
        // Advance the clock so the prior session's pausedMs would be huge
        // if we leaked it into the next session.
        timer.nowValue += 5000;
        // Fresh start_recording — must reset frames + pausedMs.
        const restarted = await handler({ action: 'start_recording', tabId: 1 });
        expect(restarted.action).toBe('start_recording');
        // After the reset, only the *new* session's initial-frame capture
        // landed (frameCount === 1). NOT MAX_FRAMES + 1.
        expect(restarted.frameCount).toBe(1);
        // durationMs reflects only the new session's elapsed wall-clock,
        // which is 0 because we haven't advanced timer.nowValue since
        // the new start was issued. The pre-reset pausedMs would have
        // surfaced here as a >5000ms value.
        expect(restarted.durationMs).toBe(0);
    });

    it('start_recording after stop_recording is a clean slate (Pass #10 fix)', async () => {
        // Companion to the auto-stop test above: an explicit stop followed
        // by a fresh start must also reset the frames buffer. The contract
        // is "start_recording is always a clean slate" regardless of WHY
        // the prior session ended.
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await handler({ action: 'start_recording', tabId: 1 });
        // Fire one interval tick to add a second frame on top of the
        // initial-frame capture.
        timer.fireOnce();
        await flushMicrotasks();
        timer.nowValue = 1500;
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        // Initial + interval-tick + final-frame = 3 frames.
        expect(stopped.frameCount).toBe(3);
        expect(stopped.durationMs).toBeGreaterThanOrEqual(500);
        // Now restart — frames must reset.
        timer.nowValue = 2000;
        const restarted = await handler({ action: 'start_recording', tabId: 1 });
        expect(restarted.frameCount).toBe(1);
        expect(restarted.durationMs).toBe(0);
    });

    it('dropTabFromGifState clears timer + entry on tab close (Fix-up #12)', async () => {
        // Without dropTabFromGifState wired into tabs.onRemoved, a tab close
        // during an active recording leaves the capture timer ticking and
        // the frames buffer (worst case MAX_FRAMES * ~500 KB) resident in
        // the service worker until process restart.
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        await handler({ action: 'start_recording', tabId: 1 });
        // Sanity: state exists, timer registered.
        expect(timer.callbacks).toHaveLength(1);
        expect(timer.cleared.size).toBe(0);

        dropTabFromGifState(1, timer);

        // Timer must have been cleared.
        expect(timer.cleared.size).toBe(1);
        // The entry must be gone — a follow-up `clear` against the same tab
        // sees no state and returns the empty-shape envelope without
        // touching anything.
        const result = await handler({ action: 'clear', tabId: 1 });
        expect(result.frameCount).toBe(0);
    });

    it('dropTabFromGifState is a no-op against an unknown tab', () => {
        const timer = makeTimer();
        // Should not throw.
        dropTabFromGifState(99_999, timer);
        expect(timer.cleared.size).toBe(0);
    });

    it('start_recording rejects with InvalidStateError when MAX_GIF_TABS is reached and every slot is recording', async () => {
        // Fix-up #12 outer-map cap. Filling every slot with an active
        // recording exhausts the cap without leaving anything to evict —
        // the next start must reject so the model doesn't accrete state
        // unboundedly under a buggy `tabId++` loop.
        const tabs = Array.from({ length: MAX_GIF_TABS }, (_, i) => ({ id: i + 1, windowId: 100 + i }));
        const browser = makeBrowser({ tabs });
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        for(const tab of tabs) {
            await handler({ action: 'start_recording', tabId: tab.id });
        }
        expect(timer.callbacks).toHaveLength(MAX_GIF_TABS);
        // The (MAX_GIF_TABS + 1)th start has nowhere to go — every slot is
        // actively recording, so eviction can't help.
        const overflowBrowser = makeBrowser({ tabs: [{ id: MAX_GIF_TABS + 1, windowId: 999 }] });
        const overflowHandler = buildGifCreatorHandler({ browser: overflowBrowser, timerApi: timer, frames: makeFramesStub().api });
        await expect(overflowHandler({ action: 'start_recording', tabId: MAX_GIF_TABS + 1 }))
            .rejects.toBeInstanceOf(InvalidStateError);
    });

    it('start_recording evicts an idle slot when MAX_GIF_TABS is reached and at least one entry is non-recording', async () => {
        // Variant of the cap test: when an old entry has been stop_recording'd
        // but never cleared, it's the natural eviction target. The new
        // start_recording should succeed by recycling that slot.
        const tabs = Array.from({ length: MAX_GIF_TABS + 1 }, (_, i) => ({ id: i + 1, windowId: 100 + i }));
        const browser = makeBrowser({ tabs });
        const timer = makeTimer();
        const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
        // Fill MAX_GIF_TABS slots, then stop the first one so it becomes
        // an evictable non-recording entry.
        for(let i = 1; i <= MAX_GIF_TABS; i++) {
            await handler({ action: 'start_recording', tabId: i });
        }
        await handler({ action: 'stop_recording', tabId: 1 });
        // Now starting a (MAX_GIF_TABS+1)th recording must succeed — the
        // eviction recycles tab 1's slot.
        const result = await handler({ action: 'start_recording', tabId: MAX_GIF_TABS + 1 });
        expect(result.action).toBe('start_recording');
    });

    describe('frames are of the recorded tab only', () => {
        /** The recorded tab (id 1) of a one-tab {@link makeBrowser}. */
        function recordedTab(browser: FakeBrowser): FakeTab {
            const tab = browser.tabList[0];
            if(tab === undefined) {
                throw new Error('precondition: no tab');
            }
            return tab;
        }

        it('no frame is captured while the tab is not active in its window, and the tab is never activated', async () => {
            const browser = makeBrowser({ tabs: [{ id: 1, windowId: 100, active: false }] });
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
            const started = await handler({ action: 'start_recording', tabId: 1 });
            // The recording starts, without its initial frame.
            expect(started.frameCount).toBe(0);
            expect(timer.callbacks).toHaveLength(1);
            timer.fireOnce();
            await flushMicrotasks();
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            // No capture was even attempted: the window shows another tab.
            expect(browser.captureCalls).toHaveLength(0);
            expect(stopped.frameCount).toBe(0);
            // The fake browser has no tabs.update: nothing could activate it.
            expect(recordedTab(browser).active).toBe(false);
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toThrow(/active tab of its window/);
        });

        it('frames resume once the tab is active again', async () => {
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
            await handler({ action: 'start_recording', tabId: 1 });
            recordedTab(browser).active = false;
            timer.fireOnce();
            await flushMicrotasks();
            recordedTab(browser).active = true;
            timer.fireOnce();
            await flushMicrotasks();
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            // Initial + the second tick + final; the first tick was skipped.
            expect(stopped.frameCount).toBe(3);
            expect(browser.captureCalls).toHaveLength(3);
        });

        it('a frame during which another tab became active is discarded', async () => {
            const state = { switchDuringCapture: false };
            const browser = makeBrowser({
                duringCapture: () => {
                    if(state.switchDuringCapture) {
                        recordedTab(browser).active = false;
                    }
                },
            });
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
            await handler({ action: 'start_recording', tabId: 1 });
            state.switchDuringCapture = true;
            timer.fireOnce();
            await flushMicrotasks();
            // The capture ran, but the tab was no longer active after it.
            expect(browser.captureCalls).toHaveLength(2);
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped.frameCount).toBe(1);
        });

        it('the final frame is skipped when the tab is not active at stop', async () => {
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
            await handler({ action: 'start_recording', tabId: 1 });
            recordedTab(browser).active = false;
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped.frameCount).toBe(1);
            expect(browser.captureCalls).toHaveLength(1);
        });

        it('a tab moved to another window is captured in the window it is now active in', async () => {
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
            await handler({ action: 'start_recording', tabId: 1 });
            expect(browser.captureCalls[0]?.windowId).toBe(100);
            // The user drags the tab into window 200, where it is active.
            recordedTab(browser).windowId = 200;
            timer.fireOnce();
            await flushMicrotasks();
            await handler({ action: 'stop_recording', tabId: 1 });
            expect(browser.captureCalls.map(c => c.windowId)).toEqual([100, 200, 200]);
        });

        it('a frame of a tab moved to another window during the capture is discarded', async () => {
            const state = { moveDuringCapture: false };
            const browser = makeBrowser({
                duringCapture: () => {
                    if(state.moveDuringCapture) {
                        recordedTab(browser).windowId = 200;
                    }
                },
            });
            const timer = makeTimer();
            const handler = buildGifCreatorHandler({ browser, timerApi: timer, frames: makeFramesStub().api });
            await handler({ action: 'start_recording', tabId: 1 });
            state.moveDuringCapture = true;
            timer.fireOnce();
            await flushMicrotasks();
            state.moveDuringCapture = false;
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            // Initial (window 100) and final (window 200) kept; the tick that
            // captured window 100 after the tab had left it was discarded.
            expect(browser.captureCalls.map(c => c.windowId)).toEqual([100, 100, 200]);
            expect(stopped.frameCount).toBe(2);
        });
    });
});
