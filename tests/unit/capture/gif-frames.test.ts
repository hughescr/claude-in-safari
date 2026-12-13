import { describe, expect, it } from 'bun:test';
import { withImageFakes } from '../../helpers/image-fakes';
import { type FrameGeometry, defaultGifFramesApi, planFrameSize } from '@/extension/capture/gif-frames';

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

describe('defaultGifFramesApi', () => {
    const image = { png: new Uint8Array(0), size: { width: 300, height: 200 }, fit: { width: 300, height: 200 } };

    it('keep: decodes the data URL\'s base64 into bytes of their own, with no fetch and no image work', async () => {
        await withImageFakes({ bitmap: { width: 2000, height: 1600 } }, async (calls) => {
            const kept = await defaultGifFramesApi.keep('data:image/png;base64,AAECAw==');
            expect([...kept]).toEqual([0, 1, 2, 3]);
            expect(kept.byteOffset).toBe(0);
            expect(kept.buffer.byteLength).toBe(4);
            expect(calls.fetches).toEqual([]);
            expect(calls.bitmaps).toEqual([]);
            expect(calls.canvases).toEqual([]);
            expect(calls.readbacks).toBe(0);
        });
    });

    it('keep: fetches the data URL for its bytes in an engine without Uint8Array.fromBase64', async () => {
        const typedArray = Uint8Array as { fromBase64?: unknown };
        const saved = Object.getOwnPropertyDescriptor(typedArray, 'fromBase64');
        delete typedArray.fromBase64;
        try {
            await withImageFakes({ bitmap: { width: 2000, height: 1600 } }, async (calls) => {
                const kept = await defaultGifFramesApi.keep('data:image/png;base64,AAAA');
                expect([...kept]).toEqual([9, 9]);
                expect(calls.fetches).toEqual(['data:image/png;base64,AAAA']);
                expect(calls.bitmaps).toEqual([]);
            });
        } finally {
            if(saved !== undefined) {
                Object.defineProperty(typedArray, 'fromBase64', saved);
            }
        }
    });

    it('keep: fetches the data URL when Uint8Array.fromBase64 refuses its text (percent-escaped padding), and keeps the same bytes', async () => {
        const bytes = [0x89, 0x50, 0x4E, 0x47];
        const escaped = `data:image/png;base64,${Buffer.from(bytes).toString('base64').replaceAll('=', '%3D')}`;
        expect(escaped).toEndWith('%3D%3D');
        expect(() => Uint8Array.fromBase64(escaped.slice(escaped.indexOf(',') + 1))).toThrow();
        // The real fetch of a data URL: no network.
        const kept = await defaultGifFramesApi.keep(escaped);
        expect([...kept]).toEqual(bytes);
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
            const rgba = await defaultGifFramesApi.decode({ png: new Uint8Array(0), size: { width: 800, height: 400 }, fit: { width: 320, height: 160 } }, 320, 240);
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
