/**
 * The pixel side of a `gif_creator` export, shared by the two places that turn
 * a kept frame into the RGBA the encoder takes: the GIF worker (the usual
 * path, `gif-worker.ts`) and the background page (the fallback for a worker
 * without the image APIs, `gif-frames.ts`). There is one copy of the fit and
 * centre maths and of the drawing, so both paths put the same pixels in the
 * same places.
 *
 * A kept frame is a PNG `Blob` at the capture's own size (`size`, device
 * pixels) with the size it is drawn at inside the GIF (`fit`, never larger
 * than the GIF), both fixed when it was captured (`gif-frames.ts`). Drawing it
 * means: scale it to `fit`, then centre it on a black canvas of the GIF's
 * size ({@link frameToRgba}), so the pixels handed to the encoder are always
 * exactly the GIF's size.
 */

import { type PixelSize, newCanvas, resizeBitmapToCanvas } from './screenshot-scale';

/** A kept frame without its time: a PNG of `size` device pixels, drawn at `fit` inside the GIF. */
export interface GifFrameImage {
    png:  Blob
    size: PixelSize
    fit:  PixelSize
}

export function sameSize(a: PixelSize, b: PixelSize): boolean {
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

/** The top-left corner of a `drawn`-sized frame centred in a `gif`-sized canvas. */
export function centredOrigin(drawn: PixelSize, gif: PixelSize): { x: number, y: number } {
    return {
        x: Math.floor((gif.width - drawn.width) / 2),
        y: Math.floor((gif.height - drawn.height) / 2),
    };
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
    const { ctx } = newCanvas(gif.width, gif.height, 'gif_creator.export');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, gif.width, gif.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const { x, y } = centredOrigin(drawn, gif);
    ctx.drawImage(source, x, y, drawn.width, drawn.height);
    const { data } = ctx.getImageData(0, 0, gif.width, gif.height);
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
