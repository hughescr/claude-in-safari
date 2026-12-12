/**
 * `gif_creator` end-to-end smoke suite.
 *
 * Exercises the recorder lifecycle against REAL Safari through the installed
 * shim → worker → extension path: start a recording, bring the tab to the
 * front, stop, export, then clear. The export contract on Safari (the
 * `gif_creator` section of `docs/PROTOCOL.md`):
 * the extension encodes the frames as they are captured, drawn at the
 * viewport's size in CSS pixels, with its WebAssembly encoder, and finishes
 * the GIF at `stop_recording`; the app saves it to a file, so the result has
 * `path` (an existing GIF file of the viewport's size), `filename` (the
 * requested name) and `gifSize` (its byte count), and never the reserved
 * `_gifData` side channel or a `downloadId`. Every export of a stopped
 * recording hands over the same GIF; one asking for another
 * `options.quality` than the recording's says so in a `note`. A recording the
 * caller stopped has no `stoppedBy`, and `skippedFrames` is present only when
 * captures were skipped.
 *
 * Frames are captured only while the tab is the active tab of its window.
 * `computer` `screenshot` brings the tab to the front (and can return the
 * RETRYABLE `tab_activation_lost` under foreground contention, docs/PROTOCOL.md
 * N-01), so a recording cycle that still ends with fewer than two frames is
 * retried; a failed export is never accepted.
 *
 * Image-block assertions for `computer` screenshot/zoom live in
 * `input.e2e.test.ts`; the screenshot here only brings the tab to the front.
 *
 * Imports from `../harness/context` and `../harness/assertions`, plus
 * `node:fs` to check the saved file.
 */

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'bun:test';
import { expectOk, expectToolError, readBackNumber } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

/** Shape of a `gif_creator` success result we assert against. */
interface GifResult {
    tabId:          number
    action:         string
    frameCount:     number
    durationMs:     number
    gifSize?:       number
    path?:          string
    filename?:      string
    skippedFrames?: number
    note?:          string
}

/** Narrow an `expectOk` payload to {@link GifResult} (throws on mismatch). */
function asGifResult(data: unknown): GifResult & Record<string, unknown> {
    if(data === null || typeof data !== 'object') {
        throw new TypeError(`gif_creator result was not an object: ${JSON.stringify(data)}`);
    }
    const obj = data as Record<string, unknown>;
    const { tabId, action, frameCount, durationMs } = obj;
    if(typeof tabId !== 'number' || typeof action !== 'string'
      || typeof frameCount !== 'number' || typeof durationMs !== 'number') {
        throw new TypeError(`gif_creator result missing expected fields: ${JSON.stringify(data)}`);
    }
    return obj as GifResult & Record<string, unknown>;
}

/**
 * A fixture page so the captured frames have real content. The `/basic` route
 * is CSP-free and cheap; gif_creator never reads page content.
 */
function recordUrl(): string {
    return `${getBaseUrl()}/basic?gif=record`;
}

/** Attempts at bringing the tab to the front with a screenshot. */
const FRONT_ATTEMPTS = 4;
/** Recording cycles tried before a recording with no frames fails the test. */
const RECORD_ATTEMPTS = 3;
/** Backoff between retries (ms). */
const RETRY_BACKOFF_MS = 250;
/** How long each recording runs once the tab is in front (~5 frames/s). */
const RECORD_MS = 600;

/** Promise-based delay (real Safari, real time). */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * Bring `tabId` to the front of its window with a `computer` screenshot,
 * retrying the RETRYABLE `tab_activation_lost`. Any other error, or
 * contention on every attempt, fails the test.
 */
async function bringToFront(tabId: number): Promise<void> {
    const client = getClient();
    for(let attempt = 1; attempt < FRONT_ATTEMPTS; attempt += 1) {
        const res = await client.callTool('computer', { action: 'screenshot', tabId });
        if(!res.isError || res.errorCode !== 'tab_activation_lost') {
            expectOk(res);
            return;
        }
        await delay(RETRY_BACKOFF_MS);
    }
    expectOk(await client.callTool('computer', { action: 'screenshot', tabId }));
}

/**
 * One start → front → record (with a visible change halfway) → stop cycle;
 * returns the stop result. A recording with fewer than two frames (another tab
 * took the front) is cleared and recorded again; after
 * {@link RECORD_ATTEMPTS} the test fails.
 */
