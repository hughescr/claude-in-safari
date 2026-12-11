/**
 * `gif_creator` tool handler.
 *
 * Records a sequence of screenshots at ~5fps via `captureVisibleTab` and
 * encodes them into an animated GIF. The four actions:
 *
 *   - `start_recording` — begin a periodic capture timer for the tab. No-op
 *     if already recording.
 *   - `stop_recording`  — clear the timer; keep the captured frames.
 *   - `export`          — encode the retained PNG frames into an animated GIF
 *     (via the bundled `gif.js` + `gif.worker.js`). The result reports
 *     `gifSize` (bytes). Unless `download` is explicitly `false`, the GIF's
 *     bytes go to the app in the reserved `_gifData` result field (base64);
 *     the app saves them to a file and replaces the field with `path` and
 *     `filename` (`ToolDispatcher.persistGifExport`), so the bytes never
 *     reach the MCP client. Safari has no `downloads` WebExtension API.
 *   - `clear`           — drop captured frames and any timer state.
 *
 * ## Frames are of the recorded tab only
 *
 * Every frame (the initial one, each interval tick, the final one) is taken
 * only while `tabId` is the active tab of its window, checked with
 * `tabs.get` just before AND just after `captureVisibleTab` (which captures
 * whatever tab is active in the window). A frame is skipped when either check
 * fails, so another tab's pixels are never recorded; the recorder never
 * activates the tab itself. A tab moved to another window is captured in the
 * window it is now in.
 *
 * ## v1 limitations (documented inline; not bugs)
 *
 * - **GIF recordings do not survive a bg-page unload.** The capture interval
 *   (~200 ms, driven by `setInterval`) and the in-progress `frames` array are
 *   held in the bg page's memory. If Safari unloads the bg page during an
 *   active recording (idle-unload cycle), the timer is silently dropped and
 *   the captured frames are lost. Callers should issue `stop_recording` /
 *   `export` before expected idle periods. Migrating to a persistent capture
 *   mechanism (e.g. a native recorder or Service-Worker-level scheduling)
 *   is deferred to a future phase (T12+).
 *
 * - **Viewport only**: `captureVisibleTab` cannot scroll-stitch. Long pages
 *   are cropped at the visible region.
 * - **Approximately half resolution** on Retina displays — `captureVisibleTab`
 *   honors `devicePixelRatio` but the polyfill in some Safari versions caps
 *   at 1× under throttled capture.
 * - **No click overlays** — the Chrome upstream uses Chrome DevTools Protocol
 *   to draw click indicators on each frame, plus drag-path arrows, action
 *   labels, a progress bar, and a watermark (the `options.show*` schema
 *   fields). WebExtensions has no CDP frame-compositing path; the encoder here
 *   emits the raw captured viewport frames only. The `options.show*` flags are
 *   accepted (schema parity) but ignored; `options.quality` IS honored.
 * - **Export size cap** — a GIF over {@link GIF_EXPORT_MAX_BYTES} is not sent
 *   to the app; `export` fails with `invalid_state` (frames kept).
 *
 * ## Bounded buffer (Pass #9 fix)
 *
 * Recording is capped along two axes to prevent the service-worker heap from
 * growing without bound:
 *
 * - **{@link MAX_FRAMES} = 6000** frames (~20 minutes at the ~5fps capture
 *   rate). At ~500 KB per PNG `dataURL` this still bounds the per-tab heap
 *   contribution to a few GB worst-case, but the wall-clock cap typically
 *   fires first.
 * - **{@link MAX_RECORDING_MS} = 20 minutes**. Hard ceiling on session
 *   duration regardless of capture rate.
 *
 * When either limit is reached the next interval tick auto-stops the
 * recording: the timer is cleared and the `recording` flag is flipped to
 * false. The frames captured so far are retained — a subsequent
 * `stop_recording` call returns them with a normal success envelope (it
 * observes the already-stopped state and short-circuits the final-frame
 * capture). Callers that want to detect the auto-stop can compare
 * `frameCount`/`durationMs` against the cap values; the auto-stop is
 * silent because no structured logger is wired at this layer (planned:
 * P5/P6) and raw `console.*` is banned by the project's ast-grep rule.
 *
 * ## start_recording-after-stop contract (Pass #10 fix)
 *
 * `start_recording` is *always* a clean slate. When called against a tab
 * whose state is `recording=false` (whether stopped explicitly via
 * `stop_recording` or implicitly via the auto-stop above), the new
 * session resets `state.frames = []` and `state.pausedMs = 0` BEFORE
 * scheduling the new capture loop. Callers who want to retrieve frames
 * from the prior session MUST call `stop_recording` (already idempotent;
 * returns the retained frame count) or `export` BEFORE calling
 * `start_recording` again. Without this contract, a recording that auto-
 * stopped at MAX_FRAMES would leak its 6000-frame buffer into the next
 * recording, inflating `frameCount`/`durationMs` and mixing visually
 * unrelated frames.
 */

import {
    InternalError,
    InvalidParamsError,
    InvalidStateError,
    NotSupportedError
} from '../../errors';
import { encodeBase64, requireTab } from '../../shared';
import { isObject } from '../../utils';
import type { CaptureBrowserApi } from './screenshot';

/**
 * Minimal slice of `gif.js`'s `GIF` encoder we depend on. `gif.js` is a
 * vendored UMD bundle (`web_accessible_resource`); the background page
 * constructs `new GIF({ workerScript, quality })`, pushes each decoded frame
 * with {@link GifEncoder.addFrame}, listens for the `'finished'` event, and
 * calls {@link GifEncoder.render}.
 *
 * Typed structurally (not via `@types/gif.js`, which doesn't exist) and
 * injected through {@link GifEncoderApi} so unit tests can swap a deterministic
 * stub for the real worker-backed encoder.
 */
export interface GifEncoder {
    addFrame: (
        frame: CanvasImageSource | CanvasRenderingContext2D,
        opts?: { delay?: number, copy?: boolean }
    ) => void
    on:     (event: 'finished', cb: (blob: Blob) => void) => void
    render: () => void
}

/** Factory for a {@link GifEncoder}; production wraps the `gif.js` global. */
export interface GifEncoderApi {
    create: (opts: { workerScript: string, quality: number }) => GifEncoder
}

