/**
 * `gif_creator` tool handler.
 *
 * Records a sequence of screenshots at ~5fps via `captureVisibleTab` and
 * encodes them into an animated GIF. The four actions:
 *
 *   - `start_recording` — begin a periodic capture timer for the tab. No-op
 *     if already recording.
 *   - `stop_recording`  — clear the timer; keep the captured frames.
 *   - `export`          — encode the kept frames into an animated GIF with
 *     the WebAssembly encoder in a Web Worker (`gif-encoder.ts`,
 *     `gif-worker.ts`, `wasm/gif-encoder/`). The result reports `gifSize`
 *     (bytes). Unless `download` is explicitly `false`, the GIF's bytes go to
 *     the app in the reserved `_gifData` result field (base64); the app saves
 *     them to a file and replaces the field with `path` and `filename`
 *     (`ToolDispatcher.persistGifExport`), so the bytes never reach the MCP
 *     client. Safari has no `downloads` WebExtension API. `download: false`
 *     encodes the whole GIF too: the size is only known once it is encoded.
 *   - `clear`           — drop captured frames and any timer state.
 *
 * ## Captures are kept untouched, and timed as captured
 *
 * Recording does no image work: a tick checks the tab, calls
 * `captureVisibleTab`, reads the PNG's size from its header and keeps the
 * capture's bytes as a `Blob` with its capture time (`gif-frames.ts`); nothing
 * is decoded, scaled or re-encoded until the export, so the capture rate is
 * limited by `captureVisibleTab` alone. The GIF's size is fixed by the
 * recording's first capture: the viewport's size in CSS pixels, or the
 * capture's own size when the viewport's cannot be read. The viewport is read
 * for the first capture, and again only when a capture's pixel size differs
 * from the one before it (the window was resized or moved to another display).
 * A capture then of another aspect is drawn scaled to fit inside the GIF's
 * size, centred over black, so a mid-recording resize never changes the GIF's
 * size or distorts a frame. The export decodes and scales each frame once, in
 * the GIF worker (`gif-worker.ts`). Each frame is shown until the next one was
 * captured, so a stretch with no frames (the tab was not active) lasts as long
 * in the GIF as it did. The encoder learns one palette from frames spread over
 * the recording, writes only the part of each frame that changed, and folds a
 * frame identical to the one before into its delay.
 * `options.quality` (1–30, default 10) is the palette learner's sampling
 * factor: 1 learns from every pixel of the sample (best, slowest), 30 from one
 * in thirty.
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
 * Recording is capped along four axes to prevent the background page's memory
 * from growing without bound:
 *
 * - **{@link MAX_FRAMES} = 6000** frames (~20 minutes at the ~5fps capture
 *   rate).
 * - **{@link MAX_RECORDING_BYTES} = 2,000,000,000** bytes of kept PNGs per
 *   recording, and **{@link MAX_TOTAL_RECORDING_BYTES} = 4,000,000,000** over
 *   every tab's kept frames. A kept frame is the capture as
 *   `captureVisibleTab` returned it (device resolution: a 2× capture has four
 *   times the pixels of the page's size), so 6000 of them could hold
 *   gigabytes; the byte caps fire first on a busy page.
 * - A capture tick that comes while the previous tick's frame is still being
 *   captured is skipped, so a slow capture never piles up work.
 * - **{@link MAX_RECORDING_MS} = 20 minutes**. Hard ceiling on session
 *   duration regardless of capture rate.
 *
 * When a limit is reached the next interval tick auto-stops the
 * recording: the timer is cleared and the `recording` flag is flipped to
 * false. The frames captured so far are retained — a subsequent
 * `stop_recording` call returns them (it observes the already-stopped state
 * and short-circuits the final-frame capture). The recording remembers which
 * cap stopped it, and the results of `stop_recording` and `export` say so
 * (`stoppedBy` and `limit`, present only for a recording the connector
 * stopped; a fresh `start_recording` forgets it).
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

import { InternalError, InvalidParamsError, InvalidStateError, InvariantViolationError } from '../../errors';
import { type ExecuteScriptBrowserApi, encodeBase64, requireTab } from '../../shared';
import { isObject } from '../../utils';
import { type GifEncodeSession, type GifEncoderApi, buildWorkerGifEncoder } from './gif-encoder';
import {
    type FrameGeometry,
    type GifFrame,
    type GifFramesApi,
    defaultGifFramesApi,
    frameDelaysCs,
    insertFrame,
    paletteSampleIndices,
    planFrameSize
} from './gif-frames';
import { type CaptureBrowserApi, readTabViewportSize } from './screenshot';
import { type PixelSize, pngDataUrlSize } from './screenshot-scale';

/** The browser APIs `gif_creator` uses: tab checks and captures, and the viewport-size script. */
type GifBrowserApi = CaptureBrowserApi & ExecuteScriptBrowserApi;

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
 * Hard cap on the bytes of the PNGs a single recording keeps (2 GB). Frames
 * are kept as captured, at device resolution, so the frame count alone does not
 * bound memory. A capture is about 2 MB at device resolution, and at ~5 fps
 * that is ~10 MB per second: 2 GB holds about 1000 captures, ~3.3 minutes of a
 * busy page. Checked at the top of each tick, before a capture: the frame
 * that crosses it is kept, so a recording holds at most one frame more.
 * Reaching it auto-stops the recording like the other caps.
 */