async function recordFrames(tabId: number): Promise<GifResult> {
    const client = getClient();
    for(let attempt = 1; ; attempt += 1) {
        const started = asGifResult(expectOk(await client.callTool('gif_creator', { action: 'start_recording', tabId })));
        expect(started.tabId).toBe(tabId);
        expect(started.action).toBe('start_recording');
        // A fresh start is a clean slate: at most the one initial frame (best-effort, skipped when the tab is not active).
        expect([0, 1]).toContain(started.frameCount);
        await bringToFront(tabId);
        await delay(RECORD_MS / 2);
        // A visible change halfway: the recording has captures from before it and after it.
        expectOk(await client.callTool('javascript_tool', {
            action: 'javascript_exec',
            text:   'document.body.style.background = "rgb(200, 30, 30)"; "changed"',
            tabId,
        }));
        await delay(RECORD_MS / 2);
        const stopped = asGifResult(expectOk(await client.callTool('gif_creator', { action: 'stop_recording', tabId })));
        expect(stopped.tabId).toBe(tabId);
        expect(stopped.action).toBe('stop_recording');
        expect(stopped.durationMs).toBeGreaterThan(0);
        // The caller stopped it: no cap is named. A recording this short never
        // fills the 100 MB queue of captures, so none was skipped and the
        // count (present only when captures were skipped) is absent.
        expect(stopped).not.toHaveProperty('stoppedBy');
        expect(stopped).not.toHaveProperty('skippedFrames');
        if(stopped.frameCount >= 2 || attempt >= RECORD_ATTEMPTS) {
            // At least a capture from each side of the change (each half lasts longer than a capture interval).
            expect(stopped.frameCount).toBeGreaterThanOrEqual(2);
            return stopped;
        }
        expectOk(await client.callTool('gif_creator', { action: 'clear', tabId }));
        await delay(RETRY_BACKOFF_MS);
    }
}

gatedDescribe('gif_creator (smoke)', () => {
    gifLifecycleTest();
});

/**
 * The full record → stop → export → clear lifecycle in a single fresh tab,
 * since the actions share gif_creator's per-tab state (keyed by tabId) and
 * must run against the same recording session in order.
 */
function gifLifecycleTest(): void {
    gatedIt('records frames, stops, exports a GIF saved to a file, then clears', async () => {
        await withTab(async (tabId) => {
            const client = getClient();
            const stopped = await recordFrames(tabId);

            // download: false — the size only; nothing is saved.
            const sized = asGifResult(expectOk(await client.callTool(
                'gif_creator', { action: 'export', tabId, download: false }
            )));
            expect(sized.frameCount).toBe(stopped.frameCount);
            expect(sized.gifSize ?? 0).toBeGreaterThan(0);
            expect(sized).not.toHaveProperty('path');
            expect(sized).not.toHaveProperty('_gifData');
            expect(sized).not.toHaveProperty('note');

            // Another quality than the recording's (10, the default): the same
            // GIF, and a note saying the quality is fixed when recording starts.
            const otherQuality = asGifResult(expectOk(await client.callTool(
                'gif_creator', { action: 'export', tabId, download: false, options: { quality: 1 } }
            )));
            expect(otherQuality.gifSize).toBe(sized.gifSize);
            expect(otherQuality.note).toContain('quality');

            // export (download: true, custom filename) → the app saves the GIF.
            // A unique name, so an earlier run's file (kept 24 h) does not
            // take it.
            const wantFilename = `e2e-recording-${Date.now().toString()}.gif`;
            const exported = asGifResult(expectOk(await client.callTool(
                'gif_creator', { action: 'export', tabId, download: true, filename: wantFilename }
            )));
            expect(exported.tabId).toBe(tabId);
            expect(exported.action).toBe('export');
            expect(exported.frameCount).toBe(stopped.frameCount);
            expect(exported).not.toHaveProperty('_gifData');
            expect(exported).not.toHaveProperty('downloadId');
            expect(exported.filename).toBe(wantFilename);
            const saved = String(exported.path);
            expect(path.isAbsolute(saved)).toBe(true);
            expect(saved).toMatch(/\/Caches\/recordings\/[^/]+\.gif$/);
            expect(path.basename(saved)).toBe(wantFilename);
            const gifSize = exported.gifSize ?? 0;
            // The same finished GIF the size-only export measured.
            expect(gifSize).toBe(sized.gifSize ?? -1);
            expect(statSync(saved).size).toBe(gifSize);
            const gif = readFileSync(saved);
            expect(['GIF87a', 'GIF89a']).toContain(gif.subarray(0, 6).toString('latin1'));
            // Every export of a stopped recording hands over the same GIF:
            // a second one is saved as a byte-identical file.
            const againFilename = `e2e-recording-again-${Date.now().toString()}.gif`;
            const again = asGifResult(expectOk(await client.callTool(
                'gif_creator', { action: 'export', tabId, download: true, filename: againFilename }
            )));
            expect(again.path).not.toBe(exported.path);
            expect(readFileSync(String(again.path)).equals(gif)).toBe(true);
            // Frames are kept at the viewport's size in CSS pixels, so the
            // GIF's logical screen is the viewport.
            expect({ width: gif.readUInt16LE(6), height: gif.readUInt16LE(8) }).toEqual({
                width:  await readBackNumber(tabId, 'window.innerWidth'),
                height: await readBackNumber(tabId, 'window.innerHeight'),
            });

            // clear → ok; drops frames. clear always reports zeroed counts.
            const cleared = asGifResult(expectOk(await client.callTool('gif_creator', { action: 'clear', tabId })));
            expect(cleared.tabId).toBe(tabId);
            expect(cleared.action).toBe('clear');
            expect(cleared.frameCount).toBe(0);
            expect(cleared.durationMs).toBe(0);
            // The GIF went with it.
            expectToolError(await client.callTool('gif_creator', { action: 'export', tabId, download: false }), 'invalid_state');
        }, recordUrl());
    });
}