/**
 * Frame-decode helpers the export path needs from the background page's DOM
 * globals (`runtime.getURL` and a data-URL → drawable decoder). Injected so
 * the handler is unit-testable without a real browser/canvas.
 */
export interface GifPlatformApi {
    /** Resolve a packaged resource (e.g. `gif.worker.js`) to a loadable URL. */
    getResourceUrl: (path: string) => string
    /**
     * Decode a PNG data URL into something `GifEncoder.addFrame` accepts
     * (an `ImageBitmap`, `HTMLCanvasElement`, or 2D context). Returns the
     * drawable plus its pixel dimensions so the encoder/canvas can be sized to
     * the first frame.
     */
    decodeFrame:    (dataUrl: string) => Promise<{ frame: CanvasImageSource, width: number, height: number }>
}

/**
 * The largest GIF `export` sends to the app, in bytes (50 MB). The base64
 * text of a GIF this size (~67 MB) stays well inside the fragment layer's
 * per-message ceiling and the app's memory. A larger GIF fails `export` with
 * `invalid_state` instead of being sent. Mirrors
 * `ToolDispatcher.gifExportMaxBytes`, which the app re-applies before saving;
 * the two must stay equal (`tests/contract/inline-limits-parity.test.ts`).
 */
export const GIF_EXPORT_MAX_BYTES = 50_000_000;

/** ~5fps. Tunable in a future phase if perf data warrants. */
const CAPTURE_INTERVAL_MS = 200;

/**
 * Hard cap on frames retained by a single recording session. At
 * {@link CAPTURE_INTERVAL_MS} = 200 ms (~5 fps), 6000 frames is roughly 20
 * minutes of capture. Pairs with {@link MAX_RECORDING_MS} as a belt-and-
 * suspenders bound on heap growth — every other buffer in the codebase is
 * capped (console: 1000 entries; network: 500 entries; pattern length: 200
 * chars), so leaving `gif_creator` unbounded would let a forgotten recording
 * exhaust the service-worker heap.
 *
 * When the recording reaches this size the next interval tick auto-stops the
 * session. Existing frames are retained for the eventual `stop_recording` /
 * `export` call.
 */
export const MAX_FRAMES = 6000;

/**
 * Hard cap on recording wall-clock duration in milliseconds (20 minutes).
 * Distinct from {@link MAX_FRAMES} because dropped/throttled captures (e.g.
 * the service worker is suspended) yield fewer frames than the rate would
 * predict — the wall-clock cap still fires.
 */
export const MAX_RECORDING_MS = 20 * 60 * 1000;

/**
 * Slice of `globalThis.setInterval` / `clearInterval` we depend on. Typed as
 * primitive numbers and `unknown` for the timer handle so the surface works
 * both in browser/service-worker (number) and Node/Bun (Timeout) without a
 * cast at the call site.
 */
export interface GifTimerApi {
    setInterval:   (cb: () => void, ms: number) => unknown
    clearInterval: (handle: unknown) => void
    now:           () => number
}

/**
 * Production timer using the WebExtensions service-worker globals. Tests pass
 * a deterministic stub.
 */
const defaultGifTimerApi: GifTimerApi = {
    setInterval:   (cb, ms) => globalThis.setInterval(cb, ms),
    clearInterval: (h)      => {
        // The runtime accepts both the numeric ID and the Bun/Node Timer
        // object; we don't care which since we only stash the opaque handle.
        // boundary cast: clearInterval is overloaded; we dispatch on whatever the matching setInterval returned
        globalThis.clearInterval(h as Parameters<typeof globalThis.clearInterval>[0]);
    },
    now: () => Date.now(),
};

interface GifTabState {
    frames:          string[]
    /**
     * Authoritative recording flag. Decoupled from `timer` so the start/stop
     * guard doesn't depend on the timer-handle truthiness (e.g. tests that
     * stub `setInterval` returning `0`, which is a perfectly valid handle on
     * the WebExtensions service-worker globals but indistinguishable from
     * "no timer" if you compare with `=== null`).
     */
    recording:       boolean
    /**
     * L-EB stop-after-stop guard. Set `true` the moment `stop_recording`
     * returns the session's frame count to a caller — whether the session
     * ended via an explicit `stop_recording` or via an auto-stop whose
     * frames the first `stop_recording` then drained. A SUBSEQUENT
     * `stop_recording` against the same (still-in-map, `recording === false`)
     * state observes this flag and returns the zeroed `notStarted` envelope
     * instead of re-reporting the already-consumed frame count.
     *
     * Why a flag and not just `recording === false`: an *auto-stopped*
     * session also has `recording === false` but its frames have NOT yet
     * been reported — the first `stop_recording` after an auto-stop is the
     * caller's only chance to learn what was captured, so it must return the
     * real counts. `stoppedConsumed` separates "stopped, counts already
     * delivered" from "stopped, counts still pending delivery".
     *
     * Reset to `false` by `start_recording` (a fresh session is a clean
     * slate — see the Pass #10 frames/pausedMs reset).
     */
    stoppedConsumed: boolean
    /**
     * Monotonic session counter. Bumped on every `start_recording` (after a
     * teardown). Capture closures capture the session at scheduling time and
     * only push frames if their captured session matches `state.session` —
     * this rejects late-arriving captures from a previous session whose
     * promise resolved after stop/clear.
     */
    session:         number
    timer:           unknown
    startTime:       number
    /** Cumulative ms across `start → stop` cycles before the most recent start. */
    pausedMs:        number
    /**
     * Promise representing an in-flight `start_recording` call's setup
     * (i.e. the work between `state.recording = true` and the registered
     * `setInterval`). Concurrent `start_recording` callers MUST await this
     * promise before short-circuiting — otherwise a Call 1 that fails at
     * `tabs.get` and releases the slot would have already let Call 2
     * return success based on the transiently-true `recording` flag, even
     * though no timer was ever scheduled. Cleared once the start either
     * fully succeeds (timer scheduled) or fails (slot released).
     */
    inFlightStart?:  Promise<GifCreatorResult>
}

/**
 * Per-tab state for the gif_creator. Module-singleton because a Safari
 * service-worker restart would naturally clear it; that's acceptable for a
 * "best-effort screen recorder" feature.
 */
