/**
 * The pixel side of a `gif_creator` recording: the fit and centre maths, and
 * the drawing shared by the two places that turn a capture into RGBA with the
 * browser's image decoder — the GIF worker (`gif-worker.ts`) and the
 * background page (the fallback for a worker without the image APIs,
 * `gif-frames.ts`). There is one copy of the maths and of the drawing, so both
 * paths put the same pixels in the same places.
 *
 * A capture is a PNG's bytes at its own size (`size`, device pixels) with the
 * size it is drawn at inside the GIF (`fit`, never larger than the GIF), both
 * fixed when it was captured (`gif-frames.ts`). Drawing it
 * means: scale it to `fit`, then centre it on a black canvas of the GIF's
 * size ({@link frameToRgba}), so the pixels handed to the encoder are always
 * exactly the GIF's size. A capture that fills the GIF at exactly 1, 2 or 3
 * times its size ({@link boxScale}) can instead go through the encoder's own
 * capture pass, which decodes and scales it in WebAssembly (`gif-worker.ts`).
 */

import { type PixelSize, newCanvas, resizeBitmapToCanvas } from './screenshot-scale';

/** A capture waiting for the encoder: a PNG of `size` device pixels, drawn at `fit` inside the GIF. */
export interface GifFrameImage {
    png:  Uint8Array<ArrayBuffer>
    size: PixelSize
    fit:  PixelSize
}

/** The largest whole-number scale the encoder's capture pass takes. */
const MAX_BOX_SCALE = 3;

export function sameSize(a: PixelSize, b: PixelSize): boolean {
    return a.width === b.width && a.height === b.height;
}

/**
 * The whole number `k` (1 to 3) when `image` fills the GIF (`gif`), drawn at
 * the GIF's own size, from exactly `k` times that size on both sides: then
 * each GIF pixel is a `k × k` block of the capture. `undefined` otherwise (a
 * capture drawn smaller and centred, or scaled by another ratio).
 */
export function boxScale(image: GifFrameImage, gif: PixelSize): number | undefined {
    if(!sameSize(image.fit, gif)) {
        return undefined;
    }
    const k = image.size.width / gif.width;
    const whole = Number.isInteger(k) && k >= 1 && k <= MAX_BOX_SCALE;
    return whole && image.size.height === k * gif.height ? k : undefined;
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

/** The top-left corner of a `drawn`-sized frame centred in a `gif`-sized canvas. */
export function centredOrigin(drawn: PixelSize, gif: PixelSize): { x: number, y: number } {
    return {
        x: Math.floor((gif.width - drawn.width) / 2),
        y: Math.floor((gif.height - drawn.height) / 2),
    };
}

/** The capture's PNG as a `Blob`, for `createImageBitmap` (a copy of its bytes). */
export function pngBlob(image: GifFrameImage): Blob {
    return new Blob([image.png], { type: 'image/png' });
}

/**
 * `bitmap` drawn at `drawn` size, centred on a `gif`-sized canvas filled
 * black, as RGBA (exactly `gif.width` × `gif.height` × 4 bytes). A bitmap that
 * is not `drawn`-sized is scaled to it first ({@link resizeBitmapToCanvas}); a
 * bitmap the decoder already scaled is drawn as it is. The caller closes
 * `bitmap`.
 */
export function frameToRgba(bitmap: ImageBitmap, drawn: PixelSize, gif: PixelSize): Uint8Array {
    const source = sameSize(bitmap, drawn) ? bitmap : resizeBitmapToCanvas(bitmap, drawn.width, drawn.height);
    const { ctx } = newCanvas(gif.width, gif.height, 'gif_creator.frame');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, gif.width, gif.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const { x, y } = centredOrigin(drawn, gif);
    ctx.drawImage(source, x, y, drawn.width, drawn.height);
    const { data } = ctx.getImageData(0, 0, gif.width, gif.height);
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
