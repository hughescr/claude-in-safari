/**
 * `gif_creator` tool handler.
 *
 * Records a sequence of screenshots at ~5fps via `captureVisibleTab` and
 * encodes them into an animated GIF while the recording runs. The four
 * actions:
 *
 *   - `start_recording` — check the tab, start the recording's GIF encoder (a
 *     Web Worker running the WebAssembly encoder: `gif-encoder.ts`,
 *     `gif-worker.ts`, `wasm/gif-encoder/`), capture the first frame and start
 *     the periodic capture timer. No-op if already recording.
 *   - `stop_recording`  — stop the timer, let the capture in progress end,
 *     capture the final frame, wait for the encoder to add every capture, and
 *     finish the GIF; the finished bytes are kept for `export` and the worker
 *     is released.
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
 * ## One recording at a time per tab
 *
 * Each `start_recording` makes a new {@link Recording}; everything a
 * recording does (its ticks, its stop, an export of it) acts on that object
 * alone, so work that finishes late never touches the recording that replaced
 * it. A recording moves through four phases: `starting` (setup: the tab
 * check, the encoder, the first frame), `recording` (the timer runs),
 * `stopping` (entered at once, before any wait, when it is asked to stop or a
 * cap or a failure stops it: its last captures finish into the GIF) and
 * `stopped`. A recording stops once: every `stop_recording` that comes while
 * it stops shares that stop. Setup and stop of a tab run one after the other:
 * a `stop_recording` during setup waits for it (a start that fails leaves no
 * recording behind, and the stop reports `notStarted`), and a
 * `start_recording` during a stop waits for the stop to end, at most
 * {@link GIF_BROWSER_WAIT_TIMEOUT_MS}: past it the start fails
 * (`invalid_state`, retry) and starts nothing. A `clear` (or the tab's
 * removal) cancels every start still waiting for a stop of the tab, as it
 * cancels a start in setup. So a start ends within {@link GIF_START_MAX_MS}.
 *
 * Every wait on the browser — a tab check, a capture, the viewport-size
 * script, turning a capture into bytes, a page-side decode, a start's wait for
 * its first frame and a stop's wait for the capture in progress and for its
 * final capture — lasts at most {@link GIF_BROWSER_WAIT_TIMEOUT_MS}; requests
 * to the GIF worker have their own limit (`GIF_WORKER_REQUEST_TIMEOUT_MS`). A
 * capture that does not answer in time takes nothing; a page-side decode
 * that does not is the recording's failure, naming the phase; so a stop always
 * ends. A deadline ends the wait, not the browser's work: a recording has at
 * most one capture at a time, and a `captureVisibleTab` call the browser has
 * not answered still counts as one, past its deadline too, so until it
 * settles no tick of that recording captures and its stop takes no final
 * frame (that time counts toward `uncapturedMs`). A capture whose wait ran out
 * is discarded whenever it comes (never offered to the stream, never counted).
 * The rule is per recording: a call
 * that never settles holds back only its own recording, not a later one of
 * the tab.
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
 * frames lasts as long in the GIF as it did.
 *
 * ## The GIF covers the whole recording
 *
 * The GIF plays from `start_recording` to the stop (the `stop_recording`, or
 * the cap that ended it; an `export` of a running recording: the moment it was
 * asked for), and `durationMs` is its playing time, the encoder's sum of its
 * delays. Its first frame is shown from the start, even when it was captured
 * later; its last frame is held to the end, however long before it was
 * captured. A capture attempt that takes nothing (the tab was not the active
 * tab of its window, the capture failed or did not answer in time, or could
 * not be read) begins a stretch with nothing captured, which lasts until the
 * next capture: the GIF holds the frame before through it, and the result's
 * `uncapturedMs` adds those stretches up (absent when there were none).
 * Capture times come from a clock that never goes backwards
 * (`performance.now()`, and a reading never earlier than the one before),
 * clamped to {@link MAX_RECORDING_MS} and, for a capture that finishes while
 * the recording stops, to the stop's time. The encoder learns its palette from
 * the first frame and gives a later frame that palette fits poorly a palette
 * of its own, writes only the part of each frame that changed, and folds a
 * frame identical to the one before into its delay. `options.quality` (1–30,
 * default 10), read from `start_recording`, is the palette learner's sampling
 * factor: 1 learns from every pixel (best, slowest), 30 from one in thirty.
 * An `export` asking for another quality gets the GIF as recorded, with a
 * `note` saying so.
 *
 * ## Frames are of the recorded tab only, as far as two checks can tell
 *
 * Every frame (the initial one, each interval tick, the final one) is taken
 * only while `tabId` is the active tab of its window, checked with
 * `tabs.get` just before AND just after `captureVisibleTab` (which captures
 * whatever tab is active in the window). An attempt takes nothing when either
 * check fails (it counts toward `uncapturedMs`); the recorder never activates
 * the tab itself. The two checks cannot
 * see the window switch to another tab and back between them: a capture taken
 * in that moment would hold the other tab's pixels. A tab moved to another
 * window is captured in the window it is now in.
 *
 * ## Limitations
 *
 * - **A recording does not survive a background-page unload.** The capture
 *   timer, the encoder worker and the GIF live in the background page's
 *   memory. If Safari unloads the page during a recording, the recording is
 *   gone: the next `stop_recording` reports `notStarted` and `export` is
 *   `invalid_state`.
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
 * A capture tick that comes while a capture of the recording is in progress
 * or still outstanding in the browser takes none, so a slow capture never
 * piles up work. When the frame
 * or duration cap is reached the next interval tick stops the recording; the
 * size cap stops it as soon as the encoder refuses a frame, and a failure of
 * the encoder as soon as it happens. A `stop_recording` takes no final frame
 * past a cap. The results of `stop_recording` and `export` name the cap that
 * decided where the GIF ends (`stoppedBy` and `limit`; a frame refused for
 * the GIF's size counts over any other cap), and only for such a recording. A
 * failed recording's next `stop_recording` and every `export` fail with its
 * failure.
 *
 * ## start_recording-after-stop contract
 *
 * `start_recording` is *always* a clean slate: against a tab whose recording
 * has stopped (by `stop_recording` or by itself) it drops that recording and
 * its GIF before the new one starts. Callers who want the prior recording
 * MUST call `export` BEFORE calling `start_recording` again.
 */

