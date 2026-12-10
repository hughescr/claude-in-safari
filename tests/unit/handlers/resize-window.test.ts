import { describe, expect, it } from 'bun:test';
import { ErrorCode, NotSupportedError } from '@/errors';
import { buildResizeWindowHandler } from '@/extension/stubs';

describe('resize_window', () => {
    it('is refused by the extension: the app resizes the window through AppleScript', async () => {
        const handler = buildResizeWindowHandler();
        const err: unknown = await handler({ width: 1280, height: 800, tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NotSupportedError);
        const e = err as NotSupportedError;
        expect(e.code).toBe(ErrorCode.NotSupported);
        expect(e.message).toBe('resize_window runs in the app, which resizes the window through AppleScript; '
          + 'the extension cannot resize a Safari window.');
        expect(e.toJSON()).toEqual({
            code:     ErrorCode.NotSupported,
            message:  e.message,
            requires: 'native_bridge',
            data:     { tool: 'resize_window' },
        });
    });
});
