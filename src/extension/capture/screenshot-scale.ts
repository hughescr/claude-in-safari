/**
 * Capture-size arithmetic and image resampling for `computer`'s `screenshot`
 * and `zoom`.
 *
 * Every coordinate a tool takes is in CSS pixels of the page viewport, but
 * `captureVisibleTab` returns the capture at whatever resolution Safari chose
 * (viewport × `devicePixelRatio` on a Retina display, 1× in some Safari
 * versions: see `gif-creator.ts`). So the scale of a capture is never assumed:
 * it is the decoded image size over the viewport's `innerWidth` × `innerHeight`.
 *
 *   - `screenshot` returns exactly the viewport's size in CSS pixels, so a
 *     position read off the image is a valid coordinate as it is
 *     ({@link screenshotResizeTarget}, {@link resizeToPng}). A capture that is
 *     already that size passes through untouched. An image that is not that
 *     size (the viewport's size could not be read, or the capture's aspect is
 *     not the viewport's) is returned as captured, and the result says so
 *     ({@link returnedImageScale}).
 *   - `zoom` keeps the full capture resolution and maps its CSS-pixel `region`
 *     into capture pixels with the measured scale ({@link zoomScale},
 *     {@link scaleRegion}).
 *
 * The size is read from the PNG's IHDR chunk ({@link pngDataUrlSize}), so no
 * decode is needed to learn that a capture needs no work.
 */

import { InvariantViolationError } from '../../errors';

/** A size in whole pixels (device pixels for a capture, CSS pixels for a viewport). */
export interface PixelSize {
    width:  number
    height: number
}

/** The per-axis ratio of capture pixels to CSS pixels. */
export interface CaptureScale {
    x: number
    y: number
}

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

/** Base64 characters covering the 8-byte signature plus the 16-byte IHDR chunk header and its width and height: 24 bytes. */
const PNG_HEADER_BASE64_CHARS = 32;

/** PNG signature (`\x89PNG\r\n\x1a\n`) then the first chunk's length (13) and type (`IHDR`). */
const PNG_HEADER_PREFIX = [
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
] as const;

const BYTE_RANGE = 256;

function bigEndianU32(bytes: Uint8Array, at: number): number {
    const b0 = (bytes[at] ?? 0) * BYTE_RANGE ** 3;
    const b1 = (bytes[at + 1] ?? 0) * BYTE_RANGE ** 2;
    const b2 = (bytes[at + 2] ?? 0) * BYTE_RANGE;
    return b0 + b1 + b2 + (bytes[at + 3] ?? 0);
}

/**
 * The pixel size of a `data:image/png;base64,…` URL, read from the IHDR chunk
 * without decoding the image; `undefined` when `dataUrl` is not a PNG data
 * URL with a well-formed header or says a size of zero.
 */
export function pngDataUrlSize(dataUrl: string): PixelSize | undefined {
    if(!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
        return undefined;
    }
    const head = dataUrl.slice(PNG_DATA_URL_PREFIX.length, PNG_DATA_URL_PREFIX.length + PNG_HEADER_BASE64_CHARS);
    if(head.length !== PNG_HEADER_BASE64_CHARS) {
        return undefined;
    }
    let raw: string;
    try {
        raw = atob(head);
    } catch{
        return undefined;
    }
    const bytes = Uint8Array.from(raw, ch => ch.codePointAt(0) ?? 0);
    if(PNG_HEADER_PREFIX.some((expected, i) => bytes[i] !== expected)) {
        return undefined;
    }
    const width = bigEndianU32(bytes, PNG_HEADER_PREFIX.length);
    const height = bigEndianU32(bytes, PNG_HEADER_PREFIX.length + 4);
    return width > 0 && height > 0 ? { width, height } : undefined;
}

/** Whether `size` is a usable viewport/capture size (finite, positive). */
function isUsableSize(size: PixelSize | undefined): size is PixelSize {
    if(size === undefined) {
        return false;
    }
    return Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;
}