import { InternalError, InvalidParamsError, InvalidStateError } from '../../errors';
import { type ExecuteScriptBrowserApi, encodeBase64, requireTab } from '../../shared';
import { isObject } from '../../utils';
import { type GifEncoderApi, buildWorkerGifEncoder, GIF_WORKER_REQUEST_TIMEOUT_MS } from './gif-encoder';
import { type FrameGeometry, type GifFramesApi, defaultGifFramesApi, planFrameSize } from './gif-frames';
import { type Capture, type FinishedGif, GifRecordingStream, MAX_QUEUED_CAPTURE_BYTES, type PreparedCapture } from './gif-stream';
import { speedForQuality } from './gif-wasm';
import { type CaptureBrowserApi, readTabViewportSize } from './screenshot';
import { pngDataUrlSize } from './screenshot-scale';
import { type TickSourceReport, buildTickTimers } from './tick-timer';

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

/**
 * ~5fps. The interval's ticks are posted by a dedicated worker
 * (`tick-worker.ts`): a timer on the background page itself fires about
 * 100 ms late in Safari.
 */
const CAPTURE_INTERVAL_MS = 200;

/**
 * Hard cap on frames in a single recording session. At
 * {@link CAPTURE_INTERVAL_MS} = 200 ms (~5 fps), 6000 frames is roughly 20
 * minutes of capture. Pairs with {@link MAX_RECORDING_MS}: every other buffer
 * in the codebase is capped (console: 1000 entries; network: 500 entries;
 * pattern length: 200 chars), so a forgotten recording must stop too.
 *
 * When the recording reaches this size the next interval tick stops it, and
 * a `stop_recording` takes no final frame; the GIF so far is kept for
 * `stop_recording` / `export`.
 */
export const MAX_FRAMES = 6000;

/**
 * Hard cap on recording duration in milliseconds (20 minutes). Distinct from
 * {@link MAX_FRAMES} because dropped/throttled captures (e.g. the tab is not
 * active) yield fewer frames than the rate would predict — the duration cap
 * still fires. Every capture time and the GIF's end are clamped to it.
 */
export const MAX_RECORDING_MS = 20 * 60 * 1000;

/**
 * How long one wait on the browser may last (5 s): a tab check, a capture, the
 * viewport-size script, turning a capture into bytes, a page-side decode, and
 * a stop's wait for the capture in progress and for its final capture (see
 * the file comment). Far above what each takes (a capture of a 4112 × 2476
 * page takes well under a second), and short enough that a stop whose final
 * capture never answers still ends well inside the app's wait for the call.
 */
export const GIF_BROWSER_WAIT_TIMEOUT_MS = 5000;

/**
 * The longest a `start_recording` takes (35 s): its wait for a stop in
 * progress, its tab check and its wait for the first frame (each at most
 * {@link GIF_BROWSER_WAIT_TIMEOUT_MS}), and the encoder's `open` (one request
 * to the GIF worker, at most {@link GIF_WORKER_REQUEST_TIMEOUT_MS}). A start
 * that shares another's setup waits no longer. The app's wait for the reply,
 * `ToolDispatcher.gifStartTimeout`, is derived from it
 * (`tests/contract/inline-limits-parity.test.ts`).
 */
export const GIF_START_MAX_MS = 3 * GIF_BROWSER_WAIT_TIMEOUT_MS + GIF_WORKER_REQUEST_TIMEOUT_MS;

/**
 * The timers and the clock the recorder uses. Production: the capture tick
 * worker for the interval (`tick-timer.ts`) and the background page's globals
 * for the rest; tests pass a deterministic stub.
 */
export interface GifTimerApi {
    /** Call `cb` every `ms` until the returned handle is cleared. A tick must come on time: see `tick-worker.ts`. */
    setInterval:   (cb: () => void, ms: number) => unknown
    clearInterval: (handle: unknown) => void
    /** Where the ticks of the interval `handle` came from, for the finished-recording log line; none for a timer that does not say. */
    tickSource?:   (handle: unknown) => TickSourceReport | undefined
    /** Call `callback` once after `ms` milliseconds; the returned function cancels it. */
    startTimeout:  (callback: () => void, ms: number) => () => void
    /** Milliseconds on a clock meant not to go backwards; the recorder never lets a reading go back all the same. */
    now:           () => number
}

/**
 * Production timers: the capture interval is paced by a tick worker, with the
 * page's own timer as its fallback (`buildTickTimers`); the waits are the
 * background page's globals; `performance.now()` (monotonic) is the clock.
 */
const defaultGifTimerApi: GifTimerApi = {
    ...buildTickTimers(),
    startTimeout: (callback, ms) => {
        const handle = globalThis.setTimeout(callback, ms);
        return () => {
            globalThis.clearTimeout(handle);
        };
    },
    now: () => performance.now(),
};

/** The background page's console, where the stop line goes (the only log sink in the extension). */
function consoleLog(message: string): void {
    // ast-grep-ignore: no-raw-console
    console.info(`[claude-in-safari] ${message}`); // eslint-disable-line no-console -- the background page inspector is the only log sink in the extension
}

/** Milliseconds since a recording started, from `now`, never less than the reading before. */
class ElapsedClock {
    readonly #now:    () => number;
    readonly #origin: number;
    #last = 0;

