/**
 * Tests for the `unwrapFrame` error-rehydration path in both
 * `src/extension/input/handlers.ts` and `src/extension/dom/handlers.ts`.
 *
 * Background: when an injected page-world function throws, the error crosses
 * the extension/page structured-clone boundary. On Safari (and some Chrome
 * edge cases) the Error prototype is stripped — the error arrives as a plain
 * `{ message, name, stack }` object. The pre-fix code tested `err instanceof
 * Error`, which fails for plain objects; they fell through to the
 * `InvariantViolationError("executeScript reported a non-Error error")` branch,
 * hiding the actual error message from the caller.
 *
 * The fix is `rehydrateError`, which converts plain-object errors into real
 * Error instances before the `instanceof` checks run, so TabNotFoundError and
 * rethrows work correctly even when the prototype has been stripped.
 *
 * We test through the public handler API (buildFormInputHandler /
 * buildFindHandler / buildReadPageHandler / buildGetPageTextHandler) rather
 * than exporting `rehydrateError` directly, so the full call path is covered —
 * including the tab-id lookup and the re-throw.
 *
 * A frame that carries an error has no result, so no ref counter is folded
 * into the tab's high-water mark.
 */
import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import { InvariantViolationError, TabNotFoundError } from '@/errors';
import { buildFindHandler, buildGetPageTextHandler, buildReadPageHandler, refHwm } from '@/extension/dom';
import { buildFormInputHandler } from '@/extension/input';

isolateRefState();

describe('unwrapFrame error rehydration — input handlers (form_input)', () => {
    it('plain-object error with message+name is rethrown as an Error with correct message and name', async () => {
        // Simulate Safari structured-clone stripping the Error prototype.
        // The page-world ReferenceError becomes { message, name } plain object.
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'boom', name: 'ReferenceError' } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });

        let thrown: unknown;
        try {
            await handler({ ref: 'ref_1', value: 'x', tabId: 1 });
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('boom');
        expect((thrown as Error).name).toBe('ReferenceError');
    });

    it('an error thrown in the page is the page\'s, even when its text is Chrome\'s missing-tab message', async () => {
        // A frame error is the injected function's throw, never a missing
        // tab (that is a rejected executeScript, mapped by the existence
        // probe): it is rehydrated and rethrown, not matched on its text.
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'No tab with id: 99', name: 'Error' } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });

        const thrown = await handler({ ref: 'ref_1', value: 'x', tabId: 99 }).catch((e: unknown) => e);
        expect(thrown).not.toBeInstanceOf(TabNotFoundError);
        expect((thrown as Error).message).toBe('No tab with id: 99');
    });

    it('plain-object error with only message (no name) is rethrown as an Error with the message', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'unexpected null' } }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });

        let thrown: unknown;
        try {
            await handler({ ref: 'ref_1', value: 'x', tabId: 1 });
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('unexpected null');
        // No `name` in payload → Error retains the default 'Error' name.
        expect((thrown as Error).name).toBe('Error');
    });

    it('string error is rehydrated into an Error with that string as message', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: 'page is broken' }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });

        let thrown: unknown;
        try {
            await handler({ ref: 'ref_1', value: 'x', tabId: 1 });
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('page is broken');
    });

    it('non-Error-shaped primitive (number) falls through to InvariantViolationError', async () => {
        // When the throwable has no extractable message (e.g. someone threw
        // `42`), rehydrateError returns undefined and we fall through to the
        // invariant-violation branch with the raw value included.
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: 42 }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });

        await expect(handler({ ref: 'ref_1', value: 'x', tabId: 1 }))
            .rejects.toBeInstanceOf(InvariantViolationError);
    });

    it('real Error instance is rethrown unchanged (regression: rehydration must not break the happy path)', async () => {
        const realErr = new TypeError('real type error');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: realErr }],
        });
        const handler = buildFormInputHandler({ browser, refHwm });

        let thrown: unknown;
        try {
            await handler({ ref: 'ref_1', value: 'x', tabId: 1 });
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBe(realErr);
    });

    it('an empty frame list, a missing result and an errored frame leave the high-water mark alone', async () => {
        refHwm.observe(7);
        for(const frames of [[], [{}], [{ error: 'x' }]]) {
            const browser = createMockBrowserApi({ executeScriptStub: () => frames });
            await expect(buildFormInputHandler({ browser, refHwm })({ ref: 'ref_1', value: 'x', tabId: 1 }))
                .rejects.toBeInstanceOf(Error);
        }
        expect(refHwm.get()).toBe(7);
    });
});

