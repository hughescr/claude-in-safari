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
 * buildFindHandler) rather than exporting `rehydrateError` directly, so the
 * full call path is covered — including the tab-id lookup and the re-throw.
 */
import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvariantViolationError, TabNotFoundError } from '@/errors';
import { refMap, resetRefMapForTesting, buildFindHandler, buildGetPageTextHandler } from '@/extension/dom';
import { buildFormInputHandler } from '@/extension/input';

isolateRefMap();

const TEST_CTX = { mcpUuid: 'A1B2C3D4E5F6' };

describe('unwrapFrame error rehydration — input handlers (form_input)', () => {
    it('plain-object error with message+name is rethrown as an Error with correct message and name', async () => {
        // Simulate Safari structured-clone stripping the Error prototype.
        // The page-world ReferenceError becomes { message, name } plain object.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, 'A1B2C3D4E5F6', '[data-claude-ref="x"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'boom', name: 'ReferenceError' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });

        let thrown: unknown;
        try {
            await handler({ ref: entry.refId, value: 'x', tabId: 1 }, TEST_CTX);
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('boom');
        expect((thrown as Error).name).toBe('ReferenceError');
    });

    it('plain-object error matching "no tab with id" is rehydrated and rethrown as TabNotFoundError', async () => {
        // The TabNotFoundError branch does a regex test on err.message.
        // Pre-fix: a plain { message: 'No tab with id: 1' } plain object
        // failed instanceof Error → InvariantViolationError instead of
        // TabNotFoundError.
        resetRefMapForTesting();
        const entry = refMap.allocate(99, 'A1B2C3D4E5F6', '[data-claude-ref="x"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'No tab with id: 99', name: 'Error' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });

        await expect(handler({ ref: entry.refId, value: 'x', tabId: 99 }, TEST_CTX))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('plain-object error with only message (no name) is rethrown as an Error with the message', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, 'A1B2C3D4E5F6', '[data-claude-ref="y"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'unexpected null' } }],
        });
        const handler = buildFormInputHandler({ browser, refMap });

        let thrown: unknown;
        try {
            await handler({ ref: entry.refId, value: 'x', tabId: 1 }, TEST_CTX);
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('unexpected null');
        // No `name` in payload → Error retains the default 'Error' name.
        expect((thrown as Error).name).toBe('Error');
    });

    it('string error is rehydrated into an Error with that string as message', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, 'A1B2C3D4E5F6', '[data-claude-ref="z"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: 'page is broken' }],
        });
        const handler = buildFormInputHandler({ browser, refMap });

        let thrown: unknown;
        try {
            await handler({ ref: entry.refId, value: 'x', tabId: 1 }, TEST_CTX);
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
        resetRefMapForTesting();
        const entry = refMap.allocate(1, 'A1B2C3D4E5F6', '[data-claude-ref="prim"]');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: 42 }],
        });
        const handler = buildFormInputHandler({ browser, refMap });

        await expect(handler({ ref: entry.refId, value: 'x', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvariantViolationError);
    });

    it('real Error instance is rethrown unchanged (regression: rehydration must not break the happy path)', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, 'A1B2C3D4E5F6', '[data-claude-ref="real"]');
        const realErr = new TypeError('real type error');
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: realErr }],
        });
        const handler = buildFormInputHandler({ browser, refMap });

        let thrown: unknown;
        try {
            await handler({ ref: entry.refId, value: 'x', tabId: 1 }, TEST_CTX);
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBe(realErr);
    });
});

describe('unwrapFrame error rehydration — dom handlers (find)', () => {
    it('plain-object error is rethrown as an Error with correct message and name', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'dom boom', name: 'ReferenceError' } }],
        });
        const handler = buildFindHandler({ browser, refMap });

        let thrown: unknown;
        try {
            await handler({ query: 'test', tabId: 1 }, TEST_CTX);
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('dom boom');
        expect((thrown as Error).name).toBe('ReferenceError');
    });

    it('plain-object "no tab with id" error is rehydrated as TabNotFoundError', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'No tab with id: 5', name: 'Error' } }],
        });
        const handler = buildFindHandler({ browser, refMap });

        await expect(handler({ query: 'test', tabId: 5 }, TEST_CTX))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('non-Error-shaped primitive falls through to InvariantViolationError', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: null }],
        });
        const handler = buildFindHandler({ browser, refMap });

        await expect(handler({ query: 'test', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvariantViolationError);
    });
});

describe('unwrapFrame error rehydration — dom handlers (get_page_text)', () => {
    it('plain-object error is rethrown as an Error with correct message', async () => {
        resetRefMapForTesting();
        const browser = createMockBrowserApi({
            executeScriptStub: () => [{ error: { message: 'text error', name: 'TypeError' } }],
        });
        const handler = buildGetPageTextHandler({ browser, refMap });

        let thrown: unknown;
        try {
            await handler({ tabId: 1 }, TEST_CTX);
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe('text error');
        expect((thrown as Error).name).toBe('TypeError');
    });
});
