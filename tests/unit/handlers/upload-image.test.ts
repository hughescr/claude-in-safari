import { describe, expect, it } from 'bun:test';
import {
    ErrorCode,
    InvalidParamsError,
    InvalidRefError,
    NotSupportedError,
    RefStaleError,
    RefUnknownError
} from '@/errors';
import {
    buildUploadImageHandler,
    type ResolveImageBytes,
    type UploadImageBrowserApi
} from '@/extension/capture';
import type { RefEntry, RefMap } from '@/shared';

const CTX = { mcpUuid: 'A1B2C3D4E5F6' };

/** 1×1 transparent PNG data URL — enough to construct a File from. */
const PNG_DATA_URL
    = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

interface ExecuteScriptDetails {
    target: { tabId: number, allFrames?: boolean }
    func:   (...args: never[]) => unknown
    args:   unknown[]
    world?: 'MAIN' | 'ISOLATED'
}

interface MakeBrowserOpts {
    /** Result the injected function returns (default applied:true). */
    injectedResult?: { applied: boolean, reason?: string }
    /** Throw from executeScript (e.g. "No tab with id: 1"). */
    throwMessage?:   string
    /** Record of the calls made, for assertions. */
    calls?:          ExecuteScriptDetails[]
}

function makeBrowser(opts: MakeBrowserOpts = {}): UploadImageBrowserApi {
    const injectedResult = opts.injectedResult ?? { applied: true };
    return {
        scripting: {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test stub mirrors the generic executeScript surface
            executeScript: ((details: ExecuteScriptDetails): Promise<any> => {
                opts.calls?.push(details);
                if(opts.throwMessage !== undefined) {
                    return Promise.reject(new Error(opts.throwMessage));
                }
                return Promise.resolve([{ result: injectedResult }]);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the generic signature is erased in the stub
            }) as any,
        },
    };
}

/** Minimal RefMap whose `resolve` returns a fixed entry (or undefined). */
function makeRefMap(entry: RefEntry | undefined): RefMap {
    return {
        resolve: () => entry,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only `resolve` is consumed by the handler
    } as any;
}

const REF_ENTRY: RefEntry = { refId: 'ref_1', selector: 'inj_0', allocatedAt: 0, generation: 0 };

const RESOLVE_OK: ResolveImageBytes = () => PNG_DATA_URL;
const RESOLVE_NONE: ResolveImageBytes = () => undefined;

describe('upload_image (ref arm)', () => {
    it('applies the screenshot to the file input and returns applied:true', async () => {
        const calls: ExecuteScriptDetails[] = [];
        const handler = buildUploadImageHandler({
            browser:           makeBrowser({ injectedResult: { applied: true }, calls }),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        const res = await handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1 }, CTX);
        // Default filename matches the upstream schema's documented default.
        expect(res).toMatchObject({ applied: true, ref: 'ref_1', imageId: 'img_1', filename: 'image.png' });
        // The injection ran in the ISOLATED world (registry resolution) against
        // the resolved registry key.
        const call = calls[0];
        expect(call?.world).toBe('ISOLATED');
        expect(call?.target.tabId).toBe(1);
        const injArgs = call?.args[0] as { refKey: string, dataUrl: string, filename: string };
        expect(injArgs.refKey).toBe('inj_0');
        expect(injArgs.dataUrl).toBe(PNG_DATA_URL);
        // The default filename is stamped on the synthesized File too.
        expect(injArgs.filename).toBe('image.png');
    });

    it('honors a caller-supplied filename in both the result and the synthesized File', async () => {
        const calls: ExecuteScriptDetails[] = [];
        const handler = buildUploadImageHandler({
            browser:           makeBrowser({ injectedResult: { applied: true }, calls }),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        const res = await handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1, filename: 'mydoc.png' }, CTX);
        // The documented `filename` param propagates to the echoed result …
        expect(res).toMatchObject({ applied: true, filename: 'mydoc.png' });
        // … and to the File name stamped page-side (the param's documented effect).
        const injArgs = calls[0]?.args[0] as { filename: string };
        expect(injArgs.filename).toBe('mydoc.png');
    });

    it('rejects a non-string filename with invalid_params', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser(),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1, filename: 42 }, CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects an unknown imageId with invalid_params (no byte store entry)', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser(),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_NONE,
        });
        await expect(handler({ imageId: 'img_gone', ref: 'ref_1', tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
        try {
            await handler({ imageId: 'img_gone', ref: 'ref_1', tabId: 1 }, CTX);
        } catch (err) {
            expect((err as InvalidParamsError).code).toBe(ErrorCode.InvalidParams);
            expect((err as InvalidParamsError).message).toMatch(/unknown imageId/);
        }
    });

    it('rejects an unresolved ref with ref_unknown', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser(),
            refMap:            makeRefMap(undefined),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', ref: 'ref_99', tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(RefUnknownError);
    });

    it('rejects when both ref and coordinate are provided (invalid_params)', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser(),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', coordinate: [1, 2], tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects the coordinate-only arm with not_supported (native bridge)', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser(),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', coordinate: [1, 2], tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(NotSupportedError);
        try {
            await handler({ imageId: 'img_1', coordinate: [1, 2], tabId: 1 }, CTX);
        } catch (err) {
            expect((err as NotSupportedError).data).toMatchObject({ tool: 'upload_image', requires: 'native_bridge' });
        }
    });

    it('maps a page-world ref-stale reason to RefStaleError', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser({ injectedResult: { applied: false, reason: 'ref-stale' } }),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(RefStaleError);
    });

    it('maps a stale_generation reason to RefStaleError', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser({ injectedResult: { applied: false, reason: 'stale_generation' } }),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(RefStaleError);
    });

    it('surfaces a non-file-input page-world failure as invalid_params', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser({ injectedResult: { applied: false, reason: 'not-a-file-input' } }),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects a malformed ref at the boundary with invalid_ref before resolving', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser(),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', ref: 'x"],*[id="', tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
    });

    it('requires either ref or coordinate', async () => {
        const handler = buildUploadImageHandler({
            browser:           makeBrowser(),
            refMap:            makeRefMap(REF_ENTRY),
            resolveImageBytes: RESOLVE_OK,
        });
        await expect(handler({ imageId: 'img_1', tabId: 1 }, CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });
});
