import { describe, expect, it } from 'bun:test';
import { ErrorCode, NotSupportedError } from '@/errors';
import { buildBrowserBatchHandler } from '@/extension/stubs';

describe('browser_batch', () => {
    it('is refused by the extension: the app runs batches, one request per step', async () => {
        const handler = buildBrowserBatchHandler();
        const err: unknown = await handler({ actions: [{ name: 'tabs_context', input: {} }] }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NotSupportedError);
        const e = err as NotSupportedError;
        expect(e.code).toBe(ErrorCode.NotSupported);
        const expected = 'browser_batch runs in the app, which sends each step to the extension as its own '
          + 'tool request; the extension does not run batches.';
        expect(e.message).toBe(expected);
        expect(e.toJSON()).toEqual({
            code:     ErrorCode.NotSupported,
            message:  e.message,
            requires: 'native_bridge',
            data:     { tool: 'browser_batch' },
        });
    });
});
