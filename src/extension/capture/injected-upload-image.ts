/**
 * ISOLATED-world injected function for `upload_image` (ref arm).
 *
 * Looks a ref number up in the ISOLATED-world registry
 * `globalThis.__csc_ref_registry__v3` (numbered by `find` / `read_page`; see
 * `src/shared/refs.ts`; with no registry on the page no ref was ever issued
 * there, so the ref is not found) to find a live `<input type="file">`, decodes the
 * supplied PNG data URL into file bytes, synthesizes a `DataTransfer`
 * carrying that file, assigns it to `input.files`, and dispatches `input` +
 * `change` so page listeners observe the populated file input.
 *
 * Why ISOLATED (not MAIN): the registry lives on the extension content-script
 * world's `globalThis`, exactly like `form_input` (see
 * `src/extension/input/injected-form-input.ts`). `executeScript({func})`
 * serializes this function via `.toString()` and re-evaluates it in the target
 * tab's ISOLATED world; the registry brings its own methods.
 */

import type { RefLookup, RefRegistryHost } from '../../shared';

export interface InjectedUploadImageArgs {
    /** Ref number (`N` of `ref_N`) of the target `<input type="file">`. */
    ref:      number
    /** PNG data URL (`data:image/png;base64,...`) of the captured screenshot. */
    dataUrl:  string
    /** Filename to stamp on the synthesized `File`. */
    filename: string
}

export interface InjectedUploadImageResult {
    applied: boolean
    /**
     * Why nothing was applied. `'element-not-found'` / `'disconnected'` mean
     * the ref did not resolve (the handler turns those into `ref_stale` or
     * `ref_unknown`).
     */
    reason?: string
    /** The registry's counter (highest number it has issued). */
    counter: number
}

export function uploadImageInjected(args: InjectedUploadImageArgs): InjectedUploadImageResult {
    // This function only looks refs up, so the counter cannot change below.
    const registry = (globalThis as RefRegistryHost).__csc_ref_registry__v3;
    const counter = registry?.counter ?? 0;
    const hit: RefLookup = registry?.elementForRef(args.ref) ?? { reason: 'element-not-found' };
    if('reason' in hit) {
        return { applied: false, reason: hit.reason, counter };
    }
    const el = hit.el;

    if(!(el instanceof HTMLInputElement) || el.type !== 'file') {
        return { applied: false, reason: 'not-a-file-input', counter };
    }

    // Decode the data URL's base64 payload into raw bytes.
    const comma = args.dataUrl.indexOf(',');
    if(comma === -1) {
        return { applied: false, reason: 'malformed-data-url', counter };
    }
    const b64 = args.dataUrl.slice(comma + 1);
    let binary: string;
    try {
        binary = atob(b64);
    } catch{
        return { applied: false, reason: 'malformed-data-url', counter };
    }
    const bytes = new Uint8Array(binary.length);
    for(let i = 0; i < binary.length; i += 1) {
        // codePointAt(i) on a binary (latin1) string returns the same 0-255
        // byte value charCodeAt would; atob never yields surrogate pairs.
        bytes[i] = binary.codePointAt(i) ?? 0;
    }

    let file: File;
    try {
        // boundary cast: BlobPart wants ArrayBuffer/ArrayBufferView; the
        // Uint8Array is a valid view. Type stamped image/png to match the
        // captured screenshot encoding.
        file = new File([bytes], args.filename, { type: 'image/png' });
    } catch{
        return { applied: false, reason: 'file-construct-failed', counter };
    }

    let dt: DataTransfer;
    try {
        dt = new DataTransfer();
    } catch{
        // Some engines disallow constructing a bare DataTransfer outside a
        // drag/clipboard event. Surface a typed reason so the handler can
        // report it rather than masking it as a generic failure.
        return { applied: false, reason: 'datatransfer-unsupported', counter };
    }
    dt.items.add(file);
    el.files = dt.files;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { applied: true, counter };
}
