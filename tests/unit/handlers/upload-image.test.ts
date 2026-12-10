import { describe, expect, it } from 'bun:test';
import { missingTabError } from '../../helpers/mock-browser';
import { isolateRefState } from '../../helpers/ref-hwm';
import {
    ErrorCode,
    InvalidParamsError,
    InvalidRefError,
    NotSupportedError,
    RefStaleError,
    RefUnknownError,
    TabNotFoundError
} from '@/errors';
import {
    buildUploadImageHandler,
    type ResolveImageBytes,
    type UploadImageBrowserApi
} from '@/extension/capture';
import { refHwm } from '@/extension/dom';

isolateRefState();

/** 1×1 transparent PNG data URL — enough to construct a File from. */
const PNG_DATA_URL
    = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

interface ExecuteScriptDetails {
    target: { tabId: number, allFrames?: boolean }
    func:   (...args: never[]) => unknown
    args:   unknown[]
    world?: 'MAIN' | 'ISOLATED'
}

interface InjectedResult { applied: boolean, reason?: string, counter: number }

interface MakeBrowserOpts {
    /** Result the injected function returns (default applied:true, counter 1). */
    injectedResult?: InjectedResult
    /** Throw from executeScript (e.g. a Safari-worded missing-tab message). */
    throwMessage?:   string
    /** Whether `tabs.get` finds the tab (default true). */
    tabExists?:      boolean
    /** Record of the calls made, for assertions. */
    calls?:          ExecuteScriptDetails[]
}