    public constructor(now: () => number) {
        this.#now = now;
        this.#origin = now();
    }

    public read(): number {
        this.#last = Math.max(this.#last, this.#now() - this.#origin);
        return this.#last;
    }
}

/** Where a recording is; see the file comment. */
type Phase = 'recording' | 'starting' | 'stopped' | 'stopping';

/**
 * One capture of a recording, from its first tab check to its offer to the
 * stream. It is `valid` until a wait on it runs out; the frame of a capture
 * that is no longer valid is discarded whenever it comes.
 */
interface CaptureAttempt {
    valid:     boolean
    /** When it began, ms on the recording's clock: where a stretch with nothing captured begins if it takes nothing. */
    startedAt: number
    /** Settles (never rejects) when the capture is done. */
    done:      Promise<void>
}

/**
 * A recording's capture timer, with what clears it and what reports where its
 * ticks came from, both bound when it starts to the timer API that started it:
 * whoever ends the recording, the timer is cleared through its own source.
 */
interface CaptureTimer {
    readonly clear:  () => void
    readonly source: () => TickSourceReport | undefined
}

/** What a recording's timer ticks did, for the finished-recording log line: plain counts. */
interface TickCounts {
    /** Ticks that reached the recording. */
    fired:   number
    /** Of those, ticks that started a capture; the rest were passed over. */
    started: number
}

/** One `start_recording`'s recording of a tab. See the file comment. */
interface Recording {
    readonly tabId:   number
    /** The quality the recording is encoded at (`start_recording`'s `options.quality`). */
    readonly quality: number
    phase:            Phase
    /** Cleared, dropped with its tab, or replaced: nothing of it acts any more, and its encoder is released. */
    released:         boolean
    /** The recording's time; set when its encoder is open, just before the first capture. */
    clock?:           ElapsedClock
    /** The recording's encoding pipeline; set once its encoder is open. */
    stream?:          GifRecordingStream
    /** The recording's frame sizes: the GIF's, fixed by its first capture, and the last capture's. */
    geometry:         FrameGeometry
    /** The capture timer, while it runs. */
    timer?:           CaptureTimer
    /** Where the timer's ticks came from, as it reported when it was cleared (none: it does not say). */
    tickSource?:      TickSourceReport
    ticks:            TickCounts
    /** The capture in progress (the first, a tick's or the final one), until it is done; no other capture starts meanwhile. */
    inFlight?:        CaptureAttempt
    /**
     * The `captureVisibleTab` call the browser has not answered yet, even one
     * whose wait ran out: no other capture of this recording starts until it
     * settles.
     */
    browserCapture?:  Promise<string>
    /** Dropped by `clear` or with its tab: a start waiting for its stop does not go ahead. */
    dropped:          boolean
    /** `start_recording`'s setup, while it runs; a concurrent `start_recording` shares it. */
    setup?:           Promise<GifCreatorResult>
    /** The recording's one stop, however it stopped: its finished GIF, or its failure. */
    stop?:            Promise<FinishedGif>
    /** When the recording stopped, ms on its clock (at most {@link MAX_RECORDING_MS}), fixed as it began to stop: where its GIF ends. */
    durationMs?:      number
    /** The cap that stopped the recording, or kept `stop_recording` from taking its final frame. */
    autoStop?:        AutoStop
    /**
     * A `stop_recording` has reported the stop. A later `stop_recording` of
     * the same recording returns the zeroed `notStarted` envelope instead of
     * reporting it again; the first `stop_recording` after a recording stopped
     * by itself is the caller's only chance to learn what was captured, so it
     * reports the real counts.
     */
    stopReported:     boolean
}

/**
 * Per-tab recordings. Module-singleton because a Safari background-page
 * unload clears it; that's acceptable for a "best-effort screen recorder"
 * feature.
 */
const stateByTab = new Map<number, Recording>();

/**
 * Hard cap on the number of distinct tabs that may have `gif_creator` state
 * resident at once. Each entry holds an encoder worker while it records and a
 * GIF of up to {@link GIF_EXPORT_MAX_BYTES} once stopped, so the outer map
 * has to be bounded — otherwise a model that loops `start_recording` against
 * synthetic / already-closed tab IDs (a buggy or adversarial caller) accretes
 * state indefinitely.
 *
 * Sixteen is generous: the model has no legitimate reason to record sixteen
 * tabs simultaneously. When the cap is reached we evict the oldest stopped
 * entry; if no entry has stopped the new `start_recording` is rejected with
 * an `InvalidStateError` so the caller knows to stop or clear an existing
 * slot first.
 */
export const MAX_GIF_TABS = 16;

/** Start `rec`'s capture timer through `record`'s timer API, which then also clears it and reports its source. */
function startTimer(rec: Recording, record: RecordDeps): CaptureTimer {
    const timerApi = record.timer;
    const handle = timerApi.setInterval(() => {
        captureTick(rec, record);
    }, CAPTURE_INTERVAL_MS);
    return {
        clear: () => {
            timerApi.clearInterval(handle);
        },
        source: () => timerApi.tickSource?.(handle),
    };
}

/**
 * Clear the recording's capture timer, through the timer API that started it:
 * its tick worker is terminated (every path that ends a recording comes
 * through here). Then the timer says where its ticks came from, for the log
 * line; a report that throws is none, and changes nothing else.
 */
function clearTimer(rec: Recording): void {
    const { timer } = rec;
    if(timer === undefined) {
        return;
    }
    rec.timer = undefined;
    timer.clear();
    try {
        rec.tickSource = timer.source();
    } catch{
        rec.tickSource = undefined;
    }
}

/** Forget `rec`: stop its timer and release its encoder and GIF. Work of it still in flight then acts on nothing. Idempotent. */
function release(rec: Recording): void {
    clearTimer(rec);
    rec.released = true;
    rec.stream?.close();
}

