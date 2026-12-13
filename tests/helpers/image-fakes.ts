/**
 * Fakes for the image APIs the GIF code uses (`createImageBitmap`,
 * `OffscreenCanvas`, `fetch` of a data URL), installed on `globalThis` for the
 * length of a test body and recording what they were asked. Nothing decodes
 * or draws; a canvas reads back as bytes of 7.
 */

export interface ImageFakeOptions {
    /** The size `createImageBitmap` decodes a PNG `Blob` to. */
    bitmap:             { width: number, height: number }
    /** Whether `createImageBitmap` scales when it is given resize options (default true; false: it ignores them, as an engine without support). */
    honoursResize?:     boolean
    /** `createImageBitmap` of a `Blob` rejects. */
    decodeFails?:       boolean
    /** Globals that do not exist, as in a worker without them. */
    without?:           ('createImageBitmap' | 'OffscreenCanvas')[]
    /** `getContext('2d')` returns `null`. */
    noContext?:         boolean
    /** `getContext('2d')` throws. */
    contextThrows?:     boolean
    /** `createImageBitmap` of a canvas rejects (an engine that does not take a canvas as a source). */
    canvasSourceFails?: boolean
    /**
     * The pixels a canvas reads back after a bitmap was drawn on it: a function
     * of the bitmap's tag (the first byte of the `Blob` it was decoded from) and
     * the canvas size (default: bytes of 7).
     */
    pixelsFor?:         (tag: number, width: number, height: number) => Uint8Array
}

export interface DrawCall {
    from:   'bitmap' | 'canvas'
    x:      number
    y:      number
    width:  number
    height: number
}

export interface BitmapCall {
    source:  'blob' | 'canvas'
    options: unknown
}

export interface ImageCalls {
    /** Each `new OffscreenCanvas(width, height)`. */
    canvases:  [number, number][]
    draws:     DrawCall[]
    fills:     [number, number, string][]
    /** Each `createImageBitmap` call. */
    bitmaps:   BitmapCall[]
    /** Each `fetch` of a data URL. */
    fetches:   string[]
    /** How many bitmaps were closed. */
    closed:    number
    /** How many bitmaps `createImageBitmap` made. */
    made:      number
    /** How many `getImageData` reads. */
    readbacks: number
}

/** Run `body` with the fakes installed; the globals are restored however it ends. */
export async function withImageFakes<T>(options: ImageFakeOptions, body: (calls: ImageCalls) => Promise<T>): Promise<T> {
    const calls: ImageCalls = { canvases: [], draws: [], fills: [], bitmaps: [], fetches: [], closed: 0, made: 0, readbacks: 0 };

    class FakeCanvas {
        /** The tag of the last bitmap drawn on this canvas (a canvas drawn from passes its own on). */
        public tag = 0;

        public constructor(public readonly width: number, public readonly height: number) {
            calls.canvases.push([width, height]);
        }

        public getContext(): object | null {
            if(options.contextThrows === true) {
                throw new Error('no 2d context');
            }
            if(options.noContext === true) {
                return null;
            }
            const ctx = {
                fillStyle:             '',
                imageSmoothingEnabled: false,
                imageSmoothingQuality: 'low',
                fillRect:              (_x: number, _y: number, w: number, h: number) => {
                    calls.fills.push([w, h, ctx.fillStyle]);
                },
                drawImage: (source: { tag?: number }, x: number, y: number, w: number, h: number) => {
                    calls.draws.push({ from: source instanceof FakeCanvas ? 'canvas' : 'bitmap', x, y, width: w, height: h });
                    this.tag = source.tag ?? 0;
                },
                getImageData: (_x: number, _y: number, w: number, h: number) => {
                    calls.readbacks += 1;
                    const pixels = options.pixelsFor?.(this.tag, w, h);
                    return { data: pixels === undefined ? new Uint8ClampedArray(w * h * 4).fill(7) : new Uint8ClampedArray(pixels) };
                },
            };
            return ctx;
        }

        public convertToBlob(): Promise<Blob> {
            return Promise.resolve(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
        }
    }

    const fakeCreateImageBitmap = async (source: unknown, bitmapOptions?: { resizeWidth?: number, resizeHeight?: number }): Promise<unknown> => {
        const fromBlob = source instanceof Blob;
        calls.bitmaps.push({ source: fromBlob ? 'blob' : 'canvas', options: bitmapOptions });
        if(fromBlob && options.decodeFails === true) {
            throw new Error('the image could not be decoded');
        }
        if(!fromBlob && options.canvasSourceFails === true) {
            throw new Error('a canvas is not an image source');
        }
        const own = fromBlob ? options.bitmap : { width: (source as FakeCanvas).width, height: (source as FakeCanvas).height };
        const scaled = options.honoursResize !== false && bitmapOptions?.resizeWidth !== undefined && bitmapOptions.resizeHeight !== undefined;
        const tag = fromBlob ? new Uint8Array(await source.arrayBuffer())[0] ?? 0 : (source as FakeCanvas).tag;
        calls.made += 1;
        return {
            tag,
            width:  scaled ? bitmapOptions.resizeWidth : own.width,
            height: scaled ? bitmapOptions.resizeHeight : own.height,
            close:  () => {
                calls.closed += 1;
            },
        };
    };

    const root = globalThis as Record<string, unknown>;
    const keys = ['OffscreenCanvas', 'fetch', 'createImageBitmap'];
    const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(root, key)]));
    Object.assign(root, {
        OffscreenCanvas: FakeCanvas,
        fetch:           (url: string) => {
            calls.fetches.push(url);
            return Promise.resolve({
                blob:        () => Promise.resolve(new Blob([new Uint8Array([9, 9])], { type: 'image/png' })),
                arrayBuffer: () => Promise.resolve(new Uint8Array([9, 9]).buffer),
            });
        },
        createImageBitmap: fakeCreateImageBitmap,
    });
    for(const key of options.without ?? []) {
        delete root[key];
    }
    try {
        return await body(calls);
    } finally {
        for(const [key, descriptor] of saved) {
            if(descriptor === undefined) {
                delete root[key];
            } else {
                Object.defineProperty(root, key, descriptor);
            }
        }
    }
}
