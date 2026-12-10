/**
 * E2E tier: `javascript_tool` — page-world JS evaluation.
 *
 * `javascript_tool` runs user-supplied code in the page's MAIN world via
 * `executeScript({ world: 'MAIN' })`, evaluating it through `(0, eval)(text)`
 * and returning the last-expression completion value. The fixtures are served
 * with NO CSP header, so the primary `eval` path always succeeds here — the
 * `<script>`-tag CSP fallback (`injected-javascript.ts` `runScriptTagFallback`)
 * is NOT exercised by this suite and the strict-CSP H-04 limit is documented,
 * not tested. Each case opens its own tab via `withTab`, navigates to a
 * CSP-free fixture route, and crosses the load barrier (a poll covering a load
 * that outlasted navigate's 10 s load wait) before evaluating.
 *
 * WIRE-SHAPE facts confirmed against `src/extension/input/handlers.ts`
 * (`parseJavascriptParams` / `buildJavascriptHandler`),
 * `src/extension/input/injected-javascript.ts` (`javascriptInjected`), the
 * tool-schema snapshot, and `tests/contract/fixtures/javascript_tool.json`
 * BEFORE asserting:
 *
 *   - PARAMS (all three REQUIRED, no `code` param): `action` MUST be the literal
 *     string `'javascript_exec'`; `text` is the JS expression to evaluate;
 *     `tabId` is an integer.
 *   - SUCCESS result `data` shape is `{ result: <serialized value>, method }`.
 *     There is NO `ok` field on the wire `data` — the injected function's
 *     internal `ok` discriminator is consumed handler-side and never forwarded.
 *     The handler DOES forward a `method` field, because the Safari-effective
 *     `javascript_tool` description (the `safariSchemaOverlays` entry in
 *     `app/ClaudeSafariConnector/ToolRegistry.swift`) promises it: `"eval"` for
 *     the default `(0, eval)(text)` path, `"csp_fallback"` for the strict-CSP
 *     `<script>`-tag fallback. The contract fixture `happy-path` (a verbatim
 *     upstream Chrome capture) confirms `result: { result: 2 }`; the wire
 *     contract test only requires the result be defined, so the Safari-added
 *     `method` field rides alongside it. These CSP-free fixtures only exercise
 *     the eval path, so `method` is always `"eval"` here. We assert
 *     `data.result` and `data.method`, NEVER `data.ok`.
 *   - A THROWN expression (e.g. `throw new Error('boom')`) is NOT a tool-level
 *     error. The eval path catches it inside `javascriptInjected` and returns
 *     `{ ok: false, error: { name, message } }`, which the handler maps to
 *     `{ error: { name, message } }`. On the wire this is a SUCCESS envelope
 *     (`isError: false`); the thrown error surfaces as `data.error`, NOT as an
 *     `errorCode`. The contract fixture `page-error` confirms `ok: true` with
 *     `result: { error: { name: 'Error', message: 'boom' } }`.
 *
 * REF discipline: this tool allocates no refs; nothing is cached across
 * navigation. Imports are restricted to the two frozen harness modules
 * (`context`, `assertions`) plus `expect`, per the suite contract.
 */

import { expect } from 'bun:test';
import { expectOk, pollUntil } from '../harness/assertions';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, withTab } from '../harness/context';

/** Per-call timeout budget — worker cold-launch + accept backoff headroom. */
const CALL_TIMEOUT_MS = 45_000;
/** Poll interval while waiting for a page that outlasted navigate's load wait. */
const POLL_INTERVAL_MS = 300;

/** Wire shape of a `javascript_tool` SUCCESS payload. */
interface JavascriptOkData {
    /** Present on the success branch — the serialized last-expression value. */
    result?: unknown
    /** Present when the user's code threw (still an `isError: false` envelope). */
    error?:  { name: string, message: string }
    /**
     * Which page-world path executed. The Safari-effective `javascript_tool`
     * description advertises `"eval"` (default `(0, eval)(text)` path) or
     * `"csp_fallback"` (strict-CSP `<script>`-tag fallback). The CSP-free
     * fixtures in this suite only ever exercise the eval path, so this is
     * always `"eval"` here.
     */
    method?: 'eval' | 'csp_fallback'
}