/** Whether `rec` is its tab's recording and has not been released. */
function isLive(rec: Recording): boolean {
    return !rec.released && stateByTab.get(rec.tabId) === rec;
}

/**
 * Test helper. Production never calls this.
 *
 * Bun's test runner shares module-singleton state across files within a single
 * process, so without this reset the `stateByTab` map can carry leftover
 * entries from one test file into another.
 */
export function resetGifStateForTesting(): void {
    for(const rec of stateByTab.values()) {
        release(rec);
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
 * Idempotent. The recording's timer is cleared through the timer API that
 * started it.
 *
 * @param tabId - tab whose recorder state should be dropped
 */
export function dropTabFromGifState(tabId: number): void {
    const rec = stateByTab.get(tabId);
    if(rec === undefined) {
        return;
    }
    rec.dropped = true;
    release(rec);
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
    /**
     * Captures taken into the recording: those added to the GIF and those
     * byte-identical to the capture before (shown by holding it); not skipped
     * or refused ones. Not the number of images in the GIF, which writes an
     * unchanged screen as one image.
     */
    frameCount:        number
    /**
     * On `stop_recording` and `export`: how long the GIF plays, ms (the sum of
     * its delays), which is the recording's time from `start_recording` to the
     * stop, the cap that ended it, or (an `export` of a running recording) the
     * export. With no GIF, the recording's time. On `start_recording`: the
     * recording's time so far.
     */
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
     * already has a recording in progress. The existing recording continues
     * uninterrupted; the call is treated as an idempotent echo so callers
     * don't have to pre-check state. Always absent on a "fresh start" outcome.
     */
    alreadyRecording?: boolean
    /**
     * L-05: set to `true` when `stop_recording` finds no recording to stop: no
     * `start_recording` was ever issued against this tabId, the state was
     * cleared, the start failed, or the stop was already reported.
     * `frameCount` and `durationMs` are both `0` in this case.
     */
    notStarted?:       boolean
    /**
     * Present on a `stop_recording` or `export` result whose GIF a cap ended:
     * the cap, so the caller can tell the recording ended early. Absent for a
     * recording the caller stopped with no cap involved.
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
    /**
     * On a `stop_recording` or `export` result: ms of the GIF during which
     * nothing could be captured (the tab was not the active tab of its window,
     * or captures failed or did not answer), held as the frame captured
     * before. Absent when there was none.
     */
    uncapturedMs?:     number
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
 * The result fields of a finished GIF: its counts and duration, and the
 * fields present only when they apply: `stoppedBy` / `limit` (the cap that
 * decided where the GIF ends: a frame refused for its size over `autoStop`),
 * `skippedFrames` and `uncapturedMs`.
 */
function recordingFields(
    finished: FinishedGif,
    autoStop: AutoStop | undefined,
    maxGifBytes: number
): Pick<GifCreatorResult, 'durationMs' | 'frameCount' | 'limit' | 'skippedFrames' | 'stoppedBy' | 'uncapturedMs'> {
    const stop: AutoStop | undefined = finished.full ? { reason: 'max_gif_bytes', limit: maxGifBytes } : autoStop;
    return {
        frameCount: finished.frameCount,
        durationMs: finished.durationMs,
        ...stop === undefined ? {} : { stoppedBy: stop.reason, limit: stop.limit },
        ...finished.skipped === 0 ? {} : { skippedFrames: finished.skipped },
        ...finished.uncapturedMs === 0 ? {} : { uncapturedMs: finished.uncapturedMs },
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
 * Evict the oldest stopped recording from `stateByTab` to make room for a
 * new tab. Throws `InvalidStateError` when no recording has stopped.
 */
function evictOldestIdle(tabId: number): void {
    for(const [otherTabId, other] of stateByTab) {
        if(other.phase === 'stopped') {
            release(other);
            stateByTab.delete(otherTabId);
            return;
        }
    }
    throw new InvalidStateError(
        'gif_creator: too many concurrent recordings — stop or clear an existing one before starting another',
        { tabId, action: 'start_recording', limit: MAX_GIF_TABS }
    );
}

/**
 * When a frame captured now is taken, ms on `rec`'s clock: never earlier than
 * the one before, at most {@link MAX_RECORDING_MS}, and, once the recording
 * stopped, at most its duration (a capture that finishes during the stop
 * counts as taken when the stop was asked for).
 */
function captureTime(rec: Recording): number {
    return Math.min(rec.clock?.read() ?? 0, rec.durationMs ?? MAX_RECORDING_MS);
}

/** The recording's duration: fixed once it stopped, else the time so far (at most {@link MAX_RECORDING_MS}). */
function recordingTime(rec: Recording): number {
    return captureTime(rec);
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
                return clearRecording(parsed);
            }
        }
    };
}

/**
 * `work`, or a failure naming `phase` when it has not settled within
 * {@link GIF_BROWSER_WAIT_TIMEOUT_MS}. What `work` gives after that is
 * ignored.
 */
async function within<T>(timerApi: GifTimerApi, work: Promise<T>, phase: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const cancel = timerApi.startTimeout(() => {
            reject(new InternalError(
                `gif_creator: the browser did not answer within ${(GIF_BROWSER_WAIT_TIMEOUT_MS / 1000).toString()} s while the recording tried to ${phase}`,
                { tool: 'gif_creator', phase, timeoutMs: GIF_BROWSER_WAIT_TIMEOUT_MS }
            ));
        }, GIF_BROWSER_WAIT_TIMEOUT_MS);
        work
            .then((value) => {
                cancel();
                resolve(value);
                return undefined;
            })
            .catch((err: unknown) => {
                cancel();
                reject(err instanceof Error ? err : new Error(String(err)));
            });
    });
}