/**
 * The per-axis scale of a `capture` of a `viewport`, or `undefined` when the
 * two do not have the same aspect.
 *
 * A capture of the viewport differs in aspect from it only by rounding: the
 * capture's size is the viewport's times the scale, rounded or truncated to
 * whole device pixels, and `innerWidth`/`innerHeight` are themselves whole
 * numbers of a viewport that may be fractional, so each axis' ratio is off by
 * up to about (scale + 1) / the viewport's smaller side. More than that means
 * the capture is not of this viewport: the window was resized between the
 * capture and the size read, or the capture includes something other than the
 * viewport.
 */
export function captureScale(capture: PixelSize, viewport: PixelSize): CaptureScale | undefined {
    const x = capture.width / viewport.width;
    const y = capture.height / viewport.height;
    const tolerance = (Math.max(x, y) + 1) / Math.min(viewport.width, viewport.height);
    return Math.abs(x - y) <= tolerance ? { x, y } : undefined;
}

/**
 * The size `screenshot` must resample a `capture` to so it is `viewport` big,
 * or `undefined` when it needs no resampling: either size is unknown, the
 * capture already has the viewport's size, or its aspect differs from the
 * viewport's by more than rounding (see {@link captureScale}). The last case
 * is never resampled: stretching it to the viewport's size would distort it
 * and put every position in it at the wrong coordinate, which is worse than
 * the capture's own scale.
 */
export function screenshotResizeTarget(
    capture: PixelSize | undefined,
    viewport: PixelSize | undefined
): PixelSize | undefined {
    if(!isUsableSize(capture) || !isUsableSize(viewport)) {
        return undefined;
    }
    if(capture.width === viewport.width && capture.height === viewport.height) {
        return undefined;
    }
    if(captureScale(capture, viewport) === undefined) {
        return undefined;
    }
    return { width: viewport.width, height: viewport.height };
}

/**
 * What `screenshot` tells the caller about the image it returns, for the
 * result's `imageScale`: `undefined` when the image is at the viewport's size
 * (a position read off it is a coordinate as it is, so nothing is said), the
 * image's pixels per CSS pixel (its width over the viewport's) when it is not,
 * and `null` when that cannot be known because the image's or the viewport's
 * size is unknown.
 */
export function returnedImageScale(image: PixelSize | undefined, viewport: PixelSize | undefined): number | null | undefined {
    if(!isUsableSize(image) || !isUsableSize(viewport)) {
        return null;
    }
    if(image.width === viewport.width && image.height === viewport.height) {
        return undefined;
    }
    return image.width / viewport.width;
}

/**
 * The scale `zoom` maps its CSS-pixel region by: the measured capture scale,
 * `1` when the capture's or the viewport's size is unknown, and, for a capture
 * whose aspect is not the viewport's, the one width-based ratio (a uniform
 * scale keeps the crop's aspect; nothing is known to be right then).
 */
export function zoomScale(capture: PixelSize | undefined, viewport: PixelSize | undefined): CaptureScale {
    if(!isUsableSize(capture) || !isUsableSize(viewport)) {
        return { x: 1, y: 1 };
    }
    const scale = captureScale(capture, viewport);
    if(scale !== undefined) {
        return scale;
    }
    const uniform = capture.width / viewport.width;
    return { x: uniform, y: uniform };
}

/**
 * Scale a viewport/CSS-pixel `region` (`[x0, y0, x1, y1]`, possibly inverted)
 * into capture pixels. Pure multiply; `normalizeCropRect` sorts and clamps.
 */
export function scaleRegion(
    region: readonly [number, number, number, number],
    scale: CaptureScale
): [number, number, number, number] {
    return [
        region[0] * scale.x,
        region[1] * scale.y,
        region[2] * scale.x,
        region[3] * scale.y,
    ];
}

/**
 * Bytes per `btoa` call in {@link bytesToBase64}: a multiple of 3, so the
 * base64 of each chunk but the last has no padding and the chunks' texts
 * concatenate into the text of the whole. Small enough that spreading a chunk
 * into `String.fromCodePoint` stays far below an engine's argument limit.
 */
const BASE64_CHUNK_BYTES = 3 * 8192;