export const MAX_RECORDING_BYTES = 2_000_000_000;

/**
 * Hard cap on the bytes of the PNGs kept by every tab's recording together
 * (4 GB: two recordings at {@link MAX_RECORDING_BYTES}). Counts stopped
 * recordings that still hold their frames. Checked like
 * {@link MAX_RECORDING_BYTES}, on each tick of a recording: a recording whose
 * tick finds the total reached stops with `max_total_bytes`.
 */
export const MAX_TOTAL_RECORDING_BYTES = 4_000_000_000;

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
    /** The kept frames, in capture order. */
    frames:          GifFrame[]
    /** The total bytes of the kept frames' PNGs ({@link MAX_RECORDING_BYTES}). */
    keptBytes:       number
    /** Which cap ended the recording, when the connector stopped it ({@link autoStopRecording}); a fresh start clears it. */
    autoStop?:       AutoStop
    /** The recording's frame sizes: the GIF's, fixed by its first capture, and the last capture's. */
    geometry:        FrameGeometry
    /** An interval tick's frame is being captured; the next tick is skipped until it is done. */
    tickInFlight:    boolean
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
 * Tabs with an `export` still encoding. A second `export` of such a tab is
 * refused, so a call whose caller gave up (the app's reply limit passed while
 * the encoder was still working) cannot be followed by more workers running
 * at once. Kept apart from {@link stateByTab} because `clear` drops a tab's
 * state while its export goes on.
 */
const exportingTabs = new Set<number>();

/**
 * Hard cap on the number of distinct tabs that may have `gif_creator` state
 * resident at once. Each entry can hold up to {@link MAX_RECORDING_BYTES}
 * of frames, so even with the per-tab cap the outer map has to be bounded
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
    exportingTabs.clear();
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
     * the Safari encoder (1-30, lower = better/slower; default 10: the palette
     * learner's sampling factor, see the file header). The visual overlay
     * flags (`showClickIndicators` etc.) are accepted at the schema level for
     * parity but ignored — WebExtensions has no CDP frame-compositing path.
     * See the file header "No click overlays" limitation.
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
     * `max_frames`, bytes for `max_bytes` and `max_total_bytes`, milliseconds
     * for `max_duration`).
     */
    limit?:            number
}

/** The cap that made the connector stop a recording. */
type AutoStopReason = 'max_frames' | 'max_bytes' | 'max_total_bytes' | 'max_duration';

/** A recording the connector stopped: the cap and its value. */
interface AutoStop {
    reason: AutoStopReason
    limit:  number
}

/** The `stoppedBy` / `limit` result fields of `state`'s recording: none unless the connector stopped it. */
function autoStopFields(state: GifTabState | undefined): Pick<GifCreatorResult, 'limit' | 'stoppedBy'> {
    return state?.autoStop === undefined ? {} : { stoppedBy: state.autoStop.reason, limit: state.autoStop.limit };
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
            keptBytes:       0,
            geometry:        {},
            tickInFlight:    false,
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
    browser:                 GifBrowserApi
    timerApi?:               GifTimerApi
    /**
     * GIF encoder. Defaults to {@link buildWorkerGifEncoder} (the WebAssembly
     * encoder in a `gif-worker.js` Worker). Tests inject their own.
     */
    encoder?:                GifEncoderApi
    /**
     * Keeping captures and, when the worker cannot, decoding them for the
     * export. Defaults to {@link defaultGifFramesApi} (the background page's
     * APIs). Tests inject their own.
     */
    frames?:                 GifFramesApi
    /** Export size cap. Defaults to {@link GIF_EXPORT_MAX_BYTES}; test seam. */
    maxGifBytes?:            number
    /** Recording size cap. Defaults to {@link MAX_RECORDING_BYTES}; test seam. */
    maxRecordingBytes?:      number
    /** Size cap over every tab's recordings. Defaults to {@link MAX_TOTAL_RECORDING_BYTES}; test seam. */
    maxTotalRecordingBytes?: number
}