/**
 * Run `expr` in `tabId` via `javascript_tool` (the load-bearing param shape:
 * `{ action: 'javascript_exec', text, tabId }`), assert the call is a wire-level
 * success, and return its parsed `data`. This is NOT a generic readback — it
 * returns the raw `{ result }` / `{ error }` envelope so individual cases can
 * assert either branch.
 */
async function evalOk(tabId: number, expr: string): Promise<JavascriptOkData> {
    const res = await getClient().callTool('javascript_tool', {
        action: 'javascript_exec',
        text:   expr,
        tabId,
    });
    return expectOk(res) as JavascriptOkData;
}

/**
 * Navigate `tabId` to `url`, then poll `javascript_tool` (evaluating
 * `document.title`) until the title equals `expectedTitle`. Crossing the load
 * barrier through the SAME tool under test means a green result here is itself
 * partial proof the eval path is live before the case's real assertions run.
 */
async function navigateAndAwaitTitle(
    tabId: number,
    url: string,
    expectedTitle: string
): Promise<void> {
    const nav = await getClient().callTool('navigate', { url, tabId });
    expectOk(nav);
    await pollUntil(
        async () => {
            const res = await getClient().callTool('javascript_tool', {
                action: 'javascript_exec',
                text:   'document.title',
                tabId,
            });
            if(res.isError) {
                return false;
            }
            const data = res.data as JavascriptOkData;
            return data.result === expectedTitle;
        },
        { timeoutMs: CALL_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS }
    );
}

