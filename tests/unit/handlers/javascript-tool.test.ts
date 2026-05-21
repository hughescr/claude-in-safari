import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { InvalidParamsError, TabNotFoundError } from '@/errors';
import { refMap } from '@/extension/dom';
import { buildJavascriptHandler } from '@/extension/input';

const TEST_CTX = { mcpUuid: 'A1B2C3D4E5F6' };

describe('javascript_tool', () => {
    it('returns the result on success', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 42 } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: '1 + 41', tabId: 1 }, TEST_CTX);
        expect(result).toEqual({ result: 42 });
    });

    it('returns the error on failure', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: false, error: { name: 'ReferenceError', message: 'x is not defined' } } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: 'x', tabId: 1 }, TEST_CTX);
        expect(result).toEqual({ error: { name: 'ReferenceError', message: 'x is not defined' } });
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
        expect(result).toEqual({ result: 1 });
    });

    // ─── H-04: CSP fallback envelope (script-tag path produced result) ────
    //
    // The handler doesn't itself care whether the result came from the
    // primary `eval` path or the script-tag fallback — the unwrapped frame
    // result carries `{ ok, result }` or `{ ok, error }` either way. These
    // assertions just confirm the handler's pass-through works when the
    // injected function reports the fallback was used.

    it('returns the result when the injected fn used the script-tag fallback (H-04)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: true, result: 'csp-bypassed', via: 'script-tag' } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: '"csp-bypassed"', tabId: 1 }, TEST_CTX);
        // The wire envelope intentionally does NOT surface `via` to the model
        // — the upstream `mcp__claude-in-chrome__*` schema for `javascript_tool`
        // doesn't have that field. Keep the surface identical so the model
        // doesn't see Safari-specific drift.
        expect(result).toEqual({ result: 'csp-bypassed' });
    });

    it('returns the error when the script-tag fallback also failed (H-04)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { ok: false, error: { name: 'EvalError', message: 'script-tag fallback: CSP blocked the inline script' }, via: 'script-tag' } }],
        });
        const handler = buildJavascriptHandler({ browser, refMap });
        const result = await handler({ action: 'javascript_exec', text: '1', tabId: 1 }, TEST_CTX);
        expect(result.error?.name).toBe('EvalError');
        expect(result.error?.message).toContain('CSP');
    });
});