const stateByTab = new Map<number, GifTabState>();

/**
 * Hard cap on the number of distinct tabs that may have `gif_creator` state
 * resident at once. Each entry can hold up to {@link MAX_FRAMES} frames at
 * ~500 KB each, so even with the per-tab cap the outer map has to be bounded
 * — otherwise a model that loops `start_recording` against synthetic /
 * already-closed tab IDs (a buggy or adversarial caller) accretes state
 * indefinitely.
 *
 * Sixteen is generous: the model has no legitimate reason to record sixteen
 * tabs simultaneously. When the cap is reached we evict the oldest non-
 * recording entry; if every entry is actively recording the new
 * `start_recording` is rejected with an `InvalidStateError` so the caller
 * knows to stop or clear an existing slot first.
 */
export const MAX_GIF_TABS = 16;

/**
 * Test helper. Production never calls this.
 *
 * Bun's test runner shares module-singleton state across files within a single
 * process, so without this reset the `stateByTab` map can carry leftover
 * entries from one test file into another (notably `wire.test.ts` stubs
 * `setInterval` returning `0`, which used to confuse the start/stop guard).
 */
export function resetGifStateForTesting(): void {
    for(const state of stateByTab.values()) {
        state.session += 1;
        state.recording = false;
        state.inFlightStart = undefined;
        if(state.timer !== undefined) {
            defaultGifTimerApi.clearInterval(state.timer);
        }
    }
    stateByTab.clear();
}

/**
 * Tear down any per-tab `gif_creator` state for `tabId`. Called from the
 * lifecycle wiring (`tabs.onRemoved` and `tabs.onUpdated` URL-change events)
 * to keep memory bounded — a recording that was started against a tab and
 * then forgotten (tab closed, page navigated) must not retain its frames or
 * keep its capture timer ticking.
 *
 * Safe to call against an unknown `tabId` — no-op when there's no entry.
 * Idempotent.
 *
 * @param tabId - tab whose recorder state should be dropped
 * @param timerApi - injected for tests; production uses {@link defaultGifTimerApi}
 */
export function dropTabFromGifState(tabId: number, timerApi: GifTimerApi = defaultGifTimerApi): void {
    const state = stateByTab.get(tabId);
    if(state === undefined) {
        return;
    }
    if(state.timer !== undefined) {
        timerApi.clearInterval(state.timer);
        state.timer = undefined;
    }
    // Bump the session so any in-flight `captureVisibleTab` promise drops its
    // late-arriving frame instead of pushing onto the about-to-be-orphaned
    // array.
    state.session += 1;
    state.recording = false;
    state.inFlightStart = undefined;
    stateByTab.delete(tabId);
}

interface GifCreatorParams {
    action:    'start_recording' | 'stop_recording' | 'export' | 'clear'
    tabId:     number
    download?: boolean
    /**
     * Parsed from the schema's `options` object. Only `quality` is honored by
     * the Safari encoder (1-30, lower = better/slower; default 10). The visual
     * overlay flags (`showClickIndicators` etc.) are accepted at the schema
     * level for parity but ignored — WebExtensions has no CDP frame-compositing
     * path. See the file header "No click overlays" limitation.
     */
    quality?:  number
}

/**
 * `gif.js` clamps quality to 1-30 (lower = better, slower). Default 10 matches
 * the upstream schema's documented default.
 */
const DEFAULT_GIF_QUALITY = 10;
const MIN_GIF_QUALITY = 1;
const MAX_GIF_QUALITY = 30;

interface GifCreatorResult {
    tabId:             number
    action:            GifCreatorParams['action']
    frameCount:        number
    durationMs:        number
    gifSize?:          number
    /**
     * Reserved side channel: the exported GIF's bytes, base64. Present only on
     * an `export` that delivers the GIF (`download` not `false`). The app
     * always removes it, saves the bytes and adds `path` + `filename` in its
     * place (see the file header).
     */
    _gifData?:         string
    /**
     * L-05: set to `true` when `start_recording` is called against a tab that
     * already has a recording in progress (timer already scheduled, slot
     * already claimed). The existing recording continues uninterrupted; the
     * call is treated as an idempotent echo so callers don't have to
     * pre-check state. Always absent on a "fresh start" outcome.
     */
    alreadyRecording?: boolean
    /**
     * L-05: set to `true` when `stop_recording` is called against a tab that
     * has no recording state at all (no `start_recording` was ever issued
     * against this tabId, or the state was already cleared). `frameCount` and
     * `durationMs` are both `0` in this case. Callers can distinguish "stop
     * with frames retained" from "stop was a no-op" via this flag rather than
     * inferring from `frameCount === 0`.
     */
    notStarted?:       boolean
}

function parseParams(raw: unknown): GifCreatorParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('gif_creator: params must be an object');
    }
    const { action, tabId, download, filename, options } = raw;
    if(action !== 'start_recording' && action !== 'stop_recording' && action !== 'export' && action !== 'clear') {
        throw new InvalidParamsError(`gif_creator: unknown action "${String(action)}"`, { received: action });
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('gif_creator: tabId must be an integer', { received: tabId });
    }
    if(download !== undefined && typeof download !== 'boolean') {
        throw new InvalidParamsError('gif_creator: download must be a boolean', { received: download });
    }
    // `filename` names the saved GIF; the app reads it from the params when it
    // saves the file, so it is only validated here.
    if(filename !== undefined && typeof filename !== 'string') {
        throw new InvalidParamsError('gif_creator: filename must be a string', { received: filename });
    }
    const out: GifCreatorParams = { action, tabId };
    if(download !== undefined) {
        out.download = download;
    }
    const quality = parseQualityOption(options);
    if(quality !== undefined) {
        out.quality = quality;
    }
    return out;
}

/**
 * Extract + validate `options.quality` from the schema's `options` object.
 * Only `quality` is consumed; the visual overlay flags are accepted but
 * ignored (no CDP compositing path on Safari). A present-but-malformed
 * `quality` is rejected at the boundary; an absent one defers to
 * {@link DEFAULT_GIF_QUALITY} downstream.
 */