function makeBrowser(opts: MakeBrowserOpts = {}): UploadImageBrowserApi {
    const injectedResult = opts.injectedResult ?? { applied: true, counter: 1 };
    return {
        tabs: {
            get: (tabId: number) => {
                if(opts.tabExists === false) {
                    return Promise.reject(missingTabError(tabId));
                }
                return Promise.resolve({ id: tabId });
            },
        },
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

const RESOLVE_OK: ResolveImageBytes = () => PNG_DATA_URL;
const RESOLVE_NONE: ResolveImageBytes = () => undefined;

function build(opts: MakeBrowserOpts = {}, resolveImageBytes: ResolveImageBytes = RESOLVE_OK): ReturnType<typeof buildUploadImageHandler> {
    return buildUploadImageHandler({ browser: makeBrowser(opts), refHwm, resolveImageBytes });
}

describe('upload_image (ref arm)', () => {
    it('applies the screenshot to the file input and returns applied:true', async () => {
        const calls: ExecuteScriptDetails[] = [];
        const handler = build({ injectedResult: { applied: true, counter: 1 }, calls });
        const res = await handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1 });
        // Default filename matches the upstream schema's documented default.
        expect(res).toEqual({ applied: true, ref: 'ref_1', imageId: 'img_1', filename: 'image.png' });
        // The injection ran in the ISOLATED world (registry lookup) against
        // the ref's number.
        const call = calls[0];
        expect(call?.world).toBe('ISOLATED');
        expect(call?.target.tabId).toBe(1);
        expect(call?.args).toEqual([{ ref: 1, dataUrl: PNG_DATA_URL, filename: 'image.png' }]);
    });

    it('sends the number of the ref, not the string', async () => {
        const calls: ExecuteScriptDetails[] = [];
        const handler = build({ injectedResult: { applied: true, counter: 123 }, calls });
        await handler({ imageId: 'img_1', ref: 'ref_123', tabId: 1 });
        const injArgs = calls[0]?.args[0] as { ref: unknown };
        expect(injArgs.ref).toBe(123);
    });

    it('has no per-session scope: the handler takes only the params', () => {
        expect(build().length).toBe(1);
    });

    it('honors a caller-supplied filename in both the result and the synthesized File', async () => {
        const calls: ExecuteScriptDetails[] = [];
        const handler = build({ calls });
        const res = await handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1, filename: 'mydoc.png' });
        // The documented `filename` param propagates to the echoed result …
        expect(res).toMatchObject({ applied: true, filename: 'mydoc.png' });
        // … and to the File name stamped page-side (the param's documented effect).
        const injArgs = calls[0]?.args[0] as { filename: string };
        expect(injArgs.filename).toBe('mydoc.png');
    });

    it('rejects a non-string filename with invalid_params', async () => {
        const handler = build();
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1, filename: 42 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects an unknown imageId with invalid_params (no byte store entry) before injecting', async () => {
        const calls: ExecuteScriptDetails[] = [];
        const handler = build({ calls }, RESOLVE_NONE);
        const err = await handler({ imageId: 'img_gone', ref: 'ref_1', tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InvalidParamsError);
        expect((err as InvalidParamsError).code).toBe(ErrorCode.InvalidParams);
        expect((err as InvalidParamsError).message).toMatch(/unknown imageId/);
        expect(calls).toHaveLength(0);
    });

    it('rejects when both ref and coordinate are provided (invalid_params)', async () => {
        const handler = build();
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', coordinate: [1, 2], tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects the coordinate-only arm with not_supported (native bridge)', async () => {
        const handler = build();
        const err = await handler({ imageId: 'img_1', coordinate: [1, 2], tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NotSupportedError);
        expect((err as NotSupportedError).data).toMatchObject({ tool: 'upload_image', requires: 'native_bridge' });
    });

    it('requires either ref or coordinate', async () => {
        const handler = build();
        await expect(handler({ imageId: 'img_1', tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('rejects a malformed ref at the boundary with invalid_ref before any executeScript', async () => {
        const calls: ExecuteScriptDetails[] = [];
        const handler = build({ calls });
        for(const ref of ['x"],*[id="', 'ref_abc', 'ref_', '', 'inj_0', 'ref_1; alert(1)', 42]) {
            await expect(handler({ imageId: 'img_1', ref, tabId: 1 })).rejects.toBeInstanceOf(InvalidRefError);
        }
        expect(calls).toHaveLength(0);
    });

    // ─── high-water mark ─────────────────────────────────────────────────

    it('observes the returned counter on success into the global mark', async () => {
        const handler = build({ injectedResult: { applied: true, counter: 9 } });
        await handler({ imageId: 'img_1', ref: 'ref_2', tabId: 3 });
        expect(refHwm.get()).toBe(9);
    });

    it('is max-wins: a lower returned counter never lowers the mark', async () => {
        refHwm.observe(30);
        const handler = build({ injectedResult: { applied: true, counter: 2 } });
        await handler({ imageId: 'img_1', ref: 'ref_2', tabId: 3 });
        expect(refHwm.get()).toBe(30);
    });

    it('observes the counter on a miss, then throws ref_stale for N at or below it', async () => {
        const handler = build({ injectedResult: { applied: false, reason: 'element-not-found', counter: 8 } });
        const err = await handler({ imageId: 'img_1', ref: 'ref_8', tabId: 3 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).data).toEqual({ ref: 'ref_8', tabId: 3, reason: 'element-not-found' });
        expect((err as RefStaleError).message).toContain('upload_image');
        expect(refHwm.get()).toBe(8);
    });

    it('a disconnected element is ref_stale with reason disconnected', async () => {
        refHwm.observe(20);
        const handler = build({ injectedResult: { applied: false, reason: 'disconnected', counter: 20 } });
        const err = await handler({ imageId: 'img_1', ref: 'ref_4', tabId: 3 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefStaleError);
        expect((err as RefStaleError).data).toEqual({ ref: 'ref_4', tabId: 3, reason: 'disconnected' });
    });

    it('stale is decided against max(mark, returned counter)', async () => {
        // Mark 0 (fresh background), page counter 12: ref_10 was issued.
        const handler = build({ injectedResult: { applied: false, reason: 'element-not-found', counter: 12 } });
        await expect(handler({ imageId: 'img_1', ref: 'ref_10', tabId: 3 })).rejects.toBeInstanceOf(RefStaleError);
        // Mark 50 above the page counter: still stale at 50, unknown at 51.
        refHwm.observe(50);
        await expect(handler({ imageId: 'img_1', ref: 'ref_50', tabId: 4 })).rejects.toBeInstanceOf(RefStaleError);
        await expect(handler({ imageId: 'img_1', ref: 'ref_51', tabId: 4 })).rejects.toBeInstanceOf(RefUnknownError);
    });

    it('a ref above both the mark and the counter is ref_unknown', async () => {
        refHwm.observe(5);
        const handler = build({ injectedResult: { applied: false, reason: 'element-not-found', counter: 2 } });
        const err = await handler({ imageId: 'img_1', ref: 'ref_99', tabId: 3 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RefUnknownError);
        expect((err as RefUnknownError).code).toBe(ErrorCode.RefUnknown);
        expect((err as RefUnknownError).data).toEqual({ ref: 'ref_99', tabId: 3 });
    });

    it('surfaces a non-file-input page-world failure as invalid_params, still observing the counter', async () => {
        const handler = build({ injectedResult: { applied: false, reason: 'not-a-file-input', counter: 6 } });
        const err = await handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InvalidParamsError);
        expect((err as InvalidParamsError).data).toEqual({ ref: 'ref_1', tabId: 1, reason: 'not-a-file-input' });
        expect(refHwm.get()).toBe(6);
    });

    it('throws TabNotFoundError when the tab does not exist, whatever the rejection says (Safari-worded)', async () => {
        const message = missingTabError(5).message;
        expect(message).not.toMatch(/no tab with id/i);
        const handler = build({ throwMessage: message, tabExists: false });
        await expect(handler({ imageId: 'img_1', ref: 'ref_1', tabId: 5 })).rejects.toBeInstanceOf(TabNotFoundError);
    });

    it('rethrows the original executeScript rejection when the tab still exists', async () => {
        const handler = build({ throwMessage: 'No tab with id: 5' });
        const err = await handler({ imageId: 'img_1', ref: 'ref_1', tabId: 5 }).catch((e: unknown) => e);
        expect(err).not.toBeInstanceOf(TabNotFoundError);
        expect((err as Error).message).toBe('No tab with id: 5');
    });

    it('rehydrates a plain-object page error through the shared unwrapFrame', async () => {
        const browser: UploadImageBrowserApi = {
            tabs:      { get: (tabId: number) => Promise.resolve({ id: tabId }) },
            scripting: { executeScript: () => Promise.resolve([{ error: { message: 'page threw', name: 'TypeError' } }]) },
        };
        const handler = buildUploadImageHandler({ browser, refHwm, resolveImageBytes: RESOLVE_OK });
        const err = await handler({ imageId: 'img_1', ref: 'ref_1', tabId: 1 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('page threw');
        expect((err as Error).name).toBe('TypeError');
    });
});
