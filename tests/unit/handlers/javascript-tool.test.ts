import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { refMap } from '@/extension/dom';
import { buildJavascriptHandler } from '@/extension/input';

isolateRefMap();

const TEST_CTX = { mcpUuid: 'A1B2C3D4E5F6' };

describe('javascript_tool', () => {
    it('returns the result on success', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 42, via: 'eval' } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: '1 + 41', tabId: 1 }, TEST_CTX);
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
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: '"ok"', tabId: 1 }, TEST_CTX);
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
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: 'x', tabId: 1 }, TEST_CTX);
        // Page-threw errors are still `isError: false` wire successes, so the
        // published `method` discriminator rides along on the error branch too.
        expect(result).toEqual({ error: { name: 'ReferenceError', message: 'x is not defined' }, method: 'eval' });
    });

    it('uses MAIN world for evaluation', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: undefined } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        await handler({ action: 'javascript_exec', text: 'true', tabId: 1 }, TEST_CTX);
        expect(browser.calls.executeScript[0]?.world).toBe('MAIN');
    });

    it('throws InvalidParamsError for unsupported action', async () => {
        const browser = createMockBrowserApi();
        const handler = buildJavascriptHandler({ browser, refMap });
        await expect(handler({ action: 'eval', text: '1', tabId: 1 }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for missing text', async () => {
        const browser = createMockBrowserApi();
        const handler = buildJavascriptHandler({ browser, refMap });
        await expect(handler({ action: 'javascript_exec', tabId: 1 }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const browser = createMockBrowserApi();
        const handler = buildJavascriptHandler({ browser, refMap });
        await expect(handler({ action: 'javascript_exec', text: '1' }, TEST_CTX)).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws TabNotFoundError when the tab does not exist', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(new Error('No tab with id: 99')),
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        await expect(handler({ action: 'javascript_exec', text: '1', tabId: 99 }, TEST_CTX))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    // ─── text length cap (review pass #12 fix #4) ────────────────────────
    //
    // Without this cap a buggy or hostile-page loop that hands us a 100 MB
    // string forces `executeScript` to ferry the whole payload across the
    // message boundary, then the page world to eval-allocate it. 1 MB is
    // far above any realistic script and bounds peak memory.

    it('rejects text exceeding 1 MB with InvalidParamsError (fix #4)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildJavascriptHandler({ browser, refMap });
        const huge = 'x'.repeat(1_000_001); // one byte over the cap
        await expect(handler({ action: 'javascript_exec', text: huge, tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('accepts text exactly at the 1 MB cap (boundary, fix #4)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 1 } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        const exact = 'x'.repeat(1_000_000); // exactly the cap
        const result = await handler({ action: 'javascript_exec', text: exact, tabId: 1 }, TEST_CTX);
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
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: '"csp-bypassed"', tabId: 1 }, TEST_CTX);
        // `via: 'script-tag'` → wire `method: 'csp_fallback'`, exactly as the
        // Safari-effective `javascript_tool` description promises.
        expect(result).toEqual({ result: 'csp-bypassed', method: 'csp_fallback' });
    });

    it('returns the error with method "csp_fallback" when the script-tag fallback also failed (H-04)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: false, error: { name: 'EvalError', message: 'script-tag fallback: CSP blocked the inline script' }, via: 'script-tag' } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: '1', tabId: 1 }, TEST_CTX);
        expect(result.error?.name).toBe('EvalError');
        expect(result.error?.message).toContain('CSP');
        expect(result.method).toBe('csp_fallback');
    });

    it('defaults method to "eval" when the injected fn omits the via discriminator (forward-compat)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 7 } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: '7', tabId: 1 }, TEST_CTX);
        // A frame result with no `via` could only have come from the primary
        // eval path (the script-tag fallback always stamps `via`), so the
        // wire value defaults to "eval" rather than dropping the field.
        expect(result).toEqual({ result: 7, method: 'eval' });
    });
});