gatedDescribe('javascript_tool (page-world eval)', () => {
    gatedIt('evaluates an arithmetic expression to its numeric value', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwaitTitle(tabId, url, 'E2E Basic Page');

            // Primary eval path on a CSP-free page: `1 + 1` → last-expression
            // completion value 2. Mirrors the `happy-path` contract fixture
            // (`result: { result: 2 }`) — assert `data.result`, not `data.ok`.
            const data = await evalOk(tabId, '1 + 1');
            expect(data.error).toBeUndefined();
            expect(data.result).toBe(2);
            // Contract: the published Safari description promises a `method`
            // discriminator. A CSP-free page always takes the primary eval
            // path, so a successful eval MUST report `method: "eval"`. This
            // strengthens the check from return-shape-only to the actual
            // wire value the description guarantees.
            expect(data.method).toBe('eval');
        }, url);
    });

    gatedIt('reads document.title from the page global scope', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwaitTitle(tabId, url, 'E2E Basic Page');

            // MAIN-world execution sees the page's real `document`, so the
            // evaluated title matches the fixture's <title>.
            const data = await evalOk(tabId, 'document.title');
            expect(data.error).toBeUndefined();
            expect(data.result).toBe('E2E Basic Page');
        }, url);
    });

    gatedIt('reads a DOM node textContent via document.getElementById', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwaitTitle(tabId, url, 'E2E Basic Page');

            // /basic renders `<h1 id="hdr">Hello E2E</h1>` (fixture-server.ts
            // BASIC_HTML). The eval reaches into the live DOM and returns the
            // header text — the canonical "JS-driven DOM read" round-trip.
            const data = await evalOk(
                tabId,
                'document.getElementById("hdr").textContent'
            );
            expect(data.error).toBeUndefined();
            expect(data.result).toBe('Hello E2E');
        }, url);
    });

    gatedIt('surfaces a thrown expression as data.error (NOT a tool error)', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwaitTitle(tabId, url, 'E2E Basic Page');

            // `throw new Error('boom')` is caught inside `javascriptInjected`
            // and returned as `{ ok: false, error: { name, message } }`, which
            // the handler maps to `{ error: { name, message } }`. CRITICAL: this
            // is a SUCCESS envelope on the wire (`isError: false`) — the thrown
            // error is page-level data, not a tool-level `errorCode`. The
            // `page-error` contract fixture confirms `ok: true` with
            // `result: { error: { name: 'Error', message: 'boom' } }`.
            const data = await evalOk(tabId, "throw new Error('boom')");
            expect(data.result).toBeUndefined();
            expect(data.error).toBeDefined();
            const err = data.error!;
            expect(err.name).toBe('Error');
            expect(err.message).toBe('boom');
        }, url);
    });

    gatedIt('serialises arrays and objects to their first 50 items / keys', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwaitTitle(tabId, url, 'E2E Basic Page');

            // The Safari note: arrays and objects are cut to their first 50
            // items or keys.
            const array = await evalOk(tabId, 'Array.from({ length: 120 }, (_, i) => i)');
            expect(array.result).toEqual(Array.from({ length: 50 }, (_, i) => i));

            const object = await evalOk(tabId, 'Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["k" + i, i]))');
            expect(object.result).toEqual(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i.toString()}`, i])));
        }, url);
    });

    gatedIt('serialises 6 levels of nesting; deeper values become "[Truncated]"', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwaitTitle(tabId, url, 'E2E Basic Page');

            // Ten objects nested under `n`: the value itself is level 0, and
            // the levels below it are serialised down to level 6; the object
            // at level 7 is replaced by "[Truncated]".
            const data = await evalOk(tabId, '(() => { let o = { leaf: true }; for (let i = 0; i < 10; i++) { o = { n: o }; } return o; })()');
            let node: unknown = data.result;
            for(let level = 0; level <= 6; level += 1) {
                expect({ level, isObject: typeof node === 'object' && node !== null }).toEqual({ level, isObject: true });
                node = (node as { n?: unknown }).n;
            }
            expect(node).toBe('[Truncated]');
        }, url);
    });

    gatedIt('returns no part of the value and saves it to a file when the result is over the inline limit', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwaitTitle(tabId, url, 'E2E Basic Page');

            // The Safari addendum: a value whose JSON is over the 50,000-byte
            // inline result limit comes back as `{ _truncated, originalSize }`
            // with no preview, and the value is saved to a file of up to
            // 5,000,000 bytes. A 22,000,000-char string crosses the real
            // executeScript → native-messaging path and hits the file cap.
            // `_fullOutput` must never reach the client.
            const data = await evalOk(tabId, '"x".repeat(22000000)') as JavascriptOkData & Record<string, unknown>;
            expect(data.method).toBe('eval');
            expect(data.result).toEqual({ _truncated: true, originalSize: 22_000_002 });
            expect(data).not.toHaveProperty('_fullOutput');
            expect(String(data.fullOutputPath)).toMatch(/\/Caches\/page-reads\/[^/]+-javascript_tool-\d+(-\d+)?\.txt$/);
            expect(data.fullOutputBytes).toBe(5_000_000);
            expect(data.fullOutputTruncated).toBe(true);
            expect(String(data.fullOutputNote)).toContain('exceeded the inline size limit and was saved to fullOutputPath');
        }, url);
    });

    gatedIt('keeps a result of exactly the inline limit inline and files one a byte larger', async () => {
        const url = `${getBaseUrl()}/basic`;
        await withTab(async (tabId) => {
            await navigateAndAwaitTitle(tabId, url, 'E2E Basic Page');

            // The limit is on the whole result sent,
            // `{"result":"xx…","method":"eval"}`: n characters cost n + 29
            // bytes. So 49,971 characters is exactly 50,000 bytes (inline)
            // and 49,972 is 50,001 (filed as text, though the value's own
            // JSON, 49,974 bytes, fits).
            const atLimit = await evalOk(tabId, '"x".repeat(49971)') as JavascriptOkData & Record<string, unknown>;
            expect(atLimit.result).toBe('x'.repeat(49_971));
            expect(atLimit).not.toHaveProperty('fullOutputPath');
            const over = await evalOk(tabId, '"x".repeat(49972)') as JavascriptOkData & Record<string, unknown>;
            expect(over.result).toEqual({ _truncated: true, originalSize: 49_974 });
            expect(String(over.fullOutputPath)).toMatch(/\/Caches\/page-reads\/[^/]+-javascript_tool-\d+(-\d+)?\.txt$/);
            expect(over.fullOutputBytes).toBe(49_972);
            expect(over.fullOutputTruncated).toBe(false);
        }, url);
    });
});