/**
 * Standard error thrown when a `start_recording` is canceled mid-call by a
 * concurrent `clear()` (or the tab's state being dropped). Distinct error
 * type so the caller can either retry (the recorder slot is now free) or
 * surface a UI message.
 */
function startRecordingCanceledError(tabId: number): InvalidStateError {
    return new InvalidStateError(
        'gif_creator: start_recording was canceled by a concurrent clear()/start_recording call',
        { tabId, action: 'start_recording' }
    );
}

/** Throw the cancellation unless `rec` is still its tab's recording. */
function ensureLive(rec: Recording): void {
    if(!isLive(rec)) {
        throw startRecordingCanceledError(rec.tabId);
    }
}

/** Where `rec`'s ticks came from and what they did, for its log line. */
function describeTicks(rec: Recording): string {
    const { tickSource } = rec;
    let from = 'a timer that does not say its source';
    if(tickSource !== undefined) {
        from = tickSource.fallback === undefined ? 'the tick worker' : `the page's own timer (fallback: ${tickSource.fallback})`;
    }
    const { fired, started } = rec.ticks;
    return `ticks from ${from}: ${fired.toString()} fired, ${started.toString()} started a capture, ${(fired - started).toString()} passed over`;
}

/** What the recording `rec` did, once it is finished (or failed); `gifBytes` is the finished GIF's length. */
function finishedLine(rec: Recording, stream: GifRecordingStream, outcome: string, gifBytes: number): string {
    const s = stream.stats;
    const refused = s.fusedMisses === 0 ? '' : `; the capture pass refused ${s.fusedMisses.toString()}, the first because ${s.fusedMiss ?? 'of an unknown reason'}`;
    return [
        `gif_creator: the recording of tab ${rec.tabId.toString()} ${outcome}: ${s.captures.toString()} captures, `,
        `${s.decoded.toString()} decoded (${s.fused.toString()} fused decodes in the WebAssembly capture pass, `,
        `${s.unchangedRows.toString()} GIF rows skipped as unchanged since the capture before in the frames the encoder took, `,
        `${s.fallback.toString()} fallback decodes with the browser's decoder${refused}), `,
        `${s.identical.toString()} byte-identical to the one before (not decoded), `,
        `${s.folded.toString()} identical after decoding (folded by the encoder), `,
        `${s.localPalettes.toString()} local palettes (${s.carriedPalettes.toString()} carried from an earlier frame, `,
        `${s.patchedPalettes.toString()} patched with the colours they lacked, `,
        `${(s.localPalettes - s.carriedPalettes - s.patchedPalettes).toString()} newly made for their frame), `,
        `${s.skipped.toString()} skipped (queue full), GIF ${gifBytes.toString()} bytes; ${stream.decodePath}; ${describeTicks(rec)}`,
    ].join('');
}

/** Log {@link finishedLine}. The line is a diagnostic: a log sink that throws changes nothing of the recording. */
function logFinished(rec: Recording, stream: GifRecordingStream, outcome: string, gifBytes: number, log: (message: string) => void): void {
    try {
        log(finishedLine(rec, stream, outcome, gifBytes));
    } catch{
        // Nothing to do: the recording's outcome is its own, logged or not.
    }
}

/** A rejection handler for best-effort waits whose failure is accounted for elsewhere (a capture that took nothing is `missed`). */
function swallow(err: unknown): void {
    const _skipped = err;
}

/**
 * The cap `rec` has reached, if any: a frame refused for the GIF's size,
 * {@link MAX_FRAMES} or {@link MAX_RECORDING_MS}.
 */
function reachedCap(rec: Recording, maxGifBytes: number): AutoStop | undefined {
    const { stream } = rec;
    if(stream?.full === true) {
        return { reason: 'max_gif_bytes', limit: maxGifBytes };
    }
    if((stream?.frameCount ?? 0) >= MAX_FRAMES) {
        return { reason: 'max_frames', limit: MAX_FRAMES };
    }
    return (rec.clock?.read() ?? 0) >= MAX_RECORDING_MS ? { reason: 'max_duration', limit: MAX_RECORDING_MS } : undefined;
}

/**
 * Stop `rec`, once: a later call gets the same stop. At once, before any
 * wait, it leaves `recording` (no tick captures any more), its timer is
 * cleared and its duration fixed; `cap` is the cap that stopped it. Then the
 * stop waits (bounded) for the capture in progress, takes the final frame when
 * `final` and no cap withholds it, and finishes the GIF, sealing the stream.
 */
async function beginStop(rec: Recording, record: RecordDeps, cap: AutoStop | undefined, final: boolean): Promise<FinishedGif> {
    if(rec.stop !== undefined) {
        return rec.stop;
    }
    rec.phase = 'stopping';
    clearTimer(rec);
    rec.durationMs = recordingTime(rec);
    rec.autoStop = cap;
    const stop = finishStop(rec, record, final);
    rec.stop = stop;
    stop.catch(swallow);
    return stop;
}

/** What a stop of a recording with no encoder finishes with: nothing, after `durationMs`. */
function nothingFinished(durationMs: number): FinishedGif {
    return { gif: undefined, frameCount: 0, durationMs, uncapturedMs: 0, identical: 0, skipped: 0, full: false };
}

