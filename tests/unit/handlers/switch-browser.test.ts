import { describe, expect, it } from 'bun:test';
import { ErrorCode, NotSupportedError } from '@/errors';
import { buildSwitchBrowserHandler } from '@/extension/stubs';

describe('switch_browser', () => {
    it('rejects with NotSupportedError documenting the Safari divergence', async () => {
        const handler = buildSwitchBrowserHandler();
        await expect(handler({}, {})).rejects.toBeInstanceOf(NotSupportedError);
        try {
            await handler({}, {});
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const e = err as NotSupportedError;
            expect(e.code).toBe(ErrorCode.NotSupported);
            expect(e.message).toMatch(/Safari/);
            // L-08: message must match the `not_supported` reality, NOT
            // describe the handler as a "no-op" (it isn't — it rejects).
            expect(e.message).toMatch(/not supported/);
            expect(e.message).not.toMatch(/no-op/);
            expect(e.data).toMatchObject({ tool: 'switch_browser', requires: 'platform_specific_capability' });
        }
    });
});
