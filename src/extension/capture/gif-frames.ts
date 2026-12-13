/**
 * `gif_creator` captures: what is kept of a capture until the GIF worker has
 * added it, the size it is drawn at, and the page's own decoding for a worker
 * without the image APIs.
 *
 * ## A capture until it is added
 *
 * A capture (`captureVisibleTab`, a PNG data URL at device resolution, e.g.
 * 4112 × 2476 for a 2056 × 1238 viewport on a 2× display) waits for the
 * worker untouched: its PNG's bytes ({@link GifFramesApi.keep}: the data URL's
 * base64 text decoded by the engine's own `Uint8Array.fromBase64`, no pixel
 * decoded, scaled or re-encoded), with its own pixel size (read from the PNG
 * header) and the size it is drawn at inside the GIF (`fit`, from
 * {@link planFrameSize}). The bytes are handed to the worker without a copy
 * (their buffer is transferred); the worker decodes and scales the capture
 * ({@link GifFrameImage}, `gif-pixels.ts`; twice only when the capture pass
 * refuses it part-way) and nothing of it is kept
 * after that.
 *
 * ## One size for the whole recording
 *
 * The GIF's size is fixed once, by the first capture of the recording
 * ({@link planFrameSize}): the viewport's size in CSS pixels, by the same rule
 * as `computer`'s `screenshot` ({@link screenshotResizeTarget}), or, when the
 * viewport's size cannot be read or its aspect is not the capture's, the
 * capture's own size. The viewport is read only for the first capture and for
 * a capture whose pixel size differs from the one before it (the window was
 * resized or moved to another display), never for each frame. A capture that
 * does not have the GIF's size is drawn scaled to fit inside it, keeping its
 * aspect ratio ({@link fitWithin}), and the rest is black: a resized window
 * never changes the GIF's size or stretches a frame.
 */

import { type GifFrameImage, fitWithin, frameToRgba, pngBlob, sameSize } from './gif-pixels';
import { type PixelSize, screenshotResizeTarget } from './screenshot-scale';

/** Keeping captures and, when the worker cannot, turning them into pixels. Production: {@link defaultGifFramesApi}; tests inject their own. */
export interface GifFramesApi {
    /** The PNG `dataUrl`'s bytes, in a buffer of their own; no pixel is decoded. */
    keep:   (dataUrl: string) => Promise<Uint8Array<ArrayBuffer>>
    /** The capture's RGBA pixels at `width` × `height`, drawn on the page (the fallback path). */
    decode: (frame: GifFrameImage, width: number, height: number) => Promise<Uint8Array>
}

/**
 * What a recording has worked out about its frames' sizes
 * ({@link planFrameSize}); a new recording starts with `{}`.
 */
export interface FrameGeometry {
    /** The GIF's size, fixed by the first frame. */
    gif?:     PixelSize
    /** The size, in device pixels, of the capture before. */
    capture?: PixelSize
    /** What captures of that size are drawn at; `undefined`: as captured. */
    target?:  PixelSize
}

/**
 * The size to draw a capture of `capture` device pixels at (`undefined`: as
 * captured), fixing the GIF's size when this is the recording's first capture
 * (see the file comment). `readViewport` reads the page's viewport size in CSS
 * pixels; it is called only for the first capture and for a capture whose size
 * differs from the previous one's, and a capture of unknown size is left as it
 * is without reading it. Records what it found in `geometry`.
 */
export async function planFrameSize(
    geometry: FrameGeometry,
    capture: PixelSize | undefined,
    readViewport: () => Promise<PixelSize | undefined>
): Promise<PixelSize | undefined> {
    if(capture === undefined) {
        return undefined;
    }
    if(geometry.capture !== undefined && sameSize(geometry.capture, capture)) {
        return geometry.target;
    }
    const viewport = await readViewport();
    const logical = screenshotResizeTarget(capture, viewport) ?? capture;
    geometry.gif ??= logical;
    const fitted = fitWithin(logical, geometry.gif);
    geometry.capture = capture;
    geometry.target = sameSize(fitted, capture) ? undefined : fitted;
    return geometry.target;
}

/**
 * {@link GifFramesApi.keep} in the background page: the base64 text after the
 * data URL's comma, decoded by `Uint8Array.fromBase64` (measured in Bun, which
 * runs Safari's engine: 0.45 ms for a 2.9 MB capture, a third of what `fetch`
 * of the data URL took). An engine without it, and text it refuses (a data
 * URL may percent-escape its base64, e.g. `%3D` for the padding), `fetch`es
 * the data URL, which decodes its text and nothing else; only when that fails
 * too is the capture unreadable. The caller has checked that the data URL is
 * a PNG's (`pngDataUrlSize`).
 */
async function keepCapture(dataUrl: string): Promise<Uint8Array<ArrayBuffer>> {
    const { fromBase64 } = Uint8Array as { fromBase64?: unknown };
    if(typeof fromBase64 === 'function') {
        try {
            return Uint8Array.fromBase64(dataUrl.slice(dataUrl.indexOf(',') + 1));
        } catch{
            // Not plain base64: the data URL's own decoding below decides.
        }
    }
    const response = await fetch(dataUrl);
    return new Uint8Array(await response.arrayBuffer());
}

/**
 * {@link GifFramesApi.decode} in the background page: the capture decoded,
 * then drawn at its `fit` size centred on a `width` × `height` canvas filled
 * black, as RGBA.
 */
async function decodeGifFrame(frame: GifFrameImage, width: number, height: number): Promise<Uint8Array> {
    const bitmap = await createImageBitmap(pngBlob(frame));
    try {
        return frameToRgba(bitmap, frame.fit, { width, height });
    } finally {
        bitmap.close();
    }
}

/** Production {@link GifFramesApi}: the background page's APIs. */
export const defaultGifFramesApi: GifFramesApi = {
    keep:   keepCapture,
    decode: decodeGifFrame,
};
