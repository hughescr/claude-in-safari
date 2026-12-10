/**
 * Minimal PNG decoder for the capture tests (`computer` screenshot / zoom).
 *
 * The tests must prove WHAT was captured — the right size (viewport or region
 * × devicePixelRatio) and the right pixels (the right tab, the right region)
 * — not just that some PNG came back. This decodes the PNGs WebKit produces
 * (`captureVisibleTab`, `OffscreenCanvas.convertToBlob`): non-interlaced,
 * 8- or 16-bit, truecolour (RGB) or truecolour with alpha (RGBA). Anything
 * else throws rather than guessing.
 *
 * Built-ins only: `node:zlib` inflates the concatenated IDAT stream.
 */

import { inflateSync } from 'node:zlib';

/** The eight-byte PNG signature. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] as const;

/** Channels per pixel for the colour types this decoder supports. */
const CHANNELS_BY_COLOUR_TYPE: ReadonlyMap<number, number> = new Map([
    [2, 3], // truecolour
    [6, 4], // truecolour with alpha
]);

/** An RGBA pixel, each channel 0-255 (16-bit samples keep their high byte). */
export interface Rgba {
    r: number
    g: number
    b: number
    a: number
}

/** A decoded PNG: its size and a pixel reader. */
export interface DecodedPng {
    width:  number
    height: number
    /** The pixel at (`x`, `y`), in image pixels from the top-left. */
    pixel:  (x: number, y: number) => Rgba
}

/** The image header fields the decoder needs. */
interface Header {
    width:     number
    height:    number
    bitDepth:  number
    colorType: number
    interlace: number
}

/** True when `bytes` starts with the PNG signature. */
export function hasPngSignature(bytes: Uint8Array): boolean {
    return PNG_SIGNATURE.every((value, index) => bytes[index] === value);
}

/** Read a big-endian unsigned 32-bit integer at `offset`. */
function readU32(bytes: Uint8Array, offset: number): number {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset);
}

/** Parse the chunk stream: the IHDR fields and the concatenated IDAT data. */
function readChunks(bytes: Uint8Array): { header: Header, idat: Uint8Array } {
    if(!hasPngSignature(bytes)) {
        throw new Error('not a PNG: bad signature');
    }
    let header: Header | undefined;
    const idatParts: Uint8Array[] = [];
    let offset = PNG_SIGNATURE.length;
    let type = '';
    while(type !== 'IEND' && offset + 8 <= bytes.length) {
        const length = readU32(bytes, offset);
        type = String.fromCodePoint(...bytes.subarray(offset + 4, offset + 8));
        const data = bytes.subarray(offset + 8, offset + 8 + length);
        if(type === 'IHDR') {
            header = {
                width:     readU32(data, 0),
                height:    readU32(data, 4),
                bitDepth:  data[8] ?? 0,
                colorType: data[9] ?? 0,
                interlace: data[12] ?? 0,
            };
        } else if(type === 'IDAT') {
            idatParts.push(data);
        }
        // length + type + data + CRC
        offset += 12 + length;
    }
    if(header === undefined) {
        throw new Error('not a PNG: no IHDR chunk');
    }
    return { header, idat: Buffer.concat(idatParts) };
}

/** The Paeth predictor (PNG spec §9.4). */
function paeth(left: number, up: number, upLeft: number): number {
    const estimate = left + up - upLeft;
    const dLeft = Math.abs(estimate - left);
    const dUp = Math.abs(estimate - up);
    const dUpLeft = Math.abs(estimate - upLeft);
    if(dLeft <= dUp && dLeft <= dUpLeft) {
        return left;
    }
    return dUp <= dUpLeft ? up : upLeft;
}

/** The predictor a filter type adds back to each byte. */
function predictor(filter: number, left: number, up: number, upLeft: number): number {
    switch(filter) {
        case 0: {
            return 0;
        }
        case 1: {
            return left;
        }
        case 2: {
            return up;
        }
        case 3: {
            return Math.floor((left + up) / 2);
        }
        case 4: {
            return paeth(left, up, upLeft);
        }
        default: {
            throw new Error(`PNG: unknown filter type ${filter.toString()}`);
        }
    }
}