function parseQualityOption(options: unknown): number | undefined {
    if(options === undefined) {
        return undefined;
    }
    if(!isObject(options)) {
        throw new InvalidParamsError('gif_creator: options must be an object', { received: options });
    }
    const { quality } = options;
    if(quality === undefined) {
        return undefined;
    }
    if(typeof quality !== 'number' || !Number.isFinite(quality)) {
        throw new InvalidParamsError('gif_creator: options.quality must be a number', { received: quality });
    }
    if(quality < MIN_GIF_QUALITY || quality > MAX_GIF_QUALITY) {
        throw new InvalidParamsError(
            `gif_creator: options.quality must be between ${MIN_GIF_QUALITY.toString()} and ${MAX_GIF_QUALITY.toString()}`,
            { received: quality }
        );
    }
    return quality;
}

/**
 * Attempt to evict the oldest non-recording entry from `stateByTab` to make
 * room for a new tab. Throws `InvalidStateError` when all slots are actively
 * recording (cap is full and no entry can be safely evicted).
 */
function evictOldestIdle(tabId: number, timerApi: GifTimerApi): void {
    for(const [otherTabId, otherState] of stateByTab) {
        if(!otherState.recording) {
            if(otherState.timer !== undefined) {
                timerApi.clearInterval(otherState.timer);
                otherState.timer = undefined;
            }
            otherState.session += 1;
            otherState.recording = false;
            otherState.inFlightStart = undefined;
            stateByTab.delete(otherTabId);
            return;
        }
    }
    // All slots are actively recording — cannot evict safely.
    throw new InvalidStateError(
        'gif_creator: too many concurrent recordings — stop or clear an existing one before starting another',
        { tabId, action: 'start_recording', limit: MAX_GIF_TABS }
    );
}

function getOrCreateState(tabId: number, timerApi: GifTimerApi): GifTabState {
    let state = stateByTab.get(tabId);
    if(state === undefined) {
        // Outer-map cap (Fix-up #12): when adding a new tab would exceed
        // MAX_GIF_TABS, evict the oldest non-recording entry first. Map
        // iteration is insertion-ordered, so the first non-recording entry
        // we encounter IS the oldest one. If every resident entry is still
        // actively recording, `evictOldestIdle` throws `InvalidStateError`.
        if(stateByTab.size >= MAX_GIF_TABS) {
            evictOldestIdle(tabId, timerApi);
        }
        state = {
            frames:          [],
            recording:       false,
            stoppedConsumed: false,
            session:         0,
            timer:           undefined,
            startTime:       timerApi.now(),
            pausedMs:        0,
        };
        stateByTab.set(tabId, state);
    }
    return state;
}

function elapsedMs(state: GifTabState, timerApi: GifTimerApi): number {
    if(state.recording) {
        return state.pausedMs + (timerApi.now() - state.startTime);
    }
    return state.pausedMs;
}

interface GifCreatorDeps {
    browser:      CaptureBrowserApi
    timerApi?:    GifTimerApi
    /**
     * GIF encoder factory. Defaults to {@link defaultGifEncoderApi}, which
     * wraps the `gif.js` UMD global packaged in the background page. Tests
     * inject a deterministic stub.
     */
    encoder?:     GifEncoderApi
    /**
     * Frame-decode helpers. Defaults to {@link defaultGifPlatformApi}, which
     * uses the background page's DOM globals. Tests inject deterministic stubs.
     */
    platform?:    GifPlatformApi
    /** Export size cap. Defaults to {@link GIF_EXPORT_MAX_BYTES}; test seam. */
    maxGifBytes?: number
}

/**
 * Production {@link GifEncoderApi}: wraps the `gif.js` UMD global. `gif.js`
 * installs `globalThis.GIF` when its bundle evaluates (the build copies it into
 * the extension Resources and the background page loads it). Constructed lazily
 * at `create()` time so a missing global surfaces as a clear runtime error from
 * the export path rather than a module-load crash.
 */
const defaultGifEncoderApi: GifEncoderApi = {
    create: (opts) => {
        // boundary cast: `gif.js` is a vendored UMD bundle with no @types; it
        // installs a `GIF` constructor on the global. We read it through an
        // `unknown` cast and trust the structural `GifEncoder` shape.
        const ctor = (globalThis as Record<string, unknown>).GIF as
            (new (o: { workers?: number, quality: number, workerScript: string }) => GifEncoder) | undefined;
        if(ctor === undefined) {
            throw new NotSupportedError(
                'gif_creator: the GIF encoder (gif.js) is not available in this background page.',
                { tool: 'gif_creator', action: 'export', requires: 'gif_encoder_bundle' }
            );
        }
        return new ctor({ quality: opts.quality, workerScript: opts.workerScript });
    },
};

/**
 * Production {@link GifPlatformApi}: uses the background page's DOM globals.
 * The background is a classic background PAGE (not an MV3 service worker — see
 * `manifest.ts`), so `Image`, `document`/`<canvas>` and `runtime.getURL` are
 * all available here.
 */
const defaultGifPlatformApi: GifPlatformApi = {
    getResourceUrl: (path) => {
        // boundary cast: `chrome.runtime.getURL` is present in the background
        // page; typed loosely to avoid a hard @types/chrome dependency.
        const runtime = (globalThis as { chrome?: { runtime?: { getURL?: (p: string) => string } } }).chrome?.runtime;
        if(runtime?.getURL === undefined) {
            throw new NotSupportedError(
                'gif_creator: runtime.getURL is unavailable; cannot locate the GIF worker.',
                { tool: 'gif_creator', action: 'export', requires: 'gif_encoder_bundle' }
            );
        }
        return runtime.getURL(path);
    },
    decodeFrame: decodeFrameViaImage,
};

/**
 * Decode a PNG data URL into a drawable, sized canvas using the background
 * page's `Image` + `<canvas>`. Returns the canvas (a valid `CanvasImageSource`
 * for `GifEncoder.addFrame`) and its dimensions.
 *
 * Uses `Image` + `onload` rather than `createImageBitmap` because the latter is
 * not uniformly available on Safari's background page across versions; an
 * `<img>` decode is the lowest-common-denominator path.
 */
