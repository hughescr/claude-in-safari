/* eslint-disable no-bitwise -- GIF is a binary format: little-endian fields, packed flag bytes and LSB-first LZW codes */
/**
 * A small GIF decoder for tests: enough of GIF89a to check what the
 * `gif_creator` encoder writes — the logical screen, the global palette, the
 * NETSCAPE2.0 loop count, and every frame's rectangle, delay, transparency,
 * disposal and local colour table — and to composite the frames as a browser
 * shows them (disposal "keep": each frame is painted over the picture before
 * it, in its own colour table when it has one).
 */

/** One frame as written, and the picture after it is painted. */
export interface DecodedGifFrame {
    left:         number
    top:          number
    width:        number
    height:       number
    /** Hundredths of a second. */
    delayCs:      number
    transparent:  number | undefined
    disposal:     number
    /** Whether the frame carries a colour table of its own. */
    localPalette: boolean
    /** The colour table the frame's indices refer to (its own, else the global one): RGB. */
    palette:      Uint8Array
    /** The composited picture after this frame: RGB, logical-screen sized. */
    picture:      Uint8Array
}

export interface DecodedGif {
    version:     string
    width:       number
    height:      number
    /** Entries in the global colour table. */
    paletteSize: number
    /** The global colour table: RGB, `paletteSize` entries. */
    palette:     Uint8Array
    /** The NETSCAPE2.0 loop count (0: forever), or undefined without the extension. */
    loopCount:   number | undefined
    frames:      DecodedGifFrame[]
}

class Reader {
    public at = 0;

    public constructor(private readonly bytes: Uint8Array) {}

    public byte(): number {
        const value = this.bytes[this.at];
        if(value === undefined) {
            throw new RangeError(`GIF ends early at byte ${this.at.toString()}`);
        }
        this.at += 1;
        return value;
    }

    public u16(): number {
        return this.byte() | (this.byte() << 8);
    }

    public take(count: number): Uint8Array {
        if(this.at + count > this.bytes.length) {
            throw new RangeError('GIF ends early');
        }
        const out = this.bytes.subarray(this.at, this.at + count);
        this.at += count;
        return out;
    }

    /** Concatenated data sub-blocks up to the zero-length terminator. */
    public subBlocks(): Uint8Array {
        const parts: Uint8Array[] = [];
        for(let size = this.byte(); size !== 0; size = this.byte()) {
            parts.push(this.take(size));
        }
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let offset = 0;
        for(const part of parts) {
            out.set(part, offset);
            offset += part.length;
        }
        return out;
    }
}

/** LSB-first codes of a given width. */
class BitReader {
    #bit = 0;

    public constructor(private readonly data: Uint8Array) {}

