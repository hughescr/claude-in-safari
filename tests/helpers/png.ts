/* eslint-disable no-bitwise -- PNG is a binary format: big-endian fields and byte filters */
/**
 * PNGs for the tests of the GIF encoder's capture pass, and the pass's
 * results computed here, from their definitions, to check the module's
 * (SIMD) answers against.
 */

import { deflateSync } from 'node:zlib';

/** An extra chunk written before the image data. */
export interface PngChunk {
    type: string
    data: Uint8Array
}

export interface PngOptions {
    /** 3: RGB (the pixels' alpha is dropped); 4: RGBA (default). */
    channels?: 3 | 4
    /** Chunks written between IHDR and IDAT. */
    chunks?:   readonly PngChunk[]
    /** The filter type (0 … 4) of row `y`; default `y % 5`, so every filter is used. */
    filter?:   (y: number) => number
}

const SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

function chunk(type: string, data: Uint8Array): Uint8Array {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)));
    return out;
}

function paeth(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if(pa <= pb && pa <= pc) {
        return a;
    }
    return pb <= pc ? b : c;
}

/** One row filtered with filter `type` (0 … 4), `bpp` bytes per pixel, the row above `prior`. */
function filterRow(type: number, row: Uint8Array, prior: Uint8Array, bpp: number): Uint8Array {
    const out = new Uint8Array(row.length);
    for(let i = 0; i < row.length; i++) {
        const a = i >= bpp ? row[i - bpp] ?? 0 : 0;
        const b = prior[i] ?? 0;
        const c = i >= bpp ? prior[i - bpp] ?? 0 : 0;
        const predictions = [0, a, b, (a + b) >> 1, paeth(a, b, c)];
        out[i] = ((row[i] ?? 0) - (predictions[type] ?? 0)) & 0xFF;
    }
    return out;
}

/**
 * The pixels (RGBA; opaque for `channels` 3) of `width × height` image data
 * as stored, `raw`: each row its filter type byte, then its residuals,
 * unfiltered by the definitions.
 */
export function unfilterReference(raw: Uint8Array, width: number, height: number, channels: 3 | 4): Uint8Array {
    const stride = width * channels;
    const out = new Uint8Array(width * height * 4);
    let prior = new Uint8Array(stride);
    for(let y = 0; y < height; y++) {
        const type = raw[y * (stride + 1)] ?? 0;
        const row = new Uint8Array(stride);
        for(let i = 0; i < stride; i++) {
            const a = i >= channels ? row[i - channels] ?? 0 : 0;
            const b = prior[i] ?? 0;
            const c = i >= channels ? prior[i - channels] ?? 0 : 0;
            const predictions = [0, a, b, (a + b) >> 1, paeth(a, b, c)];
            row[i] = ((raw[y * (stride + 1) + 1 + i] ?? 0) + (predictions[type] ?? 0)) & 0xFF;
        }
        for(let x = 0; x < width; x++) {
            out.set(row.subarray(x * channels, (x + 1) * channels), (y * width + x) * 4);
            out[(y * width + x) * 4 + 3] = channels === 4 ? row[x * 4 + 3] ?? 0 : 255;
        }
        prior = row;
    }
    return out;
}

/**
 * `rgba` (`width × height`) as an 8-bit, non-interlaced PNG; row `y` is
 * filtered with filter type `options.filter(y)`, by default `y % 5`, so every
 * filter is used.
 */
export function encodePng(rgba: Uint8Array, width: number, height: number, options: PngOptions = {}): Uint8Array<ArrayBuffer> {
    const channels = options.channels ?? 4;
    const filter = options.filter ?? ((y: number) => y % 5);
    const stride = width * channels;
    const raw = new Uint8Array((stride + 1) * height);
    let prior = new Uint8Array(stride);
    for(let y = 0; y < height; y++) {
        const row = new Uint8Array(stride);
        for(let x = 0; x < width; x++) {
            row.set(rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + channels), x * channels);
        }
        // Asked once a row: a picker may answer differently each time.
        const type = filter(y);
        raw[y * (stride + 1)] = type;
        raw.set(filterRow(type, row, prior, channels), y * (stride + 1) + 1);
        prior = row;
    }
    return zlibPng(deflateSync(raw), width, height, { channels, chunks: options.chunks });
}

/** How {@link zlibPng} lays out a PNG around its zlib stream. */
export interface ZlibPngOptions {
    /** 3: RGB; 4: RGBA (default). */
    channels?:  3 | 4
    /** Chunks written between IHDR and IDAT. */
    chunks?:    readonly PngChunk[]
    /** The most bytes of the zlib stream an IDAT holds; default all of them, in one. */
    idatBytes?: number
}

/**
 * An 8-bit, non-interlaced PNG of `width × height` pixels whose image data
 * are the zlib stream `zlib`, cut into IDATs of `options.idatBytes`.
 */
