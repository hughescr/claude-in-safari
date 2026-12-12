/**
 * Public barrel for the `ext-capture` module.
 *
 * Exposes:
 *   - `screenshot` — `captureVisibleTab` wrapper used by `computer.screenshot`.
 *   - `gif_creator` — periodic capture, encoded into a GIF as it is captured
 *     by a WebAssembly worker (the app saves the export).
 *   - `computer` — partial implementation of the kitchen-sink `computer` tool;
 *     real OS-level pointer/keyboard events are deferred to P11.
 *
 * Internal injected-script bodies (`./injected-scroll.ts`) stay private to
 * the module — they are only meant for `executeScript({ func })` injection by
 * the computer handler. So does the GIF worker's entry (`./gif-worker.ts`,
 * bundled on its own as `gif-worker.js`): importing it here would install it
 * on the background page.
 */

export type { ComputerBrowserApi } from './computer';
export { buildComputerHandler, normalizeCropRect } from './computer';
export { bytesToBase64 } from './screenshot-scale';

export { captureTabScreenshot } from './screenshot';

export type { GifTimerApi } from './gif-creator';
export type { GifEncodeSession, GifEncoderApi, GifFrameOutcome } from './gif-encoder';
export type { GifFramesApi } from './gif-frames';
export type { GifFrameImage } from './gif-pixels';
export {
    buildGifCreatorHandler,
    dropTabFromGifState,
    GIF_BROWSER_WAIT_TIMEOUT_MS,
    GIF_EXPORT_MAX_BYTES,
    GIF_START_MAX_MS,
    MAX_FRAMES,
    MAX_GIF_TABS,
    MAX_RECORDING_MS,
    resetGifStateForTesting
} from './gif-creator';
