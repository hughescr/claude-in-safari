/**
 * `gif_creator` frames: what is kept of each capture while recording, and how
 * the export turns the kept frames into delays and pixels.
 *
 * ## Kept per frame
 *
 * A capture (`captureVisibleTab`, a PNG data URL at device resolution, e.g.
 * 4112 × 2476 for a 2056 × 1238 viewport on a 2× display) is kept untouched:
 * its bytes as a PNG `Blob` ({@link GifFramesApi.keep}: the data URL's base64
 * text turned into bytes, no pixel decoded, scaled or re-encoded), with its
 * capture time, its own pixel size (read from the PNG header) and the size
 * it is drawn at inside the GIF (`fit`, from {@link planFrameSize}). The
 * recording does no image work, so a capture costs the background page almost
 * nothing and the recorder keeps its frame rate; the export decodes and
 * scales each frame once ({@link GifFrameImage}, `gif-pixels.ts`).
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
 *
 * ## Export
 *
 * Each frame is shown from its capture time to the next frame's
 * ({@link frameDelaysCs}), and the palette is learned from a sample of up to
 * {@link MAX_PALETTE_SAMPLE_FRAMES} frames spread over the recording
 * ({@link paletteSampleIndices}). The pixels come from the GIF worker, which
 * decodes and scales a frame in one native call (`gif-worker.ts`); a worker
 * without the image APIs makes the page do it ({@link defaultGifFramesApi}'s
 * `decode`, the same drawing code, `gif-pixels.ts`).
 */

import { type GifFrameImage, fitWithin, frameToRgba, sameSize } from './gif-pixels';
import { type PixelSize, screenshotResizeTarget } from './screenshot-scale';

/** A kept frame and when it was captured (ms, the recorder's clock). */
export interface GifFrame extends GifFrameImage {
    at: number
}

/** Keeping captures and, when the worker cannot, turning kept frames into pixels. Production: {@link defaultGifFramesApi}; tests inject their own. */
export interface GifFramesApi {
    /** The PNG `dataUrl`'s bytes as a `Blob`; no pixel is decoded. */
    keep:   (dataUrl: string) => Promise<Blob>
    /** The frame's RGBA pixels at `width` × `height`, drawn on the page (the fallback path). */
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

/** The most frames the palette is learned from. */
export const MAX_PALETTE_SAMPLE_FRAMES = 8;

/** GIF delays below this many hundredths of a second are shown as 1/10 s by browsers, so none is shorter. */
const MIN_DELAY_CS = 2;

/**
 * Each frame's delay in hundredths of a second, from capture times `times`
 * (ms, ascending): frame i is shown until frame i + 1 was captured, the last
 * for `lastMs`. Times are rounded to the hundredth on one running clock, so
 * rounding does not accumulate; every delay is at least {@link MIN_DELAY_CS}.
 * There is no upper limit: the encoder continues a delay past what one GIF
 * frame holds in more frames.
 */
export function frameDelaysCs(times: readonly number[], lastMs: number): number[] {
    const start = times[0] ?? 0;
    const centis = times.map(t => Math.round((t - start) / 10));
    return centis.map((at, i) => {
        const next = centis[i + 1];
        const delay = next === undefined ? Math.round(lastMs / 10) : next - at;
        return Math.max(MIN_DELAY_CS, delay);
    });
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
 * The frames the palette is learned from: up to
 * {@link MAX_PALETTE_SAMPLE_FRAMES}, evenly spread from the first to the last.
 */
export function paletteSampleIndices(count: number): number[] {
    const samples = Math.min(count, MAX_PALETTE_SAMPLE_FRAMES);
    if(samples <= 1) {
        return samples === 1 ? [0] : [];
    }
    return Array.from({ length: samples }, (_, i) => Math.round(i * (count - 1) / (samples - 1)));
}

/** Insert `frame` into `frames` (ascending capture time); a frame finished out of order goes back to its place. */
export function insertFrame(frames: GifFrame[], frame: GifFrame): void {
    let at = frames.length;
    while(at > 0 && (frames[at - 1]?.at ?? 0) > frame.at) {
        at -= 1;
    }
    frames.splice(at, 0, frame);
}

/** {@link GifFramesApi.keep} in the background page: `fetch` of a data URL decodes its base64 text and nothing else. */
async function keepCapture(dataUrl: string): Promise<Blob> {
    const response = await fetch(dataUrl);
    return response.blob();
}

/**
 * {@link GifFramesApi.decode} in the background page: the frame decoded, then
 * drawn at its `fit` size centred on a `width` × `height` canvas filled black,
 * as RGBA.
 */
async function decodeGifFrame(frame: GifFrameImage, width: number, height: number): Promise<Uint8Array> {
    const bitmap = await createImageBitmap(frame.png);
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