export function zlibPng(zlib: Uint8Array, width: number, height: number, options: ZlibPngOptions = {}): Uint8Array<ArrayBuffer> {
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, width);
    view.setUint32(4, height);
    header.set([8, (options.channels ?? 4) === 4 ? 6 : 2, 0, 0, 0], 8);
    const idatBytes = Math.max(1, options.idatBytes ?? zlib.length);
    const idats: Uint8Array[] = [];
    for(let at = 0; at < zlib.length; at += idatBytes) {
        idats.push(chunk('IDAT', zlib.subarray(at, at + idatBytes)));
    }
    const parts = [
        new Uint8Array(SIGNATURE),
        chunk('IHDR', header),
        ...(options.chunks ?? []).map(extra => chunk(extra.type, extra.data)),
        ...idats,
        chunk('IEND', new Uint8Array(0)),
    ];
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for(const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

/**
 * The chunks a real Safari capture carries between `IHDR` and `IDAT`
 * (measured: `IHDR sRGB eXIf IDAT IEND`): `sRGB` (perceptual) and `eXIf` (a
 * big-endian TIFF header and an empty first directory).
 */
export const SAFARI_CAPTURE_CHUNKS: readonly PngChunk[] = [
    { type: 'sRGB', data: new Uint8Array([0]) },
    { type: 'eXIf', data: new Uint8Array([0x4D, 0x4D, 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]) },
];

/** The types of the chunks of the well-formed PNG `png`, in order. */
export function chunkTypes(png: Uint8Array): string[] {
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    const types: string[] = [];
    for(let at = SIGNATURE.length; at < png.length; at += 12 + view.getUint32(at)) {
        types.push(new TextDecoder().decode(png.subarray(at + 4, at + 8)));
    }
    return types;
}

/** A deterministic generator (xorshift32), so random inputs repeat. */
export function randomBytes(seed: number): (count: number) => Uint8Array {
    let state = seed >>> 0 || 1;
    return (count) => {
        const out = new Uint8Array(count);
        for(let i = 0; i < count; i++) {
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            out[i] = (state >>> 8) & 0xFF;
        }
        return out;
    };
}

/** A pixel over black: each channel times its alpha, `(c × a + 127) / 255`, opaque (`wasm/gif-encoder/src/rows.rs`). */
function overBlack(rgba: Uint8Array): Uint8Array {
    const out = new Uint8Array(rgba.length);
    for(let i = 0; i < rgba.length; i += 4) {
        const alpha = rgba[i + 3] ?? 0;
        for(let c = 0; c < 3; c++) {
            out[i + c] = Math.floor((((rgba[i + c] ?? 0) * alpha) + 127) / 255);
        }
        out[i + 3] = 255;
    }
    return out;
}

/**
 * What the capture pass makes of `rgba` (`width × height`, the PNG's pixels;
 * `channels` 3 drops their alpha): each pixel over black, then each output
 * pixel the mean of its `k × k` block, rounded half up.
 */
export function capturePassReference(rgba: Uint8Array, width: number, height: number, k: number, channels: 3 | 4 = 4): Uint8Array {
    const source = channels === 3 ? rgba.map((value, i) => (i % 4 === 3 ? 255 : value)) : rgba;
    const flat = overBlack(source);
    const outWidth = width / k;
    const out = new Uint8Array(outWidth * (height / k) * 4);
    for(let i = 0; i < out.length; i++) {
        const pixel = Math.floor(i / 4);
        out[i] = blockMean(flat, width, k, (pixel % outWidth) * k, Math.floor(pixel / outWidth) * k, i % 4);
    }
    return out;
}

/** Channel `c` of the `k × k` block of `rgba` (`width` wide) at (`left`, `top`): its mean, rounded half up. */
function blockMean(rgba: Uint8Array, width: number, k: number, left: number, top: number, c: number): number {
    let sum = 0;
    for(let dy = 0; dy < k; dy++) {
        for(let dx = 0; dx < k; dx++) {
            sum += rgba[((top + dy) * width + left + dx) * 4 + c] ?? 0;
        }
    }
    return Math.floor((sum + Math.floor(k * k / 2)) / (k * k));
}

/** The bounding rectangle of the pixels that differ between two RGBA images `width` wide, or `undefined`. */
export function changedRect(a: Uint8Array, b: Uint8Array, width: number): { left: number, top: number, width: number, height: number } | undefined {
    let [left, top, right, bottom] = [Infinity, Infinity, -1, -1];
    for(let i = 0; i < a.length; i += 4) {
        if(a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) {
            const x = (i / 4) % width;
            const y = Math.floor(i / 4 / width);
            [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)];
        }
    }
    return right < 0 ? undefined : { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/** The colour of `palette` (RGB) nearest to the pixel `rgb`: the least squared distance, the lowest index among equals. */
export function nearestColour(palette: Uint8Array, entries: number, rgb: readonly [number, number, number]): [number, number, number] {
    let best = Infinity;
    let at = 0;
    for(let i = 0; i < entries; i++) {
        const d = ((palette[i * 3] ?? 0) - rgb[0]) ** 2 + ((palette[i * 3 + 1] ?? 0) - rgb[1]) ** 2 + ((palette[i * 3 + 2] ?? 0) - rgb[2]) ** 2;
        if(d < best) {
            best = d;
            at = i;
        }
    }
    return [palette[at * 3] ?? 0, palette[at * 3 + 1] ?? 0, palette[at * 3 + 2] ?? 0];
}
