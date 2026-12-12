/**
 * E2E tier: `javascript_tool` — page-world JS evaluation.
 *
 * `javascript_tool` runs user-supplied code in the page's MAIN world via
 * `executeScript({ world: 'MAIN' })`, evaluating it through `(0, eval)(text)`
 * and returning the last-expression completion value. The fixtures are served
 * with NO CSP header, so the primary `eval` path always succeeds here — the
 * `<script>`-tag CSP fallback (`injected-javascript.ts` `runScriptTagFallback`)
 * is NOT exercised by this suite and the strict-CSP H-04 limit is documented,
 * not tested. Every case only evaluates (none changes the page), so they all
 * share one loaded /basic page (`harness/shared-page.ts`, which waits until
 * the page has loaded, through `javascript_tool` itself, before the first
 * case and checks it before each later one).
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
 *     The handler DOES forward a `method` field, documented in
 *     `docs/PROTOCOL.md`: `"eval"` for the default `(0, eval)(text)` path,
 *     `"csp_fallback"` for the strict-CSP `<script>`-tag fallback. The contract fixture `happy-path` (a verbatim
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
 * navigation. Imports the harness modules (`context`, `assertions`,
 * `shared-page`) plus `expect`.
 */

import { expect } from 'bun:test';
import { expectOk } from '../harness/assertions';
import { gatedDescribe, gatedIt, getClient } from '../harness/context';
import { sharedPage } from '../harness/shared-page';

