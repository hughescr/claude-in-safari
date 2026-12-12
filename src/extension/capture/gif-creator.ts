/**
 * `gif_creator` tool handler.
 *
 * Records a sequence of screenshots at ~5fps via `captureVisibleTab` and
 * encodes them into an animated GIF while the recording runs. The four
 * actions:
 *
 *   - `start_recording` — start the recording's GIF encoder (a Web Worker
 *     running the WebAssembly encoder: `gif-encoder.ts`, `gif-worker.ts`,
 *     `wasm/gif-encoder/`), capture the first frame and start the periodic
 *     capture timer. No-op if already recording.
 *   - `stop_recording`  — clear the timer, capture the final frame, wait for
 *     the encoder to add every capture, and finish the GIF; the finished
 *     bytes are kept for `export` and the worker is released.
 *   - `export`          — hand over the GIF: the finished one of a stopped
 *     recording, or, for a recording still running, the GIF of the captures
 *     so far (the recording goes on). The result reports `gifSize` (bytes).
 *     Unless `download` is explicitly `false`, the GIF's bytes go to the app
 *     in the reserved `_gifData` result field (base64); the app saves them to
 *     a file and replaces the field with `path` and `filename`
 *     (`ToolDispatcher.persistGifExport`), so the bytes never reach the MCP
 *     client. Safari has no `downloads` WebExtension API.
 *   - `clear`           — drop the recording, its GIF and any timer state, and
 *     release its encoder.
 *
 * ## Encoded as it is captured
 *
 * A tick checks the tab, calls `captureVisibleTab` and offers the capture to
 * the recording's stream (`gif-stream.ts`): a capture byte-identical to the
 * one before is not decoded at all; any other waits, as its PNG bytes, in a
 * queue bounded by bytes (a capture that does not fit is skipped and counted)
 * until the GIF worker decodes it, scales it and adds it to the growing GIF.
 * So a recording holds a bounded queue and its GIF, never its captures. The
 * GIF's size is fixed by the recording's first capture: the viewport's size
 * in CSS pixels, or the capture's own size when the viewport's cannot be read.
 * The viewport is read for the first capture, and again only when a capture's
 * pixel size differs from the one before it (the window was resized or moved
 * to another display). A capture then of another aspect is drawn scaled to
 * fit inside the GIF's size, centred over black, so a mid-recording resize
 * never changes the GIF's size or distorts a frame. Each frame is shown until
 * the next frame that changed something was captured, so a stretch with no
 * frames (the tab was not active, a capture was skipped) lasts as long in the
 * GIF as it did. The encoder learns its palette from the first frame and gives
 * a later frame that palette fits poorly a palette of its own, writes only the
 * part of each frame that changed, and folds a frame identical to the one
 * before into its delay. `options.quality` (1–30, default 10), read from
 * `start_recording`, is the palette learner's sampling factor: 1 learns from
 * every pixel (best, slowest), 30 from one in thirty. An `export` asking for
 * another quality gets the GIF as recorded, with a `note` saying so.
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
 *   (~200 ms, driven by `setInterval`), the encoder worker and the GIF are
 *   held in the bg page's memory. If Safari unloads the bg page during an
 *   active recording (idle-unload cycle), the timer is silently dropped and
 *   the recording is lost. Callers should issue `stop_recording` / `export`
 *   before expected idle periods.
 * - **Viewport only**: `captureVisibleTab` cannot scroll-stitch. Long pages
 *   are cropped at the visible region.
 * - **No click overlays** — the Chrome upstream uses Chrome DevTools Protocol
 *   to draw click indicators on each frame, plus drag-path arrows, action
 *   labels, a progress bar, and a watermark (the `options.show*` schema
 *   fields). WebExtensions has no CDP frame-compositing path; the encoder here
 *   emits the raw captured viewport frames only. The `options.show*` flags are
 *   accepted (schema parity) but ignored; `options.quality` IS honored.
 *
 * ## Bounded recording
 *
 * Recording is capped along three axes:
 *
 * - **{@link MAX_FRAMES} = 6000** frames (~20 minutes at the ~5fps capture
 *   rate).
 * - **{@link MAX_RECORDING_MS} = 20 minutes**. Hard ceiling on session
 *   duration regardless of capture rate.
 * - **{@link GIF_EXPORT_MAX_BYTES}**: the encoder refuses a frame that would
 *   take the finished GIF past the size `export` can deliver, and the
 *   recording stops there.
 *
 * A capture tick that comes while the previous tick's frame is still being
 * captured is skipped, so a slow capture never piles up work. When the frame
 * or duration cap is reached the next interval tick auto-stops the recording;
 * the size cap stops it as soon as the encoder refuses a frame. The timer is
 * cleared, the `recording` flag is flipped to false and the GIF is finished.
 * A subsequent `stop_recording` call returns its counts (it observes the
 * already-stopped state and short-circuits the final-frame capture). The
 * recording remembers which cap stopped it, and the results of
 * `stop_recording` and `export` say so (`stoppedBy` and `limit`, present only
 * for a recording the connector stopped; a fresh `start_recording` forgets
 * it). A failure of the encoder also stops the recording; the next
 * `stop_recording` and every `export` then fail with it.
 *
 * ## start_recording-after-stop contract
 *
 * `start_recording` is *always* a clean slate. When called against a tab
 * whose state is `recording=false` (whether stopped explicitly via
 * `stop_recording` or implicitly via the auto-stop above), the new session
 * drops the previous recording's GIF and resets `state.pausedMs = 0` BEFORE
 * scheduling the new capture loop. Callers who want the prior recording MUST
 * call `export` BEFORE calling `start_recording` again.
 */

