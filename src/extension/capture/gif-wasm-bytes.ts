/**
 * The GIF encoder module's bytes, as base64 text, for `gif-worker.js`
 * (`gif-worker.ts` decodes them, `decodeEmbeddedWasm` in `gif-wasm.ts`).
 *
 * This tracked module is a stub with no bytes. `tools/build-extension.ts`
 * builds the module (`tools/build-wasm.ts`), writes a module with this one's
 * export and the real bytes under `node_modules/.cache/csc-build/`, and
 * bundles `gif-worker.js` with that module in this one's place; it fails the
 * build if the bytes are not in the bundle. Generating the text at build time
 * keeps `src/` free of build output, and embedding it means the module is
 * never a packaged file the background page has to fetch.
 */

/** The module's bytes, base64: empty in the source tree, the real module in `gif-worker.js`. */
export const GIF_ENCODER_WASM_BASE64 = '';