/** The rest of {@link beginStop}, after the recording left `recording`. */
async function finishStop(rec: Recording, record: RecordDeps, final: boolean): Promise<FinishedGif> {
    const { stream } = rec;
    const endMs = rec.durationMs ?? 0;
    if(stream === undefined) {
        rec.phase = 'stopped';
        return nothingFinished(endMs);
    }
    if(rec.inFlight !== undefined) {
        await awaitCapture(rec, record, rec.inFlight, 'finish the capture in progress');
    }
    // A capture still in progress, or still outstanding in the browser, past its deadline is one too many: no final frame beside it.
    if(final && !rec.released && !captureOutstanding(rec)) {
        // The final frame is a frame like any other: not past a cap.
        const cap = reachedCap(rec, record.maxGifBytes);
        if(cap === undefined) {
            await awaitCapture(rec, record, startCapture(rec, record), 'capture the final frame');
        } else {
            rec.autoStop ??= cap;
        }
    }
    let outcome = 'ended with no frames';
    let gifBytes = 0;
    try {
        // The GIF ends at the stop (or the cap that stopped it), the last frame held until then.
        const finished = await stream.finish(true, endMs);
        if(finished.gif !== undefined) {
            outcome = 'is finished';
            gifBytes = finished.gif.byteLength;
        }
        return finished;
    } catch (err) {
        outcome = `failed (${err instanceof Error ? err.message : String(err)})`;
        throw err;
    } finally {
        stream.close();
        markStopped(rec);
        logFinished(rec, stream, outcome, gifBytes, record.log);
    }
}

/** `rec`'s stop is over. Only its one stop moves it on from `stopping`, so nothing else writes this meanwhile. */
function markStopped(rec: Recording): void {
    rec.phase = 'stopped';
}

/** The result of a `stop_recording` with no recording to stop. */
function notStartedResult(tabId: number): GifCreatorResult {
    return { tabId, action: 'stop_recording', frameCount: 0, durationMs: 0, notStarted: true };
}

/** The error of a start that waited {@link GIF_BROWSER_WAIT_TIMEOUT_MS} for the tab's recording to stop, and it had not. */
function stillFinishingError(tabId: number): InvalidStateError {
    return new InvalidStateError(
        'gif_creator: the previous recording of this tab is still being finished; retry start_recording',
        { tabId, action: 'start_recording', timeoutMs: GIF_BROWSER_WAIT_TIMEOUT_MS }
    );
}

/**
 * Wait for the stop of `stopping`, which a `start_recording` found in
 * progress, at most {@link GIF_BROWSER_WAIT_TIMEOUT_MS}. Throws the
 * cancellation when `clear` (or the tab's removal) dropped it meanwhile, and
 * {@link stillFinishingError} when the stop did not end in time.
 */
async function waitForStop(stopping: Recording, record: RecordDeps): Promise<void> {
    // A failed stop has ended too.
    const ended = Promise.resolve(stopping.stop).catch(swallow);
    let inTime = true;
    try {
        await within(record.timer, ended, 'wait for the previous recording to be finished');
    } catch{
        inTime = false;
    }
    if(stopping.dropped) {
        throw startRecordingCanceledError(stopping.tabId);
    }
    if(!inTime) {
        throw stillFinishingError(stopping.tabId);
    }
}

async function startRecording(params: GifCreatorParams, record: RecordDeps): Promise<GifCreatorResult> {
    const current = stateByTab.get(params.tabId);
    if(current?.phase === 'stopping') {
        // Setup and stop of a tab run one after the other: wait for the stop (once, bounded), then look again.
        await waitForStop(current, record);
    }
    return beginStart(params, record, stateByTab.get(params.tabId));
}

/** `start_recording` against `current`, the tab's recording, once any stop it waited for is over. */
async function beginStart(params: GifCreatorParams, record: RecordDeps, current: Recording | undefined): Promise<GifCreatorResult> {
    if(current?.phase === 'stopping') {
        // Another recording began to stop meanwhile: the start waits no longer.
        throw stillFinishingError(params.tabId);
    }
    if(current?.phase === 'starting' && current.setup !== undefined) {
        // A start in progress: its outcome, success or failure, is this call's too.
        return current.setup;
    }
    if(current?.phase === 'recording') {
        // L-05 double-start: the recording goes on; the echo says so.
        return {
            tabId:            params.tabId,
            action:           'start_recording',
            frameCount:       current.stream?.frameCount ?? 0,
            durationMs:       recordingTime(current),
            alreadyRecording: true,
        };
    }
    // A clean slate: the tab's stopped recording, and its GIF, go.
    if(current === undefined) {
        if(stateByTab.size >= MAX_GIF_TABS) {
            evictOldestIdle(params.tabId);
        }
    } else {
        release(current);
        stateByTab.delete(params.tabId);
    }
    const rec: Recording = {
        tabId:        params.tabId,
        quality:      params.quality ?? DEFAULT_GIF_QUALITY,
        phase:        'starting',
        released:     false,
        geometry:     {},
        ticks:        { fired: 0, started: 0 },
        dropped:      false,
        stopReported: false,
    };
    stateByTab.set(params.tabId, rec);
    const setup = setUp(rec, record);
    rec.setup = setup;
    try {
        return await setup;
    } finally {
        rec.setup = undefined;
    }
}

/** Open the recording's encoder (a `gif-worker.js` Worker) and its stream. A missing or broken encoder bundle fails `start_recording` (`not_supported`). */
async function openStream(rec: Recording, record: RecordDeps): Promise<GifRecordingStream> {
    const session = await record.encoder.open({ quality: rec.quality, maxBytes: record.maxGifBytes });
    return new GifRecordingStream({
        session,
        frames:         record.frames,
        maxEndMs:       MAX_RECORDING_MS,
        maxQueuedBytes: record.maxQueuedBytes,
        within:         async (work, phase) => within(record.timer, work, phase),
        onFull:         () => {
            if(rec.phase === 'recording') {
                beginStop(rec, record, { reason: 'max_gif_bytes', limit: record.maxGifBytes }, false).catch(swallow);
            }
        },
        onFailure: () => {
            // A failure during setup fails the start (`setUp` checks); later, it stops the recording.
            if(rec.phase === 'recording') {
                beginStop(rec, record, undefined, false).catch(swallow);
            }
        },
    });
}

