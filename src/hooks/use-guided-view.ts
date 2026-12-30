"use client"

// Guided view in the reader (v1.4.12-beta.066): where the reader is on a page, panel by panel.
//
// It asks for the panels of the page on screen and of the pages around it, and turns "next" and "back" into
// a step to another panel while the page has one left. Past either end they are the reader's own page turns,
// so finishing an issue, the next issue and saved progress stay as they are. The place on a page is kept
// here and nowhere else: a step saves nothing, and the reader's settings and page number don't change.
//
// Off (or with nothing known about a page), a page is one stop, the whole of it: next and back are the page
// turns they were given, and nothing is asked.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { panelStops, panelView, type PanelStop, type PanelView } from '@/lib/reader-panels';
import type { PageSize } from '@/lib/reader-zoom';
import type { PagePanelsPayload } from '@/types/api/reader-panels';

/** The pages asked about, from the one on screen: it, the next one, the one before (for Back), two more. */
const NEARBY = [0, 1, -1, 2, 3];
/** A page has to stay on screen this long before anything is asked: dragging the slider passes dozens. */
const ASK_AFTER_MS = 100;
/** The rest between two pages looked at ahead of time: the server has pages to send, and other work. */
const REST_MS = 250;
/** Files any page can be read from by itself. In a RAR or 7z a page can take unpacking all those before it, so
 *  only the pages nearby are asked about. */
const ANY_PAGE = /\.(cbz|zip|epub)$/i;

/** The last stop of a page, whichever that turns out to be: where Back lands before the page's panels are known. */
const LAST = -1;
const WHOLE_PAGE: PanelStop[] = [null];
const START = { visit: '', at: 0 };

// Page names repeat from file to file ("001.jpg"), so an answer belongs to a file and a page.
const keyOf = (filePath: string, page: string) => `${filePath}\n${page}`;

/** The engine's answer for a page, or null when there is none (it's down, or the reader is offline). */
async function askForPanels(filePath: string, page: string): Promise<PagePanelsPayload | null> {
    try {
        const res = await fetch(`/api/reader/panels?path=${encodeURIComponent(filePath)}&page=${encodeURIComponent(page)}`);
        if (!res.ok) return null;
        const found: PagePanelsPayload = await res.json();
        return found.failed || !Array.isArray(found.panels) ? null : found;
    } catch {
        return null;
    }
}

export interface GuidedViewInput {
    on: boolean;
    filePath: string | null;
    pages: string[];
    currentIndex: number;
    readingMode: string;
    /** Show the whole page before its first panel. */
    wholeFirst: boolean;
    /** The loaded images' own sizes, by page name. */
    pictures: Record<string, PageSize>;
    screen: PageSize;
    nextPage: () => void;
    prevPage: () => void;
    /** Called when next or back moves to another panel instead of turning the page. */
    onStep: () => void;
}

export interface GuidedView {
    /** Where the page goes on screen. Null while guided view is off, or the page's size isn't known yet. */
    view: PanelView | null;
    /** The panel on screen, counted from 1 in reading order. Null for a whole page. */
    panel: { number: number; of: number } | null;
    /** Whether next / back stay on this page. */
    hasNext: boolean;
    hasPrev: boolean;
    goForward: () => void;
    goBack: () => void;
}

export function useGuidedView({ on, filePath, pages, currentIndex, readingMode, wholeFirst, pictures, screen, nextPage, prevPage, onStep }: GuidedViewInput): GuidedView {
    const [answers, setAnswers] = useState<Record<string, PagePanelsPayload>>({});
    const asked = useRef(new Set<string>()); // answered, or on its way
    const missed = useRef(new Set<string>()); // no answer yet: asked about again only when the reader is near it

    useEffect(() => {
        if (!on || !filePath) return;
        let current = true;
        /** False when there's no answer: the page is shown whole. */
        const ask = async (page: string) => {
            const key = keyOf(filePath, page);
            if (asked.current.has(key)) return true;
            asked.current.add(key);
            const found = await askForPanels(filePath, page);
            if (found) setAnswers(prev => ({ ...prev, [key]: found }));
            else { asked.current.delete(key); missed.current.add(key); }
            return !!found;
        };
        const timer = setTimeout(async () => {
            // One at a time, the page on screen first: finding panels is work for the server, and the pages'
            // own images are loading too.
            for (const step of NEARBY) {
                const page = pages[currentIndex + step];
                if (!current) return;
                if (page) await ask(page);
            }
            // Then the rest of the issue, from here on (beta.068), so a jump finds its panels ready and reading on
            // without a connection keeps them. It ends when the reader closes, and at a page without an answer:
            // the engine may be down. The next page turn carries on past that page.
            if (!ANY_PAGE.test(filePath)) return;
            for (const page of [...pages.slice(currentIndex), ...pages.slice(0, currentIndex)]) {
                const key = keyOf(filePath, page);
                if (asked.current.has(key) || missed.current.has(key)) continue;
                await new Promise(rested => setTimeout(rested, REST_MS));
                if (!current || !await ask(page)) return;
            }
        }, ASK_AFTER_MS);
        return () => { current = false; clearTimeout(timer); };
    }, [on, filePath, pages, currentIndex]);

    // A place belongs to one visit to a page: arriving at a page any other way (slider, jump, next issue)
    // starts at its first stop, and so does changing the order the page is read in.
    const visitTo = useCallback((page: number) => `${filePath}\n${page}\n${readingMode}\n${wholeFirst}`, [filePath, readingMode, wholeFirst]);
    const visit = visitTo(currentIndex);
    const [place, setPlace] = useState(START);
    useEffect(() => {
        setPlace(prev => (!on ? START : prev.visit === visit ? prev : { visit, at: 0 }));
    }, [on, visit]);

    const page = pages[currentIndex];
    const found = on && filePath && page ? answers[keyOf(filePath, page)] : undefined;
    const picture = page ? pictures[page] : undefined;
    const stops = useMemo(
        () => (on ? panelStops(found, readingMode, { picture, wholeFirst }) : WHOLE_PAGE),
        [on, found, readingMode, picture, wholeFirst],
    );
    const lastStop = stops.length - 1;
    const at = place.visit !== visit ? 0 : place.at === LAST ? lastStop : Math.min(place.at, lastStop);

    const goForward = useCallback(() => {
        if (at < lastStop) { setPlace({ visit, at: at + 1 }); onStep(); }
        else nextPage();
    }, [at, lastStop, visit, nextPage, onStep]);

    const goBack = useCallback(() => {
        if (at > 0) {
            setPlace({ visit, at: at - 1 });
            onStep();
            return;
        }
        if (on && currentIndex > 0) setPlace({ visit: visitTo(currentIndex - 1), at: LAST });
        prevPage();
    }, [at, visit, on, currentIndex, visitTo, prevPage, onStep]);

    // A panel is placed by the size of the page it was found on, which is known before the image has loaded.
    const stop = stops[at];
    const pageSize = found && (stop || !picture) ? { w: found.width, h: found.height } : picture;
    const view = on && pageSize ? panelView(pageSize, screen, stop) : null;

    const wholeStops = stops[0] === null ? 1 : 0; // the whole page comes before its panels, if it's a stop at all
    const panel = stop ? { number: at + 1 - wholeStops, of: stops.length - wholeStops } : null;

    return { view, panel, hasNext: at < lastStop, hasPrev: at > 0, goForward, goBack };
}
