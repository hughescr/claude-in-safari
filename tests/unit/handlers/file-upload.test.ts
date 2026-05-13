import { describe, expect, it } from 'bun:test';
import { ErrorCode, InvalidRefError, NotSupportedError } from '@/errors';
import { buildFileUploadHandler } from '@/extension/stubs';

describe('file_upload', () => {
    it('rejects with NotSupportedError citing the native bridge requirement', async () => {
        const handler = buildFileUploadHandler();
        const promise = handler({ paths: ['/tmp/x'], ref: 'ref_1', tabId: 1 }, {});
        await expect(promise).rejects.toBeInstanceOf(NotSupportedError);
        try {
            await handler({ paths: ['/tmp/x'], ref: 'ref_1', tabId: 1 }, {});
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const e = err as NotSupportedError;
            expect(e.code).toBe(ErrorCode.NotSupported);
            expect(e.message).toMatch(/native bridge/);
            expect(e.data).toMatchObject({ tool: 'file_upload', requires: 'native_bridge' });
        }
    });

    it('rejects ref that does not match the allowlist before NotSupportedError fires', async () => {
        // Defense-in-depth: even though file_upload throws NotSupportedError
        // today, the ref allowlist runs first so a future implementation
        // that resolves through refMap can never bypass validation. The
        // CSS-selector-injection payload below would close out
        // `[data-claude-ref="..."]` and re-root the lookup at any element.
        const handler = buildFileUploadHandler();
        await expect(handler({ paths: ['/tmp/x'], ref: 'x"],*[id="', tabId: 1 }, {}))
            .rejects.toBeInstanceOf(InvalidRefError);
        await expect(handler({ paths: ['/tmp/x'], ref: 'ref_abc', tabId: 1 }, {}))
            .rejects.toBeInstanceOf(InvalidRefError);
        await expect(handler({ paths: ['/tmp/x'], ref: '', tabId: 1 }, {}))
            .rejects.toBeInstanceOf(InvalidRefError);
        // Schema marks ref as required; absent ref is also rejected.
        await expect(handler({ paths: ['/tmp/x'], tabId: 1 }, {}))
            .rejects.toBeInstanceOf(InvalidRefError);
    });
});
