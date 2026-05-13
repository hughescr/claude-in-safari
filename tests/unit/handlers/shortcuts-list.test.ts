import { describe, expect, it } from 'bun:test';
import { ErrorCode, NotSupportedError } from '@/errors';
import { buildShortcutsListHandler } from '@/extension/stubs';

describe('shortcuts_list', () => {
    it('rejects with NotSupportedError citing macOS Shortcuts.app integration', async () => {
        const handler = buildShortcutsListHandler();
        await expect(handler({ tabId: 1 }, {})).rejects.toBeInstanceOf(NotSupportedError);
        try {
            await handler({ tabId: 1 }, {});
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const e = err as NotSupportedError;
            expect(e.code).toBe(ErrorCode.NotSupported);
            expect(e.message).toMatch(/Safari/);
            expect(e.message).toMatch(/Shortcuts\.app/);
            expect(e.data).toMatchObject({ tool: 'shortcuts_list', requires: 'native_bridge' });
        }
    });
});
