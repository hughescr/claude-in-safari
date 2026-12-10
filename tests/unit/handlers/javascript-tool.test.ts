import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi, missingTabError } from '../../helpers/mock-browser';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildJavascriptHandler } from '@/extension/input';
import type { InjectedJavascriptArgs, javascriptInjected } from '@/extension/input/injected-javascript';
import { FULL_OUTPUT_MAX, INLINE_RESULT_MAX_BYTES } from '@/shared';

describe('javascript_tool', () => {
    it('takes only the params (no ctx, no ref state) and injects into the MAIN world', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 1, via: 'eval' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        expect(handler.length).toBe(1);
        await handler({ action: 'javascript_exec', text: '1', tabId: 1 });
        expect(browser.calls.executeScript[0]?.world).toBe('MAIN');
    });

    it('returns the result on success', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 42, via: 'eval' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: '1 + 41', tabId: 1 });
        // The Safari overlay description promises a `method` discriminator
        // ("eval" / "csp_fallback"); the handler MUST forward the injected
        // function's `via` mapped onto that wire value. The primary eval path
        // reports `method: "eval"`.
        expect(result).toEqual({ result: 42, method: 'eval' });
    });

    it('forwards method "eval" on the success eval path (contract: published method discriminator)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 'ok', via: 'eval' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: '"ok"', tabId: 1 });
        // The Safari-effective description (safariSchemaOverlays in
        // ToolRegistry.swift) advertises `method: "eval"` for the default
        // `(0, eval)(text)` path. Assert the exact wire value, not just shape.
        expect(result.method).toBe('eval');
        expect(result.result).toBe('ok');
    });

    it('returns the error on failure', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: false, error: { name: 'ReferenceError', message: 'x is not defined' }, via: 'eval' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: 'x', tabId: 1 });
        // Page-threw errors are still `isError: false` wire successes, so the
        // published `method` discriminator rides along on the error branch too.
        expect(result).toEqual({ error: { name: 'ReferenceError', message: 'x is not defined' }, method: 'eval' });
    });

    it('uses MAIN world for evaluation', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: undefined } }],
        });
        const handler = buildJavascriptHandler({ browser });
        await handler({ action: 'javascript_exec', text: 'true', tabId: 1 });
        expect(browser.calls.executeScript[0]?.world).toBe('MAIN');
    });

    it('throws InvalidParamsError for unsupported action', async () => {
        const browser = createMockBrowserApi();
        const handler = buildJavascriptHandler({ browser });
        await expect(handler({ action: 'eval', text: '1', tabId: 1 })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for missing text', async () => {
        const browser = createMockBrowserApi();
        const handler = buildJavascriptHandler({ browser });
        await expect(handler({ action: 'javascript_exec', tabId: 1 })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const browser = createMockBrowserApi();
        const handler = buildJavascriptHandler({ browser });
        await expect(handler({ action: 'javascript_exec', text: '1' })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws TabNotFoundError when the tab does not exist', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(missingTabError(99)),
        });
        const handler = buildJavascriptHandler({ browser });
        await expect(handler({ action: 'javascript_exec', text: '1', tabId: 99 }))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('rethrows an injection rejection unchanged when the tab still exists', async () => {
        const rejection = new Error('Extension context invalidated');
        const browser = createMockBrowserApi({
            tabs:              [{ id: 1, windowId: 1, index: 0, url: 'https://x.test/', title: '', active: true }],
            executeScriptStub: () => Promise.reject(rejection),
        });
        const err = await buildJavascriptHandler({ browser })({ action: 'javascript_exec', text: '1', tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBe(rejection);
    });

    // ─── text length cap (review pass #12 fix #4) ────────────────────────
    //
    // Without this cap a buggy or hostile-page loop that hands us a 100 MB
    // string forces `executeScript` to ferry the whole payload across the
    // message boundary, then the page world to eval-allocate it. 1 MB is
    // far above any realistic script and bounds peak memory.

    it('rejects text exceeding 1 MB with InvalidParamsError (fix #4)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildJavascriptHandler({ browser });
        const huge = 'x'.repeat(1_000_001); // one byte over the cap
        await expect(handler({ action: 'javascript_exec', text: huge, tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('accepts text exactly at the 1 MB cap (boundary, fix #4)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 1 } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const exact = 'x'.repeat(1_000_000); // exactly the cap
        const result = await handler({ action: 'javascript_exec', text: exact, tabId: 1 });
        expect(result).toEqual({ result: 1, method: 'eval' });
    });

    // ─── H-04: CSP fallback envelope (script-tag path produced result) ────
    //
    // When the injected fn reports `via: 'script-tag'` (the strict-CSP
    // `<script>`-tag fallback), the handler maps that onto the published
    // `method: "csp_fallback"` wire value. The Safari overlay description
    // explicitly advertises this discriminator ("eval" / "csp_fallback") so
    // callers can tell which path executed — so the handler MUST forward it,
    // not consume it silently.

    it('returns the result with method "csp_fallback" when the injected fn used the script-tag fallback (H-04)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 'csp-bypassed', via: 'script-tag' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: '"csp-bypassed"', tabId: 1 });
        // `via: 'script-tag'` → wire `method: 'csp_fallback'`, exactly as the
        // Safari-effective `javascript_tool` description promises.
        expect(result).toEqual({ result: 'csp-bypassed', method: 'csp_fallback' });
    });

    it('returns the error with method "csp_fallback" when the script-tag fallback also failed (H-04)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: false, error: { name: 'EvalError', message: 'script-tag fallback: CSP blocked the inline script' }, via: 'script-tag' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: '1', tabId: 1 });
        expect(result.error?.name).toBe('EvalError');
        expect(result.error?.message).toContain('CSP');
        expect(result.method).toBe('csp_fallback');
    });

    it('defaults method to "eval" when the injected fn omits the via discriminator (forward-compat)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 7 } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: '7', tabId: 1 });
        // A frame result with no `via` could only have come from the primary
        // eval path (the script-tag fallback always stamps `via`), so the
        // wire value defaults to "eval" rather than dropping the field.
        expect(result).toEqual({ result: 7, method: 'eval' });
    });

    // ─── full-output side channel (over-limit results) ───────────────────

    it('passes the shared inline limit and FULL_OUTPUT_MAX to the page world', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 1, via: 'eval' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        await handler({ action: 'javascript_exec', text: '1', tabId: 1 });
        expect(INLINE_RESULT_MAX_BYTES).toBe(50_000);
        expect(browser.calls.executeScript[0]?.args).toEqual([
            { text: '1', maxInlineBytes: INLINE_RESULT_MAX_BYTES, fullMaxBytes: FULL_OUTPUT_MAX }
        ]);
    });

    it('forwards the page world\'s full value as _fullOutput beside the sentinel', async () => {
        const sentinel = { _truncated: true, originalSize: 300_000 };
        const full = { content: 'abc and the rest', ext: 'txt' as const, truncated: false };
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: sentinel, full, via: 'script-tag' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: 'x', tabId: 1 });
        expect(result).toEqual({ result: sentinel, method: 'csp_fallback', _fullOutput: full });
    });

    it('end to end through the real page-world function: over-limit string → sentinel (no preview) + _fullOutput', async () => {
        const root = globalThis as Record<string, unknown>;
        root.__test_jt_big = 'y'.repeat(400_000);
        const browser = createMockBrowserApi({
            executeScriptStub: details => [{ result: (details.func as typeof javascriptInjected)(details.args[0] as InjectedJavascriptArgs) }],
        });
        try {
            const handler = buildJavascriptHandler({ browser });
            const result = await handler({ action: 'javascript_exec', text: 'globalThis.__test_jt_big', tabId: 1 });
            expect(result.method).toBe('eval');
            expect(result.result).toEqual({ _truncated: true, originalSize: 400_002 });
            expect(result._fullOutput).toEqual({ content: 'y'.repeat(400_000), ext: 'txt', truncated: false });
        } finally {
            delete root.__test_jt_big;
        }
    });

    it('drops a `full` the page world returned beside anything but the sentinel', async () => {
        const forged = { content: 'forged', ext: 'txt' as const, truncated: false };
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: { a: 1 }, full: forged, via: 'eval' } }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: 'x', tabId: 1 });
        expect(result).toEqual({ result: { a: 1 }, method: 'eval' });
        expect('_fullOutput' in result).toBe(false);
    });

    // The page world measures the value's JSON alone; the result sent is
    // `{"result":<value>,"method":"eval"}`, 27 bytes more (35 for
    // "csp_fallback"). The handler decides on what is sent, so there is no
    // band of values the app would have to file on its own.
    describe('decides the inline limit on the wrapped result it sends', () => {
        function endToEnd(text: string): Promise<Awaited<ReturnType<ReturnType<typeof buildJavascriptHandler>>>> {
            const browser = createMockBrowserApi({
                executeScriptStub: details => [{ result: (details.func as typeof javascriptInjected)(details.args[0] as InjectedJavascriptArgs) }],
            });
            return buildJavascriptHandler({ browser })({ action: 'javascript_exec', text, tabId: 1 });
        }
        const wrapper = JSON.stringify({ result: '', method: 'eval' }).length;  // 29: 27 + the string's quotes

        it('a string whose wrapped result is exactly the limit stays inline', async () => {
            const n = INLINE_RESULT_MAX_BYTES - wrapper;
            const result = await endToEnd(`"s".repeat(${n.toString()})`);
            expect(result).toEqual({ result: 's'.repeat(n), method: 'eval' });
            expect(new TextEncoder().encode(JSON.stringify(result)).length).toBe(INLINE_RESULT_MAX_BYTES);
        });

        it('one byte more is filed as text, though the value alone fits the limit', async () => {
            const n = INLINE_RESULT_MAX_BYTES - wrapper + 1;
            const result = await endToEnd(`"s".repeat(${n.toString()})`);
            expect(result).toEqual({
                result:      { _truncated: true, originalSize: n + 2 },
                method:      'eval',
                _fullOutput: { content: 's'.repeat(n), ext: 'txt', truncated: false },
            });
        });

        it('a non-string value in the band is filed as its JSON', async () => {
            // JSON 49,988 bytes (fits alone); wrapped 50,015 (does not).
            const value = { k: 'v'.repeat(INLINE_RESULT_MAX_BYTES - 20) };
            const json = JSON.stringify(value);
            expect(json.length).toBeLessThanOrEqual(INLINE_RESULT_MAX_BYTES);
            const root = globalThis as Record<string, unknown>;
            root.__test_jt_band = value;
            try {
                const result = await endToEnd('globalThis.__test_jt_band');
                expect(result).toEqual({
                    result:      { _truncated: true, originalSize: json.length },
                    method:      'eval',
                    _fullOutput: { content: json, ext: 'json', truncated: false },
                });
            } finally {
                delete root.__test_jt_band;
            }
        });
    });

    it('end to end: an under-cap result carries no _fullOutput', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: details => [{ result: (details.func as typeof javascriptInjected)(details.args[0] as InjectedJavascriptArgs) }],
        });
        const handler = buildJavascriptHandler({ browser });
        const result = await handler({ action: 'javascript_exec', text: '({ a: 1 })', tabId: 1 });
        expect(result).toEqual({ result: { a: 1 }, method: 'eval' });
        expect('_fullOutput' in result).toBe(false);
    });
});
