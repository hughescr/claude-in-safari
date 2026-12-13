import { afterEach, describe, expect, it } from 'bun:test';
import { decodeGif } from '../../helpers/gif-decode';
import { GIF_WASM_BUILD_TIMEOUT_MS, gifEncoderWasm, pageFrame } from '../../helpers/gif-wasm';
import { fakeTimeouts, inProcessGifWorker } from '../../helpers/gif-worker-fake';
import { withImageFakes } from '../../helpers/image-fakes';
import { flushMicrotasks as flushToDepth } from '../../helpers/microtasks';
import { encodePng } from '../../helpers/png';
import { type FakeTickHost, type FakeTickHostOptions, type FakeTickWorker, fakeTickHost, fireTimeout, onlyTickWorker } from '../../helpers/tick-host-fake';
import {
    InternalError,
    InvalidParamsError,
    InvalidStateError,
    NotSupportedError,
    TabNotFoundError
} from '@/errors';
import {
    type GifEncodeSession,
    type GifEncoderApi,
    type GifFrameImage,
    type GifFrameOutcome,
    type GifFramesApi,
    type GifTimerApi,
    buildGifCreatorHandler,
    dropTabFromGifState,
    GIF_BROWSER_WAIT_TIMEOUT_MS,
    GIF_EXPORT_MAX_BYTES,
    MAX_FRAMES,
    MAX_GIF_TABS,
    MAX_RECORDING_MS,
    resetGifStateForTesting
} from '@/extension/capture';
import { type GifOpenOptions, type GifWorkerLike, buildWorkerGifEncoder, GIF_WORKER_REQUEST_TIMEOUT_MS } from '@/extension/capture/gif-encoder';
import { buildTickTimers } from '@/extension/capture/tick-timer';

/**
 * Let a whole capture (two tab checks, the capture, the viewport read, the
 * bytes, each behind its deadline, then the offer) and the encoder's answer
 * run.
 */
async function flushMicrotasks(): Promise<void> {
    await flushToDepth(120);
}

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
    /** The tag of capture number `n` (1-based); default `frame<n>`, so every capture's bytes differ. Tests change it. */
    tagFor:        (n: number) => string
    /** How each `captureVisibleTab` call from now on ends: answered (default), rejected, or never answered. Tests change it. */
    captureMode:   'fail' | 'hang' | 'ok'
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
        tagFor:        n => `frame${n.toString()}`,
        captureMode:   'ok',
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
                if(browser.captureMode === 'fail') {
                    return Promise.reject(new Error('capture failed'));
                }
                if(browser.captureMode === 'hang') {
                    return new Promise<string>((_resolve) => {
                        // Never answered.
                    });
                }
                return Promise.resolve(pngDataUrl(browser.captureSize.width, browser.captureSize.height, browser.tagFor(captureCalls.length)));
            },
        },
        captureCalls,
    };
    return browser;
}

interface FakeTimer extends GifTimerApi {
    callbacks:      (() => void)[]
    cleared:        Set<unknown>
    nowValue:       number
    fireOnce:       () => void
    /** How many deadlines are pending (started, neither cancelled nor expired). */
    pending:        () => number
    /** Expire every pending deadline: time passes the browser-wait limit. Nothing expires by itself. */
    expireTimeouts: () => void
    /** Expire only the deadline started last (the waits started before it have time left). */
    expireNewest:   () => void
    /** Expire only the deadline started first. */
    expireOldest:   () => void
}

/** Run and forget the pending deadline `id`, if any. */
function expireOne(deadlines: Map<number, () => void>, id: number | undefined): void {
    const expire = id === undefined ? undefined : deadlines.get(id);
    if(id !== undefined) {
        deadlines.delete(id);
    }
    expire?.();
}

