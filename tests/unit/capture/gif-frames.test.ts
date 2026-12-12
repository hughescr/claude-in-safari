import { describe, expect, it } from 'bun:test';
import {
    type GifFrame,
    MAX_PALETTE_SAMPLE_FRAMES,
    defaultGifFramesApi,
    frameDelaysCs,
    insertFrame,
    paletteSampleIndices
} from '@/extension/capture/gif-frames';

/** A `data:image/png;base64,` URL whose header says `width` × `height` (enough for `pngDataUrlSize`). */
function pngDataUrl(width: number, height: number): string {
    const header = new Uint8Array(33);
    header.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(header.buffer).setUint32(16, width);
    new DataView(header.buffer).setUint32(20, height);
    return `data:image/png;base64,${Buffer.from(header).toString('base64')}`;
}

describe('frameDelaysCs', () => {
    it('shows each frame until the next was captured, and the last for the given time', () => {
        expect(frameDelaysCs([1000, 1200, 1400, 2400], 200)).toEqual([20, 20, 100, 20]);
    });

    it('rounds on one running clock, so rounding does not add up', () => {
        // 0, 205, 410, 615 ms → 0, 21 (20.5), 41, 62 (61.5) hundredths.
        expect(frameDelaysCs([0, 205, 410, 615], 200)).toEqual([21, 20, 21, 20]);
    });

    it('never writes a delay under 2 hundredths (browsers show those as 1/10 s), nor over 65,535', () => {
        expect(frameDelaysCs([0, 5, 10], 0)).toEqual([2, 2, 2]);
        expect(frameDelaysCs([0, 1_000_000], 200)).toEqual([65_535, 20]);
    });

    it('handles one frame and none', () => {
        expect(frameDelaysCs([5000], 200)).toEqual([20]);
        expect(frameDelaysCs([], 200)).toEqual([]);
    });
});

describe('paletteSampleIndices', () => {
    it('is every frame up to the limit', () => {
        expect(paletteSampleIndices(0)).toEqual([]);
        expect(paletteSampleIndices(1)).toEqual([0]);
        expect(paletteSampleIndices(3)).toEqual([0, 1, 2]);
        expect(paletteSampleIndices(MAX_PALETTE_SAMPLE_FRAMES)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    it('spreads the limit evenly from the first frame to the last', () => {
        expect(MAX_PALETTE_SAMPLE_FRAMES).toBe(8);
        expect(paletteSampleIndices(25)).toEqual([0, 3, 7, 10, 14, 17, 21, 24]);
        expect(paletteSampleIndices(6000)).toHaveLength(8);
        expect(paletteSampleIndices(6000).at(-1)).toBe(5999);
    });
});

describe('insertFrame', () => {
    const frame = (at: number): GifFrame => ({ at, png: new Blob([]), width: 1, height: 1 });

    it('appends in order and puts a frame that finished late back in its place', () => {
        const frames: GifFrame[] = [];
        for(const at of [100, 300, 200, 400, 50]) {
            insertFrame(frames, frame(at));
        }
        expect(frames.map(f => f.at)).toEqual([50, 100, 200, 300, 400]);
    });
});

interface Drawn {
    canvases: [number, number][]
    draws:    [number, number][]
    fills:    [number, number, string][]
    blobs:    [number, number][]
    closed:   number
}

/** Run `body` with fakes for the background page's image APIs, recording what they were asked. */
async function withImageFakes<T>(bitmap: { width: number, height: number }, body: (drawn: Drawn) => Promise<T>): Promise<T> {
    const drawn: Drawn = { canvases: [], draws: [], fills: [], blobs: [], closed: 0 };
    class FakeCanvas {
        public constructor(public readonly width: number, public readonly height: number) {
            drawn.canvases.push([width, height]);
        }

        public getContext(): object {
            const ctx = {
                fillStyle:             '',
                imageSmoothingEnabled: false,
                imageSmoothingQuality: 'low',
                fillRect:              (_x: number, _y: number, w: number, h: number) => {
                    drawn.fills.push([w, h, ctx.fillStyle]);
                },
                drawImage: (_source: unknown, _x: number, _y: number, w?: number, h?: number) => {
                    drawn.draws.push([w ?? bitmap.width, h ?? bitmap.height]);
                },
                getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(7) }),
            };
            return ctx;
        }

        public convertToBlob(): Promise<Blob> {
            drawn.blobs.push([this.width, this.height]);
            return Promise.resolve(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
        }
    }
    const root = globalThis as Record<string, unknown>;
    const keys = ['OffscreenCanvas', 'fetch', 'createImageBitmap'];
    const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(root, key)]));
    Object.assign(root, {
        OffscreenCanvas:   FakeCanvas,
        fetch:             () => Promise.resolve({ blob: () => Promise.resolve(new Blob([new Uint8Array([9, 9])])) }),
        createImageBitmap: () => Promise.resolve({
            ...bitmap,
            close: () => {
                drawn.closed += 1;
            },
        }),
    });
    try {
        return await body(drawn);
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

describe('defaultGifFramesApi', () => {
    it('keep: resamples a capture to the target and keeps it as a PNG blob of that size', async () => {
        await withImageFakes({ width: 2000, height: 1600 }, async (drawn) => {
            const kept = await defaultGifFramesApi.keep(pngDataUrl(2000, 1600), { width: 1000, height: 800 });
            expect({ width: kept.width, height: kept.height }).toEqual({ width: 1000, height: 800 });
            expect(kept.png.size).toBe(3);
            expect(drawn.blobs).toEqual([[1000, 800]]);
            expect(drawn.closed).toBe(1);
        });
    });

    it('keep: with no target, keeps the capture\'s own bytes at the size its header gives', async () => {
        await withImageFakes({ width: 2000, height: 1600 }, async (drawn) => {
            const kept = await defaultGifFramesApi.keep(pngDataUrl(2000, 1600), undefined);
            expect({ width: kept.width, height: kept.height, bytes: kept.png.size }).toEqual({ width: 2000, height: 1600, bytes: 2 });
            expect(drawn.canvases).toEqual([]);
        });
    });

    it('keep: with no target and an unreadable header, measures the decoded image', async () => {
        await withImageFakes({ width: 640, height: 480 }, async (drawn) => {
            const kept = await defaultGifFramesApi.keep('data:image/png;base64,AAAA', undefined);
            expect({ width: kept.width, height: kept.height }).toEqual({ width: 640, height: 480 });
            expect(drawn.closed).toBe(1);
        });
    });

    it('decode: draws the frame at the top left of a canvas of the GIF size filled black, and returns its RGBA', async () => {
        await withImageFakes({ width: 300, height: 200 }, async (drawn) => {
            const rgba = await defaultGifFramesApi.decode({ png: new Blob([]), width: 300, height: 200 }, 320, 240);
            expect(rgba).toHaveLength(320 * 240 * 4);
            expect(drawn.canvases).toEqual([[320, 240]]);
            expect(drawn.fills).toEqual([[320, 240, '#000']]);
            expect(drawn.draws).toEqual([[300, 200]]);
            expect(drawn.closed).toBe(1);
        });
    });
});
