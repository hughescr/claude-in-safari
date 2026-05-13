import { describe, expect, it } from 'bun:test';
import { ErrorCode, InvalidRefError, NotSupportedError } from '@/errors';
import { buildUploadImageHandler } from '@/extension/stubs';

describe('upload_image', () => {
    it('rejects with NotSupportedError citing the native bridge requirement', async () => {
        const handler = buildUploadImageHandler();
        await expect(handler({ imageId: 'img_1', tabId: 1 }, {}))
            .rejects.toBeInstanceOf(NotSupportedError);
        try {
            await handler({ imageId: 'img_1', tabId: 1 }, {});
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const e = err as NotSupportedError;
            expect(e.code).toBe(ErrorCode.NotSupported);
            expect(e.message).toMatch(/native bridge/);
            expect(e.data).toMatchObject({ tool: 'upload_image', requires: 'native_bridge' });
        }
    });

    it('still rejects with NotSupportedError when a valid ref is supplied', async () => {
        // upload_image.ref is optional in the schema (the alternative is
        // `coordinate`). When supplied with a well-formed value, the
        // allowlist passes and the handler falls through to the
        // NotSupportedError path.
        const handler = buildUploadImageHandler();
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1 }, {}))
            .rejects.toBeInstanceOf(NotSupportedError);
    });

    it('rejects ref that does not match the allowlist before NotSupportedError fires', async () => {
        // Defense-in-depth (see file_upload). The ref allowlist runs even
        // when the implementation is a stub, so a future implementation
        // that resolves through refMap can never accidentally bypass it.
        const handler = buildUploadImageHandler();
        await expect(handler({ imageId: 'img_1', ref: 'x"],*[id="', tabId: 1 }, {}))
            .rejects.toBeInstanceOf(InvalidRefError);
        await expect(handler({ imageId: 'img_1', ref: 'ref_abc', tabId: 1 }, {}))
            .rejects.toBeInstanceOf(InvalidRefError);
        await expect(handler({ imageId: 'img_1', ref: '', tabId: 1 }, {}))
            .rejects.toBeInstanceOf(InvalidRefError);
    });
});