async function decodeFrameViaImage(dataUrl: string): Promise<{ frame: CanvasImageSource, width: number, height: number }> {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
        img.addEventListener('load', () => {
            resolve();
        });
        img.addEventListener('error', () => {
            reject(new Error('gif_creator: failed to decode a captured frame'));
        });
        img.src = dataUrl;
    });
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if(ctx === null) {
        throw new InternalError('gif_creator: could not acquire a 2D canvas context for frame encoding', { tool: 'gif_creator', action: 'export' });
    }
    ctx.drawImage(img, 0, 0);
    return { frame: canvas, width, height };
}

export function buildGifCreatorHandler(deps: GifCreatorDeps): (params: unknown) => Promise<GifCreatorResult> {
    const timerApi = deps.timerApi ?? defaultGifTimerApi;
    return async (rawParams: unknown): Promise<GifCreatorResult> => {
        const parsed = parseParams(rawParams);
        switch(parsed.action) {
            case 'start_recording': {
                return startRecording(parsed, deps.browser, timerApi);
            }
            case 'stop_recording': {
                return stopRecording(parsed, deps.browser, timerApi);
            }
            case 'export': {
                return exportRecording(parsed, timerApi, {
                    encoder:     deps.encoder ?? defaultGifEncoderApi,
                    platform:    deps.platform ?? defaultGifPlatformApi,
                    maxGifBytes: deps.maxGifBytes ?? GIF_EXPORT_MAX_BYTES,
                });
            }
            case 'clear': {
                return clearRecording(parsed, timerApi);
            }
        }
    };
}

/**
 * Returns true if `state` is no longer the authoritative entry for `tabId` in
 * the map, OR has been mutated to a different session, OR has been flipped
 * out of the recording flag. Used after every await in `startRecording` /
 * `stopRecording` to detect a concurrent `clear` / `stop` / fresh `start` that
 * orphaned this code path's captured `state` reference.
 */
function isStateSuperseded(tabId: number, state: GifTabState, session: number): boolean {
    return stateByTab.get(tabId) !== state || state.session !== session || !state.recording;
}

/**
 * Build the start_recording-shaped result for an aborted-or-superseded path.
 * Reports counts from the live entry (if any) so the caller sees the
 * post-clear state truthfully rather than from our orphaned `state`.
 *
 * Used only by `stopRecording` for the "concurrent clear/start replaced our
 * slot during the final-frame capture" recovery path. Stop is idempotent —
 * the caller asked for the timer to stop and (whoever owns the slot now) it
 * is in a stopped-or-restarted state, so reporting success is correct.
 *
 * NOT used by `startRecording`: a superseded start MUST throw rather than
 * return a success-shaped envelope, because the caller needs to know the
 * recording they just requested was canceled. See `superseded` checks in
 * `startRecordingInner` which throw `InvalidStateError`.
 */
function abortedStartResult(
    tabId: number,
    action: GifCreatorParams['action'],
    timerApi: GifTimerApi
): GifCreatorResult {
    const live = stateByTab.get(tabId);
    return {
        tabId,
        action,
        frameCount: live === undefined ? 0 : live.frames.length,
        durationMs: live === undefined ? 0 : elapsedMs(live, timerApi),
    };
}

/**
 * Standard error thrown when a `start_recording` is canceled mid-call by a
 * concurrent `clear()` or replacement `start_recording` that bumped the
 * session or removed the map entry. Distinct error type so the caller can
 * either retry (the recorder slot is now free) or surface a UI message.
 */
function startRecordingCanceledError(tabId: number): InvalidStateError {
    return new InvalidStateError(
        'gif_creator: start_recording was canceled by a concurrent clear()/start_recording call',
        { tabId, action: 'start_recording' }
    );
}

interface AutoStopReason {
    reason:     'max_frames' | 'max_duration'
    tabId:      number
    frames:     number
    durationMs: number
}

/**
 * Pass #9 bounded-buffer fallout: tear down the active timer, flip the
 * recording flag to false, and book the elapsed wall-clock time into
 * `pausedMs` so the post-stop result reports an honest `durationMs`.
 *
 * Safe to call from inside the interval callback: we don't bump
 * `state.session` here because the recording is being implicitly stopped
 * (frames are retained, not orphaned). A subsequent `stop_recording` call
 * sees `state.recording === false` and short-circuits the timer-cleanup +
 * final-capture path, returning the already-collected frames cleanly.
 * A subsequent `start_recording` call (instead of `stop_recording`) is
 * treated as a fresh-slate per the Pass #10 contract — see
 * `startRecording` — and resets `state.frames` + `state.pausedMs` before
 * the new session begins. Callers who want both behaviors (read prior
 * frames AND start a new recording) must `stop_recording`/`export` first.
 *
 * The auto-stop is silent because no structured logger is wired at this
 * layer yet (planned: P5/P6) and raw `console.*` is banned by the project's
 * ast-grep rule (see `.ast-grep/no-raw-console.yml`). Callers detect the
 * auto-stop by comparing `frameCount` / `durationMs` against
 * {@link MAX_FRAMES} / {@link MAX_RECORDING_MS}.
 *
 * `info` carries the trigger context for future logger wiring; rebound into a
 * discard variable so the body satisfies `no-unused-vars` until P5/P6 lands.
 */
function autoStopRecording(state: GifTabState, timerApi: GifTimerApi, info: AutoStopReason): void {
    if(state.timer !== undefined) {
        timerApi.clearInterval(state.timer);
        state.timer = undefined;
    }
    state.pausedMs += timerApi.now() - state.startTime;
    state.recording = false;
    const _info = info;
}

