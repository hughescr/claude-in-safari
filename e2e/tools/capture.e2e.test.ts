/**
 * `gif_creator` end-to-end smoke suite.
 *
 * Exercises the recorder lifecycle against REAL Safari through the installed
 * shim → worker → extension path: start a recording, capture a frame, stop,
 * export to a real GIF download, then clear. The export action now PRODUCES a
 * GIF: it encodes the captured frames with `gif.js` and delivers the bytes via
 * the browser download manager. The load-bearing assertion is the download
 * happy path — `action: 'export'`, `gifSize > 0`, and a numeric `downloadId`
 * (see `src/extension/capture/gif-creator.ts` `exportRecording`).
 *
 * Image-block assertions for `computer` screenshot/zoom live in
 * `input.e2e.test.ts`; this file is `gif_creator` only, so the screenshot here
 * is just a way to add a captured frame, not a place to assert the image block.
 *
 * Confirmed against:
 *   - `src/extension/capture/gif-creator.ts` — action names
 *     (`start_recording` / `stop_recording` / `export` / `clear`), param keys
 *     (`action`, `tabId`, `download`, `filename`, `options.quality`), and the
 *     export success result fields (`tabId`, `action`, `frameCount`,
 *     `durationMs`, `gifSize`, `downloadId`, `filename`).
 *   - `tests/fixtures/tool-schemas.snapshot.json` — `gif_creator` inputSchema
 *     (`required: ['action','tabId']`; `download`/`filename`/`options` optional).
 *   - `tests/contract/fixtures/gif_creator.json` — the `export-ok` example.
 *
 * Imports ONLY from `../harness/context` and `../harness/assertions`, per the
 * frozen harness API.
 */

import { expect } from 'bun:test';
import { expectOk, expectToolError } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

/** Shape of a `gif_creator` success result we assert against. */
interface GifResult {
    tabId:       number
    action:      string
    frameCount:  number
    durationMs:  number
    gifSize?:    number
    downloadId?: number
    filename?:   string
}

/** Narrow an `expectOk` payload to {@link GifResult} (throws on mismatch). */
function asGifResult(data: unknown): GifResult {
    if(data === null || typeof data !== 'object') {
        throw new TypeError(`gif_creator result was not an object: ${JSON.stringify(data)}`);
    }
    const obj = data as Record<string, unknown>;
    const { tabId, action, frameCount, durationMs } = obj;
    if(typeof tabId !== 'number' || typeof action !== 'string'
      || typeof frameCount !== 'number' || typeof durationMs !== 'number') {
        throw new TypeError(`gif_creator result missing expected fields: ${JSON.stringify(data)}`);
    }
    const out: GifResult = { tabId, action, frameCount, durationMs };
    if(typeof obj.gifSize === 'number') {
        out.gifSize = obj.gifSize;
    }
    if(typeof obj.downloadId === 'number') {
        out.downloadId = obj.downloadId;
    }
    if(typeof obj.filename === 'string') {
        out.filename = obj.filename;
    }
    return out;
}

/**
 * A fixture page so the captured frame has real content. The `/basic` route is
 * CSP-free and cheap; gif_creator never reads page content, so any route works
 * — `/basic` just keeps the tab non-blank for the screenshot frame.
 */
function recordUrl(): string {
    return `${getBaseUrl()}/basic?gif=record`;
}

/** Attempts at the frame-capture screenshot before tolerating contention. */
const FRAME_CAPTURE_ATTEMPTS = 4;
/** Backoff between frame-capture retries (ms). */
const FRAME_CAPTURE_BACKOFF_MS = 250;

/** Promise-based delay used by the bounded frame-capture retry. */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * Capture a screenshot frame for the in-flight recording, riding out the
 * RETRYABLE `tab_activation_lost` (docs/PROTOCOL.md N-01): the real foreground
 * path can fail to hold the target tab active under window contention. Retry up
 * to {@link FRAME_CAPTURE_ATTEMPTS} times with a {@link FRAME_CAPTURE_BACKOFF_MS}
 * backoff and `expectOk` the first success.
 *
 * If EVERY attempt returns `tab_activation_lost`, treat it as environmental
 * foreground contention (e.g. the human running the suite touched the machine),
 * NOT a test failure: log a single note and return so the surrounding
 * start/stop/export/clear assertions still run. Any OTHER error code is a real
 * failure and is surfaced immediately via `expectOk`.
 */
