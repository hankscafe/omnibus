// src/lib/reader-zoom.ts
//
// v1.4.12-beta.060: the reader's zoom scales a page as one picture. It used to set only one side of the
// page - its height in vh, or its width in vw under Fit Width - and drop object-contain, while the base
// styles still cap an image's width at its container's. Past the screen's width the width was held and
// the height kept growing, so the page was pulled out of shape; and 110% of a page that Fit Screen had
// fitted by its width jumped to 110% of the screen's height. Now both sides come from one factor: the
// size the page has at 100% (what its fit setting shows) times the zoom.

export interface PageSize { w: number; h: number }

/** The gap between the two pages of a spread, in px: Tailwind's gap-2 (small) and gap-8 (large). */
export function spreadGapPx(spreadGap: string | undefined): number {
    return spreadGap === 'small' ? 8 : spreadGap === 'large' ? 32 : 0;
}

/**
 * The page's size at 100%, as the unzoomed reader shows it (its classes in reader/page.tsx):
 *  - screen: the whole page on screen (object-contain in the page's slot);
 *  - fit-height: the screen's height, but never wider than the page's slot (max-w-full / max-w-[50%]);
 *  - fit-width: the slot's width;
 *  - original: the image's own pixels.
 * A spread's two pages each get half the width, less the gap between them (fit-height: half the width,
 * as its max-w-[50%]).
 */
export function fittedPageSize(natural: PageSize, viewport: PageSize, scaleType: string, double: boolean, gapPx = 0): PageSize {
    if (!(natural.w > 0 && natural.h > 0 && viewport.w > 0 && viewport.h > 0)) return { w: 0, h: 0 };
    const slotW = double ? Math.max(1, (viewport.w - gapPx) / 2) : viewport.w;
    let scale: number;
    if (scaleType === 'original') {
        scale = 1;
    } else if (scaleType === 'fit-width') {
        scale = slotW / natural.w;
    } else if (scaleType === 'fit-height') {
        scale = Math.min(viewport.h / natural.h, (double ? viewport.w / 2 : viewport.w) / natural.w);
    } else {
        scale = Math.min(slotW / natural.w, viewport.h / natural.h);
    }
    return { w: natural.w * scale, h: natural.h * scale };
}

/** The page's size at `zoom` percent: its size at 100% times one factor, so its shape never changes. */
export function zoomedPageSize(natural: PageSize, viewport: PageSize, scaleType: string, double: boolean, zoom: number, gapPx = 0): PageSize {
    const fitted = fittedPageSize(natural, viewport, scaleType, double, gapPx);
    const factor = zoom / 100;
    return { w: fitted.w * factor, h: fitted.h * factor };
}
