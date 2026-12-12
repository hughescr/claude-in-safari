import { describe, expect, it } from 'bun:test';
import { withImageFakes } from '../../helpers/image-fakes';
import { centredOrigin, fitWithin, frameToRgba, sameSize } from '@/extension/capture/gif-pixels';

describe('sameSize', () => {
    it('compares both axes', () => {
        expect(sameSize({ width: 3, height: 4 }, { width: 3, height: 4 })).toBe(true);
        expect(sameSize({ width: 3, height: 4 }, { width: 4, height: 3 })).toBe(false);
        expect(sameSize({ width: 3, height: 4 }, { width: 3, height: 5 })).toBe(false);
    });
});

describe('fitWithin', () => {
    it('is the box itself for a size of the box\'s aspect, scaled up or down', () => {
        expect(fitWithin({ width: 500, height: 400 }, { width: 1000, height: 800 })).toEqual({ width: 1000, height: 800 });
        expect(fitWithin({ width: 4000, height: 3200 }, { width: 1000, height: 800 })).toEqual({ width: 1000, height: 800 });
        expect(fitWithin({ width: 1000, height: 800 }, { width: 1000, height: 800 })).toEqual({ width: 1000, height: 800 });
    });

    it('keeps the aspect, touching the box on one axis and never passing it on the other', () => {
        expect(fitWithin({ width: 500, height: 600 }, { width: 1000, height: 800 })).toEqual({ width: 667, height: 800 });
        expect(fitWithin({ width: 300, height: 100 }, { width: 1000, height: 800 })).toEqual({ width: 1000, height: 333 });
    });

    it('is at least one pixel on each axis', () => {
        expect(fitWithin({ width: 10_000, height: 1 }, { width: 100, height: 100 })).toEqual({ width: 100, height: 1 });
    });
});

describe('centredOrigin', () => {
    it('is the corner that centres a frame, rounding down, and 0 for a frame that fills the GIF', () => {
        expect(centredOrigin({ width: 300, height: 200 }, { width: 320, height: 240 })).toEqual({ x: 10, y: 20 });
        expect(centredOrigin({ width: 667, height: 800 }, { width: 1000, height: 800 })).toEqual({ x: 166, y: 0 });
        expect(centredOrigin({ width: 320, height: 240 }, { width: 320, height: 240 })).toEqual({ x: 0, y: 0 });
    });
});

describe('frameToRgba', () => {
    const gif = { width: 320, height: 240 };

    it('draws a bitmap already at its drawn size centred on a black canvas of the GIF\'s size, and reads the pixels back once', async () => {
        await withImageFakes({ bitmap: { width: 300, height: 200 } }, async (calls) => {
            const bitmap = await createImageBitmap(new Blob([]));
            const rgba = frameToRgba(bitmap, { width: 300, height: 200 }, gif);
            expect(rgba).toHaveLength(320 * 240 * 4);
            expect(calls.canvases).toEqual([[320, 240]]);
            expect(calls.fills).toEqual([[320, 240, '#000']]);
            expect(calls.draws).toEqual([{ from: 'bitmap', x: 10, y: 20, width: 300, height: 200 }]);
            expect(calls.readbacks).toBe(1);
        });
    });

    it('draws a frame of exactly the GIF\'s size over all of it', async () => {
        await withImageFakes({ bitmap: { width: 320, height: 240 } }, async (calls) => {
            frameToRgba(await createImageBitmap(new Blob([])), gif, gif);
            expect(calls.draws).toEqual([{ from: 'bitmap', x: 0, y: 0, width: 320, height: 240 }]);
        });
    });

    it('scales a bitmap that is not at its drawn size (halving first), then centres the result', async () => {
        await withImageFakes({ bitmap: { width: 800, height: 400 } }, async (calls) => {
            const rgba = frameToRgba(await createImageBitmap(new Blob([])), { width: 320, height: 160 }, gif);
            expect(rgba).toHaveLength(320 * 240 * 4);
            // One halving to 400 × 200, the final step to 320 × 160, then the GIF's canvas.
            expect(calls.canvases).toEqual([[400, 200], [320, 160], [320, 240]]);
            expect(calls.draws.at(-1)).toEqual({ from: 'canvas', x: 0, y: 40, width: 320, height: 160 });
        });
    });

    it('scales a bitmap smaller than its drawn size up in one step', async () => {
        await withImageFakes({ bitmap: { width: 100, height: 60 } }, async (calls) => {
            frameToRgba(await createImageBitmap(new Blob([])), { width: 200, height: 120 }, gif);
            expect(calls.canvases).toEqual([[200, 120], [320, 240]]);
            expect(calls.draws.at(-1)).toEqual({ from: 'canvas', x: 60, y: 60, width: 200, height: 120 });
        });
    });

    it('throws when the canvas has no 2d context', async () => {
        await withImageFakes({ bitmap: { width: 300, height: 200 }, noContext: true }, async () => {
            const bitmap = await createImageBitmap(new Blob([]));
            expect(() => frameToRgba(bitmap, { width: 300, height: 200 }, gif)).toThrow('2d context unavailable');
        });
    });
});