import { InternalError, InvalidParamsError, InvalidStateError } from '../../errors';
import { type ExecuteScriptBrowserApi, encodeBase64, requireTab } from '../../shared';
import { isObject } from '../../utils';
import { type GifEncoderApi, buildWorkerGifEncoder } from './gif-encoder';
import { type FrameGeometry, type GifFramesApi, defaultGifFramesApi, planFrameSize } from './gif-frames';
import { type Capture, GifRecordingStream, MAX_QUEUED_CAPTURE_BYTES, type PreparedCapture } from './gif-stream';
import { speedForQuality } from './gif-wasm';
import { type CaptureBrowserApi, readTabViewportSize } from './screenshot';
import { pngDataUrlSize } from './screenshot-scale';

/** The browser APIs `gif_creator` uses: tab checks and captures, and the viewport-size script. */
type GifBrowserApi = CaptureBrowserApi & ExecuteScriptBrowserApi;

/**
 * The largest GIF a recording grows to, in bytes (50 MB): the encoder refuses
 * a frame that would take the finished GIF past it and the recording stops
 * (`stoppedBy: 'max_gif_bytes'`), so every GIF can be exported. The base64
 * text of a GIF this size (~67 MB) stays well inside the fragment layer's
 * per-message ceiling and the app's memory. Mirrors
 * `ToolDispatcher.gifExportMaxBytes`, which the app re-applies before saving;
 * the two must stay equal (`tests/contract/inline-limits-parity.test.ts`).
 */
export const GIF_EXPORT_MAX_BYTES = 50_000_000;

/** ~5fps. Tunable in a future phase if perf data warrants. */
const CAPTURE_INTERVAL_MS = 200;

/**
 * Hard cap on frames in a single recording session. At
 * {@link CAPTURE_INTERVAL_MS} = 200 ms (~5 fps), 6000 frames is roughly 20
 * minutes of capture. Pairs with {@link MAX_RECORDING_MS}: every other buffer
 * in the codebase is capped (console: 1000 entries; network: 500 entries;
 * pattern length: 200 chars), so a forgotten recording must stop too.
 *
 * When the recording reaches this size the next interval tick auto-stops the
 * session, and the GIF so far is kept for `stop_recording` / `export`.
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

/** The background page's console, where the stop line goes (the only log sink in the extension). */
function consoleLog(message: string): void {
    // ast-grep-ignore: no-raw-console
    console.info(`[claude-in-safari] ${message}`); // eslint-disable-line no-console -- the background page inspector is the only log sink in the extension
}

