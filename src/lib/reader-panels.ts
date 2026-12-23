// src/lib/reader-panels.ts
//
// Guided view's maths (v1.4.12-beta.065). The engine says where a page's panels are, as shares of the page,
// with both reading orders (types/api/reader-panels.ts). Here that becomes what the reader needs: the stops
// to make on a page, and for each stop the page's size and place on the screen.
//
// A stop is a panel, or null for the whole page. Every page has at least one, so turning is a step along the
// list and, past either end of it, a page turn. Whatever isn't certain - no answer from the engine, one that
// doesn't add up, a picture that isn't the page the engine looked at - is the whole page.
import type { PageSize } from '@/lib/reader-zoom';
import type { PanelBox, PagePanelsPayload } from '@/types/api/reader-panels';

export type PanelStop = PanelBox | null;

/** Space left around a panel, as a share of the screen on each side. */
export const PANEL_MARGIN = 0.02;
/** A panel is shown at most this many times the size it has with the whole page on screen: past that, a small one is soft. */
export const MAX_PANEL_ZOOM = 4;

/** The engine rounds to four places, so a box may pass the page's edge by a hair; by more, it isn't a box on this page. */
const SLACK = 0.001;

function onPage(b: PanelBox | undefined): PanelBox | null {
    if (!b || ![b.x, b.y, b.w, b.h].every(Number.isFinite)) return null;
    if (!(b.w > 0 && b.h > 0) || b.x < -SLACK || b.y < -SLACK || b.x + b.w > 1 + SLACK || b.y + b.h > 1 + SLACK) return null;
    if (b.x >= 0 && b.y >= 0 && b.x + b.w <= 1 && b.y + b.h <= 1) return b;
    const x = Math.max(0, b.x), y = Math.max(0, b.y);
    return { x, y, w: Math.min(1, b.x + b.w) - x, h: Math.min(1, b.y + b.h) - y };
}

/**
 * Whether the picture on screen is the page the boxes were measured on. A served page is that page made
 * narrower, its height rounded down to a pixel. One with its margins trimmed (Auto-Crop, or a page saved
 * offline with it on) has another shape, and boxes would land beside the panels.
 */
export function isSamePage(page: PageSize, picture: PageSize): boolean {
    if (!(page.w > 0 && page.h > 0 && picture.w > 0 && picture.h > 0)) return false;
    return Math.abs(page.h * (picture.w / page.w) - picture.h) < 2;
}

/**
 * The stops to make on a page, in reading order: right to left for `rtl`, otherwise left to right.
 *  - `picture`: the loaded image's own size, once known, to check the boxes belong to it.
 *  - `wholeFirst`: show the whole page before its first panel.
 */
export function panelStops(
    found: PagePanelsPayload | null | undefined,
    readingMode: string,
    { picture, wholeFirst = false }: { picture?: PageSize; wholeFirst?: boolean } = {},
): PanelStop[] {
    const whole: PanelStop[] = [null];
    if (!found || found.kind !== 'panels' || readingMode === 'webtoon') return whole;
    if (picture && !isSamePage({ w: found.width, h: found.height }, picture)) return whole;
    const order = readingMode === 'rtl' ? found.order.rtl : found.order.ltr;
    // Every panel once: an order that skips or repeats one would cost the reader their place.
    if (order.length < 2 || order.length !== found.panels.length || new Set(order).size !== order.length) return whole;
    const stops = order.map(i => onPage(found.panels[i]));
    if (stops.some(s => s === null)) return whole;
    return wholeFirst ? [null, ...stops] : stops;
}

export interface PanelView {
    /** The page's size on screen, in px. */
    page: PageSize;
    /** How far to move the page from the middle of the screen, in px. */
    dx: number;
    dy: number;
    /** The panel's size on screen; it's in the middle. Null for the whole page. */
    panel: PageSize | null;
}

/**
 * Where to put a page, centred on the screen before it's moved, so that a stop fills the screen as far as its
 * shape allows. Never smaller than the whole page on screen. Null while a size isn't known.
 */
export function panelView(page: PageSize, screen: PageSize, stop: PanelStop): PanelView | null {
    if (!(page.w > 0 && page.h > 0 && screen.w > 0 && screen.h > 0)) return null;
    const fit = Math.min(screen.w / page.w, screen.h / page.h);
    if (!stop) return { page: { w: page.w * fit, h: page.h * fit }, dx: 0, dy: 0, panel: null };
    const room = 1 - 2 * PANEL_MARGIN;
    const fill = Math.min((screen.w * room) / (stop.w * page.w), (screen.h * room) / (stop.h * page.h));
    const scale = Math.max(fit, Math.min(fill, fit * MAX_PANEL_ZOOM));
    const w = page.w * scale, h = page.h * scale;
    return {
        page: { w, h },
        dx: (0.5 - (stop.x + stop.w / 2)) * w,
        dy: (0.5 - (stop.y + stop.h / 2)) * h,
        panel: { w: stop.w * w, h: stop.h * h },
    };
}
