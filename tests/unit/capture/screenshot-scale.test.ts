/**
 * Tests of the capture-size arithmetic for `computer`'s `screenshot` and
 * `zoom` (`src/extension/capture/screenshot-scale.ts`): the size read from a
 * PNG header, the scale of a capture of a viewport, when a screenshot is
 * resampled, and the zoom region mapping. All sizes are fake: no image is
 * decoded.
 */
import { describe, expect, it } from 'bun:test';
import { pngDataUrlOfSize } from '../../helpers/png-data-url';
import {
    captureScale,
    pngDataUrlSize,
    resizeToPng,
    returnedImageScale,
    scaleRegion,
    screenshotResizeTarget,
    zoomScale
} from '@/extension/capture/screenshot-scale';

describe('pngDataUrlSize', () => {
    it('reads the size from the IHDR chunk', () => {
        expect(pngDataUrlSize(pngDataUrlOfSize(2046, 1600))).toEqual({ width: 2046, height: 1600 });
        expect(pngDataUrlSize(pngDataUrlOfSize(70_000, 3, 'AAAA'))).toEqual({ width: 70_000, height: 3 });
    });

    it('is undefined for anything that is not a PNG data URL with a header', () => {
        expect(pngDataUrlSize('data:image/png;base64,AAA')).toBeUndefined();
        expect(pngDataUrlSize('data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD')).toBeUndefined();
        expect(pngDataUrlSize('not a url')).toBeUndefined();
        expect(pngDataUrlSize(`data:image/png;base64,${'A'.repeat(40)}`)).toBeUndefined();
        expect(pngDataUrlSize('data:image/png;base64,!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!')).toBeUndefined();
    });

    it('is undefined for a zero size', () => {
        expect(pngDataUrlSize(pngDataUrlOfSize(0, 100))).toBeUndefined();
        expect(pngDataUrlSize(pngDataUrlOfSize(100, 0))).toBeUndefined();
    });
});

describe('captureScale', () => {
    it('is the per-axis ratio of capture to viewport', () => {
        expect(captureScale({ width: 2000, height: 1600 }, { width: 1000, height: 800 })).toEqual({ x: 2, y: 2 });
        expect(captureScale({ width: 1000, height: 800 }, { width: 1000, height: 800 })).toEqual({ x: 1, y: 1 });
        expect(captureScale({ width: 3000, height: 2400 }, { width: 1000, height: 800 })).toEqual({ x: 3, y: 3 });
    });

    it('tolerates the rounding of an odd viewport size', () => {
        const scale = captureScale({ width: 2047, height: 1400 }, { width: 1023, height: 700 });
        expect(scale?.x).toBeCloseTo(2.001, 3);
        expect(scale?.y).toBe(2);
    });

    it('is undefined when the aspect differs by more than rounding', () => {
        expect(captureScale({ width: 2000, height: 1400 }, { width: 1000, height: 1000 })).toBeUndefined();
        expect(captureScale({ width: 2000, height: 1500 }, { width: 1000, height: 700 })).toBeUndefined();
    });
});

describe('screenshotResizeTarget', () => {
    const viewport = { width: 1000, height: 800 };

    it('is the viewport size for a 2× capture', () => {
        expect(screenshotResizeTarget({ width: 2000, height: 1600 }, viewport)).toEqual(viewport);
    });

    it('is the viewport size for a 3× capture', () => {
        expect(screenshotResizeTarget({ width: 3000, height: 2400 }, viewport)).toEqual(viewport);
    });

    it('is the viewport size for a capture rounded off an odd viewport', () => {
        expect(screenshotResizeTarget({ width: 2047, height: 1400 }, { width: 1023, height: 700 }))
            .toEqual({ width: 1023, height: 700 });
    });

    it('is undefined for a capture already the viewport size', () => {
        expect(screenshotResizeTarget({ width: 1000, height: 800 }, viewport)).toBeUndefined();
    });

    it('is undefined when either size is unknown or unusable', () => {
        expect(screenshotResizeTarget(undefined, viewport)).toBeUndefined();
        expect(screenshotResizeTarget({ width: 2000, height: 1600 }, undefined)).toBeUndefined();
        expect(screenshotResizeTarget({ width: 2000, height: 1600 }, { width: 0, height: 800 })).toBeUndefined();
        expect(screenshotResizeTarget({ width: 2000, height: 1600 }, { width: Number.NaN, height: 800 })).toBeUndefined();
    });

    it('is undefined, never a distortion, for a capture of a different aspect', () => {
        expect(screenshotResizeTarget({ width: 2000, height: 1400 }, viewport)).toBeUndefined();
        expect(screenshotResizeTarget({ width: 1000, height: 1000 }, viewport)).toBeUndefined();
    });
});

describe('zoomScale', () => {
    const viewport = { width: 1000, height: 800 };

    it('is the measured scale of the capture', () => {
        expect(zoomScale({ width: 2000, height: 1600 }, viewport)).toEqual({ x: 2, y: 2 });
        expect(zoomScale({ width: 1000, height: 800 }, viewport)).toEqual({ x: 1, y: 1 });
        expect(zoomScale({ width: 3000, height: 2400 }, viewport)).toEqual({ x: 3, y: 3 });
    });

    it('is 1 when either size is unknown', () => {
        expect(zoomScale(undefined, viewport)).toEqual({ x: 1, y: 1 });
        expect(zoomScale({ width: 2000, height: 1600 }, undefined)).toEqual({ x: 1, y: 1 });
    });

    it('is one width-based ratio for a capture of a different aspect', () => {
        expect(zoomScale({ width: 2000, height: 1400 }, viewport)).toEqual({ x: 2, y: 2 });
    });
});