/** Wire shape of a `javascript_tool` SUCCESS payload. */
interface JavascriptOkData {
    /** Present on the success branch — the serialized last-expression value. */
    result?: unknown
    /** Present when the user's code threw (still an `isError: false` envelope). */
    error?:  { name: string, message: string }
    /**
     * Which page-world path executed (`docs/PROTOCOL.md`): `"eval"`
     * (default `(0, eval)(text)` path) or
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

/** The most UTF-8 bytes of text one reply carries (`docs/PROTOCOL.md` "Result data: inline result limit"). */
const INLINE_TEXT_LIMIT = 50_000;

/**
 * Run `expr` like {@link evalOk}, and also return the UTF-8 bytes of the
 * reply's text: every text content block, the dispatcher's fields
 * (`pageDiff`, an activity report) included.
 */
async function evalWithReply(tabId: number, expr: string): Promise<{ data: JavascriptOkData & Record<string, unknown>, replyBytes: number }> {
    const res = await getClient().callTool('javascript_tool', {
        action: 'javascript_exec',
        text:   expr,
        tabId,
    });
    const data = expectOk(res) as JavascriptOkData & Record<string, unknown>;
    let replyBytes = 0;
    for(const block of res.raw as { type?: unknown, text?: unknown }[]) {
        if(block.type === 'text' && typeof block.text === 'string') {
            replyBytes += Buffer.byteLength(block.text, 'utf8');
        }
    }
    return { data, replyBytes };
}

gatedDescribe('javascript_tool (page-world eval)', () => {
    const page = sharedPage({ path: '/basic?group=javascript', title: 'E2E Basic Page' });

    gatedIt('evaluates an arithmetic expression to its numeric value', async () => {
        await page.run(async (tabId) => {
            // Primary eval path on a CSP-free page: `1 + 1` → last-expression
            // completion value 2. Mirrors the `happy-path` contract fixture
            // (`result: { result: 2 }`) — assert `data.result`, not `data.ok`.
            const data = await evalOk(tabId, '1 + 1');
            expect(data.error).toBeUndefined();
            expect(data.result).toBe(2);
            // Contract (docs/PROTOCOL.md): the result carries a `method`
            // discriminator. A CSP-free page always takes the primary eval
            // path, so a successful eval MUST report `method: "eval"`.
            expect(data.method).toBe('eval');
        });
    });

    gatedIt('reads document.title from the page global scope', async () => {
        await page.run(async (tabId) => {
            // MAIN-world execution sees the page's real `document`, so the
            // evaluated title matches the fixture's <title>.
            const data = await evalOk(tabId, 'document.title');
            expect(data.error).toBeUndefined();
            expect(data.result).toBe('E2E Basic Page');
        });
    });

    gatedIt('reads a DOM node textContent via document.getElementById', async () => {
        await page.run(async (tabId) => {
            // /basic renders `<h1 id="hdr">Hello E2E</h1>` (fixture-server.ts
            // BASIC_HTML). The eval reaches into the live DOM and returns the
            // header text — the canonical "JS-driven DOM read" round-trip.
            const data = await evalOk(
                tabId,
                'document.getElementById("hdr").textContent'
            );
            expect(data.error).toBeUndefined();
            expect(data.result).toBe('Hello E2E');
        });
    });

    gatedIt('surfaces a thrown expression as data.error (NOT a tool error)', async () => {
        await page.run(async (tabId) => {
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
        });
    });

    gatedIt('serialises arrays and objects to their first 50 items / keys, marking the cut', async () => {
        await page.run(async (tabId) => {
            // Arrays and objects are cut to their first 50 items or keys,
            // and the cut is marked in the value (docs/PROTOCOL.md).
            const array = await evalOk(tabId, 'Array.from({ length: 120 }, (_, i) => i)');
            expect(array.result).toEqual([...Array.from({ length: 50 }, (_, i) => i), '[Truncated: 70 more items]']);

            const object = await evalOk(tabId, 'Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["k" + i, i]))');
            expect(object.result).toEqual({
                ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i.toString()}`, i])),
                '[Truncated]': '30 more keys',
            });
        });
    });

    gatedIt('serialises 6 levels of nesting; deeper values become "[Truncated]"', async () => {
        await page.run(async (tabId) => {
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
        });
    });

    gatedIt('returns no part of the value and saves it to a file when the result is over the inline limit', async () => {
        await page.run(async (tabId) => {
            // docs/PROTOCOL.md: a value whose JSON is over the 50,000-byte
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
            expect(String(data.fullOutputNote)).toContain('exceeded the inline size limit and was saved to fullOutputPath, a temporary file');
        });
    });

    gatedIt('keeps a result that fills the reply\'s 50,000 bytes of text beside its page diff inline, and files one a byte larger', async () => {
        await page.run(async (tabId) => {
            // The limit is on the reply's whole text: the result
            // (`{"result":"xx…","method":"eval"}`, n + 29 bytes for n
            // characters) plus what the dispatcher adds beside it (here the
            // `pageDiff`; an activity report too when there is one). Those
            // are reserved first, so a result is filed when it does not fit
            // beside them. The boundary is computed from what a reply for
            // this page actually holds: every byte of a probe reply that is
            // not one of its n characters. Every call here only evaluates,
            // so each reply's diff is the same.
            const probe = await evalWithReply(tabId, '"x".repeat(1000)');
            expect(probe.data.result).toBe('x'.repeat(1000));
            expect(typeof probe.data.pageDiff).toBe('string');
            const overhead = probe.replyBytes - 1000;
            expect(overhead).toBeGreaterThan(29);
            const fits = INLINE_TEXT_LIMIT - overhead;

            const atLimit = await evalWithReply(tabId, `"x".repeat(${fits.toString()})`);
            expect(atLimit.data.result).toBe('x'.repeat(fits));
            expect(atLimit.data).not.toHaveProperty('fullOutputPath');
            expect(atLimit.data.pageDiff).toBe(probe.data.pageDiff);
            expect(atLimit.replyBytes).toBe(INLINE_TEXT_LIMIT);

            // One more character: the result no longer fits beside the diff.
            // The extension's own check (the result alone, 50,000 bytes at
            // most) let it through, so the app files the result's own JSON.
            const over = await evalWithReply(tabId, `"x".repeat(${(fits + 1).toString()})`);
            expect(over.data).not.toHaveProperty('result');
            expect(over.data.method).toBe('eval');
            expect(String(over.data.fullOutputPath)).toMatch(/\/Caches\/page-reads\/[^/]+-javascript_tool-\d+(-\d+)?\.json$/);
            expect(over.data.fullOutputBytes).toBe(fits + 1 + 29);
            expect(over.data.fullOutputTruncated).toBe(false);
            expect(over.data.pageDiff).toBe(probe.data.pageDiff);
            expect(over.replyBytes).toBeLessThanOrEqual(INLINE_TEXT_LIMIT);
        });
    });
});