interface GifTabState {
    /** The recording's encoding pipeline; none before `start_recording` opened it. */
    stream?:         GifRecordingStream
    /** The quality the recording is encoded at (`start_recording`'s `options.quality`). */
    quality:         number
    /**
     * The finished GIF of a stopped recording (`undefined` inside: no frame was
     * added), or its failure. Set when the recording stops, however it stops.
     */
    finished?:       Promise<Uint8Array | undefined>
    /** Which cap ended the recording, when the connector stopped it ({@link autoStopRecording}); a fresh start clears it. */
    autoStop?:       AutoStop
    /** The recording's frame sizes: the GIF's, fixed by its first capture, and the last capture's. */
    geometry:        FrameGeometry
    /** An interval tick's capture, while it runs; the next tick is skipped until it is done. */
    tickInFlight?:   Promise<void>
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
     * ended via an explicit `stop_recording` or via an auto-stop whose counts
     * the first `stop_recording` then reported. A SUBSEQUENT
     * `stop_recording` against the same (still-in-map, `recording === false`)
     * state observes this flag and returns the zeroed `notStarted` envelope
     * instead of re-reporting the already-consumed frame count.
     *
     * Why a flag and not just `recording === false`: an *auto-stopped*
     * session also has `recording === false` but its counts have NOT yet
     * been reported — the first `stop_recording` after an auto-stop is the
     * caller's only chance to learn what was captured, so it must return the
     * real counts. `stoppedConsumed` separates "stopped, counts already
     * delivered" from "stopped, counts still pending delivery".
     *
     * Reset to `false` by `start_recording` (a fresh session is a clean
     * slate).
     */
    stoppedConsumed: boolean
    /**
     * Monotonic session counter. Bumped on every `start_recording` (after a
     * teardown). Capture closures capture the session at scheduling time and
     * only offer frames if their captured session matches `state.session` —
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
 * resident at once. Each entry holds an encoder worker while it records and a
 * GIF of up to {@link GIF_EXPORT_MAX_BYTES} once stopped, so the outer map
 * has to be bounded — otherwise a model that loops `start_recording` against
 * synthetic / already-closed tab IDs (a buggy or adversarial caller) accretes
 * state indefinitely.
 *
 * Sixteen is generous: the model has no legitimate reason to record sixteen
 * tabs simultaneously. When the cap is reached we evict the oldest non-
 * recording entry; if every entry is actively recording the new
 * `start_recording` is rejected with an `InvalidStateError` so the caller
 * knows to stop or clear an existing slot first.
 */
export const MAX_GIF_TABS = 16;

/**
 * Forget `state`'s recording: stop its timer, release its encoder and drop its
 * GIF. Bumps the session so any in-flight `captureVisibleTab` promise drops its
 * late-arriving frame.
 */
function teardown(state: GifTabState, timerApi: GifTimerApi): void {
    if(state.timer !== undefined) {
        timerApi.clearInterval(state.timer);
        state.timer = undefined;
    }
    state.session += 1;
    state.recording = false;
    state.inFlightStart = undefined;
    state.stream?.close();
    state.stream = undefined;
    state.finished = undefined;
    state.tickInFlight = undefined;
}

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
        teardown(state, defaultGifTimerApi);
    }
    stateByTab.clear();
}

/**
 * Tear down any per-tab `gif_creator` state for `tabId`. Called from the
 * lifecycle wiring (`tabs.onRemoved` and `tabs.onUpdated` URL-change events)
 * to keep memory bounded — a recording that was started against a tab and
 * then forgotten (tab closed, page navigated) must not keep its encoder, its
 * GIF or its capture timer.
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
    teardown(state, timerApi);
    stateByTab.delete(tabId);
}

interface GifCreatorParams {
    action:    'start_recording' | 'stop_recording' | 'export' | 'clear'
    tabId:     number
    download?: boolean
    /**
     * Parsed from the schema's `options` object. Only `quality` is honored by
     * the Safari encoder (1-30, lower = better/slower; default 10: the palette
     * learner's sampling factor, see the file header), and only from
     * `start_recording`. The visual overlay flags (`showClickIndicators` etc.)
     * are accepted at the schema level for parity but ignored — WebExtensions
     * has no CDP frame-compositing path. See the file header "No click
     * overlays" limitation.
     */
    quality?:  number
}

/**
 * Quality bounds 1-30 (lower = better, slower). Default 10 matches the
 * upstream schema's documented default.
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
    /**
     * Present on a `stop_recording` or `export` result for a recording the
     * connector stopped by itself: the cap that did, so the caller can tell
     * the recording ended early. Absent for a recording the caller stopped.
     */
    stoppedBy?:        AutoStopReason
    /**
     * With `stoppedBy`: the cap's value, in the unit of its reason (frames for
     * `max_frames`, milliseconds for `max_duration`, bytes for
     * `max_gif_bytes`).
     */
    limit?:            number
    /**
     * On a `stop_recording` or `export` result: how many captures were left
     * out because the queue of captures waiting for the encoder was full
     * (each time, the frame before stays on screen longer). Absent when none
     * was.
     */
    skippedFrames?:    number
    /** On an `export` that asked for another `options.quality` than the recording's: why the GIF has the recording's. */
    note?:             string
}

/** The cap that made the connector stop a recording. */
type AutoStopReason = 'max_duration' | 'max_frames' | 'max_gif_bytes';

/** A recording the connector stopped: the cap and its value. */
interface AutoStop {
    reason: AutoStopReason
    limit:  number
}

/**
 * The result fields of `state`'s recording that are present only when they
 * apply: `stoppedBy` / `limit` (the connector stopped it) and `skippedFrames`.
 */
