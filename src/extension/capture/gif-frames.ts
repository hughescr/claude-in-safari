/**
 * `gif_creator` frames: what is kept of each capture while recording, and how
 * the export turns the kept frames back into pixels and delays.
 *
 * ## Kept per frame
 *
 * A capture (`captureVisibleTab`, a PNG data URL at device resolution, e.g.
 * 4112 × 2476 for a 2056 × 1238 viewport on a 2× display) is scaled to the
 * page's size in CSS pixels by the same rule as `computer`'s `screenshot`
 * ({@link screenshotResizeTarget}: no resampling when the viewport's size is
 * unknown or its aspect is not the capture's), re-encoded as a PNG and kept as
 * a `Blob` with its size and capture time. A PNG `Blob` is the smallest form
 * that needs no work to keep: a quarter of the pixels of the capture, binary
 * rather than base64 text, and never decoded until the export.
 *
 * ## One size for the whole recording
 *
 * The GIF's size is fixed once, by the first capture of the recording
 * ({@link planFrameSize}): the viewport's size in CSS pixels, or, when the
 * viewport's size cannot be read, the capture's own size. Every frame is kept
 * at that size. The viewport is read only for the first capture and for a
 * capture whose pixel size differs from the one before it (the window was
 * resized or moved to another display), never for each frame. A capture that
 * does not have the GIF's size is scaled to fit inside it, keeping its aspect
 * ratio ({@link fitWithin}), and the rest is black: a resized window never
 * changes the GIF's size or stretches a frame.
 *
 * ## Export
 *
 * Each frame is drawn centred on a black canvas of the GIF's size
 * ({@link decodeGifFrame}), scaled down first if it does not fit, so the pixels
 * handed to the encoder are always exactly the GIF's size. Each frame is shown
 * from its capture time to the next frame's ({@link frameDelaysCs}), and the
 * palette is learned from a sample of up to {@link MAX_PALETTE_SAMPLE_FRAMES}
 * frames spread over the recording ({@link paletteSampleIndices}).
 */

import { type PixelSize, newCanvas, pngDataUrlSize, resizeToCanvas, screenshotResizeTarget } from './screenshot-scale';

/** A kept frame: a PNG of `width` × `height` pixels. */
export interface GifFrameImage {
    png:    Blob
    width:  number
    height: number
}

/** A kept frame and when it was captured (ms, the recorder's clock). */
export interface GifFrame extends GifFrameImage {
    at: number
}

/** Turning captures into kept frames and back into pixels. Production: {@link defaultGifFramesApi}; tests inject their own. */
export interface GifFramesApi {
    /** Keep the PNG `dataUrl`, resampled to `target` when one is given. */
    keep:   (dataUrl: string, target: PixelSize | undefined) => Promise<GifFrameImage>
    /** The frame's RGBA pixels at `width` × `height` ({@link decodeGifFrame}). */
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
    /** What captures of that size are scaled to; `undefined`: kept as captured. */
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

function sameSize(a: PixelSize, b: PixelSize): boolean {
    return a.width === b.width && a.height === b.height;
}

/**
 * `size` scaled, keeping its aspect ratio, to the largest size that fits
 * inside `box` (up or down; `box` itself when the aspects match).
 */
export function fitWithin(size: PixelSize, box: PixelSize): PixelSize {
    const scale = Math.min(box.width / size.width, box.height / size.height);
    return {
        width:  Math.min(box.width, Math.max(1, Math.round(size.width * scale))),
        height: Math.min(box.height, Math.max(1, Math.round(size.height * scale))),
    };
}

/**
 * The size to keep a capture of `capture` device pixels at (`undefined`: as
 * captured), fixing the GIF's size when this is the recording's first capture
 * (see the file comment). `readViewport` reads the page's viewport size in CSS
 * pixels; it is called only for the first capture and for a capture whose size
 * differs from the previous one's, and a capture of unknown size is kept as it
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

/** The size of a PNG `Blob`, decoded (only for a capture whose header could not be read). */
async function measurePng(png: Blob): Promise<PixelSize> {
    const bitmap = await createImageBitmap(png);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size;
}

/** {@link GifFramesApi.keep} in the background page: resample on an `OffscreenCanvas`, or keep the capture's own bytes. */
async function keepCapture(dataUrl: string, target: PixelSize | undefined): Promise<GifFrameImage> {
    if(target !== undefined) {
        const canvas = await resizeToCanvas(dataUrl, target.width, target.height);
        return { png: await canvas.convertToBlob({ type: 'image/png' }), width: target.width, height: target.height };
    }
    const response = await fetch(dataUrl);
    const png = await response.blob();
    const size = pngDataUrlSize(dataUrl) ?? await measurePng(png);
    return { png, width: size.width, height: size.height };
}

/**
 * {@link GifFramesApi.decode} in the background page: the frame drawn centred
 * on a `width` × `height` canvas filled black, as RGBA. A frame that does not
 * fit is first scaled down to fit ({@link fitWithin}); one that does is drawn
 * as it is, so the result is always exactly `width` × `height`.
 */
async function decodeGifFrame(frame: GifFrameImage, width: number, height: number): Promise<Uint8Array> {
    const bitmap = await createImageBitmap(frame.png);
    try {
        const { ctx } = newCanvas(width, height, 'gif_creator.export');
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, width, height);
        const own = { width: bitmap.width, height: bitmap.height };
        const drawn = own.width <= width && own.height <= height ? own : fitWithin(own, { width, height });
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, Math.floor((width - drawn.width) / 2), Math.floor((height - drawn.height) / 2), drawn.width, drawn.height);
        const { data } = ctx.getImageData(0, 0, width, height);
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } finally {
        bitmap.close();
    }
}

/** Production {@link GifFramesApi}: the background page's image APIs. */
export const defaultGifFramesApi: GifFramesApi = {
    keep:   keepCapture,
    decode: decodeGifFrame,
};