async function startRecording(
    params: GifCreatorParams,
    browser: CaptureBrowserApi,
    timerApi: GifTimerApi
): Promise<GifCreatorResult> {
    const state = getOrCreateState(params.tabId, timerApi);
    if(state.recording) {
        // Pass #7 race fix: if the slot was claimed but setup is still
        // in flight (`inFlightStart` defined), attach to the in-flight
        // promise instead of returning a transiently-true `recording`
        // flag that may be released if `tabs.get` rejects. Otherwise the
        // recording is fully running and a same-state echo is correct.
        if(state.inFlightStart !== undefined) {
            return state.inFlightStart;
        }
        // L-05 double-start: already recording — return current state without
        // restarting, with `alreadyRecording: true` so the caller can
        // distinguish "I just started a new recording" from "I called start
        // against a tab that was already recording". Counts/timestamps reflect
        // the pre-existing session's state, which is what the caller cares
        // about (since their start is idempotent against that session).
        return {
            tabId:            params.tabId,
            action:           'start_recording',
            frameCount:       state.frames.length,
            durationMs:       elapsedMs(state, timerApi),
            alreadyRecording: true,
        };
    }
    // Pass #10 fix: each fresh `start_recording` is a clean slate. If we're
    // here we know `state.recording === false` — either the prior session
    // was stopped explicitly (`stop_recording`) or it auto-stopped at the
    // MAX_FRAMES / MAX_RECORDING_MS cap. In either case the retained frames
    // and pausedMs belong to a *different* recording; pulling them into
    // the new session would inflate the next `frameCount` / `durationMs`
    // by up to {@link MAX_FRAMES} frames. Reset before bumping the session
    // so the post-bump invariant ("session N owns nothing") holds. Callers
    // that want the prior session's frames must call `stop_recording`
    // (idempotent; returns the retained frame count) or `export` BEFORE
    // calling `start_recording` again.
    state.frames = [];
    state.pausedMs = 0;
    // L-EB: a fresh session has not yet been stopped-and-consumed, so clear
    // the flag the previous session may have left set. Without this, the
    // very first `stop_recording` of the NEW session would see a stale
    // `stoppedConsumed === true` and wrongly return the zeroed `notStarted`
    // envelope instead of the new session's real frame count.
    state.stoppedConsumed = false;
    // Claim the recording slot BEFORE the await so a concurrent
    // `start_recording` call can't slip into the await window and start a
    // second interval. Bump the session counter so any in-flight captures
    // from a previous session that resolve after this point are rejected.
    state.recording = true;
    state.session += 1;
    const session = state.session;
    // Pass #7 race fix: expose this start's setup-promise to concurrent
    // callers. They short-circuit by awaiting `inFlightStart` instead of
    // reading `state.recording` directly, so a `tabs.get` rejection that
    // releases the slot also propagates the rejection (or the
    // recovery-path return value) to every caller.
    const startPromise = startRecordingInner(params, browser, timerApi, state, session);
    state.inFlightStart = startPromise;
    try {
        return await startPromise;
    } finally {
        // Always clear the in-flight pointer when this attempt is done —
        // either we succeeded (timer registered, recording is real) or we
        // failed (slot released, future calls should retry from scratch).
        // Guard against the rare case where another start has already
        // overwritten `inFlightStart`; only clear our own.
        if(state.inFlightStart === startPromise) {
            state.inFlightStart = undefined;
        }
    }
}

async function startRecordingInner(
    params: GifCreatorParams,
    browser: CaptureBrowserApi,
    timerApi: GifTimerApi,
    state: GifTabState,
    session: number
): Promise<GifCreatorResult> {
    // Check the tab exists before claiming success: a missing tab is a
    // `tab_not_found` error, not a recording that never captures a frame.
    try {
        await requireTab(browser.tabs, 'gif_creator', params.tabId);
    } catch (err) {
        // Release the slot we claimed pre-await before propagating, but only
        // if we still own it (a concurrent clear/stop may have already torn
        // it down — leave their teardown intact).
        if(!isStateSuperseded(params.tabId, state, session)) {
            state.recording = false;
        }
        throw err;
    }
    // The state may have been torn down (clear deletes the entry; stop or
    // a fresh start bumps the session). If we no longer own the slot, abort
    // the schedule entirely — `clearRecording` already deleted the map
    // entry, so we must NOT register an interval that would otherwise tick
    // forever against an orphaned `state` reference. Same idea for stop.
    //
    // THROW (not a success-shaped result): the caller asked us to start a
    // recording. We did not. Returning a success envelope here was the
    // bug Codex's 8th-pass review caught — the caller would believe the
    // recording was running when in fact it was canceled.
    if(isStateSuperseded(params.tabId, state, session)) {
        throw startRecordingCanceledError(params.tabId);
    }
    state.startTime = timerApi.now();
    // Capture the initial frame synchronously (before the first interval
    // tick fires) so the GIF reflects the page's pre-action state. The
    // schema description for `gif_creator` documents this contract: "When
    // starting recording, take a screenshot immediately after to capture
    // the initial state as the first frame." A failure here (or the tab not
    // being active in its window) is non-fatal — the recording still starts;
    // the frame counter will simply skip frame 0. We swallow the error per
    // the same best-effort policy used by the periodic capture below.
    try {
        const initial = await captureTabFrame(browser, params.tabId);
        // Concurrent stop/clear during this await would have re-bumped the
        // session OR replaced/deleted the map entry; only push if we still
        // own the slot.
        if(initial !== undefined && !isStateSuperseded(params.tabId, state, session)) {
            state.frames.push(initial);
        }
    } catch (error) {
        // Best-effort: don't fail the start_recording call on a single
        // captureVisibleTab failure. The interval below will retry.
        const _swallow = error;
    }
    // Final ownership check before scheduling: a concurrent clear/stop
    // during the captureVisibleTab await could have orphaned this `state`
    // reference. If so, bail out — we MUST NOT call `setInterval` with a
    // closure over an orphaned state, since nobody would clear that
    // interval and `captureVisibleTab` would keep firing every 200ms
    // forever (the in-callback session check only prevents pushes, not the
    // capture itself).
    //
    // THROW (not a success-shaped result): see the matching post-`tabs.get`
    // check above for the rationale.
    if(isStateSuperseded(params.tabId, state, session)) {
        throw startRecordingCanceledError(params.tabId);
    }
    state.timer = timerApi.setInterval(() => {
        // Pass #9 bounded-buffer guard: stop the recording before issuing
        // another capture if either cap has been reached. Done at the top
        // of the tick (not after the capture resolves) so we don't waste a
        // round-trip to the browser when we're already going to drop the
        // result. The post-capture push below also re-checks via
        // `isStateSuperseded` so any in-flight tick that started before the
        // auto-stop ran will safely no-op when it resolves.
        if(stateByTab.get(params.tabId) === state && state.session === session && state.recording) {
            const reachedFrameCap = state.frames.length >= MAX_FRAMES;
            const reachedDurationCap = timerApi.now() - state.startTime >= MAX_RECORDING_MS;
            if(reachedFrameCap || reachedDurationCap) {
                autoStopRecording(state, timerApi, {
                    reason:     reachedFrameCap ? 'max_frames' : 'max_duration',
                    tabId:      params.tabId,
                    frames:     state.frames.length,
                    durationMs: timerApi.now() - state.startTime,
                });
                return;
            }
        }
        // A frame only while the tab is active in its window (see
        // `captureTabFrame`). This is the captured `state` reference — if
        // `clear` deleted the map entry, the in-callback ownership check
        // below rejects the push (and ideally we'd also short-circuit the
        // capture call, but the only authoritative answer comes from the map
        // and the capture is already in flight by the time we re-check).
        captureTabFrame(browser, params.tabId)
            .then((dataUrl) => {
                // Skip a frame of a tab that was not active, and reject
                // late-arriving frames whose session has been superseded by a
                // stop/clear/restart, OR whose `state` reference is no longer
                // the live entry in the map (clear deletes the entry
                // entirely).
                if(dataUrl === undefined || isStateSuperseded(params.tabId, state, session)) {
                    return undefined;
                }
                state.frames.push(dataUrl);
                return undefined;
            })
            .catch((err: unknown) => {
                // Best-effort recorder: a single captureVisibleTab failure
                // must not kill the loop. There is no structured logger
                // wired at this layer (planned: P5/P6); surface the failure
                // through the per-frame counter that the caller already
                // sees via `frameCount`. Rebind into a discard variable so
                // the body is non-empty per the `no-empty` rule without
                // invoking `void` (banned by `sonarjs/void-use`).
                const _swallow = err;
            });
    }, CAPTURE_INTERVAL_MS);
    return {
        tabId:      params.tabId,
        action:     'start_recording',
        frameCount: state.frames.length,
        durationMs: elapsedMs(state, timerApi),
    };
}

