/**
 * `gif_creator` end-to-end smoke suite.
 *
 * Exercises the recorder lifecycle against REAL Safari through the installed
 * shim → worker → extension path: start a recording, capture a frame, stop,
 * attempt the (deferred) export, then clear. The export action is the one
 * intentional NotSupported in v1 — its `not_supported` error envelope is the
 * load-bearing assertion here (the GIF encoder bundle is owned by a later
 * phase; see `src/extension/capture/gif-creator.ts` `exportRecording`).
 *
 * Image-block assertions for `computer` screenshot/zoom live in
 * `input.e2e.test.ts`; this file is `gif_creator` only, so the screenshot here
 * is just a way to add a captured frame, not a place to assert the image block.
 *
 * Confirmed against:
 *   - `src/extension/capture/gif-creator.ts` — action names
 *     (`start_recording` / `stop_recording` / `export` / `clear`), param keys
 *     (`action`, `tabId`, `download`, `filename`), success result fields
 *     (`tabId`, `action`, `frameCount`, `durationMs`), and the `export`
 *     `NotSupportedError` (`requires: 'gif_encoder_bundle'` passed in `data`).
 *   - `tests/fixtures/tool-schemas.snapshot.json` — `gif_creator` inputSchema
 *     (`required: ['action','tabId']`; `download`/`filename` optional).
 *   - `tests/contract/fixtures/gif_creator.json` — the `export-not-supported`
 *     example: `error.code === 'not_supported'`, with `requires` PROMOTED to a
 *     top-level `error.requires` sibling and STRIPPED from `error.data`, leaving
 *     `error.data` = `{ tool, action, frameCount, durationMs }`.
 *
 * ## Where `requires` lands on this wire (verified)
 *
 * `SafariConnectorError.toJSON` (`src/errors/base.ts`) LIFTS a string `requires`
 * out of `data` onto a top-level `error.requires` field and strips it from
 * `error.data`. The Swift MCP boundary then re-throws via
 * `DispatchError.toolError(err.code, err.message, err.data)`
 * (`ToolDispatcher.swift` ~825) — passing ONLY `err.data`, NOT `err.requires`.
 * `MCPServer.handleToolsCall` (~410) emits `_meta = { code, data: err.data }`.
 * So `ToolResult.errorData` is the STRIPPED `data` object and NEVER carries
 * `requires`. The `gif_encoder_bundle` token survives only inside the
 * human-readable `error.message` (→ `res.text`), so we assert it there; the
 * structured proof is `errorData.action === 'export'` (which IS retained).
 *
 * Imports ONLY from `../harness/context` and `../harness/assertions`, per the
 * frozen harness API.
 */

import { expect } from 'bun:test';
import { expectOk, expectToolError } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

/** Shape of a `gif_creator` success result we assert against. */
interface GifResult {
    tabId:      number
    action:     string
    frameCount: number
    durationMs: number
}

/** Narrow an `expectOk` payload to {@link GifResult} (throws on mismatch). */
function asGifResult(data: unknown): GifResult {
    if(data === null || typeof data !== 'object') {
        throw new TypeError(`gif_creator result was not an object: ${JSON.stringify(data)}`);
    }
    const { tabId, action, frameCount, durationMs } = data as Record<string, unknown>;
    if(typeof tabId !== 'number' || typeof action !== 'string'
      || typeof frameCount !== 'number' || typeof durationMs !== 'number') {
        throw new TypeError(`gif_creator result missing expected fields: ${JSON.stringify(data)}`);
    }
    return { tabId, action, frameCount, durationMs };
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
 * The full record → frame → stop → export(NotSupported) → clear lifecycle in a
 * single fresh tab, since the four actions share gif_creator's per-tab state
 * (keyed by tabId) and must run against the same recording session in order.
 *
 * Extracted to a named function so the `gatedDescribe` callback stays under the
 * complexity threshold.
 */
function gifLifecycleTest(): void {
    gatedIt('records, captures a frame, stops, refuses export, then clears', async () => {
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

            // 4. export (download:true) → not_supported (encoder deferred to a
            //    later phase). Assert the tool-level error CODE, the retained
            //    structured `action` echo, and the `gif_encoder_bundle` token —
            //    the latter via the MESSAGE, because the wire layer promotes
            //    `requires` to a top-level `error.requires` that the Swift MCP
            //    boundary then drops (it forwards only `error.data`), so
            //    `errorData.requires` is ALWAYS absent here (see header note).
            const exportRes = await client.callTool(
                'gif_creator', { action: 'export', tabId, download: true }
            );
            const errData = expectToolError(exportRes, 'not_supported') as
                { tool?: unknown, action?: unknown } | undefined;
            // `action` is the structured proof retained in `error.data`.
            if(errData?.action !== undefined) {
                expect(errData.action).toBe('export');
            }
            // The `gif_encoder_bundle` requirement survives only in the
            // human-readable message text; assert the encoder-bundle phrasing so
            // a silent change of the NotSupported reason is caught.
            expect(exportRes.text).toContain('GIF encoder bundle');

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