describe('unwrapFrame error rehydration — dom handlers (find)', () => {
    it('plain-object error is rethrown as an Error with correct message and name', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'dom boom', name: 'ReferenceError' } }],
        });
        const handler = buildFindHandler({ browser, refHwm });

        let thrown: unknown;
        try {
            await handler({ query: 'test', tabId: 1 });
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('dom boom');
        expect((thrown as Error).name).toBe('ReferenceError');
    });

    it('an error thrown in the page is rethrown as it is, not read as a missing tab', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'No tab with id: 5', name: 'Error' } }],
        });
        const handler = buildFindHandler({ browser, refHwm });

        const thrown = await handler({ query: 'test', tabId: 5 }).catch((e: unknown) => e);
        expect(thrown).not.toBeInstanceOf(TabNotFoundError);
        expect((thrown as Error).message).toBe('No tab with id: 5');
    });

    it('non-Error-shaped primitive falls through to InvariantViolationError', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: null }],
        });
        const handler = buildFindHandler({ browser, refHwm });

        await expect(handler({ query: 'test', tabId: 1 }))
            .rejects.toBeInstanceOf(InvariantViolationError);
    });

    it('an errored frame raises the high-water mark by find\'s reserve (the page may have numbered matches before failing)', async () => {
        refHwm.observe(7);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'dom boom', name: 'Error' } }],
        });
        await expect(buildFindHandler({ browser, refHwm })({ query: 'test', tabId: 1 })).rejects.toBeInstanceOf(Error);
        expect(refHwm.get()).toBe(7 + 20);
    });
});

describe('unwrapFrame error rehydration — dom handlers (read_page)', () => {
    it('plain-object error is rethrown as an Error with correct message and name', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'walk boom', name: 'RangeError' } }],
        });
        const handler = buildReadPageHandler({ browser, refHwm });

        let thrown: unknown;
        try {
            await handler({ tabId: 1 });
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('walk boom');
        expect((thrown as Error).name).toBe('RangeError');
    });

    it('an error thrown in the page is rethrown as it is, not read as a missing tab', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'No tab with id: 5', name: 'Error' } }],
        });
        const thrown = await buildReadPageHandler({ browser, refHwm })({ tabId: 5 }).catch((e: unknown) => e);
        expect(thrown).not.toBeInstanceOf(TabNotFoundError);
        expect((thrown as Error).message).toBe('No tab with id: 5');
    });

    it('an errored frame raises the high-water mark by read_page\'s reserve, its walk\'s ref cap', async () => {
        refHwm.observe(7);
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: 'walk boom' }],
        });
        await expect(buildReadPageHandler({ browser, refHwm })({ tabId: 1 })).rejects.toBeInstanceOf(Error);
        const cap = (browser.calls.executeScript[0]?.args[0] as { maxRefs: number }).maxRefs;
        expect(refHwm.get()).toBe(7 + cap);
    });
});

describe('unwrapFrame error rehydration — dom handlers (get_page_text)', () => {
    it('plain-object error is rethrown as an Error with correct message', async () => {
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'text error', name: 'TypeError' } }],
        });
        const handler = buildGetPageTextHandler({ browser });

        let thrown: unknown;
        try {
            await handler({ tabId: 1 });
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('text error');
        expect((thrown as Error).name).toBe('TypeError');
    });
});
