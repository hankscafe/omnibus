// src/types/api/reader-panels.ts
//
// Guided view (beta.064): where a page's panels are, as the engine finds them (omnibus-engine/src/panels.rs).

/** A box as shares (0 to 1) of the page, so it fits the page at any size. */
export interface PanelBox { x: number; y: number; w: number; h: number }

/**
 * `panels`: two or more, with their boxes and both reading orders. The rest are shown whole: `single` is one
 * panel filling the page, `none` is no panels it's sure of, `skipped` is a strip or an outsize picture.
 */
export type PagePanelsKind = 'panels' | 'single' | 'none' | 'skipped';

/** GET /api/reader/panels?path=&page= */
export interface PagePanelsPayload {
    kind: PagePanelsKind;
    /** In left-to-right reading order. */
    panels: PanelBox[];
    /** Positions in `panels`, in the order they're read. */
    order: { ltr: number[]; rtl: number[] };
    /** The page's own size in pixels, not the size it's served at. */
    width: number;
    height: number;
    /** Why a page is shown whole. */
    why?: string;
    /** The finder's version. */
    v?: number;
    /** Kept from an earlier look, and how long this answer took the engine. */
    cached?: boolean;
    ms?: number;
    /** The engine couldn't say (it's down, older than this app, or can't read the page). Shown whole. */
    failed?: boolean;
}