describe('scaleRegion', () => {
    it('multiplies each axis by its scale', () => {
        expect(scaleRegion([10, 20, 110, 220], { x: 1, y: 1 })).toEqual([10, 20, 110, 220]);
        expect(scaleRegion([10, 20, 110, 220], { x: 2, y: 2 })).toEqual([20, 40, 220, 440]);
        expect(scaleRegion([0, 0, 100, 200], { x: 1.5, y: 3 })).toEqual([0, 0, 150, 600]);
    });

    it('keeps an inverted region inverted (normalizeCropRect sorts later)', () => {
        expect(scaleRegion([110, 220, 10, 20], { x: 2, y: 2 })).toEqual([220, 440, 20, 40]);
    });
});

describe('returnedImageScale', () => {
    const viewport = { width: 1000, height: 800 };

    it('is undefined for an image at the viewport size: nothing to say', () => {
        expect(returnedImageScale({ width: 1000, height: 800 }, viewport)).toBeUndefined();
    });

    it('is the image\'s pixels per CSS pixel (width over width) for any other size', () => {
        expect(returnedImageScale({ width: 2000, height: 1600 }, viewport)).toBe(2);
        expect(returnedImageScale({ width: 2000, height: 1400 }, viewport)).toBe(2);
        expect(returnedImageScale({ width: 500, height: 400 }, viewport)).toBe(0.5);
    });

    it('is null when the image\'s or the viewport\'s size is unknown or unusable', () => {
        expect(returnedImageScale(undefined, viewport)).toBeNull();
        expect(returnedImageScale({ width: 2000, height: 1600 }, undefined)).toBeNull();
        expect(returnedImageScale({ width: 2000, height: 1600 }, { width: 0, height: 800 })).toBeNull();
        expect(returnedImageScale({ width: Number.NaN, height: 1600 }, viewport)).toBeNull();
    });
});

describe('resizeToPng', () => {
    interface FakeSize { width: number, height: number }

    /** Canvases drawn and encoded, as `[width, height]` in order, with fakes standing for the browser's image APIs. */
    async function resizeWithFakes(from: FakeSize, to: FakeSize): Promise<{ drawn: [number, number][], dataUrl: string, converted: [number, number][], closed: number }> {
        const drawn: [number, number][] = [];
        const converted: [number, number][] = [];
        const bitmap = {
            ...from,
            closed: 0,
            close:  () => {
                bitmap.closed += 1;
            },
        };
        class FakeCanvas {
            public constructor(public readonly width: number, public readonly height: number) {}

            public getContext(): { drawImage: (source: unknown, x: number, y: number, w: number, h: number) => void, imageSmoothingEnabled: boolean, imageSmoothingQuality: string } {
                return {
                    imageSmoothingEnabled: false,
                    imageSmoothingQuality: 'low',
                    drawImage:             (_source, _x, _y, w, h) => {
                        drawn.push([w, h]);
                    },
                };
            }

            public convertToBlob(): Promise<{ arrayBuffer: () => Promise<ArrayBuffer> }> {
                converted.push([this.width, this.height]);
                return Promise.resolve({ arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3, 4]).buffer) });
            }
        }
        const root = globalThis as Record<string, unknown>;
        const keys = ['OffscreenCanvas', 'fetch', 'createImageBitmap'];
        const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(root, key)]));
        Object.assign(root, {
            OffscreenCanvas:   FakeCanvas,
            fetch:             () => Promise.resolve({ blob: () => Promise.resolve({}) }),
            createImageBitmap: () => Promise.resolve(bitmap),
        });
        try {
            const { dataUrl } = await resizeToPng('data:image/png;base64,AAAA', to.width, to.height);
            return { drawn, dataUrl, converted, closed: bitmap.closed };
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

    it('draws once for a reduction under 2×, and encodes that canvas', async () => {
        const { drawn, dataUrl, converted, closed } = await resizeWithFakes({ width: 1500, height: 1200 }, { width: 1000, height: 800 });

        expect(drawn).toEqual([[1000, 800]]);
        expect(converted).toEqual([[1000, 800]]);
        expect(dataUrl).toBe('data:image/png;base64,AQIDBA==');
        // The decoded capture is released once drawn.
        expect(closed).toBe(1);
    });

    it('halves repeatedly and encodes the canvas a halving reached the exact size with, with no further draw', async () => {
        // 4000 → 2000 → 1000: the last halving lands on the target.
        const { drawn, converted } = await resizeWithFakes({ width: 4000, height: 3200 }, { width: 1000, height: 800 });

        expect(drawn).toEqual([[2000, 1600], [1000, 800]]);
        expect(converted).toEqual([[1000, 800]]);
    });

    it('makes the final step to the exact size when the halvings stop short of it', async () => {
        const { drawn, converted } = await resizeWithFakes({ width: 3000, height: 2400 }, { width: 1000, height: 800 });

        expect(drawn).toEqual([[1500, 1200], [1000, 800]]);
        expect(converted).toEqual([[1000, 800]]);
    });
});