/**
 * The window `tabId` is the active tab of, or `undefined` when it is not
 * active (or `tabs.get` reports no window). One `tabs.get` call; a missing tab
 * rejects (`tab_not_found`, through the shared probe).
 */
async function activeWindowOf(browser: CaptureBrowserApi, tabId: number): Promise<number | undefined> {
    const tab = await requireTab(browser.tabs, 'gif_creator', tabId);
    return tab.active === true && typeof tab.windowId === 'number' ? tab.windowId : undefined;
}

/**
 * Capture one frame of `tabId`, or `undefined` when the frame must be skipped
 * because the tab is not the active tab of its window. `captureVisibleTab`
 * captures whichever tab is active in the window, so the tab is checked just
 * before the capture and again just after it (same window, still active):
 * a frame of another tab is never returned. Never activates the tab. Rejects
 * when `tabs.get` or the capture rejects (the callers treat that as a skipped
 * frame too).
 */
async function captureTabFrame(browser: CaptureBrowserApi, tabId: number): Promise<string | undefined> {
    const windowId = await activeWindowOf(browser, tabId);
    if(windowId === undefined) {
        return undefined;
    }
    const dataUrl = await browser.tabs.captureVisibleTab(windowId, { format: 'png' });
    return await activeWindowOf(browser, tabId) === windowId ? dataUrl : undefined;
}

/**
 * Capture the final frame for `stopRecording` and (if we still own the slot
 * after the await) push it onto the just-stopped session's frames array.
 * Best-effort: a failed or skipped capture (see {@link captureTabFrame}) is
 * swallowed so a network blip doesn't prevent `stop_recording` from
 * completing.
 */
async function captureFinalFrame(
    params: GifCreatorParams,
    state: GifTabState,
    browser: CaptureBrowserApi
): Promise<void> {
    const session = state.session;
    try {
        const final = await captureTabFrame(browser, params.tabId);
        if(final !== undefined && stateByTab.get(params.tabId) === state && state.session === session) {
            state.frames.push(final);
        }
    } catch (error) {
        const _swallow = error;
    }
}

async function stopRecording(
    params: GifCreatorParams,
    browser: CaptureBrowserApi,
    timerApi: GifTimerApi
): Promise<GifCreatorResult> {
    const state = stateByTab.get(params.tabId);
    // L-05 stop-without-start: no recording state at all for this tabId.
    // L-EB stop-after-stop: state exists, isn't recording, AND a prior
    // `stop_recording` already delivered its frame count to a caller
    // (`stoppedConsumed === true`). In both cases the call is a no-op —
    // re-reporting the cached frameCount / durationMs would lie to the
    // caller (it implies a successful stop just happened). Surface the
    // no-op explicitly via `notStarted: true` with zeroed counts so callers
    // can tell a real stop from a redundant one.
    //
    // The deliberately-NOT-covered case: an *auto-stopped* session
    // (`recording === false` but `stoppedConsumed === false`). Its frames
    // have never been reported, so the first `stop_recording` after an
    // auto-stop still falls through to the success path below and returns
    // the real counts — that's the caller's only channel to learn what the
    // auto-stop captured. The success path then sets `stoppedConsumed` so
    // the SECOND stop becomes the L-EB no-op.
    if(state === undefined || (state.recording === false && state.stoppedConsumed)) {
        return {
            tabId:      params.tabId,
            action:     'stop_recording',
            frameCount: 0,
            durationMs: 0,
            notStarted: true,
        };
    }
    if(state.recording) {
        if(state.timer !== undefined) {
            timerApi.clearInterval(state.timer);
            state.timer = undefined;
        }
        // Capture the final frame BEFORE the session bump and `recording`
        // flip so a successful capture lands in the just-stopped session's
        // frames array. The schema description for `gif_creator` documents
        // this contract: "When stopping recording, take a screenshot
        // immediately before to capture the final state as the last frame."
        await captureFinalFrame(params, state, browser);
        // If a concurrent clear/start replaced or deleted our slot during
        // the final capture, our work is already done — return what the
        // replacement (if any) reports. We must NOT bump session/flip
        // recording on the orphaned `state` since that would leak state
        // changes to a captured closure that's already abandoned.
        if(stateByTab.get(params.tabId) !== state) {
            return abortedStartResult(params.tabId, 'stop_recording', timerApi);
        }
        state.pausedMs += timerApi.now() - state.startTime;
        state.recording = false;
        // Bump the session so any in-flight captureVisibleTab promises from
        // the just-stopped session can't push late frames after the timer
        // is cleared. Done AFTER the final capture above so its push lands
        // in the legitimate session.
        state.session += 1;
    }
    // Reached when EITHER this call performed the explicit stop above OR
    // the session was already auto-stopped (recording was false but
    // stoppedConsumed was false). Mark the frame count as consumed so a
    // subsequent `stop_recording` takes the L-EB no-op branch above.
    state.stoppedConsumed = true;
    return {
        tabId:      params.tabId,
        action:     'stop_recording',
        frameCount: state.frames.length,
        durationMs: elapsedMs(state, timerApi),
    };
}

