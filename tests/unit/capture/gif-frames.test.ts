import { describe, expect, it } from 'bun:test';
import { withImageFakes } from '../../helpers/image-fakes';
import {
    type FrameGeometry,
    type GifFrame,
    MAX_PALETTE_SAMPLE_FRAMES,
    defaultGifFramesApi,
    frameDelaysCs,
    insertFrame,
    paletteSampleIndices,
    planFrameSize
} from '@/extension/capture/gif-frames';

describe('frameDelaysCs', () => {
    it('shows each frame until the next was captured, and the last for the given time', () => {
        expect(frameDelaysCs([1000, 1200, 1400, 2400], 200)).toEqual([20, 20, 100, 20]);
    });

    it('rounds on one running clock, so rounding does not add up', () => {
        // 0, 205, 410, 615 ms → 0, 21 (20.5), 41, 62 (61.5) hundredths.
        expect(frameDelaysCs([0, 205, 410, 615], 200)).toEqual([21, 20, 21, 20]);
    });

    it('never writes a delay under 2 hundredths (browsers show those as 1/10 s)', () => {
        expect(frameDelaysCs([0, 5, 10], 0)).toEqual([2, 2, 2]);
    });

    it('keeps a long gap whole: the encoder continues a delay past one GIF frame\'s limit', () => {
        expect(frameDelaysCs([0, 1_000_000], 200)).toEqual([100_000, 20]);
        expect(frameDelaysCs([0, 1_300_000_000], 200)).toEqual([130_000_000, 20]);
    });

    it('handles one frame and none', () => {
        expect(frameDelaysCs([5000], 200)).toEqual([20]);
        expect(frameDelaysCs([], 200)).toEqual([]);
    });
});

describe('planFrameSize', () => {
    const capture = { width: 2000, height: 1600 };
    const viewport = { width: 1000, height: 800 };

    /** A viewport reader that counts its calls. */
    function reader(size: { width: number, height: number } | undefined): { read: () => Promise<typeof size>, calls: () => number } {
        let calls = 0;
        return {
            read: () => {
                calls += 1;
                return Promise.resolve(size);
            },
            calls: () => calls,
        };
    }

    it('fixes the GIF\'s size from the first capture\'s viewport and draws the capture at it', async () => {
        const geometry: FrameGeometry = {};
        expect(await planFrameSize(geometry, capture, reader(viewport).read)).toEqual(viewport);
        expect(geometry).toEqual({ gif: viewport, capture, target: viewport });
    });

    it('takes the capture\'s own size when the viewport\'s cannot be read, keeping the capture as it is', async () => {
        const geometry: FrameGeometry = {};
        expect(await planFrameSize(geometry, capture, reader(undefined).read)).toBeUndefined();
        expect(geometry.gif).toEqual(capture);
    });

    it('reads the viewport only when the capture\'s size is not the one before\'s', async () => {
        const geometry: FrameGeometry = {};
        const viewportReader = reader(viewport);
        for(let i = 0; i < 10; i++) {
            await planFrameSize(geometry, capture, viewportReader.read);
        }
        expect(viewportReader.calls()).toBe(1);
        await planFrameSize(geometry, { width: 1000, height: 800 }, reader({ width: 500, height: 400 }).read);
        expect(geometry.capture).toEqual({ width: 1000, height: 800 });
    });

    it('fits a capture of another size inside the GIF\'s size, and keeps it as captured when it already fits exactly', async () => {
        const geometry: FrameGeometry = { gif: viewport, capture, target: viewport };
        expect(await planFrameSize(geometry, { width: 1000, height: 1200 }, reader({ width: 500, height: 600 }).read)).toEqual({ width: 667, height: 800 });
        expect(await planFrameSize(geometry, viewport, reader(viewport).read)).toBeUndefined();
        expect(geometry.gif).toEqual(viewport);
    });

    it('keeps a capture whose size is unknown as it is, without reading the viewport', async () => {
        const geometry: FrameGeometry = {};
        const viewportReader = reader(viewport);
        expect(await planFrameSize(geometry, undefined, viewportReader.read)).toBeUndefined();
        expect(viewportReader.calls()).toBe(0);
        expect(geometry).toEqual({});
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
    const frame = (at: number): GifFrame => ({ at, png: new Blob([]), size: { width: 1, height: 1 }, fit: { width: 1, height: 1 } });

    it('appends in order and puts a frame that finished late back in its place', () => {
        const frames: GifFrame[] = [];
        for(const at of [100, 300, 200, 400, 50]) {
            insertFrame(frames, frame(at));
        }
        expect(frames.map(f => f.at)).toEqual([50, 100, 200, 300, 400]);
    });
});

describe('defaultGifFramesApi', () => {
    const image = { png: new Blob([]), size: { width: 300, height: 200 }, fit: { width: 300, height: 200 } };

    it('keep: turns the data URL into a PNG Blob by fetching it, and does no image work', async () => {
        await withImageFakes({ bitmap: { width: 2000, height: 1600 } }, async (calls) => {
            const kept = await defaultGifFramesApi.keep('data:image/png;base64,AAAA');
            expect(kept.size).toBe(2);
            expect(calls.fetches).toEqual(['data:image/png;base64,AAAA']);
            expect(calls.bitmaps).toEqual([]);
            expect(calls.canvases).toEqual([]);
            expect(calls.readbacks).toBe(0);
        });
    });

    it('decode: draws a frame at its fit size centred on a black canvas of the GIF\'s size, and returns its RGBA', async () => {
        await withImageFakes({ bitmap: { width: 300, height: 200 } }, async (calls) => {
            const rgba = await defaultGifFramesApi.decode(image, 320, 240);
            expect(rgba).toHaveLength(320 * 240 * 4);
            expect(calls.bitmaps).toEqual([{ source: 'blob', options: undefined }]);
            expect(calls.canvases).toEqual([[320, 240]]);
            expect(calls.fills).toEqual([[320, 240, '#000']]);
            expect(calls.draws).toEqual([{ from: 'bitmap', x: 10, y: 20, width: 300, height: 200 }]);
            expect(calls.closed).toBe(1);
        });
    });

    it('decode: scales a frame kept at device resolution to its fit size with canvas draws (the page has no resize-while-decoding)', async () => {
        await withImageFakes({ bitmap: { width: 800, height: 400 } }, async (calls) => {
            const rgba = await defaultGifFramesApi.decode({ png: new Blob([]), size: { width: 800, height: 400 }, fit: { width: 320, height: 160 } }, 320, 240);
            expect(rgba).toHaveLength(320 * 240 * 4);
            expect(calls.bitmaps).toEqual([{ source: 'blob', options: undefined }]);
            expect(calls.draws.at(-1)).toEqual({ from: 'canvas', x: 0, y: 40, width: 320, height: 160 });
            expect(calls.closed).toBe(1);
        });
    });

    it('decode: closes the bitmap when drawing fails', async () => {
        await withImageFakes({ bitmap: { width: 300, height: 200 }, noContext: true }, async (calls) => {
            await expect(defaultGifFramesApi.decode(image, 320, 240)).rejects.toThrow('2d context unavailable');
            expect(calls.closed).toBe(1);
        });
    });
});