/**
 * `start_recording`'s setup of `rec`: check the tab, open the encoder, take
 * the first frame (best effort: a capture that fails or is not of the active
 * tab leaves the recording without it), and start the timer. A start that
 * fails, or that a concurrent `clear` cancels, leaves nothing behind.
 */
async function setUp(rec: Recording, record: RecordDeps): Promise<GifCreatorResult> {
    try {
        await within(record.timer, requireTab(record.browser.tabs, 'gif_creator', rec.tabId), 'check that the tab exists');
        ensureLive(rec);
        const stream = await openStream(rec, record);
        if(!isLive(rec)) {
            stream.close();
            throw startRecordingCanceledError(rec.tabId);
        }
        rec.stream = stream;
        rec.clock = new ElapsedClock(() => record.timer.now());
        await awaitCapture(rec, record, startCapture(rec, record), 'capture the first frame');
        ensureLive(rec);
        if(stream.failure !== undefined) {
            throw stream.failure;
        }
        rec.phase = 'recording';
        rec.timer = startTimer(rec, record);
        return {
            tabId:      rec.tabId,
            action:     'start_recording',
            frameCount: stream.frameCount,
            durationMs: recordingTime(rec),
        };
    } catch (err) {
        if(isLive(rec)) {
            stateByTab.delete(rec.tabId);
        }
        release(rec);
        throw err;
    }
}

/**
 * One interval tick of `rec`: stop it at a cap or after a failure, else
 * capture a frame, unless a capture of it is still in progress or still
 * outstanding in the browser (then this tick takes none). Every tick counts
 * in `rec.ticks`: fired, and started a capture or passed over.
 */
function captureTick(rec: Recording, record: RecordDeps): void {
    rec.ticks.fired += 1;
    if(rec.phase !== 'recording' || rec.released) {
        return;
    }
    const cap = reachedCap(rec, record.maxGifBytes);
    if(cap !== undefined || rec.stream?.failure !== undefined) {
        beginStop(rec, record, cap, false).catch(swallow);
        return;
    }
    if(!captureOutstanding(rec)) {
        rec.ticks.started += 1;
        startCapture(rec, record);
    }
}

/**
 * Whether a capture of `rec` is in progress, or its `captureVisibleTab` call
 * has not been answered (even past its wait's deadline): no other capture of
 * `rec` may start, so the browser never captures twice at once for it.
 */
function captureOutstanding(rec: Recording): boolean {
    return rec.inFlight !== undefined || rec.browserCapture !== undefined;
}

/**
 * Capture a frame of `rec` ({@link captureFrame}) as its capture in progress
 * (`inFlight`, cleared when it is done), so captures never overlap.
 */
function startCapture(rec: Recording, record: RecordDeps): CaptureAttempt {
    const attempt: CaptureAttempt = { valid: true, startedAt: captureTime(rec), done: Promise.resolve() };
    attempt.done = captureFrame(rec, record, attempt).catch(() => {
        // A failed or late capture took nothing.
        missedCapture(rec, attempt);
    }).finally(() => {
        if(rec.inFlight === attempt) {
            rec.inFlight = undefined;
        }
    });
    rec.inFlight = attempt;
    return attempt;
}

/** `attempt` took nothing: the recording's stream learns that nothing was captured from when it began. */
function missedCapture(rec: Recording, attempt: CaptureAttempt): void {
    if(!rec.released) {
        rec.stream?.missed(attempt.startedAt);
    }
}

/**
 * Wait for `attempt` at most {@link GIF_BROWSER_WAIT_TIMEOUT_MS}; past it the
 * capture is no longer valid, so its frame, should it come, is discarded, and
 * it took nothing.
 */
async function awaitCapture(rec: Recording, record: RecordDeps, attempt: CaptureAttempt, phase: string): Promise<void> {
    // `attempt.done` never rejects: only the deadline lands here.
    return within(record.timer, attempt.done, phase).catch(() => {
        attempt.valid = false;
        missedCapture(rec, attempt);
    });
}

/** Ask the browser to capture `windowId`, as `rec`'s one outstanding `captureVisibleTab` call until it settles. */
function callCaptureVisibleTab(rec: Recording, record: RecordDeps, windowId: number): Promise<string> {
    const call = record.browser.tabs.captureVisibleTab(windowId, { format: 'png' });
    rec.browserCapture = call;
    call.finally(() => {
        rec.browserCapture = undefined;
    }).catch(swallow);
    return call;
}

/**
 * The window `tabId` is the active tab of, or `undefined` when it is not
 * active (or `tabs.get` reports no window). One `tabs.get` call; a missing tab
 * rejects (`tab_not_found`, through the shared probe).
 */
async function activeWindowOf(record: RecordDeps, tabId: number): Promise<number | undefined> {
    const probe: Promise<{ windowId?: number, active?: boolean }> = requireTab(record.browser.tabs, 'gif_creator', tabId);
    const tab = await within(record.timer, probe, 'check the tab');
    return tab.active === true && typeof tab.windowId === 'number' ? tab.windowId : undefined;
}

/**
 * Capture one frame of `rec`'s tab (a PNG data URL) and the time it was taken,
 * or `undefined` when it takes nothing because the tab is not the active tab
 * of its window. `captureVisibleTab` captures whichever tab is active in the
 * window, so the tab is checked just before the capture and again just after
 * it (same window, still active). Never activates the tab. Rejects when a
 * check or the capture rejects or does not answer in time (the callers treat
 * that as taking nothing too).
 */
async function captureTabFrame(rec: Recording, record: RecordDeps): Promise<Capture | undefined> {
    const windowId = await activeWindowOf(record, rec.tabId);
    if(windowId === undefined) {
        return undefined;
    }
    const dataUrl = await within(record.timer, callCaptureVisibleTab(rec, record, windowId), 'capture the tab');
    const at = captureTime(rec);
    return await activeWindowOf(record, rec.tabId) === windowId ? { dataUrl, at } : undefined;
}

