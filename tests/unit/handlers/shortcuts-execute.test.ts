import { describe, expect, it } from 'bun:test';
import { ErrorCode, NotSupportedError } from '@/errors';
import { buildShortcutsExecuteHandler } from '@/extension/stubs';

describe('shortcuts_execute', () => {
    it('rejects with NotSupportedError citing macOS Shortcuts.app integration', async () => {
        const handler = buildShortcutsExecuteHandler();
        await expect(handler({ tabId: 1 }, {})).rejects.toBeInstanceOf(NotSupportedError);
        try {
            await handler({ tabId: 1 }, {});
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const e = err as NotSupportedError;
            expect(e.code).toBe(ErrorCode.NotSupported);
            expect(e.message).toMatch(/Safari/);
            expect(e.message).toMatch(/Shortcuts\.app/);
            expect(e.data).toMatchObject({ tool: 'shortcuts_execute', requires: 'native_bridge' });
        }
    });
});