/** What capturing a frame needs. */
interface CaptureDeps {
    browser:                GifBrowserApi
    frames:                 GifFramesApi
    timer:                  GifTimerApi
    maxRecordingBytes:      number
    maxTotalRecordingBytes: number
}

export function buildGifCreatorHandler(deps: GifCreatorDeps): (params: unknown) => Promise<GifCreatorResult> {
    const timerApi = deps.timerApi ?? defaultGifTimerApi;
    const capture: CaptureDeps = {
        browser:                deps.browser,
        frames:                 deps.frames ?? defaultGifFramesApi,
        timer:                  timerApi,
        maxRecordingBytes:      deps.maxRecordingBytes ?? MAX_RECORDING_BYTES,
        maxTotalRecordingBytes: deps.maxTotalRecordingBytes ?? MAX_TOTAL_RECORDING_BYTES,
    };
    const exportDeps: ExportDeps = {
        encoder:     deps.encoder ?? buildWorkerGifEncoder(),
        frames:      capture.frames,
        maxGifBytes: deps.maxGifBytes ?? GIF_EXPORT_MAX_BYTES,
    };
    return async (rawParams: unknown): Promise<GifCreatorResult> => {
        const parsed = parseParams(rawParams);
        switch(parsed.action) {
            case 'start_recording': {
                return startRecording(parsed, capture);
            }
            case 'stop_recording': {
                return stopRecording(parsed, capture);
            }
            case 'export': {
                return exportRecording(parsed, timerApi, exportDeps);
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
        ...autoStopFields(live),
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

/**
 * Pass #9 bounded-buffer fallout: tear down the active timer, flip the
 * recording flag to false, remember which cap `stop` was (the results of
 * `stop_recording` and `export` report it), and book the elapsed wall-clock
 * time into `pausedMs` so the post-stop result reports an honest
 * `durationMs`.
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
 */
function autoStopRecording(state: GifTabState, timerApi: GifTimerApi, stop: AutoStop): void {
    if(state.timer !== undefined) {
        timerApi.clearInterval(state.timer);
        state.timer = undefined;
    }
    state.pausedMs += timerApi.now() - state.startTime;
    state.recording = false;
    state.autoStop = stop;
}

async function startRecording(params: GifCreatorParams, capture: CaptureDeps): Promise<GifCreatorResult> {
    const timerApi = capture.timer;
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
    state.keptBytes = 0;
    state.autoStop = undefined;
    state.geometry = {};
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
    const startPromise = startRecordingInner(params, capture, state, session);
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
    capture: CaptureDeps,
    state: GifTabState,
    session: number
): Promise<GifCreatorResult> {
    const timerApi = capture.timer;
    // Check the tab exists before claiming success: a missing tab is a
    // `tab_not_found` error, not a recording that never captures a frame.
    try {
        await requireTab(capture.browser.tabs, 'gif_creator', params.tabId);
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
        const initial = await captureFrame(capture, params.tabId, state.geometry);
        // Concurrent stop/clear during this await would have re-bumped the
        // session OR replaced/deleted the map entry; only keep it if we still
        // own the slot.
        if(initial !== undefined && !isStateSuperseded(params.tabId, state, session)) {
            keepFrame(state, initial);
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
        captureTick(params.tabId, capture, state, session);
    }, CAPTURE_INTERVAL_MS);
    return {
        tabId:      params.tabId,
        action:     'start_recording',
        frameCount: state.frames.length,
        durationMs: elapsedMs(state, timerApi),
    };
}

/** The PNG bytes every tab's recording keeps, stopped ones that still hold their frames included. */
function totalKeptBytes(): number {
    let total = 0;
    for(const state of stateByTab.values()) {
        total += state.keptBytes;
    }
    return total;
}

/**
 * The cap the recording of `state` has reached ({@link MAX_FRAMES},
 * {@link MAX_RECORDING_BYTES}, {@link MAX_TOTAL_RECORDING_BYTES},
 * {@link MAX_RECORDING_MS}) with its value, if any.
 */
function reachedCap(state: GifTabState, capture: CaptureDeps): AutoStop | undefined {
    if(state.frames.length >= MAX_FRAMES) {
        return { reason: 'max_frames', limit: MAX_FRAMES };
    }
    if(state.keptBytes >= capture.maxRecordingBytes) {
        return { reason: 'max_bytes', limit: capture.maxRecordingBytes };
    }
    if(totalKeptBytes() >= capture.maxTotalRecordingBytes) {
        return { reason: 'max_total_bytes', limit: capture.maxTotalRecordingBytes };
    }
    return capture.timer.now() - state.startTime >= MAX_RECORDING_MS ? { reason: 'max_duration', limit: MAX_RECORDING_MS } : undefined;
}

/** Keep `frame` in its place in `state`'s frames and count its bytes. */
function keepFrame(state: GifTabState, frame: GifFrame): void {
    insertFrame(state.frames, frame);
    state.keptBytes += frame.png.size;
}

/**
 * One interval tick of the recording `session` of `tabId`: auto-stop at a
 * cap, else capture a frame, unless the previous tick's frame is still being
 * captured (then this tick is skipped). A tick does no image work: it checks
 * the tab, captures, and keeps the capture's bytes ({@link captureFrame}).
 */
function captureTick(tabId: number, capture: CaptureDeps, state: GifTabState, session: number): void {
    const timerApi = capture.timer;
    // Pass #9 bounded-buffer guard: stop the recording before issuing
    // another capture if either cap has been reached. Done at the top
    // of the tick (not after the capture resolves) so we don't waste a
    // round-trip to the browser when we're already going to drop the
    // result. The post-capture insert below also re-checks via
    // `isStateSuperseded` so any in-flight tick that started before the
    // auto-stop ran will safely no-op when it resolves.
    if(stateByTab.get(tabId) === state && state.session === session && state.recording) {
        const stop = reachedCap(state, capture);
        if(stop !== undefined) {
            autoStopRecording(state, timerApi, stop);
            return;
        }
    }
    if(state.tickInFlight) {
        return;
    }
    state.tickInFlight = true;
    // A frame only while the tab is active in its window (see
    // `captureTabFrame`). This is the captured `state` reference — if
    // `clear` deleted the map entry, the ownership check below rejects the
    // frame (and ideally we'd also short-circuit the capture call, but the
    // only authoritative answer comes from the map and the capture is
    // already in flight by the time we re-check).
    captureFrame(capture, tabId, state.geometry)
        .then((frame) => {
            // Skip a frame of a tab that was not active, and reject
            // late-arriving frames whose session has been superseded by a
            // stop/clear/restart, OR whose `state` reference is no longer
            // the live entry in the map (clear deletes the entry entirely).
            if(frame !== undefined && !isStateSuperseded(tabId, state, session)) {
                keepFrame(state, frame);
            }
            return undefined;
        })
        .finally(() => {
            state.tickInFlight = false;
        })
        .catch((err: unknown) => {
            // Best-effort recorder: a single capture failure must not kill
            // the loop. There is no structured logger wired at this layer
            // (planned: P5/P6); surface the failure through the per-frame
            // counter that the caller already sees via `frameCount`. Rebind
            // into a discard variable so the body is non-empty per the
            // `no-empty` rule without invoking `void` (banned by
            // `sonarjs/void-use`).
            const _swallow = err;
        });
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
async function captureTabFrame(capture: CaptureDeps, tabId: number): Promise<{ dataUrl: string, at: number } | undefined> {
    const windowId = await activeWindowOf(capture.browser, tabId);
    if(windowId === undefined) {
        return undefined;
    }
    const dataUrl = await capture.browser.tabs.captureVisibleTab(windowId, { format: 'png' });
    const at = capture.timer.now();
    return await activeWindowOf(capture.browser, tabId) === windowId ? { dataUrl, at } : undefined;
}

/**
 * Capture one frame of `tabId` ({@link captureTabFrame}) and keep it as
 * captured, with the size it is drawn at in the GIF ({@link planFrameSize}):
 * the viewport's size is read only for the recording's first capture and when
 * a capture's pixel size differs from the one before it. A capture whose size
 * cannot be read from its PNG header is no frame (the callers treat the
 * rejection as a skipped frame).
 */
async function captureFrame(capture: CaptureDeps, tabId: number, geometry: FrameGeometry): Promise<GifFrame | undefined> {
    const shot = await captureTabFrame(capture, tabId);
    if(shot === undefined) {
        return undefined;
    }
    const size = pngDataUrlSize(shot.dataUrl);
    if(size === undefined) {
        throw new InternalError('gif_creator: a capture is not a PNG whose size can be read', { tool: 'gif_creator', action: 'capture' });
    }
    const target = await planFrameSize(geometry, size, () => readTabViewportSize(capture.browser, tabId, 'gif_creator'));
    const png = await capture.frames.keep(shot.dataUrl);
    return { png, size, fit: target ?? size, at: shot.at };
}

/**
 * Capture the final frame for `stopRecording` and (if we still own the slot
 * after the await) add it to the just-stopped session's frames.
 * Best-effort: a failed or skipped capture (see {@link captureTabFrame}) is
 * swallowed so a network blip doesn't prevent `stop_recording` from
 * completing.
 */
async function captureFinalFrame(
    params: GifCreatorParams,
    state: GifTabState,
    capture: CaptureDeps
): Promise<void> {
    const session = state.session;
    try {
        const final = await captureFrame(capture, params.tabId, state.geometry);
        if(final !== undefined && stateByTab.get(params.tabId) === state && state.session === session) {
            keepFrame(state, final);
        }
    } catch (error) {
        const _swallow = error;
    }
}

async function stopRecording(params: GifCreatorParams, capture: CaptureDeps): Promise<GifCreatorResult> {
    const timerApi = capture.timer;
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
        await captureFinalFrame(params, state, capture);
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
        ...autoStopFields(state),
    };
}

interface ExportDeps {
    encoder:     GifEncoderApi
    frames:      GifFramesApi
    maxGifBytes: number
}

/**
 * Encode the kept frames into an animated GIF and (unless
 * `download === false`) hand its bytes to the app in `_gifData` (base64) for
 * the app to save.
 *
 * Failure modes, all typed:
 *   - an `export` of the tab still encoding → `InvalidStateError` (a long
 *     recording takes minutes, longer than the app waits for a reply; the
 *     encoder is not started a second time while one runs).
 *   - zero retained frames → `InvalidStateError` (nothing to encode; the
 *     retained frames are untouched so the caller can record more first).
 *   - encoder unavailable (no `runtime.getURL` or `Worker`, `gif-worker.js`
 *     missing or refused, or the module in it missing or not WebAssembly) →
 *     `NotSupportedError(requires: 'gif_encoder_bundle')` (`gif-encoder.ts`),
 *     so a misbuilt bundle degrades cleanly rather than throwing an opaque
 *     internal error.
 *   - a failure while encoding → `InternalError` (frames kept).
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
    if(exportingTabs.has(params.tabId)) {
        throw new InvalidStateError(
            'gif_creator: an export of this tab is still encoding (a long recording takes minutes); '
            + 'wait for it to end before exporting again. Its GIF is not saved if the call that asked for it has already ended.',
            { tool: 'gif_creator', action: 'export', tabId: params.tabId }
        );
    }
    const state = stateByTab.get(params.tabId);
    // A copy of the frames at this call: a recording still running adds to its own list.
    const frames = [...state?.frames ?? []];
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
    exportingTabs.add(params.tabId);
    let gif: Uint8Array;
    try {
        gif = await encodeFrames(frames, state?.geometry.gif, params.quality ?? DEFAULT_GIF_QUALITY, deps);
    } finally {
        exportingTabs.delete(params.tabId);
    }
    const durationMs = state === undefined ? 0 : elapsedMs(state, timerApi);
    const out: GifCreatorResult = {
        tabId:      params.tabId,
        action:     'export',
        frameCount: frames.length,
        durationMs,
        gifSize:    gif.byteLength,
        ...autoStopFields(state),
    };
    // `download` defaults to true for export; only an explicit `false` skips
    // delivery (no `_gifData`, so the app saves no file) — useful for callers
    // that just want the encoded size.
    if(params.download !== false) {
        if(gif.byteLength > deps.maxGifBytes) {
            throw new InvalidStateError(
                `gif_creator: the GIF is ${gif.byteLength.toString()} bytes, over the ${deps.maxGifBytes.toString()}-byte `
                + 'export limit. Clear and record a shorter clip.',
                { tool: 'gif_creator', action: 'export', tabId: params.tabId, gifSize: gif.byteLength, limit: deps.maxGifBytes }
            );
        }
        out._gifData = encodeBase64(gif);
    }
    return out;
}

/**
 * How the frames of an export reach the encoder. `prepare` is the page's
 * share of one frame's work (T is what it produces), then the prepared frame
 * is added as a palette sample or as a frame; `index` is the frame's place in
 * the recording.
 */
interface FrameFeed<T> {
    prepare: (frame: GifFrame, index: number) => Promise<T>
    sample:  (prepared: T, index: number) => Promise<void>
    frame:   (prepared: T, index: number, delayCs: number) => Promise<void>
}

/** The GIF worker decodes and scales: the page sends each kept frame as it is, and does no image work. */
function workerDecodedFeed(session: GifEncodeSession): FrameFeed<GifFrame> {
    return {
        prepare: frame => Promise.resolve(frame),
        sample:  async (frame, index) => session.addPaletteImage(frame, index),
        frame:   async (frame, index, delayCs) => session.addFrameImage(frame, index, delayCs),
    };
}

/** The worker cannot decode: the page decodes each frame at the GIF's size `size` and sends its pixels. */
function pageDecodedFeed(session: GifEncodeSession, frames: GifFramesApi, size: PixelSize): FrameFeed<Uint8Array> {
    return {
        prepare: async frame => frames.decode(frame, size.width, size.height),
        sample:  async rgba => session.addPaletteSample(rgba),
        frame:   async (rgba, _index, delayCs) => session.addFrame(rgba, delayCs),
    };
}

/** The frames the palette is learned from ({@link paletteSampleIndices}), with their places in `frames`. */
function paletteSamples(frames: readonly GifFrame[]): { index: number, frame: GifFrame }[] {
    return paletteSampleIndices(frames.length).flatMap((index) => {
        const frame = frames[index];
        return frame === undefined ? [] : [{ index, frame }];
    });
}

/**
 * Give `feed` the palette `samples`, one at a time, then every frame of
 * `frames` in capture order with its delay from `delays`. Frames are prepared
 * one at a time; the next is prepared while the encoder works on the one
 * before, so at most two prepared frames exist at once.
 */
async function feedFrames<T>(
    feed: FrameFeed<T>,
    frames: readonly GifFrame[],
    samples: readonly { index: number, frame: GifFrame }[],
    delays: readonly number[]
): Promise<void> {
    for(const { index, frame } of samples) {
        // eslint-disable-next-line no-await-in-loop -- one prepared frame at a time bounds memory; the encoder takes samples in order
        await feed.sample(await feed.prepare(frame, index), index);
    }
    const first = frames[0];
    if(first === undefined) {
        return;
    }
    let pending = feed.prepare(first, 0);
    for(const [i, delay] of delays.entries()) {
        const current = pending;
        const following = frames[i + 1];
        if(following !== undefined) {
            pending = feed.prepare(following, i + 1);
            // A frame that fails to prepare while the frame before is being
            // added is reported when it is awaited, not as an unhandled rejection.
            pending.catch(ignoreUntilAwaited);
        }
        // eslint-disable-next-line no-await-in-loop -- frames go to the encoder in capture order, one at a time
        await feed.frame(await current, i, delay);
    }
}

/**
 * Encode `frames` (in capture order) at the GIF's size `size` (fixed by the
 * recording's first capture; the first kept frame's drawn size when none was
 * recorded): the palette samples ({@link paletteSampleIndices}), then every
 * frame with its delay ({@link frameDelaysCs}; the last is shown for one
 * capture interval). Each frame is decoded once, at the GIF's size: by the
 * GIF worker when it can ({@link workerDecodedFeed}; a palette sample's
 * pixels are kept there for its frame request), else on this page
 * ({@link pageDecodedFeed}). The encoder is closed however this ends.
 */
async function encodeFrames(
    frames: readonly GifFrame[],
    size: PixelSize | undefined,
    quality: number,
    deps: ExportDeps
): Promise<Uint8Array> {
    const first = frames[0];
    if(first === undefined) {
        throw new InvariantViolationError('gif_creator.export', 'no frames to encode', {});
    }
    const { width, height } = size ?? first.fit;
    const delays = frameDelaysCs(frames.map(frame => frame.at), CAPTURE_INTERVAL_MS);
    const samples = paletteSamples(frames);
    const session = await deps.encoder.open({ width, height, quality, sampleFrames: samples.length });
    try {
        await (session.decodesImages
            ? feedFrames(workerDecodedFeed(session), frames, samples, delays)
            : feedFrames(pageDecodedFeed(session, deps.frames, { width, height }), frames, samples, delays));
        return await session.finish();
    } finally {
        session.close();
    }
}

/** A rejection handler that leaves the rejection to whoever awaits the promise. */
function ignoreUntilAwaited(err: unknown): void {
    const _awaitedLater = err;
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