/**
 * Convert a `Uint8Array` of bytes to a base64 string (RFC 4648 standard
 * alphabet, `=` padding), the one encoder of every image the extension
 * returns. The work is done by the engine's `btoa` on chunks of
 * {@link BASE64_CHUNK_BYTES} bytes: each byte becomes the Latin-1 character of
 * its value, which `btoa` accepts for all 0..255, and a capture of megabytes is
 * a few hundred native calls rather than a loop over every character.
 *
 * Exported so the padding (inputs whose length is ≡ 0, 1, 2 mod 3) and the
 * chunk boundaries are directly unit-testable against a known-good encoder
 * without driving the `OffscreenCanvas` path in {@link canvasToPngDataUrl}.
 */
export function bytesToBase64(bytes: Uint8Array): string {
    const parts: string[] = [];
    for(let at = 0; at < bytes.length; at += BASE64_CHUNK_BYTES) {
        parts.push(btoa(String.fromCodePoint(...bytes.subarray(at, at + BASE64_CHUNK_BYTES))));
    }
    return parts.join('');
}

/** The 2D context of a fresh `OffscreenCanvas` of `width` × `height`, with the canvas. */
export function newCanvas(width: number, height: number, action: string): { canvas: OffscreenCanvas, ctx: OffscreenCanvasRenderingContext2D } {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if(ctx === null) {
        throw new InvariantViolationError(action, 'OffscreenCanvas 2d context unavailable', {});
    }
    return { canvas, ctx };
}

/** `canvas` as a PNG data URL. */
export async function canvasToPngDataUrl(canvas: OffscreenCanvas): Promise<string> {
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const b64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
    return `data:image/png;base64,${b64}`;
}

/** Decode a data URL into a bitmap. */
export async function decodeDataUrl(dataUrl: string): Promise<ImageBitmap> {
    const resp = await fetch(dataUrl);
    return createImageBitmap(await resp.blob());
}

/** Draw `source` scaled to `width` × `height`, with high-quality smoothing. */
function drawScaled(source: CanvasImageSource, width: number, height: number): OffscreenCanvas {
    const { canvas, ctx } = newCanvas(width, height, 'computer.screenshot');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);
    return canvas;
}

/**
 * Resample `bitmap` to `width` × `height` on a canvas. A reduction by more
 * than 2× on either axis halves repeatedly first, so every source pixel
 * contributes (one bilinear step from 3× or more skips pixels and shreds
 * text), then makes the final step to the exact size, unless a halving step
 * already landed on it. The caller closes `bitmap`.
 */
export function resizeBitmapToCanvas(bitmap: ImageBitmap, width: number, height: number): OffscreenCanvas {
    let source: CanvasImageSource = bitmap;
    let drawn: OffscreenCanvas | undefined;
    let currentW = bitmap.width;
    let currentH = bitmap.height;
    while(currentW >= 2 * width || currentH >= 2 * height) {
        currentW = Math.max(width, Math.ceil(currentW / 2));
        currentH = Math.max(height, Math.ceil(currentH / 2));
        drawn = drawScaled(source, currentW, currentH);
        source = drawn;
    }
    const exact = drawn !== undefined && currentW === width && currentH === height ? drawn : undefined;
    return exact ?? drawScaled(source, width, height);
}

/** Resample the image at `dataUrl` to `width` × `height` on a canvas ({@link resizeBitmapToCanvas}). */
async function resizeToCanvas(dataUrl: string, width: number, height: number): Promise<OffscreenCanvas> {
    const bitmap = await decodeDataUrl(dataUrl);
    try {
        return resizeBitmapToCanvas(bitmap, width, height);
    } finally {
        bitmap.close();
    }
}

/** Resample the PNG `dataUrl` to `width` × `height` ({@link resizeToCanvas}) and return it as a PNG data URL. */
export async function resizeToPng(dataUrl: string, width: number, height: number): Promise<{ dataUrl: string }> {
    return { dataUrl: await canvasToPngDataUrl(await resizeToCanvas(dataUrl, width, height)) };
}
