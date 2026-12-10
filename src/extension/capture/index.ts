/**
 * Public barrel for the `ext-capture` module.
 *
 * Exposes:
 *   - `screenshot` — `captureVisibleTab` wrapper used by `computer.screenshot`
 *     and `gif_creator`.
 *   - `gif_creator` — periodic capture + GIF encode (the app saves the export).
 *   - `computer` — partial implementation of the kitchen-sink `computer` tool;
 *     real OS-level pointer/keyboard events are deferred to P11.
 *
 * Internal injected-script bodies (`./injected-scroll.ts`) stay private to
 * the module — they are only meant for `executeScript({ func })` injection by
 * the computer handler.
 */

export type { ComputerBrowserApi } from './computer';
export { buildComputerHandler, bytesToBase64, normalizeCropRect, scaleRegionByDpr } from './computer';

;
export { captureTabScreenshot, resetImageStoreForTesting, resolveImageBytes } from './screenshot';

export type {
    GifEncoder,
    GifEncoderApi,
    GifPlatformApi,
    GifTimerApi
} from './gif-creator';
export {
    buildGifCreatorHandler,
    dropTabFromGifState,
    GIF_EXPORT_MAX_BYTES,
    MAX_FRAMES,
    MAX_GIF_TABS,
    MAX_RECORDING_MS,
    resetGifStateForTesting
} from './gif-creator';

export type { ResolveImageBytes, UploadImageBrowserApi } from './upload-image';
export { buildUploadImageHandler } from './upload-image';