function recordingFields(state: GifTabState | undefined): Pick<GifCreatorResult, 'limit' | 'skippedFrames' | 'stoppedBy'> {
    const skipped = state?.stream?.stats.skipped ?? 0;
    return {
        ...state?.autoStop === undefined ? {} : { stoppedBy: state.autoStop.reason, limit: state.autoStop.limit },
        ...skipped === 0 ? {} : { skippedFrames: skipped },
    };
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
            teardown(otherState, timerApi);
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
        // Outer-map cap: when adding a new tab would exceed MAX_GIF_TABS,
        // evict the oldest non-recording entry first. Map iteration is
        // insertion-ordered, so the first non-recording entry we encounter IS
        // the oldest one. If every resident entry is still actively recording,
        // `evictOldestIdle` throws `InvalidStateError`.
        if(stateByTab.size >= MAX_GIF_TABS) {
            evictOldestIdle(tabId, timerApi);
        }
        state = {
            quality:         DEFAULT_GIF_QUALITY,
            geometry:        {},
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

/** The frames in `state`'s recording. */
function frameCountOf(state: GifTabState | undefined): number {
    return state?.stream?.frameCount ?? 0;
}

interface GifCreatorDeps {
    browser:         GifBrowserApi
    timerApi?:       GifTimerApi
    /**
     * GIF encoder. Defaults to {@link buildWorkerGifEncoder} (the WebAssembly
     * encoder in a `gif-worker.js` Worker). Tests inject their own.
     */
    encoder?:        GifEncoderApi
    /**
     * Keeping captures and, when the worker cannot, decoding them. Defaults to
     * {@link defaultGifFramesApi} (the background page's APIs). Tests inject
     * their own.
     */
    frames?:         GifFramesApi
    /** GIF size cap. Defaults to {@link GIF_EXPORT_MAX_BYTES}; test seam. */
    maxGifBytes?:    number
    /** Queue bound. Defaults to {@link MAX_QUEUED_CAPTURE_BYTES}; test seam. */
    maxQueuedBytes?: number
    /** Where the line each finished recording logs goes. Defaults to the background page's console; test seam. */
    log?:            (message: string) => void
}

/** What recording needs. */
interface RecordDeps {
    browser:        GifBrowserApi
    frames:         GifFramesApi
    timer:          GifTimerApi
    encoder:        GifEncoderApi
    maxGifBytes:    number
    maxQueuedBytes: number
    log:            (message: string) => void
}

export function buildGifCreatorHandler(deps: GifCreatorDeps): (params: unknown) => Promise<GifCreatorResult> {
    const record: RecordDeps = {
        browser:        deps.browser,
        frames:         deps.frames ?? defaultGifFramesApi,
        timer:          deps.timerApi ?? defaultGifTimerApi,
        encoder:        deps.encoder ?? buildWorkerGifEncoder(),
        maxGifBytes:    deps.maxGifBytes ?? GIF_EXPORT_MAX_BYTES,
        maxQueuedBytes: deps.maxQueuedBytes ?? MAX_QUEUED_CAPTURE_BYTES,
        log:            deps.log ?? consoleLog,
    };
    return async (rawParams: unknown): Promise<GifCreatorResult> => {
        const parsed = parseParams(rawParams);
        switch(parsed.action) {
            case 'start_recording': {
                return startRecording(parsed, record);
            }
            case 'stop_recording': {
                return stopRecording(parsed, record);
            }
            case 'export': {
                return exportRecording(parsed, record);
            }
            case 'clear': {
                return clearRecording(parsed, record.timer);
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
 * Build the stop_recording-shaped result for a superseded path. Reports
 * counts from the live entry (if any) so the caller sees the post-clear state
 * truthfully rather than from our orphaned `state`.
 *
 * Used only by `stopRecording` for the "concurrent clear/start replaced our
 * slot during the final-frame capture" recovery path. Stop is idempotent —
 * the caller asked for the timer to stop and (whoever owns the slot now) it
 * is in a stopped-or-restarted state, so reporting success is correct.
 *
 * NOT used by `startRecording`: a superseded start MUST throw rather than
 * return a success-shaped envelope, because the caller needs to know the
 * recording they just requested was canceled.
 */
function supersededStopResult(tabId: number, timerApi: GifTimerApi): GifCreatorResult {
    const live = stateByTab.get(tabId);
    return {
        tabId,
        action:     'stop_recording',
        frameCount: frameCountOf(live),
        durationMs: live === undefined ? 0 : elapsedMs(live, timerApi),
        ...recordingFields(live),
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

/** Log what the recording of `tabId` did, once it is finished (or failed). */
function logFinished(stream: GifRecordingStream, tabId: number, outcome: string, log: (message: string) => void): void {
    const s = stream.stats;
    log(
        `gif_creator: the recording of tab ${tabId.toString()} ${outcome}: ${s.captures.toString()} captures, `
        + `${s.decoded.toString()} decoded, ${s.identical.toString()} byte-identical to the one before (not decoded), `
        + `${s.folded.toString()} identical after decoding (folded by the encoder), ${s.localPalettes.toString()} local palettes, `
        + `${s.skipped.toString()} skipped (queue full), GIF ${s.gifBytes.toString()} bytes; ${stream.decodePath}`
    );
}

/**
 * Finish `state`'s recording (it has stopped, however it stopped): wait for the
 * encoder to add every capture, keep the finished GIF in `state.finished`,
 * release the encoder, and log what the recording did.
 */
function finishRecording(tabId: number, state: GifTabState, record: RecordDeps): void {
    const { stream } = state;
    if(stream === undefined || state.finished !== undefined) {
        return;
    }
    const finished = stream.finish().finally(() => {
        stream.close();
    });
    state.finished = finished;
    finished
        .then(gif => (gif === undefined ? 'ended with no frames' : 'is finished'))
        .catch((err: unknown) => `failed (${err instanceof Error ? err.message : String(err)})`)
        .then((outcome) => {
            logFinished(stream, tabId, outcome, record.log);
            return undefined;
        })
        .catch(swallow);
}

/** Stop `state`'s timer and book the elapsed time, leaving its counts for `stop_recording`; nothing when it is not recording. */
function haltRecording(state: GifTabState, timerApi: GifTimerApi): void {
    if(!state.recording) {
        return;
    }
    if(state.timer !== undefined) {
        timerApi.clearInterval(state.timer);
        state.timer = undefined;
    }
    state.pausedMs += timerApi.now() - state.startTime;
    state.recording = false;
}

/**
 * Bounded-recording fallout: tear down the active timer, flip the recording
 * flag to false, remember which cap `stop` was (the results of
 * `stop_recording` and `export` report it), book the elapsed wall-clock time
 * into `pausedMs` so the post-stop result reports an honest `durationMs`, and
 * finish the GIF.
 *
 * Safe to call from inside the interval callback: we don't bump
 * `state.session` here because the recording is being implicitly stopped
 * (its GIF is kept, not orphaned). A subsequent `stop_recording` call sees
 * `state.recording === false` and short-circuits the timer-cleanup +
 * final-capture path, returning the recording's counts.
 */
function autoStopRecording(tabId: number, state: GifTabState, record: RecordDeps, stop: AutoStop): void {
    haltRecording(state, record.timer);
    state.autoStop = stop;
    finishRecording(tabId, state, record);
}

async function startRecording(params: GifCreatorParams, record: RecordDeps): Promise<GifCreatorResult> {
    const timerApi = record.timer;
    const state = getOrCreateState(params.tabId, timerApi);
    if(state.recording) {
        // Race fix: if the slot was claimed but setup is still in flight
        // (`inFlightStart` defined), attach to the in-flight promise instead
        // of returning a transiently-true `recording` flag that may be
        // released if `tabs.get` rejects. Otherwise the recording is fully
        // running and a same-state echo is correct.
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
            frameCount:       frameCountOf(state),
            durationMs:       elapsedMs(state, timerApi),
            alreadyRecording: true,
        };
    }
    // Each fresh `start_recording` is a clean slate. If we're here we know
    // `state.recording === false` — either the prior session was stopped
    // explicitly (`stop_recording`) or it auto-stopped at a cap. In either
    // case the prior GIF and pausedMs belong to a *different* recording.
    // Reset before bumping the session so the post-bump invariant ("session N
    // owns nothing") holds. Callers that want the prior recording must call
    // `export` BEFORE calling `start_recording` again.
    teardown(state, timerApi);
    state.autoStop = undefined;
    state.geometry = {};
    state.pausedMs = 0;
    state.quality = params.quality ?? DEFAULT_GIF_QUALITY;
    // L-EB: a fresh session has not yet been stopped-and-consumed, so clear
    // the flag the previous session may have left set. Without this, the
    // very first `stop_recording` of the NEW session would see a stale
    // `stoppedConsumed === true` and wrongly return the zeroed `notStarted`
    // envelope instead of the new session's real frame count.
    state.stoppedConsumed = false;
    // Claim the recording slot BEFORE the await so a concurrent
    // `start_recording` call can't slip into the await window and start a
    // second interval. `teardown` bumped the session counter so any in-flight
    // captures from a previous session that resolve after this point are
    // rejected.
    state.recording = true;
    const session = state.session;
    // Expose this start's setup-promise to concurrent callers. They
    // short-circuit by awaiting `inFlightStart` instead of reading
    // `state.recording` directly, so a `tabs.get` rejection that releases the
    // slot also propagates the rejection to every caller.
    const startPromise = startRecordingInner(params, record, state, session);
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

/** Release the slot `state` claimed for `session`, unless a concurrent clear/stop/start already took it. */
function releaseSlot(params: GifCreatorParams, state: GifTabState, session: number): void {
    if(!isStateSuperseded(params.tabId, state, session)) {
        state.recording = false;
    }
}

/**
 * Open the recording's encoder (a `gif-worker.js` Worker) and its stream. A
 * missing or broken encoder bundle fails `start_recording` (`not_supported`).
 */
async function openStream(params: GifCreatorParams, record: RecordDeps, state: GifTabState, session: number): Promise<GifRecordingStream> {
    const encoderSession = await record.encoder.open({ quality: state.quality, maxBytes: record.maxGifBytes });
    const owned = (): boolean => !isStateSuperseded(params.tabId, state, session);
    return new GifRecordingStream({
        session:        encoderSession,
        frames:         record.frames,
        originMs:       record.timer.now(),
        lastFrameMs:    CAPTURE_INTERVAL_MS,
        maxQueuedBytes: record.maxQueuedBytes,
        onFull:         () => {
            const stop: AutoStop = { reason: 'max_gif_bytes', limit: record.maxGifBytes };
            if(owned()) {
                autoStopRecording(params.tabId, state, record, stop);
            } else if(stateByTab.get(params.tabId) === state && state.stream?.full === true) {
                // A frame still queued when the caller stopped the recording did
                // not fit: the GIF ends early all the same, so the results say so.
                state.autoStop ??= stop;
            }
        },
        onFailure: () => {
            if(owned()) {
                haltRecording(state, record.timer);
                finishRecording(params.tabId, state, record);
            }
        },
    });
}

async function startRecordingInner(
    params: GifCreatorParams,
    record: RecordDeps,
    state: GifTabState,
    session: number
): Promise<GifCreatorResult> {
    const timerApi = record.timer;
    // Check the tab exists and start the encoder before claiming success: a
    // missing tab is a `tab_not_found` error, not a recording that never
    // captures a frame, and a recording that cannot be encoded is
    // `not_supported`.
    let stream: GifRecordingStream;
    try {
        await requireTab(record.browser.tabs, 'gif_creator', params.tabId);
        stream = await openStream(params, record, state, session);
    } catch (err) {
        // Release the slot we claimed pre-await before propagating, but only
        // if we still own it (a concurrent clear/stop may have already torn
        // it down — leave their teardown intact).
        releaseSlot(params, state, session);
        throw err;
    }
    // The state may have been torn down (clear deletes the entry; stop or
    // a fresh start bumps the session). If we no longer own the slot, abort
    // the schedule entirely and release the encoder we just started — we must
    // NOT register an interval that would otherwise tick forever against an
    // orphaned `state` reference.
    //
    // THROW (not a success-shaped result): the caller asked us to start a
    // recording. We did not.
    if(isStateSuperseded(params.tabId, state, session)) {
        stream.close();
        throw startRecordingCanceledError(params.tabId);
    }
    state.stream = stream;
    state.startTime = timerApi.now();
    // Capture the initial frame (before the first interval tick fires) so the
    // GIF reflects the page's pre-action state. The schema description for
    // `gif_creator` documents this contract: "When starting recording, take a
    // screenshot immediately after to capture the initial state as the first
    // frame." A failure here (or the tab not being active in its window) is
    // non-fatal — the recording still starts; the interval below will retry.
    await captureFrame(record, params.tabId, state, session).catch(swallow);
    // Final ownership check before scheduling: a concurrent clear/stop
    // during the captureVisibleTab await could have orphaned this `state`
    // reference. If so, bail out — we MUST NOT call `setInterval` with a
    // closure over an orphaned state, since nobody would clear that
    // interval and `captureVisibleTab` would keep firing every 200ms
    // forever (the in-callback session check only prevents offers, not the
    // capture itself).
    if(isStateSuperseded(params.tabId, state, session)) {
        throw startRecordingCanceledError(params.tabId);
    }
    state.timer = timerApi.setInterval(() => {
        captureTick(params.tabId, record, state, session);
    }, CAPTURE_INTERVAL_MS);
    return {
        tabId:      params.tabId,
        action:     'start_recording',
        frameCount: frameCountOf(state),
        durationMs: elapsedMs(state, timerApi),
    };
}

/** A rejection handler for best-effort captures: a failed capture is a skipped frame. */
function swallow(err: unknown): void {
    const _skipped = err;
}

/**
 * The cap the recording of `state` has reached ({@link MAX_FRAMES},
 * {@link MAX_RECORDING_MS}) with its value, if any. The GIF size cap is the
 * encoder's (it stops the recording when it refuses a frame).
 */
function reachedCap(state: GifTabState, timerApi: GifTimerApi): AutoStop | undefined {
    if(frameCountOf(state) >= MAX_FRAMES) {
        return { reason: 'max_frames', limit: MAX_FRAMES };
    }
    return timerApi.now() - state.startTime >= MAX_RECORDING_MS ? { reason: 'max_duration', limit: MAX_RECORDING_MS } : undefined;
}

/**
 * One interval tick of the recording `session` of `tabId`: auto-stop at a
 * cap, else capture a frame, unless the previous tick's capture is still
 * running (then this tick is skipped).
 */
function captureTick(tabId: number, record: RecordDeps, state: GifTabState, session: number): void {
    // Stop the recording before issuing another capture if a cap has been
    // reached. Done at the top of the tick (not after the capture resolves)
    // so we don't waste a round-trip to the browser when we're already going
    // to drop the result.
    if(isStateSuperseded(tabId, state, session)) {
        return;
    }
    const stop = reachedCap(state, record.timer);
    if(stop !== undefined) {
        autoStopRecording(tabId, state, record, stop);
        return;
    }
    if(state.tickInFlight !== undefined) {
        return;
    }
    const tick = { done: Promise.resolve() };
    tick.done = captureFrame(record, tabId, state, session).catch(swallow).finally(() => {
        // Only this tick's own pointer: a later recording of the tab may have started its own.
        if(state.tickInFlight === tick.done) {
            state.tickInFlight = undefined;
        }
    });
    state.tickInFlight = tick.done;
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
 * Capture one frame of `tabId` (a PNG data URL) and the time it was taken, or
 * `undefined` when the frame must be skipped because the tab is not the
 * active tab of its window. `captureVisibleTab` captures whichever tab is
 * active in the window, so the tab is checked just before the capture and
 * again just after it (same window, still active): a frame of another tab is
 * never returned. Never activates the tab. Rejects when `tabs.get` or the
 * capture rejects (the callers treat that as a skipped frame too).
 */
async function captureTabFrame(record: RecordDeps, tabId: number): Promise<Capture | undefined> {
    const windowId = await activeWindowOf(record.browser, tabId);
    if(windowId === undefined) {
        return undefined;
    }
    const dataUrl = await record.browser.tabs.captureVisibleTab(windowId, { format: 'png' });
    const at = record.timer.now();
    return await activeWindowOf(record.browser, tabId) === windowId ? { dataUrl, at } : undefined;
}

/**
 * Keep `capture` for the encoder: its PNG `Blob`, its own size (from the PNG
 * header) and the size it is drawn at in the GIF ({@link planFrameSize}: the
 * viewport's size is read only for the recording's first capture and when a
 * capture's pixel size differs from the one before it). A capture whose size
 * cannot be read from its PNG header is no frame (the rejection skips it).
 */
async function prepareCapture(record: RecordDeps, tabId: number, geometry: FrameGeometry, capture: Capture): Promise<PreparedCapture> {
    const size = pngDataUrlSize(capture.dataUrl);
    if(size === undefined) {
        throw new InternalError('gif_creator: a capture is not a PNG whose size can be read', { tool: 'gif_creator', action: 'capture' });
    }
    const target = await planFrameSize(geometry, size, () => readTabViewportSize(record.browser, tabId, 'gif_creator'));
    const png = await record.frames.keep(capture.dataUrl);
    const fit = target ?? size;
    return { image: { png, size, fit }, gif: geometry.gif ?? fit };
}

/**
 * Capture one frame of `tabId` ({@link captureTabFrame}) and offer it to the
 * recording's stream, if the recording `session` still owns `state` then.
 */
async function captureFrame(record: RecordDeps, tabId: number, state: GifTabState, session: number): Promise<void> {
    const capture = await captureTabFrame(record, tabId);
    const { stream } = state;
    if(capture === undefined || stream === undefined || isStateSuperseded(tabId, state, session)) {
        return;
    }
    await stream.offer(capture, async () => prepareCapture(record, tabId, state.geometry, capture));
}

async function stopRecording(params: GifCreatorParams, record: RecordDeps): Promise<GifCreatorResult> {
    const timerApi = record.timer;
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
    // (`recording === false` but `stoppedConsumed === false`). Its counts
    // have never been reported, so the first `stop_recording` after an
    // auto-stop still falls through to the success path below and returns
    // the real counts — that's the caller's only channel to learn what the
    // auto-stop captured. The success path then sets `stoppedConsumed` so
    // the SECOND stop becomes the L-EB no-op.
    if(state === undefined || (!state.recording && state.stoppedConsumed)) {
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
        // Let a tick's capture that is still running end first, so the frames
        // reach the encoder in capture order.
        await state.tickInFlight;
        // Capture the final frame BEFORE the session bump and `recording`
        // flip so a successful capture lands in the just-stopped session. The
        // schema description for `gif_creator` documents this contract:
        // "When stopping recording, take a screenshot immediately before to
        // capture the final state as the last frame."
        if(!isStateSuperseded(params.tabId, state, state.session)) {
            await captureFrame(record, params.tabId, state, state.session).catch(swallow);
        }
        // If a concurrent clear/start replaced or deleted our slot during
        // the final capture, our work is already done — return what the
        // replacement (if any) reports. We must NOT flip state on the orphaned
        // `state`.
        if(stateByTab.get(params.tabId) !== state) {
            return supersededStopResult(params.tabId, timerApi);
        }
        // An auto-stop during the final capture has already halted it.
        haltRecording(state, timerApi);
        // Bump the session so any in-flight captureVisibleTab promises from
        // the just-stopped session can't offer late frames.
        state.session += 1;
        finishRecording(params.tabId, state, record);
    }
    // Reached when EITHER this call performed the explicit stop above OR
    // the session was already auto-stopped (recording was false but
    // stoppedConsumed was false). Mark the counts as consumed so a
    // subsequent `stop_recording` takes the L-EB no-op branch above.
    state.stoppedConsumed = true;
    // Every capture reaches the encoder and the GIF is finished before the
    // counts are reported; a failure of the encoder is reported here, unless
    // a concurrent clear/start released the encoder while it finished.
    const { finished } = state;
    try {
        await finished;
    } catch (err) {
        if(state.finished === finished && stateByTab.get(params.tabId) === state) {
            throw err;
        }
        return supersededStopResult(params.tabId, timerApi);
    }
    return {
        tabId:      params.tabId,
        action:     'stop_recording',
        frameCount: frameCountOf(state),
        durationMs: elapsedMs(state, timerApi),
        ...recordingFields(state),
    };
}

/** The `note` of an `export` that asked for another quality than the recording's, else nothing. */
function qualityNote(params: GifCreatorParams, state: GifTabState): Pick<GifCreatorResult, 'note'> {
    if(params.quality === undefined || speedForQuality(params.quality) === speedForQuality(state.quality)) {
        return {};
    }
    return {
        note: `options.quality is fixed when the recording starts (start_recording's options); this GIF was encoded at quality ${speedForQuality(state.quality).toString()}.`,
    };
}

/** The error of an `export` with no GIF to hand over. */
function noFramesError(tabId: number): InvalidStateError {
    // Distinct from a missing tab: the recorder slot may exist but hold no
    // frames (export before any capture, after clear, or a recording whose tab
    // was never the active tab of its window).
    return new InvalidStateError(
        'gif_creator: export has no frames to encode — start_recording and capture at least one frame first '
        + '(frames are captured only while the tab is the active tab of its window). Frames are also lost when '
        + "Safari unloads the extension's background page after a while idle: export soon after stop_recording.",
        { tool: 'gif_creator', action: 'export', tabId, frameCount: 0 }
    );
}

/**
 * Hand over the recording's GIF and (unless `download === false`) its bytes to
 * the app in `_gifData` (base64) for the app to save. The GIF is the finished
 * one of a stopped recording (no encoding: a second export, or one with
 * `download: false`, hands over the same bytes), or, for a recording still
 * running, the GIF of the captures so far, once the encoder has added them
 * (the recording goes on).
 *
 * Failure modes, all typed:
 *   - no recording, or no frame in it → `InvalidStateError`.
 *   - the recording's encoder failed → its `InternalError`, naming the phase.
 *   - a GIF to deliver over `maxGifBytes` → `InvalidStateError` (the encoder
 *     keeps every GIF within it, so this is a backstop).
 *
 * On success the result carries `gifSize` (bytes) and, when delivering,
 * `_gifData`.
 */
async function exportRecording(params: GifCreatorParams, record: RecordDeps): Promise<GifCreatorResult> {
    const state = stateByTab.get(params.tabId);
    const stream = state?.stream;
    if(state === undefined || stream === undefined) {
        throw noFramesError(params.tabId);
    }
    const gif = await (state.finished ?? stream.finish());
    if(gif === undefined) {
        throw noFramesError(params.tabId);
    }
    const out: GifCreatorResult = {
        tabId:      params.tabId,
        action:     'export',
        frameCount: frameCountOf(state),
        durationMs: elapsedMs(state, record.timer),
        gifSize:    gif.byteLength,
        ...recordingFields(state),
        ...qualityNote(params, state),
    };
    // `download` defaults to true for export; only an explicit `false` skips
    // delivery (no `_gifData`, so the app saves no file) — useful for callers
    // that just want the size.
    if(params.download !== false) {
        if(gif.byteLength > record.maxGifBytes) {
            throw new InvalidStateError(
                `gif_creator: the GIF is ${gif.byteLength.toString()} bytes, over the ${record.maxGifBytes.toString()}-byte `
                + 'export limit. Clear and record a shorter clip.',
                { tool: 'gif_creator', action: 'export', tabId: params.tabId, gifSize: gif.byteLength, limit: record.maxGifBytes }
            );
        }
        out._gifData = encodeBase64(gif);
    }
    return out;
}

function clearRecording(params: GifCreatorParams, timerApi: GifTimerApi): GifCreatorResult {
    dropTabFromGifState(params.tabId, timerApi);
    return {
        tabId:      params.tabId,
        action:     'clear',
        frameCount: 0,
        durationMs: 0,
    };
}
