/**
 * `upload_image` tool handler — ref-only arm.
 *
 * Sets a previously-captured screenshot onto a page `<input type="file">`,
 * resolved by `ref` (from `find` / `read_page`). The shipped surface is
 * **ref-only**:
 *   - `ref` arm (REAL): resolve `ref` → ISOLATED-world registry key → file
 *     input, then synthesize a `DataTransfer` carrying the screenshot bytes and
 *     assign it to `input.files`. The screenshot is identified by `imageId`,
 *     which must have been minted by a `computer` `screenshot` / `zoom` call in
 *     the SAME background-page session (see `screenshot.ts` in-session byte
 *     retention). An unknown / evicted `imageId` is a typed error. The optional
 *     `filename` param (upstream-documented, default `image.png`) is honored:
 *     it is stamped on the synthesized `File` and echoed in the result.
 *   - `coordinate` arm (NOT SUPPORTED): a drag-and-drop of real file bytes onto
 *     a visible location needs a trusted native drag the connector cannot
 *     synthesize; it stays `NotSupportedError(requires: 'native_bridge')`.
 *
 * The two arms are mutually exclusive per the schema ("either ref or
 * coordinate, not both"); supplying both is `invalid_params`.
 *
 * This reuses the exact ref-resolution + ISOLATED-registry machinery that
 * `form_input` uses (`refMap.resolve` → `inj_<N>` key →
 * `executeScript({ world: 'ISOLATED', func })`).
 */

import {
    InvalidParamsError,
    NotSupportedError,
    RefStaleError,
    RefUnknownError,
    TabNotFoundError
} from '../../errors';
import { type RefMap, validateRefId } from '../../shared';
import { isObject } from '../../utils';
import {
    type InjectedUploadImageArgs,
    type InjectedUploadImageResult,
    uploadImageInjected
} from './injected-upload-image';

interface ExecuteScriptFrameResult<T> { result?: T, error?: unknown }

/** Slice of `browser.scripting` the ref arm needs (ISOLATED-world inject). */
export interface UploadImageBrowserApi {
    scripting: {
        executeScript: <T, A extends unknown[]>(
            details: {
                target: { tabId: number, allFrames?: boolean }
                func:   (...args: A) => T
                args:   A
                world?: 'MAIN' | 'ISOLATED'
            }
        ) => Promise<ExecuteScriptFrameResult<T>[]>
    }
}

/** Resolve a minted `imageId` to its retained PNG data URL (in-session). */
export type ResolveImageBytes = (imageId: string) => string | undefined;

interface UploadImageDeps {
    browser:           UploadImageBrowserApi
    refMap:            RefMap
    resolveImageBytes: ResolveImageBytes
}

interface UploadImageParams {
    imageId:     string
    tabId:       number
    ref?:        string
    coordinate?: readonly [number, number]
    /**
     * Optional filename stamped on the synthesized `File` and echoed in the
     * result. Mirrors the upstream schema's documented `filename` param
     * (default `image.png`). When omitted, {@link DEFAULT_UPLOAD_FILENAME} is
     * used.
     */
    filename?:   string
}

interface UploadImageResult {
    applied:  boolean
    imageId:  string
    ref?:     string
    filename: string
}

/**
 * Default filename stamped on the synthesized `File` when the caller supplies
 * none. Matches the upstream `upload_image` schema's documented default
 * (`"Optional filename for the uploaded file (default: \"image.png\")"`), so
 * the param's documented effect — including its default — is honored verbatim.
 */
const DEFAULT_UPLOAD_FILENAME = 'image.png';

function parseCoordinate(raw: unknown): readonly [number, number] | undefined {
    if(raw === undefined) {
        return undefined;
    }
    if(
        !Array.isArray(raw)
        || raw.length !== 2
        || typeof raw[0] !== 'number'
        || typeof raw[1] !== 'number'
    ) {
        throw new InvalidParamsError('upload_image: coordinate must be a [number, number] pair', { received: raw });
    }
    return [raw[0], raw[1]];
}

function parseFilename(raw: unknown): string | undefined {
    if(raw === undefined) {
        return undefined;
    }
    if(typeof raw !== 'string') {
        throw new InvalidParamsError('upload_image: filename must be a string', { received: raw });
    }
    return raw;
}

function parseParams(raw: unknown): UploadImageParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('upload_image: params must be an object');
    }
    const { imageId, tabId, ref, coordinate, filename } = raw;
    if(typeof imageId !== 'string' || imageId.length === 0) {
        throw new InvalidParamsError('upload_image: imageId must be a non-empty string', { received: imageId });
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('upload_image: tabId must be an integer', { received: tabId });
    }
    const file = parseFilename(filename);
    const coord = parseCoordinate(coordinate);
    let refId: string | undefined;
    if(ref !== undefined) {
        // Allowlist enforcement at the boundary (same as form_input): reject
        // anything outside `ref_<digits>` before it reaches the RefMap.
        validateRefId(ref, 'upload_image');
        refId = ref;
    }
    // The schema's two arms are mutually exclusive.
    if(refId !== undefined && coord !== undefined) {
        throw new InvalidParamsError(
            'upload_image: provide either ref or coordinate, not both.',
            { tool: 'upload_image' }
        );
    }
    if(refId === undefined && coord === undefined) {
        throw new InvalidParamsError(
            'upload_image: a ref (preferred) or coordinate is required.',
            { tool: 'upload_image' }
        );
    }
    const out: UploadImageParams = { imageId, tabId };
    if(refId !== undefined) {
        out.ref = refId;
    }
    if(coord !== undefined) {
        out.coordinate = coord;
    }
    if(file !== undefined) {
        out.filename = file;
    }
    return out;
}

