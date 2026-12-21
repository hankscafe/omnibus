// __tests__/lib/reader-zoom.test.ts
//
// v1.4.12-beta.060: the reader zooms a page as one picture - both sides from its size at 100% (what its
// fit setting shows) times the zoom, so its shape never changes.
import { describe, it, expect } from 'vitest';
import { fittedPageSize, zoomedPageSize, spreadGapPx } from '@/lib/reader-zoom';

const PORTRAIT = { w: 1000, h: 1500 };
const SPREAD = { w: 3000, h: 1500 };
const SCREEN = { w: 1600, h: 900 };
/** Sizes are exact ratios, so a few compare to floating-point precision. */
const expectSize = (got: { w: number; h: number }, want: { w: number; h: number }) => {
    expect(got.w).toBeCloseTo(want.w, 9);
    expect(got.h).toBeCloseTo(want.h, 9);
};

describe('fittedPageSize: the page at 100%, as each fit setting shows it', () => {
    it('Fit Screen shows the whole page: by its height on a wide screen, by its width for a spread', () => {
        expect(fittedPageSize(PORTRAIT, SCREEN, 'screen', false)).toEqual({ w: 600, h: 900 });
        expect(fittedPageSize(SPREAD, SCREEN, 'screen', false)).toEqual({ w: 1600, h: 800 });
    });

    it('Fit Height fills the height but is never wider than the screen', () => {
        expect(fittedPageSize(PORTRAIT, SCREEN, 'fit-height', false)).toEqual({ w: 600, h: 900 });
        expect(fittedPageSize(SPREAD, SCREEN, 'fit-height', false)).toEqual({ w: 1600, h: 800 });
    });

    it('Fit Width fills the width', () => {
        expect(fittedPageSize(PORTRAIT, SCREEN, 'fit-width', false)).toEqual({ w: 1600, h: 2400 });
    });

    it('Original is the image\'s own pixels', () => {
        expect(fittedPageSize(PORTRAIT, SCREEN, 'original', false)).toEqual(PORTRAIT);
        expect(fittedPageSize(PORTRAIT, SCREEN, 'original', true)).toEqual(PORTRAIT);
    });

    it('a spread\'s pages each get half the width, less the gap (Fit Height: half, as its max-w-[50%])', () => {
        expect(fittedPageSize(PORTRAIT, SCREEN, 'fit-width', true, 32)).toEqual({ w: 784, h: 1176 });
        expectSize(fittedPageSize(SPREAD, SCREEN, 'screen', true, 8), { w: 796, h: 398 });
        expect(fittedPageSize(SPREAD, SCREEN, 'fit-height', true, 32)).toEqual({ w: 800, h: 400 });
    });

    it('is nothing until both the page and the screen have a size', () => {
        expect(fittedPageSize({ w: 0, h: 1500 }, SCREEN, 'screen', false)).toEqual({ w: 0, h: 0 });
        expect(fittedPageSize(PORTRAIT, { w: 0, h: 0 }, 'fit-width', false)).toEqual({ w: 0, h: 0 });
        // Even the settings that don't measure the screen: Original, and Fit Width before the height is read.
        expect(fittedPageSize(PORTRAIT, { w: 0, h: 0 }, 'original', false)).toEqual({ w: 0, h: 0 });
        expect(fittedPageSize(PORTRAIT, { w: 1600, h: 0 }, 'fit-width', false)).toEqual({ w: 0, h: 0 });
    });

    it('reads an unknown fit setting as Fit Screen', () => {
        expect(fittedPageSize(SPREAD, SCREEN, 'bogus', false)).toEqual(fittedPageSize(SPREAD, SCREEN, 'screen', false));
    });
});

describe('zoomedPageSize: one factor for both sides', () => {
    it('is the size at 100% times the zoom', () => {
        expect(zoomedPageSize(PORTRAIT, SCREEN, 'fit-height', false, 200)).toEqual({ w: 1200, h: 1800 });
        expect(zoomedPageSize(PORTRAIT, SCREEN, 'fit-width', false, 150)).toEqual({ w: 2400, h: 3600 });
        expect(zoomedPageSize(PORTRAIT, SCREEN, 'original', false, 50)).toEqual({ w: 500, h: 750 });
        expect(zoomedPageSize(PORTRAIT, SCREEN, 'screen', false, 100)).toEqual(fittedPageSize(PORTRAIT, SCREEN, 'screen', false));
    });

    it('zooms a spread Fit Screen showed by its width from that width - not from the screen\'s height', () => {
        // Before beta.060, 110% was 110vh tall: 990 px, a jump from the 800 px it showed at 100%.
        expectSize(zoomedPageSize(SPREAD, SCREEN, 'screen', false, 110), { w: 1760, h: 880 });
    });

    it('never changes the page\'s shape, whatever the setting, layout or zoom', () => {
        for (const page of [PORTRAIT, SPREAD, { w: 800, h: 12000 }]) {
            for (const scale of ['screen', 'fit-height', 'fit-width', 'original']) {
                for (const double of [false, true]) {
                    for (const zoom of [50, 90, 110, 200, 300]) {
                        const z = zoomedPageSize(page, SCREEN, scale, double, zoom, 8);
                        expect(z.w / z.h).toBeCloseTo(page.w / page.h, 9);
                    }
                }
            }
        }
    });
});

describe('spreadGapPx', () => {
    it('matches the reader\'s gap classes', () => {
        expect(spreadGapPx('small')).toBe(8);
        expect(spreadGapPx('large')).toBe(32);
        expect(spreadGapPx('none')).toBe(0);
        expect(spreadGapPx(undefined)).toBe(0);
    });
});
