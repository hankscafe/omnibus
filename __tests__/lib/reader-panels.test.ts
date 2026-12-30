// __tests__/lib/reader-panels.test.ts
//
// v1.4.12-beta.065 (guided view): the stops to make on a page, and where each one puts the page on screen.
import { describe, it, expect } from 'vitest';
import { panelStops, panelView, isSamePage, PANEL_MARGIN, MAX_PANEL_ZOOM } from '@/lib/reader-panels';
import type { PagePanelsPayload, PanelBox } from '@/types/api/reader-panels';

// Two panels over a wide one. Right to left the top two swap.
const A: PanelBox = { x: 0.05, y: 0.04, w: 0.42, h: 0.44 };
const B: PanelBox = { x: 0.53, y: 0.04, w: 0.42, h: 0.44 };
const C: PanelBox = { x: 0.05, y: 0.52, w: 0.9, h: 0.44 };
const PAGE: PagePanelsPayload = { kind: 'panels', panels: [A, B, C], order: { ltr: [0, 1, 2], rtl: [1, 0, 2] }, width: 2000, height: 3000 };

describe('panelStops', () => {
    it('reads a comic left to right and a manga right to left', () => {
        expect(panelStops(PAGE, 'ltr')).toEqual([A, B, C]);
        expect(panelStops(PAGE, 'rtl')).toEqual([B, A, C]);
    });

    it('stops at the whole page first only when asked', () => {
        expect(panelStops(PAGE, 'rtl', { wholeFirst: true })).toEqual([null, B, A, C]);
        // A page shown whole is one stop, not two.
        expect(panelStops({ ...PAGE, kind: 'single' }, 'ltr', { wholeFirst: true })).toEqual([null]);
    });

    it.each([
        ['nothing known yet', undefined],
        ['no answer', null],
        ['a splash page', { ...PAGE, kind: 'single', panels: [], order: { ltr: [], rtl: [] } }],
        ['a strip', { ...PAGE, kind: 'skipped' }],
        ['a failed look', { kind: 'none', panels: [], order: { ltr: [], rtl: [] }, width: 0, height: 0, failed: true }],
        ['one panel', { ...PAGE, panels: [A], order: { ltr: [0], rtl: [0] } }],
        ['a panel left out', { ...PAGE, order: { ltr: [0, 1], rtl: [1, 0] } }],
        ['a panel twice', { ...PAGE, order: { ltr: [0, 1, 1], rtl: [1, 1, 0] } }],
        ['a panel that is not there', { ...PAGE, order: { ltr: [0, 1, 3], rtl: [3, 1, 0] } }],
        ['a box off the page', { ...PAGE, panels: [A, B, { ...C, w: 1.2 }] }],
        ['a box before the page', { ...PAGE, panels: [A, B, { ...C, y: -0.1 }] }],
        ['an empty box', { ...PAGE, panels: [A, B, { ...C, h: 0 }] }],
        ['a box with no number', { ...PAGE, panels: [A, B, { ...C, x: NaN }] }],
    ] as [string, PagePanelsPayload | null | undefined][])('shows the page whole for %s', (_what, found) => {
        expect(panelStops(found, 'ltr')).toEqual([null]);
        expect(panelStops(found, 'rtl')).toEqual([null]);
    });

    it('has no panels to stop at in a webtoon', () => {
        expect(panelStops(PAGE, 'webtoon')).toEqual([null]);
    });

    it("takes a box over the edge by the engine's rounding, and trims it to the page", () => {
        const [stop] = panelStops({ ...PAGE, panels: [{ x: -0.0001, y: 0, w: 0.5001, h: 1.0001 }, B, C] }, 'ltr');
        expect(stop).toEqual({ x: 0, y: 0, w: 0.5, h: 1 });
    });

    it('shows the page whole when the picture on screen is not the page the panels were found on', () => {
        expect(panelStops(PAGE, 'ltr', { picture: { w: 1600, h: 2400 } })).toEqual([A, B, C]);
        expect(panelStops(PAGE, 'ltr', { picture: { w: 1600, h: 2360 } })).toEqual([null]);
    });
});