/**
 * Render a non-Error page-world throw into a string Error message without
 * tripping `no-base-to-string` (a plain object would stringify to
 * `[object Object]`). Strings pass through; everything else is JSON-encoded.
 */
function stringifyError(err: unknown): string {
    if(typeof err === 'string') {
        return err;
    }
    try {
        return JSON.stringify(err);
    } catch{
        return 'upload_image: non-serializable page-world error';
    }
}

function unwrapFrame(
    frames: ExecuteScriptFrameResult<InjectedUploadImageResult>[],
    tabId: number
): InjectedUploadImageResult {
    const first = frames[0];
    if(first === undefined) {
        throw new TabNotFoundError(`upload_image: tab ${tabId.toString()} returned no frame result`, { tabId });
    }
    if(first.error !== undefined) {
        const err = first.error;
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`upload_image: tab ${tabId.toString()} not found`, { tabId });
        }
        throw err instanceof Error ? err : new Error(stringifyError(err));
    }
    if(first.result === undefined) {
        throw new TabNotFoundError(`upload_image: tab ${tabId.toString()} returned no result`, { tabId });
    }
    return first.result;
}

export function buildUploadImageHandler(
    deps: UploadImageDeps
): (params: unknown, ctx: { mcpUuid: string }) => Promise<UploadImageResult> {
    return async (rawParams: unknown, ctx: { mcpUuid: string }): Promise<UploadImageResult> => {
        const params = parseParams(rawParams);
        // The `coordinate` arm needs a trusted native drag the connector cannot
        // synthesize — it stays not_supported. `parseParams` guarantees exactly
        // one of ref/coordinate is set, so a defined coordinate means the ref
        // arm was NOT requested.
        if(params.coordinate !== undefined) {
            throw new NotSupportedError(
                'upload_image: the coordinate (drag & drop to a visible location) path is not supported on Safari. '
                + 'Use the ref path against the page\'s file input instead.',
                { tool: 'upload_image', requires: 'native_bridge' }
            );
        }
        // ref is guaranteed defined here (parseParams enforces ref XOR coord).
        const ref = params.ref;
        if(ref === undefined) {
            throw new InvalidParamsError('upload_image: a ref is required for the supported arm.', { tool: 'upload_image' });
        }
        const dataUrl = deps.resolveImageBytes(params.imageId);
        if(dataUrl === undefined) {
            // The imageId was never minted in this background-page session, or
            // its retained bytes were FIFO-evicted / lost to an idle-unload.
            // Surface as invalid_params (no new error type) so the model knows
            // to take a fresh screenshot rather than retrying the same id.
            throw new InvalidParamsError(
                `upload_image: unknown imageId "${params.imageId}" — capture a screenshot with the computer tool first `
                + '(the image bytes are retained only within the current session).',
                { tool: 'upload_image', imageId: params.imageId }
            );
        }
        const entry = deps.refMap.resolve(params.tabId, ctx.mcpUuid, ref);
        if(entry === undefined) {
            throw new RefUnknownError(
                `upload_image: ref "${ref}" not found for tab ${params.tabId.toString()}`,
                { ref, tabId: params.tabId }
            );
        }
        // Honor the upstream-documented `filename` param; default `image.png`.
        const filename = params.filename ?? DEFAULT_UPLOAD_FILENAME;
        const args: InjectedUploadImageArgs = { refKey: entry.selector, dataUrl, filename };
        let frames: ExecuteScriptFrameResult<InjectedUploadImageResult>[];
        try {
            frames = await deps.browser.scripting.executeScript<InjectedUploadImageResult, [InjectedUploadImageArgs]>({
                target: { tabId: params.tabId },
                func:   uploadImageInjected,
                args:   [args],
                world:  'ISOLATED',
            });
        } catch (err) {
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`upload_image: tab ${params.tabId.toString()} not found`, { tabId: params.tabId });
            }
            throw err;
        }
        const result = unwrapFrame(frames, params.tabId);
        // Map page-world staleness signals to the wire ref_stale code, mirroring
        // form_input.
        if(!result.applied && (result.reason === 'ref-stale' || result.reason === 'stale_generation')) {
            throw new RefStaleError(
                `upload_image: ref "${ref}" is stale — re-issue read_page/find to get a fresh ref`,
                { ref, tabId: params.tabId, reason: result.reason }
            );
        }
        if(!result.applied) {
            // A non-staleness page-world failure (not a file input, malformed
            // data URL, DataTransfer unsupported). Surface as invalid_params
            // with the reason so the caller can diagnose.
            throw new InvalidParamsError(
                `upload_image: could not apply the image to ref "${ref}" (${result.reason ?? 'unknown'})`,
                { ref, tabId: params.tabId, reason: result.reason }
            );
        }
        const out: UploadImageResult = {
            applied: true,
            imageId: params.imageId,
            ref,
            filename,
        };
        return out;
    };
}