interface ExportDeps {
    encoder:     GifEncoderApi
    platform:    GifPlatformApi
    maxGifBytes: number
}

/** Frame inter-delay in the encoded GIF, matching the ~5fps capture cadence. */
const GIF_FRAME_DELAY_MS = CAPTURE_INTERVAL_MS;

/**
 * Encode the retained PNG frames into an animated GIF and (unless
 * `download === false`) hand its bytes to the app in `_gifData` (base64) for
 * the app to save.
 *
 * Failure modes, all typed:
 *   - zero retained frames → `InvalidStateError` (nothing to encode; the
 *     retained frames are untouched so the caller can record more first).
 *   - encoder/worker unavailable (gif.js not packaged, runtime.getURL missing)
 *     → `NotSupportedError(requires: 'gif_encoder_bundle')` — surfaced from the
 *     default encoder/platform deps so a misbuilt bundle degrades cleanly
 *     rather than throwing an opaque internal error.
 *   - a GIF to deliver over `maxGifBytes` → `InvalidStateError` (frames kept).
 *
 * On success the result carries `gifSize` (bytes) and, when delivering,
 * `_gifData`.
 */
async function exportRecording(
    params: GifCreatorParams,
    timerApi: GifTimerApi,
    deps: ExportDeps
): Promise<GifCreatorResult> {
    const state = stateByTab.get(params.tabId);
    const frames = state?.frames ?? [];
    if(frames.length === 0) {
        // Nothing to encode. Distinct from a missing tab: the recorder slot may
        // exist but hold no frames (export before any capture, after clear, or
        // a recording whose tab was never the active tab of its window).
        throw new InvalidStateError(
            'gif_creator: export has no frames to encode — start_recording and capture at least one frame first '
            + '(frames are captured only while the tab is the active tab of its window). Frames are also lost when '
            + "Safari unloads the extension's background page after a while idle: export soon after stop_recording.",
            { tool: 'gif_creator', action: 'export', tabId: params.tabId, frameCount: 0 }
        );
    }
    const blob = await encodeFramesToGif(frames, params.quality ?? DEFAULT_GIF_QUALITY, deps);
    const durationMs = state === undefined ? 0 : elapsedMs(state, timerApi);
    const out: GifCreatorResult = {
        tabId:      params.tabId,
        action:     'export',
        frameCount: frames.length,
        durationMs,
        gifSize:    blob.size,
    };
    // `download` defaults to true for export (per the schema: "Always set this
    // to true for the 'export' action"). Only an explicit `false` skips
    // delivery — useful for callers that just want the encoded size.
    if(params.download !== false) {
        if(blob.size > deps.maxGifBytes) {
            throw new InvalidStateError(
                `gif_creator: the GIF is ${blob.size.toString()} bytes, over the ${deps.maxGifBytes.toString()}-byte `
                + 'export limit. Clear and record a shorter clip.',
                { tool: 'gif_creator', action: 'export', tabId: params.tabId, gifSize: blob.size, limit: deps.maxGifBytes }
            );
        }
        out._gifData = encodeBase64(new Uint8Array(await blob.arrayBuffer()));
    }
    return out;
}

/**
 * Drive the `gif.js` encoder: size it to the first frame, draw + add every
 * frame, then resolve with the finished Blob. Frames whose dimensions differ
 * from frame 0 are drawn onto the same-sized first-frame canvas (top-left), so
 * a mid-recording viewport resize doesn't desync the GIF — `captureVisibleTab`
 * already yields uniform viewport dimensions in practice.
 */
async function encodeFramesToGif(
    frames: readonly string[],
    quality: number,
    deps: ExportDeps
): Promise<Blob> {
    const workerScript = deps.platform.getResourceUrl('gif.worker.js');
    const gif = deps.encoder.create({ workerScript, quality });
    const finished = new Promise<Blob>((resolve, reject) => {
        gif.on('finished', (blob) => {
            if(blob.size === 0) {
                reject(new Error('gif_creator: encoder produced an empty GIF'));
                return;
            }
            resolve(blob);
        });
    });
    // Decode + add frames sequentially. The decode is async (image load); doing
    // it in order keeps frame ordering deterministic and bounds peak memory to
    // one decoded canvas at a time on top of the retained PNG strings.
    for(const dataUrl of frames) {
        // eslint-disable-next-line no-await-in-loop -- frames must be decoded and added in capture order; parallel decode would scramble ordering
        const { frame } = await deps.platform.decodeFrame(dataUrl);
        gif.addFrame(frame, { delay: GIF_FRAME_DELAY_MS, copy: true });
    }
    gif.render();
    return finished;
}

function clearRecording(params: GifCreatorParams, timerApi: GifTimerApi): GifCreatorResult {
    const state = stateByTab.get(params.tabId);
    if(state === undefined) {
        return {
            tabId:      params.tabId,
            action:     'clear',
            frameCount: 0,
            durationMs: 0,
        };
    }
    if(state.timer !== undefined) {
        timerApi.clearInterval(state.timer);
        state.timer = undefined;
    }
    // Bump the session so any in-flight captureVisibleTab promises drop
    // their frames instead of pushing onto the soon-to-be-orphaned array.
    state.session += 1;
    state.recording = false;
    stateByTab.delete(params.tabId);
    return {
        tabId:      params.tabId,
        action:     'clear',
        frameCount: 0,
        durationMs: 0,
    };
}
