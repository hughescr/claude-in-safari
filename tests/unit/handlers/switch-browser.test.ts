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
            expect(e.message).toMatch(/no-op/);
        }
    });
});