/**
 * Keep `capture` for the encoder: its PNG's bytes, its own size (from the PNG
 * header) and the size it is drawn at in the GIF ({@link planFrameSize}: the
 * viewport's size is read only for the recording's first capture and when a
 * capture's pixel size differs from the one before it). A capture whose size
 * cannot be read from its PNG header is no frame (the rejection skips it).
 */
async function prepareCapture(rec: Recording, record: RecordDeps, capture: Capture): Promise<PreparedCapture> {
    const size = pngDataUrlSize(capture.dataUrl);
    if(size === undefined) {
        throw new InternalError('gif_creator: a capture is not a PNG whose size can be read', { tool: 'gif_creator', action: 'capture' });
    }
    const readViewport = async (): Promise<Awaited<ReturnType<typeof readTabViewportSize>>> => {
        try {
            return await within(record.timer, readTabViewportSize(record.browser, rec.tabId, 'gif_creator'), 'read the viewport size');
        } catch{
            // A viewport size that did not come in time is one that cannot be read: the capture is used at its own size.
            return undefined;
        }
    };
    const target = await planFrameSize(rec.geometry, size, readViewport);
    const png = await within(record.timer, record.frames.keep(capture.dataUrl), 'turn a capture into bytes');
    const fit = target ?? size;
    return { image: { png, size, fit }, gif: rec.geometry.gif ?? fit };
}

/**
 * Capture one frame of `rec`'s tab ({@link captureTabFrame}) and offer it to
 * its stream, unless `rec` was released or `attempt` stopped being valid
 * meanwhile (then the frame is discarded). Rejects, or reports the miss
 * itself, when it took nothing.
 */
async function captureFrame(rec: Recording, record: RecordDeps, attempt: CaptureAttempt): Promise<void> {
    const capture = await captureTabFrame(rec, record);
    const { stream } = rec;
    if(stream === undefined || rec.released) {
        return;
    }
    if(capture === undefined || !attempt.valid) {
        missedCapture(rec, attempt);
        return;
    }
    await stream.offer(capture, async () => {
        const prepared = await prepareCapture(rec, record, capture);
        if(!attempt.valid) {
            // Its wait ran out while it was being prepared: the rejection leaves it out.
            throw new InternalError('gif_creator: a capture finished after its wait ran out', { tool: 'gif_creator', action: 'capture' });
        }
        return prepared;
    });
}

async function stopRecording(params: GifCreatorParams, record: RecordDeps): Promise<GifCreatorResult> {
    const rec = stateByTab.get(params.tabId);
    // L-05 stop-without-start, and L-EB stop-after-stop: no recording, or its
    // stop was already reported. Re-reporting the counts would imply a stop
    // just happened, so the no-op says so with `notStarted: true`.
    if(rec === undefined || rec.stopReported) {
        return notStartedResult(params.tabId);
    }
    if(rec.phase === 'starting') {
        // Setup and stop run one after the other. A start that failed or was
        // cancelled left no recording of its own to stop.
        await rec.setup?.catch(swallow);
        if(!isLive(rec)) {
            return notStartedResult(params.tabId);
        }
    }
    // From here on only `rec` is read or changed: a recording that replaces
    // it meanwhile is another recording's business.
    try {
        const finished = await beginStop(rec, record, undefined, true);
        return {
            tabId:  params.tabId,
            action: 'stop_recording',
            ...recordingFields(finished, rec.autoStop, record.maxGifBytes),
        };
    } finally {
        rec.stopReported = true;
    }
}

/** The `note` of an `export` that asked for another quality than the recording's, else nothing. */
function qualityNote(params: GifCreatorParams, rec: Recording): Pick<GifCreatorResult, 'note'> {
    if(params.quality === undefined || speedForQuality(params.quality) === speedForQuality(rec.quality)) {
        return {};
    }
    return {
        note: `options.quality is fixed when the recording starts (start_recording's options); this GIF was encoded at quality ${speedForQuality(rec.quality).toString()}.`,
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

/** `rec`'s GIF for `export` and the cap to report: the finished one of a stopped recording, else a snapshot of the running one. */
async function gifToExport(rec: Recording, stream: GifRecordingStream): Promise<{ finished: FinishedGif, autoStop: AutoStop | undefined }> {
    if(rec.stop === undefined) {
        // The GIF and its counts are those of the moment it is asked for: it ends then.
        return { finished: await stream.finish(false, recordingTime(rec)), autoStop: undefined };
    }
    return { finished: await rec.stop, autoStop: rec.autoStop };
}

/**
 * Hand over the recording's GIF and (unless `download === false`) its bytes to
 * the app in `_gifData` (base64) for the app to save. The GIF is the finished
 * one of a stopped recording (no encoding: a second export, or one with
 * `download: false`, hands over the same bytes), or, for a recording still
 * running, the GIF of the captures so far, once the encoder has added them
 * (the recording goes on), with the counts and duration of that moment.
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
    const rec = stateByTab.get(params.tabId);
    const stream = rec?.stream;
    if(rec === undefined || stream === undefined) {
        throw noFramesError(params.tabId);
    }
    const { finished, autoStop } = await gifToExport(rec, stream);
    const { gif } = finished;
    if(gif === undefined) {
        throw noFramesError(params.tabId);
    }
    const out: GifCreatorResult = {
        tabId:   params.tabId,
        action:  'export',
        gifSize: gif.byteLength,
        ...recordingFields(finished, autoStop, record.maxGifBytes),
        ...qualityNote(params, rec),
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

function clearRecording(params: GifCreatorParams): GifCreatorResult {
    dropTabFromGifState(params.tabId);
    return {
        tabId:      params.tabId,
        action:     'clear',
        frameCount: 0,
        durationMs: 0,
    };
}
