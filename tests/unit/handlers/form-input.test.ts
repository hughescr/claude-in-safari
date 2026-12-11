import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi, missingTabError } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import { ErrorCode, InternalError, InvalidParamsError, InvalidRefError, RefStaleError, RefUnknownError, TabNotFoundError } from '@/errors';
import { refHwm } from '@/extension/dom';
import { buildFormInputHandler } from '@/extension/input';

isolateRefState();

describe('form_input', () => {
    it('passes the ref number to the page (ISOLATED world) and applies the value', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: 'hello', counter: 4 } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });
        const result = await handler({ ref: 'ref_4', value: 'hello', tabId: 1 });
        expect(result).toEqual({ ref: 'ref_4', value: 'hello', applied: true });
        const call = browser.calls.executeScript[0];
        expect(call?.args).toEqual([{ ref: 4, value: 'hello' }]);
        // ISOLATED is mandatory: MAIN world has no visibility into the
        // `__csc_ref_registry__v3` registry the number resolves in.
        expect(call?.world).toBe('ISOLATED');
        expect(call?.target).toEqual({ tabId: 1 });
    });

    it('handles boolean values for checkboxes', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: true, counter: 3 } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });
        const result = await handler({ ref: 'ref_3', value: true, tabId: 1 });
        expect(result.value).toBe(true);
    });

    it('does not send an hwm: form_input only looks refs up', async () => {
        refHwm.observe(10);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: 'x', counter: 10 } }],
        });
        await buildFormInputHandler({ browser, refHwm })({ ref: 'ref_2', value: 'x', tabId: 1 });
        expect(Object.keys(browser.calls.executeScript[0]?.args[0] as object)).toEqual(['ref', 'value']);
    });

    it('has no per-session scope: the handler takes only the params', () => {
        const browser = createMockBrowserApi();
        expect(buildFormInputHandler({ browser, refHwm }).length).toBe(1);
    });

    // ─── high-water mark ─────────────────────────────────────────────────

    it('observes the returned counter on success', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: 'x', counter: 17 } }],
        });
        await buildFormInputHandler({ browser, refHwm })({ ref: 'ref_3', value: 'x', tabId: 8 });
        expect(refHwm.get()).toBe(17);
    });

    it('is max-wins: a lower returned counter never lowers the mark', async () => {
        refHwm.observe(40);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: 'x', counter: 5 } }],
        });
        await buildFormInputHandler({ browser, refHwm })({ ref: 'ref_3', value: 'x', tabId: 8 });
        expect(refHwm.get()).toBe(40);
    });

    it('observes the counter on a miss too, before classifying it', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: 6 } }],
        });
        await expect(buildFormInputHandler({ browser, refHwm })({ ref: 'ref_5', value: 'x', tabId: 2 }))
            .rejects.toBeInstanceOf(RefStaleError);
        expect(refHwm.get()).toBe(6);
    });

    // ─── ref_stale vs ref_unknown ────────────────────────────────────────

    it('a miss with N below the mark is ref_stale, with the reason element-not-found', async () => {
        refHwm.observe(10);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: 10 } }],
        });
        const err = await buildFormInputHandler({ browser, refHwm })({ ref: 'ref_3', value: 'x', tabId: 1 })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).code).toBe(ErrorCode.RefStale);
        expect((err as RefStaleError).data).toEqual({ ref: 'ref_3', tabId: 1, reason: 'element-not-found' });
        expect((err as RefStaleError).message).toContain('form_input');
    });

    it('a miss with a disconnected element is ref_stale with the reason disconnected', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'disconnected', counter: 5 } }],
        });
        const err = await buildFormInputHandler({ browser, refHwm })({ ref: 'ref_5', value: 'x', tabId: 1 })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).data).toEqual({ ref: 'ref_5', tabId: 1, reason: 'disconnected' });
    });

    it('N equal to the mark is stale; N one above both the mark and the counter is unknown', async () => {
        refHwm.observe(10);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: 4 } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });
        await expect(handler({ ref: 'ref_10', value: 'x', tabId: 1 })).rejects.toBeInstanceOf(RefStaleError);
        const err = await handler({ ref: 'ref_11', value: 'x', tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefUnknownError);
        expect((err as RefUnknownError).code).toBe(ErrorCode.RefUnknown);
        expect((err as RefUnknownError).data).toEqual({ ref: 'ref_11', tabId: 1 });
    });

    it('classifies against max(mark, returned counter): a counter above the mark makes N <= counter stale', async () => {
        // A fresh background page (mark 0) talking to a page that already
        // issued up to 20: ref_15 was issued, so it is stale, not unknown.
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: 20 } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });
        await expect(handler({ ref: 'ref_15', value: 'x', tabId: 1 })).rejects.toBeInstanceOf(RefStaleError);
        await expect(handler({ ref: 'ref_21', value: 'x', tabId: 1 })).rejects.toBeInstanceOf(RefUnknownError);
    });

    it('a ref above both the mark and the counter is ref_unknown', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: 0 } }],
        });
        await expect(buildFormInputHandler({ browser, refHwm })({ ref: 'ref_999', value: 'x', tabId: 1 }))
            .rejects.toBeInstanceOf(RefUnknownError);
    });

    it('the mark is global: a ref issued in another tab (or a closed tab) is stale here, never unknown', async () => {
        refHwm.observe(50);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'element-not-found', counter: 0 } }],
        });
        const err = await buildFormInputHandler({ browser, refHwm })({ ref: 'ref_7', value: 'x', tabId: 2 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).message).toContain('issued in another tab');
    });

    // ─── format validation ───────────────────────────────────────────────

    it('rejects ref that does not match the allowlist before any executeScript', async () => {
        // Allowlist enforcement at the parse boundary: the ref's number is
        // sent to the page as a registry key, so only `ref_<digits>` passes.
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refHwm });
        for(const ref of ['x"],*[id="', 'ref_abc', '', 'ref_', 'ref_-1', 'ref_1.5', 'inj_3', ' ref_1', 'ref_1 ']) {
            await expect(handler({ ref, value: 'x', tabId: 1 })).rejects.toBeInstanceOf(InvalidRefError);
        }
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('throws InvalidRefError for missing ref', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refHwm });
        await expect(handler({ value: 'x', tabId: 1 })).rejects.toBeInstanceOf(InvalidRefError);
        expect(browser.calls.executeScript).toHaveLength(0);
    });

    it('throws InvalidParamsError for missing tabId', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refHwm });
        await expect(handler({ ref: 'ref_1', value: 'x' })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws InvalidParamsError for invalid value type (object)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refHwm });
        await expect(handler({ ref: 'ref_1', value: {}, tabId: 1 })).rejects.toBeInstanceOf(InvalidParamsError);
    });

    // ─── string[] value (review pass #14 fix #2) ─────────────────────────
    //
    // Schema addition: the Chrome connector's schema accepts
    // `string|number|boolean` only; the served schema adds a `string[]` arm
    // so the multi-select REPLACE-semantics path in `injected-form-input` is
    // reachable from the wire. See `docs/PROTOCOL.md` "Schema additions".

    it('accepts string[] for <select multiple> REPLACE semantics (fix-up #14 fix #2)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: true, value: 'a,c', counter: 1 } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });
        const result = await handler({ ref: 'ref_1', value: ['a', 'c'], tabId: 1 });
        expect(result.applied).toBe(true);
        // Round-trip: page returns comma-joined selectedValues; handler
        // forwards verbatim.
        expect(result.value).toBe('a,c');
        // The array shape reaches the page verbatim.
        expect(browser.calls.executeScript[0]?.args[0]).toEqual({ ref: 1, value: ['a', 'c'] });
    });

    it('rejects mixed-type arrays (e.g. [string, number]) with InvalidParamsError (fix-up #14 fix #2)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refHwm });
        await expect(handler({ ref: 'ref_1', value: ['a', 1], tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects array of non-strings (e.g. [number, number]) with InvalidParamsError (fix-up #14 fix #2)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refHwm });
        await expect(handler({ ref: 'ref_1', value: [1, 2], tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('accepts an empty string[] and surfaces the page no-matching-option reason', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: '', reason: 'no-matching-option', counter: 1 } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });
        const result = await handler({ ref: 'ref_1', value: [], tabId: 1 });
        expect(result.applied).toBe(false);
        expect(result.reason).toBe('no-matching-option');
    });

    it('rejects string[] longer than MAX_FORM_INPUT_ARRAY_LENGTH (review pass #14 OOM cap)', async () => {
        const browser = createMockBrowserApi();
        const handler = buildFormInputHandler({ browser, refHwm });
        const oversized = Array.from({ length: 65 }, (_, i) => `opt-${i.toString()}`);
        await expect(handler({ ref: 'ref_1', value: oversized, tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
        expect(browser.calls.executeScript).toHaveLength(0);
        // Exactly 64 passes the boundary.
        const browserAtLimit = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: '', reason: 'no-matching-option', counter: 1 } }],
        });
        const atLimit = Array.from({ length: 64 }, (_, i) => `opt-${i.toString()}`);
        const result = await buildFormInputHandler({ browser: browserAtLimit, refHwm })({ ref: 'ref_1', value: atLimit, tabId: 1 });
        expect(result.applied).toBe(false);
    });

    it('reports applied=false when the page reports no-matching-option (not a ref miss)', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ result: { applied: false, value: 'x', reason: 'no-matching-option', counter: 7 } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });
        const result = await handler({ ref: 'ref_7', value: 'x', tabId: 1 });
        expect(result).toEqual({ ref: 'ref_7', value: 'x', applied: false, reason: 'no-matching-option' });
        expect(refHwm.get()).toBe(7);
    });

    it('throws TabNotFoundError when the tab does not exist', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => Promise.reject(missingTabError(99)),
        });
        const handler = buildFormInputHandler({ browser, refHwm });
        await expect(handler({ ref: 'ref_1', value: 'x', tabId: 99 }))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('reports an injection rejection as internal_error, quoting it, when the tab still exists', async () => {
        const rejection = new Error('Extension context invalidated');
        const browser = createMockBrowserApi({
            tabs:              [{ id: 1, windowId: 1, index: 0, url: 'https://x.test/', title: '', active: true }],
            executeScriptStub: () => Promise.reject(rejection),
        });
        const err = await buildFormInputHandler({ browser, refHwm })({ ref: 'ref_1', value: 'x', tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InternalError);
        expect((err as InternalError).message).toContain('(Extension context invalidated)');
    });
});