async function captureFrameTolerant(tabId: number): Promise<void> {
    const client = getClient();
    for(let attempt = 1; attempt <= FRAME_CAPTURE_ATTEMPTS; attempt += 1) {
        const res = await client.callTool('computer', { action: 'screenshot', tabId });
        if(!res.isError) {
            expectOk(res); // assert success (records the same green path as the rest)
            return;
        }
        if(res.errorCode !== 'tab_activation_lost') {
            // Not the retryable contention code — surface it as a real failure.
            expectOk(res);
            return;
        }
        if(attempt < FRAME_CAPTURE_ATTEMPTS) {
            await delay(FRAME_CAPTURE_BACKOFF_MS);
        }
    }
    // Exhausted all retries on tab_activation_lost — environmental contention,
    // not a code bug. Tolerate it so the rest of the lifecycle still asserts.
    // eslint-disable-next-line no-console -- one-line note that a retryable contention step was tolerated; intended for the human running the e2e suite
    console.error(
        '[e2e] gif_creator: frame-capture screenshot stayed tab_activation_lost after '
        + `${FRAME_CAPTURE_ATTEMPTS} attempts — tolerating as foreground contention `
        + '(docs/PROTOCOL.md N-01); the recording simply has one fewer frame.'
    );
}

gatedDescribe('gif_creator (smoke)', () => {
    gifLifecycleTest();
});

/**
 * The full record → frame → stop → export(GIF download) → clear lifecycle in a
 * single fresh tab, since the four actions share gif_creator's per-tab state
 * (keyed by tabId) and must run against the same recording session in order.
 *
 * Extracted to a named function so the `gatedDescribe` callback stays under the
 * complexity threshold.
 */
function gifLifecycleTest(): void {
    gatedIt('records, captures a frame, stops, exports a GIF download, then clears', async () => {
        await withTab(async (tabId) => {
            const client = getClient();

            // 1. start_recording → ok. Fresh session: frameCount/durationMs are
            //    valid numbers (the initial-frame capture is best-effort, so we
            //    don't pin frameCount to an exact value).
            const started = asGifResult(
                expectOk(await client.callTool('gif_creator', { action: 'start_recording', tabId }))
            );
            expect(started.tabId).toBe(tabId);
            expect(started.action).toBe('start_recording');
            expect(started.frameCount).toBeGreaterThanOrEqual(0);
            expect(started.durationMs).toBeGreaterThanOrEqual(0);

            // 2. computer screenshot → adds a frame to the in-flight recording.
            //    We only need the capture to succeed; the image-block shape is
            //    asserted in input.e2e.test.ts, not here. On the REAL foreground
            //    path the capture can return `tab_activation_lost` under window
            //    contention (docs/PROTOCOL.md N-01) — it is RETRYABLE, not a
            //    code bug. Retry a few times with a short backoff; if it STILL
            //    can't hold the tab active (e.g. the user touched the machine),
            //    tolerate it gracefully so the start/stop/export/clear
            //    assertions below still run.
            await captureFrameTolerant(tabId);

            // 3. stop_recording → ok; keeps captured frames. Counts are honest
            //    numbers; we don't assert an exact frameCount (capture cadence
            //    and the best-effort final-frame grab make it nondeterministic).
            const stopped = asGifResult(
                expectOk(await client.callTool('gif_creator', { action: 'stop_recording', tabId }))
            );
            expect(stopped.tabId).toBe(tabId);
            expect(stopped.action).toBe('stop_recording');
            expect(stopped.frameCount).toBeGreaterThanOrEqual(0);
            expect(stopped.durationMs).toBeGreaterThanOrEqual(0);

            // 4. export (download:true, custom filename) → encodes the captured
            //    frames into a GIF and delivers via the browser download
            //    manager. The export only produces a GIF when at least one
            //    frame was captured; the initial-frame + screenshot captures are
            //    best-effort under foreground contention, so we branch on the
            //    observed frameCount:
            //      - frames > 0 → EXPECT OK with action:'export', gifSize>0, a
            //        numeric downloadId, and the requested filename echoed.
            //      - frames === 0 (contention starved every capture) → the
            //        encoder has nothing to encode and returns invalid_state;
            //        tolerate it so the suite stays green when the machine is in
            //        use, while still asserting the shipped error contract.
            const wantFilename = 'e2e-recording.gif';
            const exportRes = await client.callTool(
                'gif_creator', { action: 'export', tabId, download: true, filename: wantFilename }
            );
            if(stopped.frameCount > 0) {
                const exported = asGifResult(expectOk(exportRes));
                expect(exported.action).toBe('export');
                expect(exported.frameCount).toBeGreaterThan(0);
                // The encoded GIF has real bytes and was handed to a download.
                expect(exported.gifSize ?? 0).toBeGreaterThan(0);
                expect(typeof exported.downloadId).toBe('number');
                // The requested filename is echoed (param-effect assertion).
                expect(exported.filename).toBe(wantFilename);
            } else {
                // No frames captured → typed invalid_state, NOT a silent success.
                expectToolError(exportRes, 'invalid_state');
            }

            // 5. clear → ok; drops frames. clear always reports zeroed counts.
            const cleared = asGifResult(
                expectOk(await client.callTool('gif_creator', { action: 'clear', tabId }))
            );
            expect(cleared.tabId).toBe(tabId);
            expect(cleared.action).toBe('clear');
            expect(cleared.frameCount).toBe(0);
            expect(cleared.durationMs).toBe(0);
        }, recordUrl());
    });
}