    /** The next `width`-bit code, or undefined at the end of the data. */
    public read(width: number): number | undefined {
        if(this.#bit + width > this.data.length * 8) {
            return undefined;
        }
        let code = 0;
        for(let i = 0; i < width; i++, this.#bit++) {
            code |= (((this.data[this.#bit >> 3] ?? 0) >> (this.#bit & 7)) & 1) << i;
        }
        return code;
    }

    /** Whether nothing is left but zero bits padding the last byte read. */
    public atPaddedEnd(): boolean {
        const used = Math.ceil(this.#bit / 8);
        const pad = this.#bit & 7;
        return used === this.data.length && (pad === 0 || ((this.data[used - 1] ?? 0) >> pad) === 0);
    }
}

/** The most entries a GIF code table holds (12-bit codes). */
const MAX_CODES = 4096;

/** The LZW string table: the codes seen so far and the code width. */
class LzwTable {
    public codeSize = 0;
    #entries:  number[][] = [];
    #previous: number[] | undefined;

    public constructor(private readonly minCodeSize: number) {
        this.reset();
    }

    public reset(): void {
        const clear = 1 << this.minCodeSize;
        this.#entries = Array.from({ length: clear + 2 }, (_, i) => (i < clear ? [i] : []));
        this.codeSize = this.minCodeSize + 1;
        this.#previous = undefined;
    }

    /**
     * The indices `code` stands for, adding the table entry it implies. A code
     * past the table's next one, or that next one (a string its own first index
     * ends, `KwKwK`) with no code before it since a clear, is refused.
     */
    public next(code: number): number[] {
        const previous = this.#previous;
        const next = this.#entries.length;
        const known = code < next ? this.#entries[code] : undefined;
        if(code > next || (known === undefined && previous === undefined)) {
            throw new RangeError(`LZW code ${code.toString()} past the table's next code ${next.toString()}`);
        }
        const entry = known ?? [...previous ?? [], previous?.[0] ?? 0];
        if(previous !== undefined && next < MAX_CODES) {
            this.#entries.push([...previous, entry[0] ?? 0]);
            if(this.#entries.length === 1 << this.codeSize && this.codeSize < 12) {
                this.codeSize += 1;
            }
        }
        this.#previous = entry;
        return entry;
    }
}

/**
 * LZW-decode `data` (minimum code size `minCodeSize`, 2 to 8) into `pixelCount`
 * palette indices, strictly: the codes must end with the end-of-information
 * code, hold exactly `pixelCount` indices (none beyond the image) and be
 * followed by nothing but the zero bits padding their last byte.
 */
function lzwDecode(data: Uint8Array, minCodeSize: number, pixelCount: number): Uint8Array {
    if(minCodeSize < 2 || minCodeSize > 8) {
        throw new RangeError(`LZW minimum code size ${minCodeSize.toString()} is outside 2 to 8`);
    }
    const clear = 1 << minCodeSize;
    const out = new Uint8Array(pixelCount);
    const table = new LzwTable(minCodeSize);
    const bits = new BitReader(data);
    let written = 0;
    for(let code = bits.read(table.codeSize); code !== clear + 1; code = bits.read(table.codeSize)) {
        if(code === undefined) {
            throw new RangeError(`LZW data end with no end-of-information code, after ${written.toString()} of ${pixelCount.toString()} pixels`);
        }
        if(code === clear) {
            table.reset();
            continue;
        }
        const entry = table.next(code);
        if(written + entry.length > pixelCount) {
            throw new RangeError(`LZW data hold pixels beyond the image's ${pixelCount.toString()}`);
        }
        out.set(entry, written);
        written += entry.length;
    }
    if(written !== pixelCount) {
        throw new RangeError(`LZW data held ${written.toString()} of ${pixelCount.toString()} pixels`);
    }
    if(!bits.atPaddedEnd()) {
        throw new RangeError('LZW data go on after the end-of-information code');
    }
    return out;
}

interface Control {
    delayCs:     number
    transparent: number | undefined
    disposal:    number
}

function readExtension(reader: Reader, gif: DecodedGif): Control | undefined {
    const label = reader.byte();
    const body = reader.subBlocks();
    if(label === 0xF9) {
        const packed = body[0] ?? 0;
        return {
            disposal:    (packed >> 2) & 0x07,
            delayCs:     (body[1] ?? 0) | ((body[2] ?? 0) << 8),
            transparent: (packed & 1) === 1 ? body[3] : undefined,
        };
    }
    if(label === 0xFF && new TextDecoder().decode(body.subarray(0, 11)) === 'NETSCAPE2.0') {
        gif.loopCount = (body[12] ?? 0) | ((body[13] ?? 0) << 8);
    }
    return undefined;
}

/** Read one image block (with its local colour table, if it has one) and paint it over `picture`. */
function readImage(reader: Reader, gif: DecodedGif, globalPalette: Uint8Array, picture: Uint8Array, control: Control | undefined): DecodedGifFrame {
    const left = reader.u16();
    const top = reader.u16();
    const width = reader.u16();
    const height = reader.u16();
    const packed = reader.byte();
    if((packed & 0x40) !== 0) {
        throw new RangeError('interlacing is not expected');
    }
    const localPalette = (packed & 0x80) !== 0;
    const palette = localPalette ? reader.take((2 << (packed & 0x07)) * 3) : globalPalette;
    const minCodeSize = reader.byte();
    const indices = lzwDecode(reader.subBlocks(), minCodeSize, width * height);
    const transparent = control?.transparent;
    const entries = palette.length / 3;
    for(const [i, index] of indices.entries()) {
        if(index !== transparent) {
            if(index >= entries) {
                throw new RangeError(`colour index ${index.toString()} is past the colour table's ${entries.toString()} entries`);
            }
            const x = left + (i % width);
            const y = top + Math.floor(i / width);
            picture.set(palette.subarray(index * 3, index * 3 + 3), (y * gif.width + x) * 3);
        }
    }
    return {
        left,
        top,
        width,
        height,
        delayCs:  control?.delayCs ?? 0,
        transparent,
        disposal: control?.disposal ?? 0,
        localPalette,
        palette,
        picture:  Uint8Array.from(picture),
    };
}

/** Decode `bytes`; throws on anything this decoder does not understand. */
export function decodeGif(bytes: Uint8Array): DecodedGif {
    const reader = new Reader(bytes);
    const version = new TextDecoder().decode(reader.take(6));
    const width = reader.u16();
    const height = reader.u16();
    const packed = reader.byte();
    reader.take(2); // background colour index, pixel aspect ratio
    const paletteSize = (packed & 0x80) === 0 ? 0 : 2 << (packed & 0x07);
    const palette = reader.take(paletteSize * 3);
    const gif: DecodedGif = { version, width, height, paletteSize, palette, loopCount: undefined, frames: [] };
    const picture = new Uint8Array(width * height * 3);
    let control: Control | undefined;
    for(let block = reader.byte(); block !== 0x3B; block = reader.byte()) {
        if(block === 0x21) {
            control = readExtension(reader, gif) ?? control;
        } else if(block === 0x2C) {
            gif.frames.push(readImage(reader, gif, palette, picture, control));
            control = undefined;
        } else {
            throw new RangeError(`unknown GIF block 0x${block.toString(16)}`);
        }
    }
    return gif;
}

/**
 * The mean per-channel difference between an RGB picture and an RGBA image
 * of the same size: a palette of 255 colours misses a smooth gradient's
 * colours by a few levels each.
 */
export function meanChannelError(picture: Uint8Array, rgba: Uint8Array): number {
    let total = 0;
    for(let p = 0, q = 0; p < picture.length; p += 3, q += 4) {
        for(let c = 0; c < 3; c++) {
            total += Math.abs((picture[p + c] ?? 0) - (rgba[q + c] ?? 0));
        }
    }
    return picture.length === 0 ? Number.POSITIVE_INFINITY : total / picture.length;
}
