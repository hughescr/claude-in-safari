/**
 * ISOLATED-world injected function for `upload_image` (ref arm).
 *
 * Resolves an ISOLATED-world registry key (`inj_<N>`, allocated by
 * `find` / `read_page` and recorded in the per-tab `RefMap`) to a live
 * `<input type="file">`, decodes the supplied PNG data URL into file bytes,
 * synthesizes a `DataTransfer` carrying that file, assigns it to
 * `input.files`, and dispatches `input` + `change` so page listeners observe
 * the populated file input.
 *
 * Why ISOLATED (not MAIN): the `__csc_ref_registry__v1` registry that resolves
 * `inj_<N>` keys lives on the extension content-script world's `globalThis`,
 * exactly like `form_input` (see `src/extension/input/injected-form-input.ts`).
 * `executeScript({func})` serializes this function via `.toString()` and
 * re-evaluates it in the target tab's ISOLATED world, so it cannot import
 * shared helpers — the registry-lookup block and the base64 decoder are
 * inlined here by necessity.
 */

export interface InjectedUploadImageArgs {
    /**
     * Registry key (`inj_<N>`) for the target `<input type="file">`. NOT a CSS
     * selector — an opaque ISOLATED-world WeakMap key allocated by
     * `find` / `read_page` and stored in the background `RefMap`'s `selector`
     * field (legacy field name; see `injected-form-input.ts`).
     */
    refKey:   string
    /** PNG data URL (`data:image/png;base64,...`) of the captured screenshot. */
    dataUrl:  string
    /** Filename to stamp on the synthesized `File`. */
    filename: string
}

export interface InjectedUploadImageResult {
    applied: boolean
    reason?: string
}

// eslint-disable-next-line complexity -- serialized via toString into the ISOLATED world; cannot extract helpers across the executeScript boundary
export function uploadImageInjected(args: InjectedUploadImageArgs): InjectedUploadImageResult {
    /**
     * Inline ISOLATED-world registry lookup.
     *
     * This block intentionally duplicates the shape used in `findInjected`,
     * `readPageInjected`, and `formInputInjected`. It MUST stay in lockstep
     * with them — if the registry shape changes, update all sites together.
     * Duplicated by necessity: `executeScript({func})` serializes the function
     * body and re-evaluates it in the page's ISOLATED world, where module-scope
     * helpers do not survive.
     */
    // jscpd:ignore-start
    interface RegistryEntry {
        weakRef:    WeakRef<Element>
        generation: number
    }
    interface Registry {
        elToId:     WeakMap<Element, string>
        idToRef:    Map<string, RegistryEntry>
        counter:    number
        generation: number
    }
    const REGISTRY_KEY = '__csc_ref_registry__v1';
    const gThis = globalThis as Record<string, unknown>;
    const registry = gThis[REGISTRY_KEY] as Registry | undefined;
    if(registry === undefined) {
        return { applied: false, reason: 'ref-stale' };
    }
    const entry = registry.idToRef.get(args.refKey);
    const candidate = entry?.weakRef.deref() ?? null;
    if(entry === undefined || candidate?.isConnected !== true) {
        if(entry !== undefined) {
            registry.idToRef.delete(args.refKey);
        }
        return { applied: false, reason: 'ref-stale' };
    }
    if(entry.generation < registry.generation) {
        return { applied: false, reason: 'stale_generation' };
    }
    // jscpd:ignore-end
    const el: Element = candidate;

    if(!(el instanceof HTMLInputElement) || el.type !== 'file') {
        return { applied: false, reason: 'not-a-file-input' };
    }

    // Decode the data URL's base64 payload into raw bytes. Inlined (no shared
    // helper) because of the serialization boundary; the same atob → Uint8Array
    // idiom appears in other injected functions and is fenced from the jscpd
    // clone gate.
    // jscpd:ignore-start
    const comma = args.dataUrl.indexOf(',');
    if(comma === -1) {
        return { applied: false, reason: 'malformed-data-url' };
    }
    const b64 = args.dataUrl.slice(comma + 1);
    let binary: string;
    try {
        binary = atob(b64);
    } catch{
        return { applied: false, reason: 'malformed-data-url' };
    }
    const bytes = new Uint8Array(binary.length);
    for(let i = 0; i < binary.length; i += 1) {
        // codePointAt(i) on a binary (latin1) string returns the same 0-255
        // byte value charCodeAt would; atob never yields surrogate pairs.
        bytes[i] = binary.codePointAt(i) ?? 0;
    }
    // jscpd:ignore-end

    let file: File;
    try {
        // boundary cast: BlobPart wants ArrayBuffer/ArrayBufferView; the
        // Uint8Array is a valid view. Type stamped image/png to match the
        // captured screenshot encoding.
        file = new File([bytes], args.filename, { type: 'image/png' });
    } catch{
        return { applied: false, reason: 'file-construct-failed' };
    }

    let dt: DataTransfer;
    try {
        dt = new DataTransfer();
    } catch{
        // Some engines disallow constructing a bare DataTransfer outside a
        // drag/clipboard event. Surface a typed reason so the handler can
        // report it rather than masking it as a generic failure.
        return { applied: false, reason: 'datatransfer-unsupported' };
    }
    dt.items.add(file);
    el.files = dt.files;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { applied: true };
}