describe('isSamePage', () => {
    it('knows a page made narrower, its height rounded down', () => {
        expect(isSamePage({ w: 1988, h: 3056 }, { w: 1600, h: Math.floor((3056 * 1600) / 1988) })).toBe(true);
        expect(isSamePage({ w: 900, h: 1400 }, { w: 900, h: 1400 })).toBe(true);
    });

    it('tells a trimmed page, even a slightly trimmed one', () => {
        expect(isSamePage({ w: 1988, h: 3056 }, { w: 1600, h: 2450 })).toBe(false);
        expect(isSamePage({ w: 1988, h: 3056 }, { w: 1600, h: 2465 })).toBe(false);
    });

    it('is never sure of a size that is not known', () => {
        expect(isSamePage({ w: 0, h: 0 }, { w: 1600, h: 2400 })).toBe(false);
        expect(isSamePage({ w: 1600, h: 2400 }, { w: 0, h: 0 })).toBe(false);
    });
});

describe('panelView', () => {
    const page = { w: 1600, h: 2400 };
    const SCREENS = [{ w: 1920, h: 1080 }, { w: 390, h: 844 }, { w: 844, h: 390 }];
    /** Where a point of the page (as shares of it) is on the screen, from the view alone. */
    const at = (v: NonNullable<ReturnType<typeof panelView>>, screen: { w: number; h: number }, x: number, y: number) =>
        ({ x: screen.w / 2 + v.dx + (x - 0.5) * v.page.w, y: screen.h / 2 + v.dy + (y - 0.5) * v.page.h });

    it.each(SCREENS)('puts each panel whole and in the middle of a $w x $h screen, clear of its edges', screen => {
        for (const box of [A, B, C]) {
            const v = panelView(page, screen, box)!;
            const from = at(v, screen, box.x, box.y), to = at(v, screen, box.x + box.w, box.y + box.h);
            expect((from.x + to.x) / 2).toBeCloseTo(screen.w / 2, 6);
            expect((from.y + to.y) / 2).toBeCloseTo(screen.h / 2, 6);
            expect(from.x).toBeGreaterThanOrEqual(screen.w * PANEL_MARGIN - 1e-6);
            expect(from.y).toBeGreaterThanOrEqual(screen.h * PANEL_MARGIN - 1e-6);
            expect(v.panel!.w).toBeCloseTo(to.x - from.x, 6);
            expect(v.panel!.h).toBeCloseTo(to.y - from.y, 6);
            // It fills the screen one way, and the page keeps its shape.
            expect(Math.max(v.panel!.w / screen.w, v.panel!.h / screen.h)).toBeCloseTo(1 - 2 * PANEL_MARGIN, 6);
            expect(v.page.w / v.page.h).toBeCloseTo(page.w / page.h, 9);
        }
    });

    it('shows the whole page as Fit Screen does, unmoved', () => {
        expect(panelView(page, { w: 1920, h: 1080 }, null)).toEqual({ page: { w: 720, h: 1080 }, dx: 0, dy: 0, panel: null });
        expect(panelView(page, { w: 390, h: 844 }, null)).toEqual({ page: { w: 390, h: 585 }, dx: 0, dy: 0, panel: null });
    });

    it('never shows a panel smaller than it is on the whole page', () => {
        // Nearly the page's own width: the margins would make it smaller than Fit Screen already shows it.
        const v = panelView(page, { w: 390, h: 844 }, { x: 0, y: 0.3, w: 1, h: 0.2 })!;
        expect(v.page).toEqual({ w: 390, h: 585 });
    });

    it('stops enlarging a tiny panel', () => {
        const v = panelView(page, { w: 1920, h: 1080 }, { x: 0.4, y: 0.4, w: 0.06, h: 0.06 })!;
        expect(v.page).toEqual({ w: 720 * MAX_PANEL_ZOOM, h: 1080 * MAX_PANEL_ZOOM });
    });

    it('waits until both sizes are known', () => {
        expect(panelView({ w: 0, h: 0 }, { w: 1920, h: 1080 }, A)).toBeNull();
        expect(panelView(page, { w: 0, h: 0 }, null)).toBeNull();
    });
});