/**
 * Reverse one scanline's filter in place. `row` is the filtered line (without
 * its filter byte), `prior` the previous unfiltered line (zeros for the
 * first), `bpp` the bytes per complete pixel.
 */
function unfilterRow(filter: number, row: Uint8Array, prior: Uint8Array, bpp: number): void {
    for(let i = 0; i < row.length; i += 1) {
        const left = i >= bpp ? (row[i - bpp] ?? 0) : 0;
        const up = prior[i] ?? 0;
        const upLeft = i >= bpp ? (prior[i - bpp] ?? 0) : 0;
        // eslint-disable-next-line no-bitwise -- PNG filter arithmetic is modulo 256 by definition
        row[i] = ((row[i] ?? 0) + predictor(filter, left, up, upLeft)) & 0xFF;
    }
}

/** Check the header describes a layout this decoder supports; return channels per pixel. */
function supportedChannels(header: Header): number {
    const channels = CHANNELS_BY_COLOUR_TYPE.get(header.colorType);
    if(channels === undefined) {
        throw new Error(`PNG: unsupported colour type ${header.colorType.toString()}`);
    }
    if(header.bitDepth !== 8 && header.bitDepth !== 16) {
        throw new Error(`PNG: unsupported bit depth ${header.bitDepth.toString()}`);
    }
    if(header.interlace !== 0) {
        throw new Error('PNG: interlaced images are not supported');
    }
    return channels;
}

/** Decode a PNG (see the module header for the supported subset). */
export function decodePng(bytes: Uint8Array): DecodedPng {
    const { header, idat } = readChunks(bytes);
    const channels = supportedChannels(header);
    const bytesPerSample = header.bitDepth / 8;
    const bpp = channels * bytesPerSample;
    const stride = header.width * bpp;
    const raw = inflateSync(idat);
    if(raw.length < header.height * (stride + 1)) {
        throw new Error(`PNG: image data too short (${raw.length.toString()} bytes for ${header.width.toString()}x${header.height.toString()})`);
    }
    const pixels = new Uint8Array(header.height * stride);
    let prior = new Uint8Array(stride);
    for(let y = 0; y < header.height; y += 1) {
        const start = y * (stride + 1);
        const row = pixels.subarray(y * stride, (y + 1) * stride);
        row.set(raw.subarray(start + 1, start + 1 + stride));
        unfilterRow(raw[start] ?? 0, row, prior, bpp);
        prior = row;
    }
    const sample = (offset: number): number => pixels[offset] ?? 0;
    return {
        width:  header.width,
        height: header.height,
        pixel:  (x, y) => {
            if(x < 0 || y < 0 || x >= header.width || y >= header.height) {
                throw new RangeError(`PNG pixel (${x.toString()}, ${y.toString()}) outside ${header.width.toString()}x${header.height.toString()}`);
            }
            const base = (y * stride) + (x * bpp);
            return {
                r: sample(base),
                g: sample(base + bytesPerSample),
                b: sample(base + (2 * bytesPerSample)),
                a: channels === 4 ? sample(base + (3 * bytesPerSample)) : 255,
            };
        },
    };
}

/** The colours the /swatch fixture paints, by name. */
export type SwatchColour = 'red' | 'blue';

/**
 * Classify a pixel as one of the /swatch colours, or `'other'`. Tolerant of
 * colour management (a captured sRGB #ff0000 can come back as a Display-P3
 * value such as (234, 51, 35)): the named channel must dominate (> 150) and
 * the other two stay low (< 140).
 */
export function classifySwatch(px: Rgba): SwatchColour | 'other' {
    if(px.r > 150 && px.g < 140 && px.b < 140) {
        return 'red';
    }
    if(px.b > 150 && px.r < 140 && px.g < 140) {
        return 'blue';
    }
    return 'other';
}