function makeTimer(): FakeTimer {
    const callbacks: (() => void)[] = [];
    const cleared = new Set<unknown>();
    const deadlines = new Map<number, () => void>();
    let nextDeadline = 0;
    let nowValue = 1000;
    return {
        callbacks,
        cleared,
        startTimeout: (expire, ms) => {
            expect(ms).toBe(GIF_BROWSER_WAIT_TIMEOUT_MS);
            nextDeadline += 1;
            const id = nextDeadline;
            deadlines.set(id, expire);
            return () => {
                deadlines.delete(id);
            };
        },
        pending:      () => deadlines.size,
        expireNewest: () => {
            expireOne(deadlines, [...deadlines.keys()].at(-1));
        },
        expireOldest: () => {
            expireOne(deadlines, [...deadlines.keys()].at(0));
        },
        expireTimeouts: () => {
            for(const id of deadlines.keys()) {
                expireOne(deadlines, id);
            }
        },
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

/** A capture the encoder stub was given to decode (the worker path). */
interface ImageCall {
    /** The number in the capture's tag (the frames stub's `keep` makes the PNG's bytes the tag). */
    tag:   number
    atCs:  number
    image: GifFrameImage
}

interface EncoderStub {
    api:         GifEncoderApi
    /** The options of every `open`, in order. */
    opened:      GifOpenOptions[]
    /** The size of every `start`, in order. */
    started:     PixelSizeLike[]
    /** Each frame the page decoded and the encoder added: its first pixel byte (the decode stub writes the capture's tag there) and time. */
    frames:      [number, number][]
    /** Each capture given to decode that the encoder added. */
    imageFrames: ImageCall[]
    /** The end time of every `finish`. */
    finishes:    number[]
    /** How many sessions were released. */
    closed:      number
    /** Let frames held by `gated` through, and every one after. */
    release:     () => void
    /** The latest session's worker dies with no request in flight. */
    dieIdle:     () => void
}

interface EncoderStubOpts {
    size?:          number
    /** Reject the nth frame given (1-based). */
    failFrame?:     number
    /** Refuse the nth frame given (1-based) and every one after as over the GIF's size limit. */
    fullFrom?:      number
    /** The session decodes images itself (default: false, the page decodes). */
    decodesImages?: boolean
    /** Its capture pass refuses every capture, for this reason (default: it takes them). */
    fusedMiss?:     string
    /** Hold every frame until `release`. */
    gated?:         boolean
}

/** The number in a kept PNG's bytes (the capture's tag, `frame12` → 12). */
function tagOf(image: GifFrameImage): Promise<number> {
    return Promise.resolve(Number(/\d+/.exec(new TextDecoder().decode(image.png))?.[0] ?? -1));
}

/** Deterministic {@link GifEncoderApi} stub: records what it is fed and finishes with {@link fakeGifBytes}. */
function makeEncoderStub(opts: EncoderStubOpts = {}): EncoderStub {
    let open = opts.gated !== true;
    let listener: ((failure: InternalError) => void) | undefined;
    const gates: (() => void)[] = [];
    const stub: EncoderStub = {
        opened:      [],
        started:     [],
        frames:      [],
        imageFrames: [],
        finishes:    [],
        closed:      0,
        release:     () => {
            open = true;
            for(const gate of gates.splice(0)) {
                gate();
            }
        },
        dieIdle: () => {
            listener?.(new InternalError('gif_creator: the GIF encoder failed while trying to wait for the next frame: the GIF worker failed (idle)', {
                tool: 'gif_creator', phase: 'wait for the next frame',
            }));
        },
        api: {
            open: (options) => {
                stub.opened.push(options);
                // Counted per recording, like a real encoder's frames.
                let given = 0;
                let closed = false;
                const take = async (record: () => void, image: boolean): Promise<GifFrameOutcome> => {
                    given += 1;
                    const n = given;
                    if(!open) {
                        await new Promise<void>((resolve) => {
                            gates.push(resolve);
                        });
                    }
                    if(n === opts.failFrame) {
                        throw new InternalError('gif_creator: the GIF encoder failed while trying to decode and add a frame: boom', {
                            tool: 'gif_creator', phase: 'decode and add a frame',
                        });
                    }
                    const fits = opts.fullFrom === undefined || n < opts.fullFrom;
                    if(fits) {
                        record();
                    }
                    const accepted = stub.frames.length + stub.imageFrames.length;
                    const fused = image && opts.fusedMiss === undefined;
                    // The encoder's running count: 7 GIF rows skipped in each fused decode it took.
                    const unchangedRows = fused ? 7 * stub.imageFrames.length : 0;
                    // Four frames with a colour table of their own: two in the carried palette, one in a patched one.
                    const stats = { gifBytes: 1000 * accepted, folded: 0, localPalettes: 4, carriedPalettes: 2, patchedPalettes: 1, unchangedRows };
                    if(!image) {
                        return { fits, stats, decodedBy: 'page' };
                    }
                    return fused
                        ? { fits, stats, decodedBy: 'fused' }
                        : { fits, stats, decodedBy: 'image', fusedMiss: opts.fusedMiss };
                };
                const session: GifEncodeSession = {
                    decodesImages: opts.decodesImages === true,
                    decodePath:    'the stub decodes',
                    start:         (size) => {
                        stub.started.push(size);
                        return Promise.resolve();
                    },
                    addFrame:      async (rgba, atCs) => take(() => stub.frames.push([rgba[0] ?? -1, atCs]), false),
                    addFrameImage: async (image, atCs) => {
                        const tag = await tagOf(image);
                        return take(() => stub.imageFrames.push({ tag, atCs, image }), true);
                    },
                    // Plays from the recording's start to the end asked for, as the real encoder's GIF does.
                    finish: (endCs) => {
                        stub.finishes.push(endCs);
                        return Promise.resolve({ gif: fakeGifBytes(opts.size ?? 20_480), durationCs: endCs });
                    },
                    // Idempotent, like the real session: counted once.
                    close: () => {
                        if(!closed) {
                            closed = true;
                            stub.closed += 1;
                        }
                    },
                    onFailure: (fn) => {
                        listener = fn;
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
    /** Each `decode`: the capture's tag and the size asked for. */
    decoded: [string, number, number][]
}

/**
 * {@link GifFramesApi} stub: `keep` keeps the capture's tag (the text after
 * the PNG header) as the PNG's bytes; `decode` returns pixels whose first byte
 * is the number in the tag, or `rgbaFor`'s pixels.
 */
function makeFramesStub(rgbaFor?: (tag: string, width: number, height: number) => Uint8Array): FramesStub {
    const tags = new WeakMap<Uint8Array, string>();
    const stub: FramesStub = {
        kept:    [],
        decoded: [],
        api:     {
            keep: (dataUrl) => {
                const tag = /frame\d+$/.exec(dataUrl)?.[0] ?? dataUrl;
                stub.kept.push(tag);
                const png = new TextEncoder().encode(tag);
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

type GifHandlerDeps = Parameters<typeof buildGifCreatorHandler>[0];

/** The handler with an encoder stub and a silent log unless `deps` gives its own. */
function gifHandler(deps: GifHandlerDeps): ReturnType<typeof buildGifCreatorHandler> {
    return buildGifCreatorHandler({ encoder: makeEncoderStub().api, frames: makeFramesStub().api, log: () => undefined, ...deps });
}

/** Base64 of `bytes`, by Node's encoder (independent of the one under test). */
function referenceBase64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

describe('gif_creator', () => {
    afterEach(() => {
        resetGifStateForTesting();
    });

    it('start_recording starts the encoder at the recording\'s quality and schedules a periodic capture', async () => {
        const enc = makeEncoderStub();
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
        const result = await handler({ action: 'start_recording', tabId: 1 });
        expect(result.action).toBe('start_recording');
        expect(timer.callbacks).toHaveLength(1);
        expect(enc.opened).toEqual([{ quality: 10, maxBytes: GIF_EXPORT_MAX_BYTES }]);
        // The first capture fixed the GIF's size: the viewport's, in CSS pixels.
        expect(enc.started).toEqual([{ width: 1000, height: 800 }]);
    });

    it('stop_recording clears the timer, finishes the GIF, releases the encoder and reports frameCount', async () => {
        const enc = makeEncoderStub();
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
        await handler({ action: 'start_recording', tabId: 1 });
        // Advance the clock so durationMs is non-zero.
        timer.nowValue = 1500;
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        expect(stopped).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 2, durationMs: 500 });
        expect(timer.cleared.size).toBe(1);
        // The GIF ends at the stop.
        expect(enc.finishes).toEqual([50]);
        expect(enc.closed).toBe(1);
    });

    it('export hands the finished GIF\'s bytes to the app in _gifData', async () => {
        const enc = makeEncoderStub({ size: 20_480 });
        const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer(), encoder: enc.api });
        await handler({ action: 'start_recording', tabId: 1 });
        await handler({ action: 'stop_recording', tabId: 1 });
        const result = await handler({ action: 'export', tabId: 1, download: true, filename: 'demo.gif' });
        expect(result.action).toBe('export');
        expect(result.gifSize).toBe(20_480);
        // The exact encoded bytes, base64: the app decodes and saves them.
        expect(result._gifData).toBe(referenceBase64(fakeGifBytes(20_480)));
        // The filename is the app's to apply (it reads it from the params).
        expect(Object.keys(result).toSorted((a, b) => a.localeCompare(b))).toEqual(['_gifData', 'action', 'durationMs', 'frameCount', 'gifSize', 'tabId']);
        // Every capture went to the encoder, in capture order.
        expect(enc.frames.map(([tag]) => tag)).toEqual([1, 2]);
        expect(result.frameCount).toBe(2);
    });

    it('a second export hands over the same finished GIF without encoding again', async () => {
        const enc = makeEncoderStub({ size: 300 });
        const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer(), encoder: enc.api });
        await handler({ action: 'start_recording', tabId: 1 });
        await handler({ action: 'stop_recording', tabId: 1 });
        const first = await handler({ action: 'export', tabId: 1 });
        const sized = await handler({ action: 'export', tabId: 1, download: false });
        const second = await handler({ action: 'export', tabId: 1 });
        expect(second._gifData).toBe(first._gifData);
        expect(sized.gifSize).toBe(300);
        expect(enc.finishes).toHaveLength(1);
    });

    it('export of a recording still running hands over the GIF so far, and the recording goes on', async () => {
        const enc = makeEncoderStub({ size: 7 });
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
        await handler({ action: 'start_recording', tabId: 1 });
        const early = await handler({ action: 'export', tabId: 1 });
        expect(early._gifData).toBe(referenceBase64(fakeGifBytes(7)));
        expect(early.frameCount).toBe(1);
        setClock(timer, 1200);
        timer.fireOnce();
        await flushMicrotasks();
        const later = await handler({ action: 'export', tabId: 1, download: false });
        expect(later.frameCount).toBe(2);
        expect(timer.cleared.size).toBe(0);
        // Each export finished the GIF at its own moment (0 ms, then 200 ms); the encoder stayed open.
        expect(enc.finishes).toEqual([0, 20]);
        expect(enc.closed).toBe(0);
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        expect(stopped.frameCount).toBe(3);
    });

    it('two exports at once are both served, one after the other', async () => {
        const enc = makeEncoderStub({ gated: true });
        const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer(), encoder: enc.api });
        const starting = handler({ action: 'start_recording', tabId: 1 });
        await flushMicrotasks();
        const started = await starting;
        expect(started.frameCount).toBe(1);
        const exports = Promise.all([
            handler({ action: 'export', tabId: 1, download: false }),
            handler({ action: 'export', tabId: 1, download: false }),
        ]);
        await flushMicrotasks();
        expect(enc.finishes).toEqual([]);
        enc.release();
        const [a, b] = await exports;
        expect([a.gifSize, b.gifSize]).toEqual([20_480, 20_480]);
        expect(enc.finishes).toHaveLength(2);
    });

    it('export with no captured frames rejects invalid_state', async () => {
        const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer() });
        // No start_recording → no recording.
        await expect(handler({ action: 'export', tabId: 1, download: true }))
            .rejects.toBeInstanceOf(InvalidStateError);
    });

    it('export with download:false returns gifSize and no GIF bytes', async () => {
        const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer() });
        await handler({ action: 'start_recording', tabId: 1 });
        await handler({ action: 'stop_recording', tabId: 1 });
        const result = await handler({ action: 'export', tabId: 1, download: false });
        expect(result.gifSize).toBe(20_480);
        expect('_gifData' in result).toBe(false);
    });

    it('the GIF size cap is 50,000,000 bytes, and the encoder is held to it', async () => {
        expect(GIF_EXPORT_MAX_BYTES).toBe(50_000_000);
        const enc = makeEncoderStub();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer(), encoder: enc.api, maxGifBytes: 1234 });
        await handler({ action: 'start_recording', tabId: 1 });
        expect(enc.opened[0]?.maxBytes).toBe(1234);
    });

    it('a GIF over the export cap is not sent: invalid_state, and the size is still reported', async () => {
        const handler = gifHandler({
            browser: makeBrowser(), timerApi: makeTimer(), encoder: makeEncoderStub({ size: 101 }).api, maxGifBytes: 100,
        });
        await handler({ action: 'start_recording', tabId: 1 });
        await handler({ action: 'stop_recording', tabId: 1 });
        const err = await handler({ action: 'export', tabId: 1 }).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(InvalidStateError);
        expect((err as Error).message).toContain('101 bytes, over the 100-byte export limit');
        const sized = await handler({ action: 'export', tabId: 1, download: false });
        expect(sized.gifSize).toBe(101);
        expect(sized.frameCount).toBe(2);
    });

    it('a GIF exactly at the export cap is sent', async () => {
        const handler = gifHandler({
            browser: makeBrowser(), timerApi: makeTimer(), encoder: makeEncoderStub({ size: 100 }).api, maxGifBytes: 100,
        });
        await handler({ action: 'start_recording', tabId: 1 });
        const result = await handler({ action: 'export', tabId: 1 });
        expect(result._gifData).toBe(referenceBase64(fakeGifBytes(100)));
    });

    it('logs one line in the background page when a recording is finished: its captures, decodes, shortcuts, folds, palettes, skips, the finished GIF\'s length, decode path and ticks', async () => {
        const lines: string[] = [];
        const browser = makeBrowser();
        browser.tagFor = n => (n === 2 ? 'frame1' : `frame${n.toString()}`);
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer, log: line => lines.push(line) });
        await handler({ action: 'start_recording', tabId: 1 });
        timer.fireOnce();
        await flushMicrotasks();
        await handler({ action: 'stop_recording', tabId: 1 });
        await flushMicrotasks();
        expect(lines).toEqual([
            'gif_creator: the recording of tab 1 is finished: 3 captures, 2 decoded (0 fused decodes in the WebAssembly capture pass, '
            + '0 GIF rows skipped as unchanged since the capture before in the frames the encoder took, '
            + '2 fallback decodes with the browser\'s decoder), 1 byte-identical to the one before (not decoded), '
            + '0 identical after decoding (folded by the encoder), '
            + '4 local palettes (2 carried from an earlier frame, 1 patched with the colours they lacked, 1 newly made for their frame), '
            + '0 skipped (queue full), GIF 20480 bytes; the stub decodes; '
            // The fake timer does not say where its ticks came from.
            + 'ticks from a timer that does not say its source: 1 fired, 1 started a capture, 0 passed over',
        ]);
    });

    /** The one line logged for a recording, through an encoder stub made with `opts`, of one capture timer tick. */
    async function loggedLine(opts: EncoderStubOpts): Promise<string[]> {
        const lines: string[] = [];
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: makeEncoderStub(opts).api, log: line => lines.push(line) });
        await handler({ action: 'start_recording', tabId: 1 });
        timer.fireOnce();
        await flushMicrotasks();
        await handler({ action: 'stop_recording', tabId: 1 });
        await flushMicrotasks();
        return lines;
    }

    it('logs the captures the worker decoded in the capture pass as fused decodes, and the GIF rows it skipped as unchanged', async () => {
        expect(await loggedLine({ decodesImages: true })).toEqual([
            expect.stringContaining(
                '3 decoded (3 fused decodes in the WebAssembly capture pass, '
                + '21 GIF rows skipped as unchanged since the capture before in the frames the encoder took, '
                + '0 fallback decodes with the browser\'s decoder),'
            ),
        ]);
    });

    it('logs how many captures the capture pass refused, and why it refused the first', async () => {
        expect(await loggedLine({ decodesImages: true, fusedMiss: 'the PNG is damaged or cut short' })).toEqual([
            expect.stringContaining(
                '3 decoded (0 fused decodes in the WebAssembly capture pass, '
                + '0 GIF rows skipped as unchanged since the capture before in the frames the encoder took, '
                + '3 fallback decodes with the browser\'s decoder; the capture pass refused 3, the first because the PNG is damaged or cut short),'
            ),
        ]);
    });

    describe('the encoder', () => {
        it('a missing or broken encoder bundle fails start_recording (not_supported), schedules nothing, and a later start tries again', async () => {
            const enc = makeEncoderStub();
            let refuse = true;
            const open = enc.api.open;
            enc.api.open = async (options) => {
                if(refuse) {
                    throw new NotSupportedError('gif_creator: the GIF encoder is not available in this extension (Worker is unavailable).', {
                        tool: 'gif_creator', action: 'start_recording', requires: 'gif_encoder_bundle',
                    });
                }
                return open(options);
            };
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            await expect(handler({ action: 'start_recording', tabId: 1 })).rejects.toBeInstanceOf(NotSupportedError);
            expect(timer.callbacks).toHaveLength(0);
            expect(browser.captureCalls).toHaveLength(0);
            refuse = false;
            const started = await handler({ action: 'start_recording', tabId: 1 });
            expect(started.frameCount).toBe(1);
        });

        it('the production encoder, in a page with no extension runtime, fails start_recording as not_supported (gif_encoder_bundle)', async () => {
            const handler = buildGifCreatorHandler({ browser: makeBrowser(), timerApi: makeTimer(), log: () => undefined });
            const err = await handler({ action: 'start_recording', tabId: 1 }).catch((error: unknown) => error);
            expect(err).toBeInstanceOf(NotSupportedError);
            expect((err as NotSupportedError).data).toMatchObject({ requires: 'gif_encoder_bundle' });
        });

        it('a failure while recording stops the recording; the next stop_recording and every export fail with it, naming the phase', async () => {
            const enc = makeEncoderStub({ failFrame: 2 });
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            timer.fireOnce();
            await flushMicrotasks();
            // The recording stopped by itself: no more captures are taken.
            expect(timer.cleared.size).toBe(1);
            expect(enc.closed).toBe(1);
            const stopErr = await handler({ action: 'stop_recording', tabId: 1 }).catch((error: unknown) => error);
            expect(stopErr).toBeInstanceOf(InternalError);
            expect((stopErr as InternalError).data).toMatchObject({ phase: 'decode and add a frame' });
            expect((stopErr as Error).message).toContain('boom');
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toThrow('boom');
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toMatchObject({ notStarted: true });
            // A fresh recording works.
            const restarted = await handler({ action: 'start_recording', tabId: 1 });
            expect(restarted.frameCount).toBe(1);
        });

        it('a page-side decode that fails fails the recording, naming the phase', async () => {
            const frames = makeFramesStub((tag) => {
                if(tag === 'frame2') {
                    throw new Error('decode failed');
                }
                return new Uint8Array([1]);
            });
            const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer(), frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            const err = await handler({ action: 'stop_recording', tabId: 1 }).catch((error: unknown) => error);
            expect((err as Error).message).toBe('gif_creator: the recording failed while trying to decode a capture on the background page: decode failed');
        });

        it('stop_recording waits for every capture to reach the encoder before it finishes the GIF and answers', async () => {
            const enc = makeEncoderStub({ gated: true, decodesImages: true });
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            for(const at of [1200, 1400]) {
                setClock(timer, at);
                timer.fireOnce();
                await flushMicrotasks();
            }
            setClock(timer, 1600);
            let answered = false;
            const stopping = handler({ action: 'stop_recording', tabId: 1 }).then((result) => {
                answered = true;
                return result;
            });
            await flushMicrotasks();
            expect(answered).toBe(false);
            expect(enc.finishes).toEqual([]);
            enc.release();
            const stopped = await stopping;
            expect(stopped.frameCount).toBe(4);
            expect(enc.imageFrames.map(f => [f.tag, f.atCs])).toEqual([[1, 0], [2, 20], [3, 40], [4, 60]]);
            expect(enc.finishes).toEqual([60]);
        });
    });

    describe('options.quality', () => {
        it('is read from start_recording, 10 by default, and rejected outside 1-30 before the encoder starts', async () => {
            const enc = makeEncoderStub();
            const handler = gifHandler({ browser: makeBrowser({ tabs: [{ id: 1, windowId: 100 }, { id: 2, windowId: 200 }] }), timerApi: makeTimer(), encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1, options: { quality: 1 } });
            await handler({ action: 'start_recording', tabId: 2 });
            await expect(handler({ action: 'start_recording', tabId: 3, options: { quality: 0 } })).rejects.toBeInstanceOf(InvalidParamsError);
            await expect(handler({ action: 'start_recording', tabId: 3, options: { quality: 31 } })).rejects.toBeInstanceOf(InvalidParamsError);
            expect(enc.opened.map(o => o.quality)).toEqual([1, 10]);
        });

        it('an export asking for another quality gets the GIF as recorded and a note saying why; the same quality or none, no note', async () => {
            const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer() });
            await handler({ action: 'start_recording', tabId: 1, options: { quality: 5 } });
            await handler({ action: 'stop_recording', tabId: 1 });
            const other = await handler({ action: 'export', tabId: 1, download: false, options: { quality: 1 } });
            expect(other.note).toBe('options.quality is fixed when the recording starts (start_recording\'s options); this GIF was encoded at quality 5.');
            expect(other.gifSize).toBe(20_480);
            const same = await handler({ action: 'export', tabId: 1, download: false, options: { quality: 5 } });
            const none = await handler({ action: 'export', tabId: 1, download: false });
            expect('note' in same).toBe(false);
            expect('note' in none).toBe(false);
        });
    });

    describe('captures are kept untouched until the encoder takes them, each with the size it is drawn at', () => {
        /** What the encoder was given: each capture's own pixel size and the size it is drawn at. */
        interface Kept {
            sizes: PixelSizeLike[]
            fits:  PixelSizeLike[]
        }

        /** A recording (the initial frame, one frame per entry of `after` at its capture size and viewport, the final frame), with a worker-decoding encoder. */
        async function record(
            browser: FakeBrowser,
            after: readonly { capture: PixelSizeLike, viewport: Viewport }[] = []
        ): Promise<Kept & { frames: FramesStub }> {
            const frames = makeFramesStub();
            const enc = makeEncoderStub({ decodesImages: true });
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            for(const step of after) {
                browser.captureSize = step.capture;
                browser.viewport = step.viewport;
                timer.fireOnce();
                await flushMicrotasks();
            }
            await handler({ action: 'stop_recording', tabId: 1 });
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

        it('turns each capture into bytes by decoding its base64 text (no fetch), and the background page decodes nothing when the worker can', async () => {
            await withImageFakes({ bitmap: { width: 2000, height: 1600 } }, async (calls) => {
                const timer = makeTimer();
                const encoder = makeEncoderStub({ decodesImages: true });
                const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: encoder.api, frames: undefined });
                await handler({ action: 'start_recording', tabId: 1 });
                for(let i = 0; i < 3; i++) {
                    timer.fireOnce();
                    await flushMicrotasks();
                }
                const stopped = await handler({ action: 'stop_recording', tabId: 1 });
                expect(stopped.frameCount).toBe(5);
                // Each capture's PNG bytes, decoded from its data URL: they start with the PNG signature the recorder read.
                expect(encoder.imageFrames).toHaveLength(5);
                expect(encoder.imageFrames.every(f => f.image.png[0] === 0x89 && f.image.png[1] === 0x50)).toBe(true);
                expect(calls.fetches).toEqual([]);
                expect(calls.bitmaps).toEqual([]);
                expect(calls.canvases).toEqual([]);
                expect(calls.draws).toEqual([]);
                expect(calls.readbacks).toBe(0);
            });
        });

        it('skips a capture whose PNG header cannot be read, as a frame that failed', async () => {
            const browser = makeBrowser();
            browser.tabs.captureVisibleTab = () => Promise.resolve('data:image/png;base64,AAAA');
            const frames = makeFramesStub();
            const handler = gifHandler({ browser, timerApi: makeTimer(), frames: frames.api });
            const started = await handler({ action: 'start_recording', tabId: 1 });
            expect(started.frameCount).toBe(0);
            expect(frames.kept).toEqual([]);
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
        });

        it('reads the viewport once for a recording whose capture size does not change', async () => {
            const browser = makeBrowser();
            const kept = await record(browser, Array.from({ length: 5 }, () => ({ capture: { width: 2000, height: 1600 }, viewport: { width: 1000, height: 800 } })));
            // The first frame, five ticks and the final frame.
            expect(kept.frames.kept).toHaveLength(7);
            expect(browser.viewportReads).toBe(1);
            expect(kept.fits.every(fit => fit.width === 1000 && fit.height === 800)).toBe(true);
        });

        it('does not read the viewport for a stable capture size even when the page\'s size changes (a zoom)', async () => {
            const browser = makeBrowser();
            const kept = await record(browser, [{ capture: { width: 2000, height: 1600 }, viewport: { width: 500, height: 400 } }]);
            expect(browser.viewportReads).toBe(1);
            expect(kept.fits).toEqual(Array.from({ length: 3 }, () => ({ width: 1000, height: 800 })));
        });

        it('reads the viewport again, once, when the capture\'s size (read from its PNG header) changes, and draws the frame fitted inside the GIF\'s size', async () => {
            const browser = makeBrowser();
            // The window was resized to a taller one (500 × 600 CSS pixels at 2×) and stays so.
            const resized = { capture: { width: 1000, height: 1200 }, viewport: { width: 500, height: 600 } };
            const kept = await record(browser, [resized, resized]);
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
            const kept = await record(browser, [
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
            const kept = await record(browser, [{ capture: { width: 1000, height: 800 }, viewport: { width: 500, height: 400 } }]);
            // The first capture (2000 × 1600) is drawn as it is; the next is smaller and is scaled up to it.
            expect(kept.fits).toEqual([{ width: 2000, height: 1600 }, { width: 2000, height: 1600 }, { width: 2000, height: 1600 }]);
        });

        it('starts the GIF at the recording\'s fixed size, and the page decodes every frame at that size, however the window was resized', async () => {
            const enc = makeEncoderStub();
            const browser = makeBrowser();
            const frames = makeFramesStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            browser.captureSize = { width: 1000, height: 1200 };
            browser.viewport = { width: 500, height: 600 };
            timer.fireOnce();
            await flushMicrotasks();
            await handler({ action: 'stop_recording', tabId: 1 });
            expect(enc.started).toEqual([{ width: 1000, height: 800 }]);
            expect(frames.decoded.every(([, w, h]) => w === 1000 && h === 800)).toBe(true);
            expect(frames.decoded).toHaveLength(3);
        });

        it('starts a new recording with a new size', async () => {
            const enc = makeEncoderStub();
            const browser = makeBrowser();
            const handler = gifHandler({ browser, timerApi: makeTimer(), encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            await handler({ action: 'stop_recording', tabId: 1 });
            browser.captureSize = { width: 1000, height: 1200 };
            browser.viewport = { width: 500, height: 600 };
            await handler({ action: 'start_recording', tabId: 1 });
            expect(enc.started).toEqual([{ width: 1000, height: 800 }, { width: 500, height: 600 }]);
        });
    });

    describe('timing and the way to the encoder', () => {
        /** A handler over `browser` with stub frames and encoder, and a timer at 1000 ms. */
        function recorder(enc: EncoderStub, frames = makeFramesStub(), browser = makeBrowser(), maxQueuedBytes?: number): {
            handler: ReturnType<typeof buildGifCreatorHandler>
            timer:   FakeTimer
            frames:  FramesStub
        } {
            const timer = makeTimer();
            return { handler: gifHandler({ browser, timerApi: timer, encoder: enc.api, frames: frames.api, maxQueuedBytes }), timer, frames };
        }

        /** Initial frame at 1000 ms, ticks at the given times, final frame at `stopAt`. */
        async function record(handler: ReturnType<typeof buildGifCreatorHandler>, timer: FakeTimer, ticks: readonly number[], stopAt: number): Promise<Awaited<ReturnType<typeof handler>>> {
            await handler({ action: 'start_recording', tabId: 1 });
            for(const at of ticks) {
                setClock(timer, at);
                timer.fireOnce();
                await flushMicrotasks();
            }
            setClock(timer, stopAt);
            return handler({ action: 'stop_recording', tabId: 1 });
        }

        it('gives each frame its capture time, and ends the GIF at the stop', async () => {
            const enc = makeEncoderStub();
            const { handler, timer } = recorder(enc);
            // A gap from 1400 to 2400 ms (the tab was not active, say) lasts as long in the GIF.
            await record(handler, timer, [1200, 1400, 2400], 2550);
            expect(enc.frames).toEqual([[1, 0], [2, 20], [3, 40], [4, 140], [5, 155]]);
            expect(enc.finishes).toEqual([155]);
        });

        it('with a worker that decodes, sends each capture as it is, and decodes nothing on the page', async () => {
            const enc = makeEncoderStub({ decodesImages: true });
            const { handler, timer, frames } = recorder(enc);
            await record(handler, timer, Array.from({ length: 23 }, (_, i) => 1200 + i * 200), 6000);
            expect(enc.imageFrames.map(f => f.tag)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
            expect(enc.imageFrames.at(-1)?.atCs).toBe(500);
            expect(enc.frames).toEqual([]);
            expect(frames.decoded).toEqual([]);
        });

        it('with a worker that cannot decode, the page decodes each capture once at the GIF\'s size and sends pixels', async () => {
            const enc = makeEncoderStub({ decodesImages: false });
            const { handler, timer, frames } = recorder(enc);
            await record(handler, timer, [1200], 1400);
            expect(enc.imageFrames).toEqual([]);
            expect(enc.frames.map(([tag]) => tag)).toEqual([1, 2, 3]);
            expect(frames.decoded).toEqual([['frame1', 1000, 800], ['frame2', 1000, 800], ['frame3', 1000, 800]]);
        });

        it('does not decode or send a capture byte-identical to the one before; its time stays with the frame before', async () => {
            const enc = makeEncoderStub();
            const browser = makeBrowser();
            // Captures 2 and 3 are the same bytes as capture 1: the page did not change.
            browser.tagFor = n => (n <= 3 ? 'frame1' : `frame${n.toString()}`);
            const { handler, timer, frames } = recorder(enc, makeFramesStub(), browser);
            const stopped = await record(handler, timer, [1200, 1400], 1600);
            expect(frames.kept).toEqual(['frame1', 'frame4']);
            expect(frames.decoded.map(([tag]) => tag)).toEqual(['frame1', 'frame4']);
            expect(enc.frames).toEqual([[1, 0], [4, 60]]);
            expect(stopped.frameCount).toBe(4);
            expect('skippedFrames' in stopped).toBe(false);
        });

        it('skips captures that do not fit in the queue while the encoder is behind, reports how many, and keeps the timing true', async () => {
            const enc = makeEncoderStub({ gated: true });
            // Room for one capture (each stub capture is about 28 bytes).
            const { handler, timer } = recorder(enc, makeFramesStub(), makeBrowser(), 30);
            await handler({ action: 'start_recording', tabId: 1 });
            for(const at of [1200, 1400]) {
                setClock(timer, at);
                timer.fireOnce();
                await flushMicrotasks();
            }
            enc.release();
            await flushMicrotasks();
            setClock(timer, 1600);
            timer.fireOnce();
            await flushMicrotasks();
            setClock(timer, 1800);
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 3, durationMs: 800, skippedFrames: 2 });
            // Frame 1 is shown until capture 4, across the two skipped.
            expect(enc.frames).toEqual([[1, 0], [4, 60], [5, 80]]);
            const exported = await handler({ action: 'export', tabId: 1, download: false });
            expect(exported.skippedFrames).toBe(2);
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
            const handler = gifHandler({ browser, timerApi: timer, encoder: buildWorkerGifEncoder(host), frames: frames.api });
            await record(handler, timer, [1200, 1400], 1550);
            const result = await handler({ action: 'export', tabId: 1 });
            const gif = decodeGif(Buffer.from(result._gifData ?? '', 'base64'));
            expect([gif.width, gif.height]).toEqual([160, 100]);
            expect(gif.loopCount).toBe(0);
            // The final frame, captured at the stop (550 ms), is shown for the shortest delay a GIF frame gets.
            expect(gif.frames.map(f => f.delayCs)).toEqual([20, 20, 15, 2]);
            expect(result.durationMs).toBe(570);
            expect(result.gifSize).toBe(Buffer.from(result._gifData ?? '', 'base64').length);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('encodes with the real encoder and the worker decoding the captures, each once, scaled while decoding', async () => {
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
                const handler = gifHandler({ browser, timerApi: timer, encoder: buildWorkerGifEncoder(host), frames: undefined });
                await record(handler, timer, [1200, 1400], 1550);
                const result = await handler({ action: 'export', tabId: 1 });
                const gif = decodeGif(Buffer.from(result._gifData ?? '', 'base64'));
                expect([gif.width, gif.height]).toEqual([160, 100]);
                // The fakes draw every frame alike: one GIF frame carrying the four delays (20 + 20 + 15 + 2).
                expect(gif.frames.map(f => f.delayCs)).toEqual([57]);
                expect(result.durationMs).toBe(570);
                const decodes = calls.bitmaps.filter(b => b.source === 'blob');
                expect(decodes).toHaveLength(4);
                expect(decodes.every(d => JSON.stringify(d.options) === JSON.stringify({ resizeWidth: 160, resizeHeight: 100, resizeQuality: 'high' }))).toBe(true);
                expect(calls.closed).toBe(calls.made);
            });
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('logs the capture pass\'s refusal of a capture whose fallback decode then failed the recording', async () => {
            const wasm = await gifEncoderWasm();
            await withImageFakes({ bitmap: { width: 320, height: 200 }, decodeFails: true }, async () => {
                const host = {
                    getResourceUrl: (path: string) => path,
                    createWorker:   () => inProcessGifWorker(() => wasm),
                    startTimeout:   fakeTimeouts().startTimeout,
                };
                const png = encodePng(pageFrame(320, 200, 1), 320, 200);
                // The first capture is whole (the capture pass takes it); the second is cut short.
                const frames: GifFramesApi = {
                    keep:   async dataUrl => new Uint8Array(dataUrl.endsWith('frame1') ? png : png.subarray(0, -20)),
                    decode: async () => {
                        throw new Error('the page does not decode here');
                    },
                };
                const browser = makeBrowser({ captureSize: { width: 320, height: 200 } });
                browser.viewport = { width: 160, height: 100 };
                const lines: string[] = [];
                const timer = makeTimer();
                const handler = gifHandler({ browser, timerApi: timer, encoder: buildWorkerGifEncoder(host), frames, log: line => lines.push(line) });
                await handler({ action: 'start_recording', tabId: 1 });
                timer.fireOnce();
                await flushMicrotasks();
                await expect(handler({ action: 'stop_recording', tabId: 1 })).rejects.toThrow('the image could not be decoded');
                expect(lines).toEqual([
                    expect.stringContaining(
                        'failed (gif_creator: the GIF encoder failed while trying to decode and add a frame: gif_creator: could not decode a capture: '
                        + 'the image could not be decoded): 2 captures, 1 decoded (1 fused decodes in the WebAssembly capture pass, '
                        + '0 GIF rows skipped as unchanged since the capture before in the frames the encoder took, '
                        + '0 fallback decodes with the browser\'s decoder; the capture pass refused 1, the first because the PNG is damaged or cut short),'
                    ),
                ]);
            });
        }, GIF_WASM_BUILD_TIMEOUT_MS);
    });

    describe('the GIF covers the whole recording, and plays for durationMs (the real encoder)', () => {
        /** A handler over `browser` with the real encoder in an in-process worker; each capture's pixels are `pageFrame` of its tag's number. */
        async function realHandler(browser: FakeBrowser, timer: FakeTimer, maxGifBytes?: number): Promise<ReturnType<typeof buildGifCreatorHandler>> {
            const wasm = await gifEncoderWasm();
            const host = {
                getResourceUrl: (path: string) => path,
                createWorker:   () => inProcessGifWorker(() => wasm),
                startTimeout:   fakeTimeouts().startTimeout,
            };
            const frames = makeFramesStub((tag, width, height) => pageFrame(width, height, Number(/\d+/.exec(tag)?.[0] ?? 0)));
            return gifHandler({ browser, timerApi: timer, encoder: buildWorkerGifEncoder(host), frames: frames.api, maxGifBytes });
        }

        /** A small page: 320 × 200 captures of a 160 × 100 viewport. */
        function smallBrowser(): FakeBrowser {
            const browser = makeBrowser({ captureSize: { width: 320, height: 200 } });
            browser.viewport = { width: 160, height: 100 };
            return browser;
        }

        /** Interval ticks every 200 ms from `from` to `to` ms on the clock, each run to its end. */
        async function ticks(timer: FakeTimer, from: number, to: number): Promise<void> {
            for(let at = from; at <= to; at += 200) {
                setClock(timer, at);
                timer.fireOnce();
                await flushMicrotasks();
            }
        }

        /** The exported GIF's playing time: the sum of its frames' delays, in ms. */
        function playedMs(result: Awaited<ReturnType<ReturnType<typeof buildGifCreatorHandler>>>): number {
            const gif = decodeGif(Buffer.from(result._gifData ?? '', 'base64'));
            return 10 * gif.frames.reduce((sum, frame) => sum + frame.delayCs, 0);
        }

        /** Stop at `stopAt` on the clock and export: the two results. */
        async function stopAndExport(handler: ReturnType<typeof buildGifCreatorHandler>, timer: FakeTimer, stopAt: number): Promise<[GifResult, GifResult]> {
            setClock(timer, stopAt);
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            return [stopped, await handler({ action: 'export', tabId: 1 })];
        }

        type GifResult = Awaited<ReturnType<ReturnType<typeof buildGifCreatorHandler>>>;

        it('the tab not active for the second half: the last frame is held to the stop, and the time is uncapturedMs', async () => {
            const browser = smallBrowser();
            const timer = makeTimer();
            const handler = await realHandler(browser, timer);
            await handler({ action: 'start_recording', tabId: 1 });
            await ticks(timer, 1200, 3000);
            // Another tab was selected in the window: from the tick at 2200 ms on, nothing is captured.
            browser.tabList[0] = { id: 1, windowId: 100, active: false };
            await ticks(timer, 3200, 4800);
            const [stopped, exported] = await stopAndExport(handler, timer, 5000);
            expect(stopped).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 11, durationMs: 4000, uncapturedMs: 1800 });
            expect(exported).toMatchObject({ frameCount: 11, durationMs: 4000, uncapturedMs: 1800 });
            expect(playedMs(exported)).toBe(4000);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('the tab not active for the first half of a still page: the GIF starts at the start, shown as its first frame', async () => {
            const browser = smallBrowser();
            browser.tagFor = () => 'frame1';
            browser.tabList[0] = { id: 1, windowId: 100, active: false };
            const timer = makeTimer();
            const handler = await realHandler(browser, timer);
            expect(await handler({ action: 'start_recording', tabId: 1 })).toMatchObject({ frameCount: 0, durationMs: 0 });
            await ticks(timer, 1200, 2800);
            browser.tabList[0] = { id: 1, windowId: 100, active: true };
            await ticks(timer, 3000, 4800);
            const [stopped, exported] = await stopAndExport(handler, timer, 5000);
            // 10 ticks from 3000 ms and the final frame; nothing captured from the start to the tick at 3000 ms (2000 ms in).
            expect(stopped).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 11, durationMs: 4000, uncapturedMs: 2000 });
            expect(playedMs(exported)).toBe(4000);
            expect(decodeGif(Buffer.from(exported._gifData ?? '', 'base64')).frames.map(f => f.delayCs)).toEqual([400]);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('captures failing for the second half: the last frame is held to the stop', async () => {
            const browser = smallBrowser();
            const timer = makeTimer();
            const handler = await realHandler(browser, timer);
            await handler({ action: 'start_recording', tabId: 1 });
            await ticks(timer, 1200, 3000);
            browser.captureMode = 'fail';
            await ticks(timer, 3200, 4800);
            const [stopped, exported] = await stopAndExport(handler, timer, 5000);
            expect(stopped).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 11, durationMs: 4000, uncapturedMs: 1800 });
            expect(playedMs(exported)).toBe(4000);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('a capture the browser never answers, outstanding at the stop: no frame after it, the last one held to the stop', async () => {
            const browser = smallBrowser();
            const timer = makeTimer();
            const handler = await realHandler(browser, timer);
            await handler({ action: 'start_recording', tabId: 1 });
            await ticks(timer, 1200, 3000);
            browser.captureMode = 'hang';
            // The tick at 3200 ms starts a capture that never answers; the later ticks take none beside it.
            await ticks(timer, 3200, 4800);
            expect(browser.captureCalls).toHaveLength(12);
            setClock(timer, 5000);
            const stopping = handler({ action: 'stop_recording', tabId: 1 });
            await flushMicrotasks();
            // Its wait, and the stop's wait for it, run out.
            timer.expireTimeouts();
            const stopped = await stopping;
            expect(browser.captureCalls).toHaveLength(12);
            expect(stopped).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 11, durationMs: 4000, uncapturedMs: 1800 });
            const exported = await handler({ action: 'export', tabId: 1 });
            expect(playedMs(exported)).toBe(4000);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('every capture after the first byte-identical: one image, held for the whole recording', async () => {
            const browser = smallBrowser();
            browser.tagFor = () => 'frame1';
            const timer = makeTimer();
            const handler = await realHandler(browser, timer);
            await handler({ action: 'start_recording', tabId: 1 });
            await ticks(timer, 1200, 4800);
            const [stopped, exported] = await stopAndExport(handler, timer, 5000);
            expect(stopped).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 21, durationMs: 4000 });
            expect(decodeGif(Buffer.from(exported._gifData ?? '', 'base64')).frames.map(f => f.delayCs)).toEqual([400]);
            expect(playedMs(exported)).toBe(exported.durationMs);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('an export while recording ends at its moment; the stopped recording\'s at the stop', async () => {
            const browser = smallBrowser();
            const timer = makeTimer();
            const handler = await realHandler(browser, timer);
            await handler({ action: 'start_recording', tabId: 1 });
            await ticks(timer, 1200, 3000);
            setClock(timer, 3100);
            const running = await handler({ action: 'export', tabId: 1 });
            expect(running).toMatchObject({ frameCount: 11, durationMs: 2100 });
            expect(playedMs(running)).toBe(2100);
            await ticks(timer, 3200, 3800);
            const [stopped, exported] = await stopAndExport(handler, timer, 4000);
            // The final frame, captured at the stop, changed the page: the encoder shows it for its shortest delay, 20 ms.
            expect(stopped).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 16, durationMs: 3020 });
            expect(playedMs(exported)).toBe(3020);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('a GIF the size cap ended plays to the refused capture, and durationMs says so', async () => {
            const browser = smallBrowser();
            const timer = makeTimer();
            // Room for the first frame and little more.
            const probe = await realHandler(smallBrowser(), makeTimer());
            await probe({ action: 'start_recording', tabId: 1 });
            const first = await probe({ action: 'export', tabId: 1, download: false });
            resetGifStateForTesting();
            const handler = await realHandler(browser, timer, (first.gifSize ?? 0) + 120);
            await handler({ action: 'start_recording', tabId: 1 });
            await ticks(timer, 1200, 1600);
            const [stopped, exported] = await stopAndExport(handler, timer, 2000);
            // The capture at 200 ms was refused: the GIF is the first frame, shown until then.
            expect(stopped).toMatchObject({ frameCount: 1, durationMs: 200, stoppedBy: 'max_gif_bytes' });
            expect(playedMs(exported)).toBe(200);
        }, GIF_WASM_BUILD_TIMEOUT_MS);
    });

    describe('the GIF size cap', () => {
        it('stops the recording when the encoder refuses a frame, and says so in stop_recording and export', async () => {
            const enc = makeEncoderStub({ fullFrom: 2 });
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            setClock(timer, 1200);
            timer.fireOnce();
            await flushMicrotasks();
            expect(timer.cleared.size).toBe(1);
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toEqual({
                tabId: 1, action: 'stop_recording', frameCount: 1, durationMs: 200, stoppedBy: 'max_gif_bytes', limit: GIF_EXPORT_MAX_BYTES,
            });
            // The GIF ends when the frame that did not fit was captured.
            expect(enc.finishes).toEqual([20]);
            // No final frame: the recording had already stopped.
            expect(enc.frames).toHaveLength(1);
            const exported = await handler({ action: 'export', tabId: 1, download: false });
            expect(exported).toMatchObject({ stoppedBy: 'max_gif_bytes', limit: GIF_EXPORT_MAX_BYTES });
            // Reported to the first stop only: the second is the no-op it always was.
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toEqual({
                tabId: 1, action: 'stop_recording', frameCount: 0, durationMs: 0, notStarted: true,
            });
            // A fresh recording the caller stops, whose GIF fits, carries no reason.
            const roomy = gifHandler({ browser: makeBrowser(), timerApi: timer });
            await roomy({ action: 'start_recording', tabId: 1 });
            const explicit = await roomy({ action: 'stop_recording', tabId: 1 });
            expect('stoppedBy' in explicit).toBe(false);
            expect('limit' in explicit).toBe(false);
        });

        it('says so too when the frame that did not fit was still queued when the caller stopped', async () => {
            const enc = makeEncoderStub({ fullFrom: 2, gated: true });
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            setClock(timer, 1200);
            timer.fireOnce();
            await flushMicrotasks();
            setClock(timer, 1400);
            const stopping = handler({ action: 'stop_recording', tabId: 1 });
            await flushMicrotasks();
            enc.release();
            const stopped = await stopping;
            // The GIF ends where the refused capture was taken (200 ms), and plays that long.
            expect(stopped).toEqual({
                tabId: 1, action: 'stop_recording', frameCount: 1, durationMs: 200, stoppedBy: 'max_gif_bytes', limit: GIF_EXPORT_MAX_BYTES,
            });
            expect(enc.finishes).toEqual([20]);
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
        const handler = gifHandler({ browser, timerApi: timer, frames: frames.api });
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

    it('clear drops the per-tab state and releases the encoder', async () => {
        const enc = makeEncoderStub();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer(), encoder: enc.api });
        await handler({ action: 'start_recording', tabId: 1 });
        const cleared = await handler({ action: 'clear', tabId: 1 });
        expect(cleared).toEqual({ tabId: 1, action: 'clear', frameCount: 0, durationMs: 0 });
        expect(enc.closed).toBe(1);
        await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
    });

    it('L-05: double start_recording returns alreadyRecording:true with prior session state', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        // Lock the clock at 0 BEFORE the first start so durationMs math is
        // monotonic — makeTimer's default is 1000, which makes a follow-up
        // `nowValue = …` look like a clock rewind unless we anchor it.
        timer.nowValue = 0;
        const handler = gifHandler({ browser, timerApi: timer });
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
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer });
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
        // A caller that issues stop twice (e.g. a retry of a stop that
        // appeared to time out at the IPC layer) must not see the SECOND stop
        // return the FIRST stop's `frameCount` and `durationMs`: the second
        // call is a no-op against already-stopped state.
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer });
        await handler({ action: 'start_recording', tabId: 1 });
        // Fire one tick so the first stop reports a non-zero frameCount/durationMs.
        timer.fireOnce();
        await flushMicrotasks();
        timer.nowValue = 1500;
        const first = await handler({ action: 'stop_recording', tabId: 1 });
        // Sanity: first stop is a real stop, not a no-op.
        expect(first.notStarted).toBeUndefined();
        expect(first.frameCount).toBeGreaterThan(0);
        expect(first.durationMs).toBeGreaterThan(0);
        // Second stop: state slot still exists in the map (the GIF kept for a
        // potential export), but `recording === false`. Must NOT return the
        // first stop's frame/duration counts.
        const second = await handler({ action: 'stop_recording', tabId: 1 });
        expect(second).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 0, durationMs: 0, notStarted: true });
        // No additional clearInterval call from the second stop.
        expect(timer.cleared.size).toBe(1);
    });

    it('throws TabNotFoundError when start_recording targets a missing tab, and starts no encoder', async () => {
        const enc = makeEncoderStub();
        const handler = gifHandler({ browser: makeBrowser({ tabs: [{ id: 5, windowId: 50 }] }), timerApi: makeTimer(), encoder: enc.api });
        await expect(handler({ action: 'start_recording', tabId: 99 }))
            .rejects.toBeInstanceOf(TabNotFoundError);
        expect(enc.opened).toEqual([]);
    });

    it('throws InvalidParamsError for an unknown action', async () => {
        const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer() });
        await expect(handler({ action: 'bogus', tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('start_recording captures the initial frame immediately AND schedules the interval', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer });
        const result = await handler({ action: 'start_recording', tabId: 1 });
        expect(result.action).toBe('start_recording');
        // The initial capture runs between the encoder's start and
        // setInterval, so both side-effects are observable after the await.
        expect(browser.captureCalls).toHaveLength(1);
        expect(browser.captureCalls[0]?.windowId).toBe(100);
        expect(browser.captureCalls[0]?.format).toBe('png');
        expect(result.frameCount).toBe(1);
        expect(timer.callbacks).toHaveLength(1);
    });

    it('stop_recording captures the final frame immediately before finishing', async () => {
        const browser = makeBrowser();
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer });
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
    });

    it('start_recording still starts when the initial captureVisibleTab fails', async () => {
        const browser = makeBrowser({ captureFailsFirstOnly: true });
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer });
        const result = await handler({ action: 'start_recording', tabId: 1 });
        expect(result.action).toBe('start_recording');
        // The capture was attempted but failed; the loop is still scheduled.
        expect(browser.captureCalls).toHaveLength(1);
        expect(result.frameCount).toBe(0);
        expect(timer.callbacks).toHaveLength(1);
    });

    it('stop_recording still stops when the final captureVisibleTab fails', async () => {
        // Capture call 2 (the final one) fails.
        const browser = makeBrowser({ captureFailsOnNthCall: 2 });
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer });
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
        // `start_recording` claims the slot pre-await and then awaits
        // `tabs.get`. If `clear` runs during that await it deletes the map
        // entry; without an ownership re-check the orphaned `state` reference
        // would still get `setInterval` scheduled and nobody would ever clear
        // it. A success-shaped envelope would lie to the caller, so the start
        // throws `InvalidStateError`.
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
        const enc = makeEncoderStub();
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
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
        // CRITICAL: NO interval was scheduled, and no encoder was even opened.
        expect(timer.callbacks).toHaveLength(0);
        expect(enc.opened).toEqual([]);
        // No captureVisibleTab calls should have happened — the ownership
        // check bails before the initial-frame capture.
        expect(captureCalls).toHaveLength(0);
    });

    it('start_recording REJECTS with InvalidStateError when clear races during the initial captureVisibleTab await', async () => {
        // Variant of the above: even after `tabs.get` resolves, the initial
        // captureVisibleTab is awaited; a `clear` during THAT await must
        // also be detected before the interval is scheduled — and the
        // start_recording call must reject with `InvalidStateError`, not
        // return a success-shaped envelope.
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
        const enc = makeEncoderStub();
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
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
        resolveCapture(pngDataUrl(2000, 1600, 'frame1'));
        const settled = await startSettled;
        expect(settled.ok).toBe(false);
        if(!settled.ok) {
            expect(settled.err).toBeInstanceOf(InvalidStateError);
            expect((settled.err as Error).message).toMatch(/canceled by a concurrent/);
        }
        // The initial frame WAS attempted (capture started before clear)
        // but the post-capture ownership check throws instead of offering it.
        expect(captureInvoked).toBe(1);
        expect(enc.closed).toBe(1);
        // CRITICAL: NO interval is registered.
        expect(timer.callbacks).toHaveLength(0);
    });

    it('start_recording REJECTS with InvalidStateError when a fresh start_recording races (state-replacement)', async () => {
        // A concurrent clear-then-start during the initial capture replaces
        // the map entry; the original start's ownership check throws
        // InvalidStateError so its caller knows the start was canceled.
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
                    return Promise.resolve(pngDataUrl(2000, 1600, `frame${captureWindowIds.length.toString()}`));
                },
            },
        };
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer });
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
        if(resolveCapture === undefined) {
            throw new Error('precondition: capture resolver not captured');
        }
        resolveCapture(pngDataUrl(2000, 1600, 'frame1'));
        const settled = await start1Settled;
        expect(settled.ok).toBe(false);
        if(!settled.ok) {
            expect(settled.err).toBeInstanceOf(InvalidStateError);
        }
        // Call 2 must have succeeded.
        const start2Result = await start2;
        expect(start2Result.action).toBe('start_recording');
    });

    it('concurrent start_recording calls share the in-flight setup promise', async () => {
        // start_recording sets `state.recording = true` BEFORE awaiting
        // `tabs.get`. A second start_recording arriving during that await
        // attaches to the first's `inFlightStart` promise, so when the first
        // rejects with TabNotFoundError the second sees the same rejection
        // and its caller knows nothing was started.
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
        const handler = gifHandler({ browser, timerApi: timer });
        type Settlement = { ok: true, value: unknown } | { ok: false, err: unknown };
        const settle = (p: Promise<unknown>): Promise<Settlement> => p
            .then((value): Settlement => ({ ok: true, value }))
            .catch((err: unknown): Settlement => ({ ok: false, err }));
        // Call 1 — will block on the deferred tabs.get.
        const call1 = settle(handler({ action: 'start_recording', tabId: 1 }));
        await Promise.resolve();
        // Call 2 — concurrent. MUST attach to Call 1's promise.
        const call2 = settle(handler({ action: 'start_recording', tabId: 1 }));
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
        // NO interval was scheduled.
        expect(timer.callbacks).toHaveLength(0);
    });

    it('concurrent start_recording calls share the in-flight setup promise on success too', async () => {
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
        const enc = makeEncoderStub();
        const timer = makeTimer();
        const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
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
        // Exactly ONE interval was scheduled, and one encoder started.
        expect(timer.callbacks).toHaveLength(1);
        expect(enc.opened).toHaveLength(1);
    });

    it('auto-stops the recording when frames reaches MAX_FRAMES', async () => {
        // If a recording is left running long enough to hit the frame cap,
        // the next interval tick must clear the timer and flip
        // `recording = false` instead of capturing another frame; the GIF so
        // far is kept for a subsequent stop_recording.
        //
        // Driving the interval until the cap fires proves the guard runs at
        // the top of the callback as designed.
        const enc = makeEncoderStub();
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
        await handler({ action: 'start_recording', tabId: 1 });
        await flushMicrotasks();
        let ticks = 0;
        const maxTicks = MAX_FRAMES + 10; // safety bound; should fire well before this
        while(timer.cleared.size === 0 && ticks < maxTicks) {
            timer.fireOnce();
            // Drain the frame capture (active check, capture, re-check, offer).
            await flushMicrotasks();
            ticks += 1;
        }
        expect(timer.cleared.size).toBe(1);
        // Saturated to the cap (initial frame + (MAX_FRAMES - 1) interval
        // captures; the auto-stop tick bailed before its own capture).
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        expect(stopped.frameCount).toBe(MAX_FRAMES);
        expect(stopped).toMatchObject({ stoppedBy: 'max_frames', limit: MAX_FRAMES });
        expect(enc.frames).toHaveLength(MAX_FRAMES);
        // No EXTRA timer.clearInterval call from stop_recording.
        expect(timer.cleared.size).toBe(1);
        // Auto-stop must not block a follow-up start.
        const restarted = await handler({ action: 'start_recording', tabId: 1 });
        expect(restarted.action).toBe('start_recording');
    });

    it('auto-stops the recording when wall-clock duration reaches MAX_RECORDING_MS', async () => {
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer });
        // start_recording sets `state.startTime = timer.now()` to 1000.
        await handler({ action: 'start_recording', tabId: 1 });
        await flushMicrotasks();
        // Advance wall-clock past the ceiling.
        timer.nowValue = 1000 + MAX_RECORDING_MS + 1;
        // The next interval tick observes `now - startTime > MAX_RECORDING_MS` and tears down.
        timer.fireOnce();
        expect(timer.cleared.size).toBe(1);
        // stop_recording short-circuits — no extra capture.
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        expect(stopped.frameCount).toBe(1);
        expect(stopped.durationMs).toBeGreaterThanOrEqual(MAX_RECORDING_MS);
        expect(stopped).toMatchObject({ stoppedBy: 'max_duration', limit: MAX_RECORDING_MS });
    });

    it('start_recording after auto-stop is a clean slate', async () => {
        // The auto-stop keeps the GIF and pausedMs for a follow-up
        // stop_recording/export; a fresh start_recording must not carry them
        // into the new recording.
        const enc = makeEncoderStub();
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
        await handler({ action: 'start_recording', tabId: 1 });
        await flushMicrotasks();
        timer.nowValue = 1000 + MAX_RECORDING_MS + 1;
        timer.fireOnce();
        expect(timer.cleared.size).toBe(1);
        // Advance the clock so the prior session's pausedMs would be huge if leaked.
        timer.nowValue += 5000;
        const restarted = await handler({ action: 'start_recording', tabId: 1 });
        expect(restarted.frameCount).toBe(1);
        expect(restarted.durationMs).toBe(0);
        // The previous recording's encoder was released; the new one has its own.
        expect(enc.opened).toHaveLength(2);
        expect(enc.closed).toBe(1);
    });

    it('start_recording after stop_recording is a clean slate', async () => {
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer });
        await handler({ action: 'start_recording', tabId: 1 });
        timer.fireOnce();
        await flushMicrotasks();
        timer.nowValue = 1500;
        const stopped = await handler({ action: 'stop_recording', tabId: 1 });
        // Initial + interval-tick + final-frame = 3 frames.
        expect(stopped.frameCount).toBe(3);
        expect(stopped.durationMs).toBeGreaterThanOrEqual(500);
        timer.nowValue = 2000;
        const restarted = await handler({ action: 'start_recording', tabId: 1 });
        expect(restarted.frameCount).toBe(1);
        expect(restarted.durationMs).toBe(0);
    });

    it('dropTabFromGifState clears the timer, releases the encoder and drops the entry when the tab closes mid-recording', async () => {
        const enc = makeEncoderStub();
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
        await handler({ action: 'start_recording', tabId: 1 });
        expect(timer.callbacks).toHaveLength(1);
        expect(timer.cleared.size).toBe(0);

        // Through the timer API that started the timer, the only one that can clear it.
        dropTabFromGifState(1);

        expect([...timer.cleared]).toEqual([1]);
        expect(enc.closed).toBe(1);
        // The entry is gone: stop and export find no recording.
        expect(await handler({ action: 'stop_recording', tabId: 1 })).toMatchObject({ notStarted: true });
        await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
    });

    it('dropTabFromGifState is a no-op against an unknown tab', () => {
        const timer = makeTimer();
        gifHandler({ browser: makeBrowser(), timerApi: timer });
        // Should not throw.
        dropTabFromGifState(99_999);
        expect(timer.cleared.size).toBe(0);
    });

    describe('clears a recording\'s timer through the timer API that started it, whoever ends the recording', () => {
        it('resetGifStateForTesting, which knows no timer API of its own', async () => {
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer });
            await handler({ action: 'start_recording', tabId: 1 });
            expect(timer.callbacks).toHaveLength(1);
            resetGifStateForTesting();
            expect([...timer.cleared]).toEqual([1]);
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toMatchObject({ notStarted: true });
        });

        it('a clear or a stop_recording that comes through another handler, with another timer API', async () => {
            for(const action of ['clear', 'stop_recording'] as const) {
                resetGifStateForTesting();
                const own = makeTimer();
                const other = makeTimer();
                const recorder = gifHandler({ browser: makeBrowser(), timerApi: own });
                const ender = gifHandler({ browser: makeBrowser(), timerApi: other });
                await recorder({ action: 'start_recording', tabId: 1 });
                await ender({ action, tabId: 1 });
                expect([...own.cleared]).toEqual([1]);
                expect(other.cleared.size).toBe(0);
            }
        });
    });

    describe('nothing diagnostic changes how a recording ends', () => {
        it('a tick source that throws: the stop reports the recording, its timer is cleared, its encoder released, a later export hands over the GIF, and the line says no source', async () => {
            const timer = makeTimer();
            const api: GifTimerApi = {
                ...timer,
                tickSource: () => {
                    throw new Error('the tick source failed');
                },
            };
            const enc = makeEncoderStub();
            const lines: string[] = [];
            const handler = gifHandler({ browser: makeBrowser(), timerApi: api, encoder: enc.api, log: line => lines.push(line) });
            await handler({ action: 'start_recording', tabId: 1 });
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toMatchObject({ action: 'stop_recording', frameCount: 2 });
            expect([...timer.cleared]).toEqual([1]);
            expect(enc.closed).toBe(1);
            expect(await handler({ action: 'export', tabId: 1 })).toMatchObject({ action: 'export', frameCount: 2 });
            expect(lines).toHaveLength(1);
            expect(lines[0]).toEndWith('; ticks from a timer that does not say its source: 0 fired, 0 started a capture, 0 passed over');
        });

        it('a log sink that throws: the stop reports the recording, its timer is cleared, its encoder released, and a later export hands over the GIF', async () => {
            const timer = makeTimer();
            const enc = makeEncoderStub();
            let logged = 0;
            const handler = gifHandler({
                browser:  makeBrowser(),
                timerApi: timer,
                encoder:  enc.api,
                log:      () => {
                    logged += 1;
                    throw new Error('the log sink failed');
                },
            });
            await handler({ action: 'start_recording', tabId: 1 });
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toMatchObject({ action: 'stop_recording', frameCount: 2 });
            expect(logged).toBe(1);
            expect([...timer.cleared]).toEqual([1]);
            expect(enc.closed).toBe(1);
            expect(await handler({ action: 'export', tabId: 1 })).toMatchObject({ action: 'export', frameCount: 2 });
        });
    });

    it('start_recording rejects with InvalidStateError when MAX_GIF_TABS is reached and every slot is recording', async () => {
        // Filling every slot with an active recording exhausts the cap without
        // leaving anything to evict — the next start must reject so the model
        // doesn't accrete state unboundedly under a buggy `tabId++` loop.
        const tabs = Array.from({ length: MAX_GIF_TABS }, (_, i) => ({ id: i + 1, windowId: 100 + i }));
        const timer = makeTimer();
        const handler = gifHandler({ browser: makeBrowser({ tabs }), timerApi: timer });
        for(const tab of tabs) {
            await handler({ action: 'start_recording', tabId: tab.id });
        }
        expect(timer.callbacks).toHaveLength(MAX_GIF_TABS);
        const overflowHandler = gifHandler({ browser: makeBrowser({ tabs: [{ id: MAX_GIF_TABS + 1, windowId: 999 }] }), timerApi: timer });
        await expect(overflowHandler({ action: 'start_recording', tabId: MAX_GIF_TABS + 1 }))
            .rejects.toBeInstanceOf(InvalidStateError);
    });

    it('start_recording evicts an idle slot when MAX_GIF_TABS is reached and at least one entry is non-recording', async () => {
        const tabs = Array.from({ length: MAX_GIF_TABS + 1 }, (_, i) => ({ id: i + 1, windowId: 100 + i }));
        const handler = gifHandler({ browser: makeBrowser({ tabs }), timerApi: makeTimer() });
        for(let i = 1; i <= MAX_GIF_TABS; i++) {
            await handler({ action: 'start_recording', tabId: i });
        }
        await handler({ action: 'stop_recording', tabId: 1 });
        // The eviction recycles tab 1's slot, and its GIF goes with it.
        const result = await handler({ action: 'start_recording', tabId: MAX_GIF_TABS + 1 });
        expect(result.action).toBe('start_recording');
        await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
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
            const handler = gifHandler({ browser, timerApi: timer });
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
            const handler = gifHandler({ browser, timerApi: timer });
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
            const handler = gifHandler({ browser, timerApi: timer });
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
            const handler = gifHandler({ browser, timerApi: makeTimer() });
            await handler({ action: 'start_recording', tabId: 1 });
            recordedTab(browser).active = false;
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped.frameCount).toBe(1);
            expect(browser.captureCalls).toHaveLength(1);
        });

        it('a tab moved to another window is captured in the window it is now active in', async () => {
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer });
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
            const handler = gifHandler({ browser, timerApi: timer });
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

    describe('one recording at a time: stops, starts and late work', () => {
        /** Hold the browser's capture number `n` (1-based, of the whole test) until the returned function is called (never, for a capture that hangs). */
        function holdCapture(browser: FakeBrowser, n: number): () => void {
            const original = browser.tabs.captureVisibleTab.bind(browser.tabs);
            let release: () => void = () => undefined;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            browser.tabs.captureVisibleTab = async (windowId, options) => {
                const result = original(windowId, options);
                if(browser.captureCalls.length === n) {
                    await gate;
                }
                return result;
            };
            return release;
        }

        /** Hold `keep` of the capture tagged `tag` until the returned function is called. */
        /** A promise that never settles: a browser call that never answers. */
        function neverSettles<T>(): Promise<T> {
            return new Promise<T>(() => {
                // Never resolved nor rejected.
            });
        }

        function holdKeep(frames: FramesStub, tag: string): () => void {
            const original = frames.api.keep;
            let release: () => void = () => undefined;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            frames.api.keep = async (dataUrl) => {
                if(dataUrl.endsWith(tag)) {
                    await gate;
                }
                return original(dataUrl);
            };
            return release;
        }

        it('a stop waiting for its final capture never stops the recording started after it; concurrent stops share one stop', async () => {
            const browser = makeBrowser();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            const releaseFinal = holdCapture(browser, 2);
            setClock(timer, 1400);
            // The stop's final capture is the browser's second.
            const first = handler({ action: 'stop_recording', tabId: 1 });
            await flushMicrotasks();
            const second = handler({ action: 'stop_recording', tabId: 1 });
            let restarted = false;
            const start = handler({ action: 'start_recording', tabId: 1 }).then((result) => {
                restarted = true;
                return result;
            });
            // A tick of the stopping recording, past its duration cap, does nothing: it has left `recording`.
            setClock(timer, 1000 + MAX_RECORDING_MS + 1);
            timer.fireOnce();
            await flushMicrotasks();
            // The start waits for the stop.
            expect(restarted).toBe(false);
            expect(browser.captureCalls).toHaveLength(2);
            releaseFinal();
            const [a, b] = await Promise.all([first, second]);
            expect(a).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 2, durationMs: 400 });
            expect(b).toEqual(a);
            expect(enc.finishes).toEqual([40]);
            const started = await start;
            expect(started).toMatchObject({ frameCount: 1, durationMs: 0 });
            expect('alreadyRecording' in started).toBe(false);
            // The new recording records: its own stop reports it.
            expect(timer.callbacks).toHaveLength(2);
            expect(timer.cleared).toEqual(new Set([1]));
            const stoppedAgain = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stoppedAgain.notStarted).toBeUndefined();
            expect(stoppedAgain.frameCount).toBe(2);
        });

        it('an export of a running recording is a snapshot: its counts and duration are those of the moment it was asked for', async () => {
            const enc = makeEncoderStub({ gated: true });
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            const exported = handler({ action: 'export', tabId: 1, download: false });
            setClock(timer, 2000);
            timer.fireOnce();
            await flushMicrotasks();
            enc.release();
            expect(await exported).toEqual({ tabId: 1, action: 'export', frameCount: 1, durationMs: 0, gifSize: 20_480 });
            // The GIF ends at the export's moment.
            expect(enc.finishes).toEqual([0]);
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toMatchObject({ frameCount: 3, durationMs: 1000 });
        });

        it('a stop whose capture in progress never answers ends after the browser-wait deadline, with no final frame beside it', async () => {
            const browser = makeBrowser();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            holdCapture(browser, 2);
            setClock(timer, 1200);
            timer.fireOnce();
            await flushMicrotasks();
            let answered = false;
            const stopping = handler({ action: 'stop_recording', tabId: 1 }).then((result) => {
                answered = true;
                return result;
            });
            await flushMicrotasks();
            expect(answered).toBe(false);
            // The capture's own deadline and the stop's wait for it are pending; the stop's runs out first.
            expect(timer.pending()).toBe(2);
            timer.expireNewest();
            expect(await stopping).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 1, durationMs: 200 });
            expect(browser.captureCalls).toHaveLength(2);
            expect(enc.closed).toBe(1);
            // The capture's own deadline runs out later: nothing changes.
            timer.expireTimeouts();
            await flushMicrotasks();
            expect(enc.frames).toHaveLength(1);
            // The tab is free for a new recording.
            const restarted = await handler({ action: 'start_recording', tabId: 1 });
            expect(restarted.frameCount).toBe(1);
        });

        it('counts in its log line a tick that fires while a capture is in flight as passed over', async () => {
            const lines: string[] = [];
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, log: line => lines.push(line) });
            // The recording starts at 1000 on the injected clock; its first capture is taken at once.
            await handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            const release = holdCapture(browser, 2);
            setClock(timer, 1200);
            timer.fireOnce();
            await flushMicrotasks();
            // Two ticks while the second capture is in flight: neither starts one.
            setClock(timer, 1400);
            timer.fireOnce();
            await flushMicrotasks();
            setClock(timer, 1600);
            timer.fireOnce();
            await flushMicrotasks();
            expect(browser.captureCalls).toHaveLength(2);
            setClock(timer, 1650);
            release();
            await flushMicrotasks();
            setClock(timer, 1700);
            timer.fireOnce();
            await flushMicrotasks();
            setClock(timer, 1800);
            await handler({ action: 'stop_recording', tabId: 1 });
            await flushMicrotasks();
            expect(lines).toHaveLength(1);
            expect(lines[0]).toEndWith('; ticks from a timer that does not say its source: 4 fired, 2 started a capture, 2 passed over');
        });

        it('counts in its log line a tick passed over because the browser\'s capture call is unanswered although no capture is in flight', async () => {
            const lines: string[] = [];
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, log: line => lines.push(line) });
            await handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            holdCapture(browser, 2);
            setClock(timer, 1200);
            timer.fireOnce();
            await flushMicrotasks();
            // The capture's wait runs out: the attempt is over, the browser's call is not.
            setClock(timer, 1300);
            timer.expireTimeouts();
            await flushMicrotasks();
            setClock(timer, 1400);
            timer.fireOnce();
            await flushMicrotasks();
            setClock(timer, 1500);
            await handler({ action: 'stop_recording', tabId: 1 });
            expect(lines).toHaveLength(1);
            expect(lines[0]).toEndWith('; ticks from a timer that does not say its source: 2 fired, 1 started a capture, 1 passed over');
        });

        it('counts in its log line a tick that stops the recording at a cap as passed over', async () => {
            const lines: string[] = [];
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, log: line => lines.push(line) });
            await handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            setClock(timer, 1000 + MAX_RECORDING_MS);
            timer.fireOnce();
            await flushMicrotasks();
            expect(lines).toHaveLength(1);
            expect(lines[0]).toEndWith('; ticks from a timer that does not say its source: 1 fired, 0 started a capture, 1 passed over');
        });

        it('a first capture that never answers does not hold start_recording past the deadline, and holds back every tick until the browser answers it', async () => {
            const browser = makeBrowser();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            const release = holdCapture(browser, 1);
            const starting = handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            // The start's wait for its first capture (started before the capture's own deadline) runs out first.
            expect(timer.pending()).toBe(2);
            timer.expireOldest();
            expect(await starting).toMatchObject({ frameCount: 0 });
            expect(timer.callbacks).toHaveLength(1);
            // The capture still running is the capture in progress: no tick overlaps it.
            timer.fireOnce();
            await flushMicrotasks();
            expect(browser.captureCalls).toHaveLength(1);
            // Its own deadline runs out too, but the browser is still capturing: still no tick captures.
            timer.expireTimeouts();
            await flushMicrotasks();
            timer.fireOnce();
            await flushMicrotasks();
            expect(browser.captureCalls).toHaveLength(1);
            // The browser answers at last: the answer is discarded, and ticks capture again.
            release();
            await flushMicrotasks();
            expect(enc.frames).toHaveLength(0);
            timer.fireOnce();
            await flushMicrotasks();
            expect(browser.captureCalls).toHaveLength(2);
            expect(await handler({ action: 'export', tabId: 1, download: false })).toMatchObject({ frameCount: 1 });
            expect(enc.frames.map(([tag]) => tag)).toEqual([2]);
        });

        it('a first capture that answers after the start stopped waiting for it is discarded, though its own deadline had not run out', async () => {
            const browser = makeBrowser();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            const release = holdCapture(browser, 1);
            const starting = handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            timer.expireOldest();
            expect(await starting).toMatchObject({ frameCount: 0 });
            release();
            await flushMicrotasks();
            // Not offered, not counted: the recording still has no frame, and no tick has captured.
            expect(enc.frames).toHaveLength(0);
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
            expect(browser.captureCalls).toHaveLength(1);
        });

        it('a first capture still being prepared when the start stopped waiting for it is left out and not counted', async () => {
            const enc = makeEncoderStub();
            const frames = makeFramesStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api, frames: frames.api });
            const releaseKeep = holdKeep(frames, 'frame1');
            const starting = handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            // The start's wait for its first frame and the keep's own deadline are pending; the start's runs out first.
            expect(timer.pending()).toBe(2);
            timer.expireOldest();
            expect(await starting).toMatchObject({ frameCount: 0 });
            releaseKeep();
            await flushMicrotasks();
            expect(frames.kept).toEqual(['frame1']);
            expect(enc.frames).toHaveLength(0);
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
        });

        it('a capture the browser never answers is the recording\'s only one: no tick past its deadline starts another', async () => {
            const browser = makeBrowser();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            holdCapture(browser, 2);
            timer.fireOnce();
            await flushMicrotasks();
            timer.expireTimeouts();
            await flushMicrotasks();
            for(let i = 0; i < 3; i++) {
                timer.fireOnce();
                await flushMicrotasks();
            }
            expect(browser.captureCalls).toHaveLength(2);
            // The stop takes no final frame beside it, and still ends.
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 1, durationMs: 0 });
            expect(browser.captureCalls).toHaveLength(2);
        });

        it('a stop takes no final frame while a capture whose waits ran out is still outstanding; a new recording of the tab is not held back by it', async () => {
            const browser = makeBrowser();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            const release = holdCapture(browser, 1);
            const starting = handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            timer.expireOldest();
            await starting;
            timer.expireTimeouts();
            await flushMicrotasks();
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 0, durationMs: 0 });
            expect(browser.captureCalls).toHaveLength(1);
            // The next recording captures at once, though the old capture is still outstanding.
            expect(await handler({ action: 'start_recording', tabId: 1 })).toMatchObject({ frameCount: 1 });
            expect(browser.captureCalls).toHaveLength(2);
            // The old capture's late answer touches neither recording.
            release();
            await flushMicrotasks();
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toMatchObject({ frameCount: 2 });
            expect(enc.frames.map(([tag]) => tag)).toEqual([2, 3]);
        });

        for(const [how, drop] of [
            ['clear', async (handler: ReturnType<typeof gifHandler>) => {
                await handler({ action: 'clear', tabId: 1 });
            }],
            ['the tab closing', async () => {
                dropTabFromGifState(1);
            }],
        ] as const) {
            it(`${how} cancels a start waiting for the stop of the recording it drops: nothing starts`, async () => {
                const browser = makeBrowser();
                const enc = makeEncoderStub();
                const timer = makeTimer();
                const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
                await handler({ action: 'start_recording', tabId: 1 });
                const releaseFinal = holdCapture(browser, 2);
                const stopping = handler({ action: 'stop_recording', tabId: 1 });
                await flushMicrotasks();
                const restarting = handler({ action: 'start_recording', tabId: 1 }).catch((error: unknown) => error);
                await drop(handler);
                releaseFinal();
                const err = await restarting;
                expect(err).toBeInstanceOf(InvalidStateError);
                expect((err as Error).message).toBe('gif_creator: start_recording was canceled by a concurrent clear()/start_recording call');
                await stopping;
                await flushMicrotasks();
                expect(enc.opened).toHaveLength(1);
                expect(timer.callbacks).toHaveLength(1);
                expect(await handler({ action: 'stop_recording', tabId: 1 })).toMatchObject({ notStarted: true });
            });
        }

        it('a start that finds a stop running waits for it at most the browser-wait limit, then fails invalid_state and starts nothing', async () => {
            const browser = makeBrowser();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            const releaseFinal = holdCapture(browser, 2);
            const stopping = handler({ action: 'stop_recording', tabId: 1 });
            await flushMicrotasks();
            const restarting = handler({ action: 'start_recording', tabId: 1 }).catch((error: unknown) => error);
            await flushMicrotasks();
            // The start's wait is the newest deadline.
            timer.expireNewest();
            const err = await restarting;
            expect(err).toBeInstanceOf(InvalidStateError);
            expect((err as Error).message).toBe('gif_creator: the previous recording of this tab is still being finished; retry start_recording');
            expect((err as InvalidStateError).data).toEqual({ tabId: 1, action: 'start_recording', timeoutMs: GIF_BROWSER_WAIT_TIMEOUT_MS });
            expect(enc.opened).toHaveLength(1);
            expect(timer.callbacks).toHaveLength(1);
            // Once the stop ends, a retry starts.
            releaseFinal();
            expect(await stopping).toMatchObject({ frameCount: 2 });
            expect(await handler({ action: 'start_recording', tabId: 1 })).toMatchObject({ frameCount: 1 });
            expect(enc.opened).toHaveLength(2);
        });

        it('a start whose encoder never opens fails after the worker\'s limit and leaves nothing running: no worker, no timer', async () => {
            const worker = { terminated: false, posted: 0 };
            const silent: GifWorkerLike = {
                postMessage: () => {
                    worker.posted += 1;
                },
                terminate: () => {
                    worker.terminated = true;
                },
                addEventListener: () => undefined,
            };
            const timeouts = fakeTimeouts();
            const host = { getResourceUrl: (path: string) => path, createWorker: () => silent, startTimeout: timeouts.startTimeout };
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: buildWorkerGifEncoder(host) });
            const starting = handler({ action: 'start_recording', tabId: 1 }).catch((error: unknown) => error);
            await flushMicrotasks();
            expect(worker.posted).toBe(1);
            timeouts.advancePastLimit();
            const err = await starting;
            expect(err).toBeInstanceOf(InternalError);
            expect((err as InternalError).data).toMatchObject({ phase: 'start the encoder', timeoutMs: GIF_WORKER_REQUEST_TIMEOUT_MS });
            expect(worker.terminated).toBe(true);
            expect(timer.callbacks).toHaveLength(0);
            expect(timer.pending()).toBe(0);
            expect(browser.captureCalls).toHaveLength(0);
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toMatchObject({ notStarted: true });
        });

        it('a tab check that never answers fails start_recording naming the phase, and leaves no recording', async () => {
            const browser = makeBrowser();
            browser.tabs.get = async () => neverSettles();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            const starting = handler({ action: 'start_recording', tabId: 1 }).catch((error: unknown) => error);
            await flushMicrotasks();
            timer.expireTimeouts();
            const err = await starting;
            expect(err).toBeInstanceOf(InternalError);
            expect((err as InternalError).data).toMatchObject({ phase: 'check that the tab exists', timeoutMs: GIF_BROWSER_WAIT_TIMEOUT_MS });
            expect(await handler({ action: 'stop_recording', tabId: 1 })).toMatchObject({ notStarted: true });
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
            expect(enc.opened).toEqual([]);
            expect(timer.callbacks).toHaveLength(0);
        });

        it('a page-side decode that never answers fails the recording naming the phase', async () => {
            const frames = makeFramesStub();
            frames.api.decode = async () => neverSettles();
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            const stopping = handler({ action: 'stop_recording', tabId: 1 }).catch((error: unknown) => error);
            await flushMicrotasks();
            timer.expireTimeouts();
            const err = await stopping;
            expect(err).toBeInstanceOf(InternalError);
            expect((err as InternalError).data).toMatchObject({ phase: 'decode a capture on the background page', timeoutMs: GIF_BROWSER_WAIT_TIMEOUT_MS });
        });

        it('a capture still being prepared when the duration cap stops the recording is counted only as the frame it is in the GIF', async () => {
            const enc = makeEncoderStub();
            const frames = makeFramesStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            const releaseKeep = holdKeep(frames, 'frame2');
            setClock(timer, 1000 + MAX_RECORDING_MS - 200);
            timer.fireOnce();
            await flushMicrotasks();
            setClock(timer, 1000 + MAX_RECORDING_MS);
            timer.fireOnce();
            await flushMicrotasks();
            releaseKeep();
            await flushMicrotasks();
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toMatchObject({ frameCount: 2, durationMs: MAX_RECORDING_MS, stoppedBy: 'max_duration', limit: MAX_RECORDING_MS });
            expect(stopped.frameCount).toBe(enc.frames.length);
            // The GIF ends at the duration cap, never past it.
            expect(enc.finishes).toEqual([MAX_RECORDING_MS / 10]);
        });

        it('a capture prepared only after the stop sealed the recording is left out and not counted', async () => {
            const enc = makeEncoderStub();
            const frames = makeFramesStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api, frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            const releaseKeep = holdKeep(frames, 'frame2');
            setClock(timer, 1200);
            timer.fireOnce();
            await flushMicrotasks();
            const stopping = handler({ action: 'stop_recording', tabId: 1 });
            await flushMicrotasks();
            // The keep's own deadline and the stop's wait for the capture are pending; the stop's runs out first.
            expect(timer.pending()).toBe(2);
            timer.expireNewest();
            const stopped = await stopping;
            // The capture is prepared after the stop sealed the recording: it is left out.
            releaseKeep();
            await flushMicrotasks();
            expect(stopped.frameCount).toBe(1);
            expect(enc.frames).toHaveLength(1);
            expect(frames.kept).toEqual(['frame1', 'frame2']);
        });

        it('trailing skipped captures still last in the GIF: its last frame is held to the stop', async () => {
            const enc = makeEncoderStub({ gated: true });
            const timer = makeTimer();
            // Room for one capture (each stub capture is about 28 bytes).
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api, maxQueuedBytes: 30 });
            await handler({ action: 'start_recording', tabId: 1 });
            setClock(timer, 6000);
            timer.fireOnce();
            await flushMicrotasks();
            const stopping = handler({ action: 'stop_recording', tabId: 1 });
            await flushMicrotasks();
            enc.release();
            expect(await stopping).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 1, durationMs: 5000, skippedFrames: 2 });
            expect(enc.finishes).toEqual([500]);
        });

        it('stop_recording takes no final frame past the frame cap, and says the cap ended the GIF', async () => {
            const browser = makeBrowser();
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            for(let i = 1; i < MAX_FRAMES; i++) {
                timer.fireOnce();
                await flushToDepth(40);
            }
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toMatchObject({ frameCount: MAX_FRAMES, stoppedBy: 'max_frames', limit: MAX_FRAMES });
            expect(browser.captureCalls).toHaveLength(MAX_FRAMES);
            expect(enc.frames).toHaveLength(MAX_FRAMES);
        });

        it('stop_recording takes no final frame past the duration cap, and says the cap ended the GIF', async () => {
            const browser = makeBrowser();
            const timer = makeTimer();
            const handler = gifHandler({ browser, timerApi: timer });
            await handler({ action: 'start_recording', tabId: 1 });
            setClock(timer, 1000 + MAX_RECORDING_MS + 5000);
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toEqual({
                tabId: 1, action: 'stop_recording', frameCount: 1, durationMs: MAX_RECORDING_MS, stoppedBy: 'max_duration', limit: MAX_RECORDING_MS,
            });
            expect(browser.captureCalls).toHaveLength(1);
        });

        it('reports the size cap when a frame refused for size cut the GIF of a recording the duration cap stopped', async () => {
            const enc = makeEncoderStub({ gated: true, fullFrom: 2 });
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            setClock(timer, 1200);
            timer.fireOnce();
            await flushMicrotasks();
            setClock(timer, 1000 + MAX_RECORDING_MS);
            timer.fireOnce();
            await flushMicrotasks();
            enc.release();
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped).toMatchObject({ frameCount: 1, stoppedBy: 'max_gif_bytes', limit: GIF_EXPORT_MAX_BYTES });
            expect(enc.finishes).toEqual([20]);
        });

        it('a worker that dies with no request in flight stops the recording at once; stop_recording and export fail with it', async () => {
            const enc = makeEncoderStub();
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            enc.dieIdle();
            await flushMicrotasks();
            expect(timer.cleared.size).toBe(1);
            const err = await handler({ action: 'stop_recording', tabId: 1 }).catch((error: unknown) => error);
            expect(err).toBeInstanceOf(InternalError);
            expect((err as InternalError).data).toMatchObject({ phase: 'wait for the next frame' });
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toThrow('wait for the next frame');
        });

        it('the real worker failing while idle fails the recording', async () => {
            const wasm = await gifEncoderWasm();
            const worker = inProcessGifWorker(() => wasm);
            const host = { getResourceUrl: (path: string) => path, createWorker: () => worker, startTimeout: fakeTimeouts().startTimeout };
            const browser = makeBrowser();
            const frames = makeFramesStub((_tag, width, height) => pageFrame(width, height, 1));
            const handler = gifHandler({ browser, timerApi: makeTimer(), encoder: buildWorkerGifEncoder(host), frames: frames.api });
            await handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            worker.fail('idle');
            expect(worker.terminated).toBe(true);
            const err = await handler({ action: 'stop_recording', tabId: 1 }).catch((error: unknown) => error);
            expect(err).toBeInstanceOf(InternalError);
            expect((err as Error).message).toContain('the GIF worker failed (idle)');
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InternalError);
        }, GIF_WASM_BUILD_TIMEOUT_MS);

        it('a stop issued while the encoder opens waits for the start, then stops the recording it started', async () => {
            const enc = makeEncoderStub();
            const open = enc.api.open;
            let letOpen: () => void = () => undefined;
            const opened = new Promise<void>((resolve) => {
                letOpen = resolve;
            });
            enc.api.open = async (options) => {
                await opened;
                return open(options);
            };
            const timer = makeTimer();
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            const starting = handler({ action: 'start_recording', tabId: 1 });
            await flushMicrotasks();
            setClock(timer, 1200);
            const stopping = handler({ action: 'stop_recording', tabId: 1 });
            letOpen();
            expect(await starting).toMatchObject({ frameCount: 1 });
            expect(await stopping).toEqual({ tabId: 1, action: 'stop_recording', frameCount: 2, durationMs: 0 });
            expect(timer.cleared.size).toBe(1);
        });

        it('a stop issued while a start fails reports notStarted, and the failed start leaves no recording', async () => {
            const enc = makeEncoderStub();
            let refuse: (err: Error) => void = (_err: Error) => undefined;
            enc.api.open = () => new Promise((_resolve, reject) => {
                refuse = reject;
            });
            const handler = gifHandler({ browser: makeBrowser(), timerApi: makeTimer(), encoder: enc.api });
            const starting = handler({ action: 'start_recording', tabId: 1 }).catch((error: unknown) => error);
            await flushMicrotasks();
            const stopping = handler({ action: 'stop_recording', tabId: 1 });
            refuse(new NotSupportedError('gif_creator: the GIF encoder is not available in this extension (Worker is unavailable).'));
            expect(await starting).toBeInstanceOf(NotSupportedError);
            expect(await stopping).toMatchObject({ notStarted: true, frameCount: 0 });
            await expect(handler({ action: 'export', tabId: 1 })).rejects.toBeInstanceOf(InvalidStateError);
        });

        it('a clock that goes backwards never makes a time or a duration go back', async () => {
            const enc = makeEncoderStub();
            const timer = makeTimer();
            setClock(timer, 10_000);
            const handler = gifHandler({ browser: makeBrowser(), timerApi: timer, encoder: enc.api });
            await handler({ action: 'start_recording', tabId: 1 });
            setClock(timer, 10_400);
            timer.fireOnce();
            await flushMicrotasks();
            setClock(timer, 8000);
            timer.fireOnce();
            await flushMicrotasks();
            const stopped = await handler({ action: 'stop_recording', tabId: 1 });
            expect(stopped.durationMs).toBe(400);
            expect(enc.frames.map(([, atCs]) => atCs)).toEqual([0, 40, 40, 40]);
            expect(enc.finishes).toEqual([40]);
        });
    });

    describe('with the capture tick worker as the recording\'s timer', () => {
        interface Paced {
            handler: ReturnType<typeof buildGifCreatorHandler>
            host:    FakeTickHost
            api:     GifTimerApi
            browser: FakeBrowser
            timer:   FakeTimer
            enc:     EncoderStub
            lines:   string[]
        }

        /** The handler whose capture interval is paced by the tick timer over a fake host, its waits and clock by the fake timer. */
        function paced(hostOptions: FakeTickHostOptions = {}, encoder: EncoderStubOpts = {}): Paced {
            const host = fakeTickHost(hostOptions);
            const timer = makeTimer();
            const api: GifTimerApi = { ...buildTickTimers(host), startTimeout: timer.startTimeout, now: timer.now };
            const browser = makeBrowser();
            const enc = makeEncoderStub(encoder);
            const lines: string[] = [];
            const handler = gifHandler({ browser, timerApi: api, encoder: enc.api, log: line => lines.push(line) });
            return { handler, host, api, browser, timer, enc, lines };
        }

        it('starts one worker at the capture interval, and each of its ticks captures a frame, the way a page timer\'s tick does', async () => {
            const p = paced();
            await p.handler({ action: 'start_recording', tabId: 1 });
            const worker = onlyTickWorker(p.host);
            expect(p.host.urls).toEqual(['tick-worker.js']);
            expect(worker.posted).toEqual([{ start: 200 }]);
            expect(p.browser.captureCalls).toHaveLength(1);
            worker.emit('message', { tick: 1 });
            await flushMicrotasks();
            expect(p.browser.captureCalls).toHaveLength(2);
            expect(p.host.pageTimers).toEqual([]);
        });

        it('passes a tick over while a capture of the recording is outstanding in the browser', async () => {
            const p = paced();
            await p.handler({ action: 'start_recording', tabId: 1 });
            const worker = onlyTickWorker(p.host);
            p.browser.captureMode = 'hang';
            worker.emit('message', { tick: 1 });
            await flushMicrotasks();
            worker.emit('message', { tick: 2 });
            worker.emit('message', { tick: 3 });
            await flushMicrotasks();
            // The first frame, and the one tick's capture that never answered: no more.
            expect(p.browser.captureCalls).toHaveLength(2);
        });

        interface Ctx extends Paced {
            worker: FakeTickWorker
        }

        /** The deadline number of the last tick each worker sent: the page takes only a later one. */
        const lastTicks = new WeakMap<FakeTickWorker, number>();

        /** A tick, and the capture it starts and the encoder's answer. */
        async function tickOnce(c: Ctx): Promise<void> {
            const tick = (lastTicks.get(c.worker) ?? 0) + 1;
            lastTicks.set(c.worker, tick);
            c.worker.emit('message', { tick });
            await flushMicrotasks();
        }

        async function stopIt(c: Ctx): Promise<void> {
            await c.handler({ action: 'stop_recording', tabId: 1 });
        }

        async function clearIt(c: Ctx): Promise<void> {
            await c.handler({ action: 'clear', tabId: 1 });
        }

        function dropIt(): Promise<void> {
            dropTabFromGifState(1);
            return Promise.resolve();
        }

        /** The clock passes the duration cap, then a tick comes. */
        async function passDurationCap(c: Ctx): Promise<void> {
            c.timer.nowValue += MAX_RECORDING_MS;
            await tickOnce(c);
        }

        async function encoderDiesIdle(c: Ctx): Promise<void> {
            c.enc.dieIdle();
            await flushMicrotasks();
        }

        const endings: readonly { name: string, encoder?: EncoderStubOpts, end: (c: Ctx) => Promise<void> }[] = [
            { name: 'stop_recording', end: stopIt },
            { name: 'clear', end: clearIt },
            { name: 'the tab\'s removal (dropTabFromGifState)', end: dropIt },
            { name: 'a tick that finds the duration cap reached', end: passDurationCap },
            { name: 'a frame the GIF size cap refuses', encoder: { fullFrom: 2 }, end: tickOnce },
            { name: 'a frame the encoder fails on', encoder: { failFrame: 2 }, end: tickOnce },
            { name: 'an encoder that fails while it waits for the next frame', end: encoderDiesIdle },
        ];

        for(const ending of endings) {
            it(`terminates the worker when the recording ends by ${ending.name}, and a tick that comes after captures nothing`, async () => {
                const p = paced({}, ending.encoder);
                await p.handler({ action: 'start_recording', tabId: 1 });
                const worker = onlyTickWorker(p.host);
                expect(worker.terminated).toBe(false);
                await ending.end({ ...p, worker });
                expect(worker.terminated).toBe(true);
                const captured = p.browser.captureCalls.length;
                worker.emit('message', { tick: 9 });
                await flushMicrotasks();
                expect(p.browser.captureCalls).toHaveLength(captured);
            });
        }

        it('starts no worker for a start that fails before its timer would start, and gives each recording a worker of its own', async () => {
            const p = paced();
            const open = p.enc.api.open.bind(p.enc.api);
            p.enc.api.open = () => Promise.reject(new NotSupportedError('gif_creator: the GIF encoder is not available in this extension (Worker is unavailable).'));
            await expect(p.handler({ action: 'start_recording', tabId: 1 })).rejects.toBeInstanceOf(NotSupportedError);
            expect(p.host.workers).toEqual([]);
            p.enc.api.open = open;
            await p.handler({ action: 'start_recording', tabId: 1 });
            await p.handler({ action: 'stop_recording', tabId: 1 });
            await p.handler({ action: 'start_recording', tabId: 1 });
            expect(p.host.workers.map(w => w.terminated)).toEqual([true, false]);
            await p.handler({ action: 'clear', tabId: 1 });
            expect(p.host.workers.map(w => w.terminated)).toEqual([true, true]);
        });

        it('names the tick worker as the source of the ticks in its log line', async () => {
            const p = paced();
            await p.handler({ action: 'start_recording', tabId: 1 });
            await tickOnce({ ...p, worker: onlyTickWorker(p.host) });
            await p.handler({ action: 'stop_recording', tabId: 1 });
            await flushMicrotasks();
            expect(p.lines).toHaveLength(1);
            expect(p.lines[0]).toEndWith('; ticks from the tick worker: 1 fired, 1 started a capture, 0 passed over');
        });

        describe('falls back to the page\'s own timer', () => {
            it('when the worker cannot be started: the same captures, and the log line says why', async () => {
                const p = paced({ noUrl: true });
                await p.handler({ action: 'start_recording', tabId: 1 });
                expect(p.host.workers).toEqual([]);
                expect(p.host.pageTimers.map(t => t.ms)).toEqual([200]);
                p.host.pageTimers[0]?.cb();
                await flushMicrotasks();
                expect(p.browser.captureCalls).toHaveLength(2);
                await p.handler({ action: 'stop_recording', tabId: 1 });
                await flushMicrotasks();
                expect(p.host.pageTimers[0]?.cleared).toBe(true);
                expect(p.lines[0]).toEndWith('; ticks from the page\'s own timer (fallback: unavailable): 1 fired, 1 started a capture, 0 passed over');
            });

            it('when the worker fails during the recording: the recording goes on, and the log line counts the ticks of both', async () => {
                const p = paced();
                await p.handler({ action: 'start_recording', tabId: 1 });
                const worker = onlyTickWorker(p.host);
                await tickOnce({ ...p, worker });
                worker.emit('error');
                expect(worker.terminated).toBe(true);
                expect(p.host.pageTimers.map(t => t.ms)).toEqual([200]);
                p.host.pageTimers[0]?.cb();
                await flushMicrotasks();
                expect(p.browser.captureCalls).toHaveLength(3);
                const stopped = await p.handler({ action: 'stop_recording', tabId: 1 });
                await flushMicrotasks();
                expect(stopped).toMatchObject({ action: 'stop_recording', frameCount: 4 });
                expect(p.host.pageTimers[0]?.cleared).toBe(true);
                expect(p.lines[0]).toEndWith('; ticks from the page\'s own timer (fallback: worker-error): 2 fired, 2 started a capture, 0 passed over');
            });

            it('when the worker starts and never ticks: the watchdog, after its grace period, hands the recording to the page\'s timer, which captures frames, and the log line says the worker went silent', async () => {
                const p = paced();
                await p.handler({ action: 'start_recording', tabId: 1 });
                const worker = onlyTickWorker(p.host);
                expect(p.browser.captureCalls).toHaveLength(1);
                fireTimeout(p.host);
                expect(worker.terminated).toBe(false);
                fireTimeout(p.host);
                expect(worker.terminated).toBe(true);
                expect(p.host.pageTimers.map(t => t.ms)).toEqual([200]);
                p.host.pageTimers[0]?.cb();
                await flushMicrotasks();
                p.host.pageTimers[0]?.cb();
                await flushMicrotasks();
                expect(p.browser.captureCalls).toHaveLength(3);
                const stopped = await p.handler({ action: 'stop_recording', tabId: 1 });
                await flushMicrotasks();
                expect(stopped).toMatchObject({ action: 'stop_recording', frameCount: 4 });
                expect(p.host.pageTimers[0]?.cleared).toBe(true);
                expect(p.lines[0]).toEndWith('; ticks from the page\'s own timer (fallback: worker-silent): 2 fired, 2 started a capture, 0 passed over');
            });
        });
    });
});
