// @vitest-environment jsdom
// v1.4.12-beta.066: guided view in the reader. One panel at a time in reading order, a page turn past the
// page's last one, and everything about pages (progress, finishing, the next issue, bookmarks) as it was.
// Off, the reader asks for no panels and draws and turns pages as before.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stubFetchRouter, ok, err } from '../../helpers/fetch';
import type { PagePanelsPayload, PanelBox } from '@/types/api/reader-panels';

const nav = vi.hoisted(() => {
    const router = { back: vi.fn(), replace: vi.fn(), push: vi.fn() };
    return { params: '', router, replace: router.replace, toast: vi.fn() };
});
vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(nav.params),
    useRouter: () => nav.router,
}));
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: nav.toast }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { role: 'USER' } } }) }));
vi.mock('localforage', () => ({ default: { getItem: vi.fn(), setItem: vi.fn() } }));
global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }; // a menu makes one with `new`
window.HTMLElement.prototype.scrollIntoView = vi.fn();
window.HTMLElement.prototype.hasPointerCapture = vi.fn();
window.HTMLElement.prototype.releasePointerCapture = vi.fn();

import ReaderPage from '@/app/reader/page';

const SCREEN = { w: 1024, h: 768 };
const PAGE = { w: 2000, h: 3000 };
const WHOLE_W = 512; // the page above, whole on that screen: 512 x 768

// Two panels over a wide one; right to left the top two swap. D over E is another page's layout.
const A: PanelBox = { x: 0.05, y: 0.04, w: 0.42, h: 0.44 };
const B: PanelBox = { x: 0.53, y: 0.04, w: 0.42, h: 0.44 };
const C: PanelBox = { x: 0.05, y: 0.52, w: 0.9, h: 0.44 };
const D: PanelBox = { x: 0.1, y: 0.05, w: 0.8, h: 0.3 };
const E: PanelBox = { x: 0.1, y: 0.4, w: 0.8, h: 0.55 };
const BOXES: Record<string, PanelBox> = { A, B, C, D, E };
const reply = (panels: PanelBox[], order: PagePanelsPayload['order']): PagePanelsPayload =>
    ({ kind: 'panels', panels, order, width: PAGE.w, height: PAGE.h });
const THREE = reply([A, B, C], { ltr: [0, 1, 2], rtl: [1, 0, 2] });
const TWO = reply([D, E], { ltr: [0, 1], rtl: [0, 1] });
const SPLASH: PagePanelsPayload = { kind: 'single', panels: [], order: { ltr: [], rtl: [] }, width: PAGE.w, height: PAGE.h };

const SERIES = '/comics/Batman';
const file = (name: string) => `${SERIES}/${name}`;
const url = (name: string) => `?path=${encodeURIComponent(file(name))}&series=${encodeURIComponent(SERIES)}`;

let pagesOf: Record<string, string[]>;
let panelsOf: Record<string, Record<string, PagePanelsPayload | (() => Promise<unknown>)>>;
let saved: Record<string, unknown> | null;
let isManga = false;
let progressPosts: Record<string, unknown>[];
let prefPosts: { settings: Record<string, unknown> }[];
let asked: string[]; // the panel requests, as "001.cbz p1.jpg"
let atOnce = 0, mostAtOnce = 0;

beforeEach(() => {
    pagesOf = { [file('001.cbz')]: ['p1.jpg', 'p2.jpg', 'p3.jpg', 'p4.jpg', 'p5.jpg'] };
    panelsOf = { [file('001.cbz')]: { 'p1.jpg': THREE, 'p2.jpg': SPLASH, 'p3.jpg': TWO, 'p4.jpg': THREE, 'p5.jpg': TWO } };
    saved = { guidedView: true };
    isManga = false;
    progressPosts = [];
    prefPosts = [];
    asked = [];
    atOnce = 0;
    mostAtOnce = 0;
    nav.params = url('001.cbz');
    nav.replace.mockReset();
    nav.toast.mockReset();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: SCREEN.w });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: SCREEN.h });
    const query = (u: string, name: string) => new URL(u, 'http://x').searchParams.get(name) ?? '';
    stubFetchRouter([
        ['/api/reader/pages', (u: string) => ok({ pages: pagesOf[query(u, 'path')] })],
        ['/api/reader/panels', async (u: string) => {
            const path = query(u, 'path'), page = query(u, 'page');
            asked.push(`${path.split('/').pop()} ${page}`);
            mostAtOnce = Math.max(mostAtOnce, ++atOnce);
            try {
                await new Promise(r => setTimeout(r, 1));
                const answer = panelsOf[path]?.[page];
                return typeof answer === 'function' ? await answer() : answer ? await ok(answer) : await err(404);
            } finally { atOnce--; }
        }],
        ['/api/progress/bookmarks', () => ok({ bookmarks: [] })],
        ['/api/progress', (_u: string, init?: RequestInit) => {
            if (init?.method === 'POST') progressPosts.push(JSON.parse(String(init.body)));
            return ok({ currentPage: 0, isCompleted: false, issueId: 'issue-1' });
        }],
        ['/api/library/series', () => ok({
            id: 's-1', isManga, mangaType: null,
            downloadedIssues: Object.keys(pagesOf).map((fullPath, i) => ({ fullPath, name: `Batman #${i + 1}`, parsedNum: i + 1, isAnnual: false })),
        })],
        ['/api/reader/preferences', (_u: string, init?: RequestInit) => {
            if (init?.method === 'POST') { prefPosts.push(JSON.parse(String(init.body))); return ok({ success: true }); }
            return ok({ settings: saved });
        }],
    ]);
});
afterEach(() => vi.unstubAllGlobals());

// In short waits: React holds back what a timer sets until the act() it fired in is over, and the timers that starts.
const settle = async (ms: number) => {
    const until = Date.now() + ms;
    do await act(async () => { await new Promise(r => setTimeout(r, 25)); }); while (Date.now() < until);
};
// The page the reader is on: the first of the two in a spread.
const img = () => screen.getAllByAltText(/^Page \d+$/)[0] as HTMLImageElement;
const page = () => img().alt;
const press = (key: string, target: Element | Window = window) => fireEvent.keyDown(target, { key });
const slider = () => screen.getAllByRole('slider', { hidden: true })[0] as HTMLInputElement;
const canvas = () => img().parentElement!.parentElement!;
const light = () => screen.queryByTestId('panel-light');
const loadAs = (w: number, h: number) => {
    Object.defineProperty(img(), 'naturalWidth', { configurable: true, value: w });
    Object.defineProperty(img(), 'naturalHeight', { configurable: true, value: h });
    fireEvent.load(img());
};

/** What the reader is looking at: the box whose middle is at the middle of the screen, or the whole page. */
const seen = () => {
    const { width, height, transform } = img().style;
    if (!width) return img().className.includes('w-full h-full object-contain') ? 'whole (size unknown)' : 'not guided';
    const w = parseFloat(width), h = parseFloat(height);
    expect(w / h).toBeCloseTo(PAGE.w / PAGE.h, 1);
    const [dx, dy] = transform.match(/-?[\d.]+(?=px)/g)!.map(Number);
    if (Math.abs(w - WHOLE_W) < 0.1 && dx === 0 && dy === 0) return 'whole';
    const hit = Object.entries(BOXES).filter(([, b]) =>
        Math.abs((b.x + b.w / 2 - 0.5) * w + dx) < 0.1 && Math.abs((b.y + b.h / 2 - 0.5) * h + dy) < 0.1);
    return hit.map(([name]) => name).join('') || 'nothing';
};
const at = () => `${page()} ${seen()}`;
// The keys are bound again just after the page is drawn, so a press right then would still go to the old handler.
const lands = async (where: string) => {
    await waitFor(() => expect(at()).toBe(where));
    await settle(1);
};

const open = async (first = 'Page 1 A') => {
    const view = render(<ReaderPage />);
    await lands(first);
    return view;
};
const openSettings = async () => {
    fireEvent.click(screen.getByTitle('Reader Settings'));
    await screen.findByText('Mark Issue as Completed');
};
const closeSettings = async () => {
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('Mark Issue as Completed')).not.toBeInTheDocument());
};
const toggle = (name: string) => fireEvent.click(screen.getByRole('switch', { name }));

describe('Guided view: panel by panel (beta.066)', () => {
    it('steps through a page in reading order, then turns it, and stops once at a page without panels', async () => {
        await open('Page 1 A');
        await settle(200); // the pages ahead are known by the time they're reached
        const path = [];
        for (let i = 0; i < 6; i++) { press('ArrowRight'); await settle(5); path.push(at()); }
        expect(path).toEqual(['Page 1 B', 'Page 1 C', 'Page 2 whole', 'Page 3 D', 'Page 3 E', 'Page 4 A']);
    });

    it('reads a manga right to left: the left arrow is next, and the right-hand panel comes first', async () => {
        isManga = true;
        await open('Page 1 B');
        press('ArrowLeft');
        await lands('Page 1 A');
        press('ArrowRight');
        await lands('Page 1 B');
    });

    it("goes back to the previous page's last panel", async () => {
        nav.params = `${url('001.cbz')}&page=3`;
        await open('Page 4 A');
        await settle(200);
        press('ArrowLeft');
        await lands('Page 3 E');
        press('ArrowLeft');
        await lands('Page 3 D');
        press('ArrowLeft');
        await lands('Page 2 whole');
        press('ArrowLeft'); // page 1 wasn't asked about when page 4 was open
        await lands('Page 1 C');
    });

    it('lands on the last panel even when the previous page is only answered after going back', async () => {
        let answer: () => void = () => {};
        panelsOf[file('001.cbz')]['p3.jpg'] = () => new Promise(r => { answer = () => r(ok(TWO)); });
        nav.params = `${url('001.cbz')}&page=3`;
        await open('Page 4 A');
        await settle(200);
        press('ArrowLeft');
        await settle(20);
        expect(page()).toBe('Page 3');
        expect(seen()).toBe('whole (size unknown)');
        await act(async () => { answer(); });
        await lands('Page 3 E');
    });

    it('shows the whole page first when asked to', async () => {
        saved = { guidedView: true, guidedWholeFirst: true };
        await open('Page 1 whole');
        press('ArrowRight');
        await lands('Page 1 A');
        press('ArrowLeft');
        await lands('Page 1 whole');
    });

    it('steps with the tap zones, a swipe and the arrows in the bottom bar', async () => {
        await open('Page 1 A');
        fireEvent.click(screen.getByLabelText('Next panel'));
        await lands('Page 1 B');
        fireEvent.click(screen.getByLabelText('Previous panel'));
        await lands('Page 1 A');

        const swipe = (from: number, to: number) => {
            fireEvent.touchStart(canvas(), { touches: [{}], changedTouches: [{ screenX: from, screenY: 0 }] });
            fireEvent.touchMove(canvas(), { touches: [{}], changedTouches: [{ screenX: to, screenY: 0 }] });
            fireEvent.touchEnd(canvas(), { touches: [], changedTouches: [{ screenX: to, screenY: 0 }] });
        };
        swipe(300, 100);
        await lands('Page 1 B');
        swipe(100, 300);
        await lands('Page 1 A');

        const arrow = (icon: string) => document.querySelector(`.lucide-chevron-${icon}`)!.closest('button')!;
        expect(arrow('left')).toBeDisabled(); // the first panel of the first page
        fireEvent.click(arrow('right'));
        await lands('Page 1 B');
        expect(arrow('left')).toBeEnabled();
        fireEvent.click(arrow('left'));
        await lands('Page 1 A');
    });

    it('names the zones for what they do: a panel, or a page', async () => {
        await open('Page 1 A');
        expect(screen.getByLabelText('Previous page')).toBeInTheDocument();
        press('ArrowRight');
        press('ArrowRight');
        await lands('Page 1 C');
        expect(screen.getByLabelText('Next page')).toBeInTheDocument();
        expect(screen.getByLabelText('Previous panel')).toBeInTheDocument();
    });

    it('starts at the first panel wherever a page is jumped to, a page left at its last one too', async () => {
        await open('Page 1 A');
        await settle(200);
        press('ArrowRight');
        press('ArrowRight');
        await lands('Page 1 C');
        fireEvent.change(slider(), { target: { value: '3' } });
        await lands('Page 4 A');
        fireEvent.change(slider(), { target: { value: '0' } });
        await lands('Page 1 A');
    });
});

describe('Guided view: what a page is, stays (beta.066)', () => {
    it('saves nothing for a step from panel to panel: not the page, not the settings', async () => {
        await open('Page 1 A');
        await settle(2300); // the save of the page it opened at, and of the settings
        const before = [progressPosts.length, prefPosts.length];
        press('ArrowRight');
        press('ArrowRight');
        await lands('Page 1 C');
        await settle(1800);
        expect([progressPosts.length, prefPosts.length]).toEqual(before);
        expect(progressPosts.at(-1)).toEqual({ filePath: file('001.cbz'), currentPage: 0, totalPages: 5 });
    }, 10000);

    it('finishes the issue past the last panel of the last page, not on reaching it', async () => {
        nav.params = `${url('001.cbz')}&page=4`;
        await open('Page 5 D');
        const next = document.querySelector('.lucide-chevron-right')!.closest('button')!;
        expect(next).toBeEnabled(); // the last page, with a panel to go
        fireEvent.click(next);
        await lands('Page 5 E');
        expect(next).toBeDisabled();
        const finish = { filePath: file('001.cbz'), currentPage: 5, totalPages: 5 };
        expect(progressPosts).not.toContainEqual(finish);
        press('ArrowRight');
        await waitFor(() => expect(progressPosts).toContainEqual(finish));
        expect(at()).toBe('Page 5 E');
    });

    it('goes to the next issue past the last panel, and "Next Issue" goes there at once', async () => {
        pagesOf[file('002.cbz')] = ['p1.jpg'];
        nav.params = `${url('001.cbz')}&page=4`;
        await open('Page 5 D');
        press('ArrowRight');
        await lands('Page 5 E');
        expect(nav.replace).not.toHaveBeenCalled();
        press('ArrowRight');
        expect(nav.replace).toHaveBeenCalledTimes(1);

        press('ArrowLeft');
        await lands('Page 5 D');
        fireEvent.click(screen.getByTitle(/^Next: Batman #2/));
        expect(nav.replace).toHaveBeenCalledTimes(2);
    });

    it("looks at the next issue's own pages, though they have the same names", async () => {
        // Nothing of the first issue's page 1 may be used for the second's: not its panels, not the size of its
        // picture (here one with its margins trimmed), and not the place on it.
        pagesOf[file('001.cbz')] = ['p1.jpg'];
        pagesOf[file('002.cbz')] = ['p1.jpg'];
        let answer: () => void = () => {};
        panelsOf[file('002.cbz')] = { 'p1.jpg': () => new Promise(r => { answer = () => r(ok(TWO)); }) };
        const view = await open('Page 1 A');
        press('ArrowRight');
        await lands('Page 1 B');
        loadAs(1600, 2200);
        await waitFor(() => expect(img().style.transform).toBe('translate(0px, 0px)'));

        nav.params = url('002.cbz');
        view.rerender(<ReaderPage />);
        await waitFor(() => expect(asked).toEqual(['001.cbz p1.jpg', '002.cbz p1.jpg']));
        expect(at()).toBe('Page 1 whole (size unknown)');
        await act(async () => { answer(); });
        await lands('Page 1 D');
    });
});

describe('Guided view: how a panel is shown (beta.066)', () => {
    it('makes the panel as large as the screen allows, whole and in the middle, and dims the rest', async () => {
        await open('Page 1 A');
        const w = parseFloat(img().style.width), h = parseFloat(img().style.height);
        // A is 840 x 1320 of the 2000 x 3000 page: its height decides on this screen, less 2% at top and bottom.
        expect(A.h * h).toBeCloseTo(SCREEN.h * 0.96, 0);
        expect(A.w * w).toBeLessThan(SCREEN.w);
        expect(img().style.maxWidth).toBe('none');
        expect(img().style.maxHeight).toBe('none');
        expect(img().style.flexShrink).toBe('0');
        expect(parseFloat(light()!.style.width)).toBeCloseTo(A.w * w, 1);
        expect(parseFloat(light()!.style.height)).toBeCloseTo(A.h * h, 1);
        expect(light()!.style.boxShadow).toContain('rgba(0, 0, 0, 0.85)');
        expect(light()!.className).toContain('pointer-events-none');
    });

    it('dims nothing on a page shown whole', async () => {
        nav.params = `${url('001.cbz')}&page=1`;
        await open('Page 2 whole');
        expect(light()!.style.width).toBe(`${SCREEN.w}px`);
        expect(light()!.style.height).toBe(`${SCREEN.h}px`);
    });

    it.each([['white', 'rgba(240, 240, 240, 0.85)'], ['grey', 'rgba(30, 30, 30, 0.85)']])('dims with a %s background', async (backgroundColor, colour) => {
        saved = { guidedView: true, backgroundColor };
        await open('Page 1 A');
        expect(light()!.style.boxShadow).toContain(colour);
    });

    it('moves from panel to panel smoothly, or at once with page transitions off', async () => {
        saved = { guidedView: true, animateTransitions: 'false' };
        const view = await open('Page 1 A');
        expect(img().className).not.toContain('transition');
        expect(light()!.className).not.toContain('transition');
        view.unmount();
        saved = { guidedView: true };
        await open('Page 1 A');
        expect(img().className).toContain('transition-all');
        expect(light()!.className).toContain('transition-all');
    });

    it('fits the panels to the screen again when it changes', async () => {
        await open('Page 1 A');
        const before = parseFloat(img().style.height);
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 384 });
        fireEvent(window, new Event('resize'));
        await waitFor(() => expect(parseFloat(img().style.height)).toBeCloseTo(before / 2, 0));
    });

    it('asks for pages with their margins on, whatever Auto-Crop says, and shows a trimmed one whole', async () => {
        saved = { guidedView: true, cropMargins: true };
        await open('Page 1 A');
        expect(img().getAttribute('src')).toContain('crop=false');
        loadAs(1600, 2400);
        await settle(20);
        expect(at()).toBe('Page 1 A');
        loadAs(1600, 2200); // a page made available offline with Auto-Crop on
        await waitFor(() => expect(img().style.transform).toBe('translate(0px, 0px)'));
        expect(parseFloat(img().style.height)).toBeCloseTo(SCREEN.h, 1);
        expect(parseFloat(img().style.width)).toBeCloseTo(SCREEN.h * 1600 / 2200, 1);
        press('ArrowRight');
        await waitFor(() => expect(page()).toBe('Page 2'));
    });
});

describe('Guided view: zoom and layout wait while it is on (beta.066)', () => {
    const pinch = (by: number) => {
        const fingers = (d: number) => [{ clientX: 0, clientY: 0 }, { clientX: d, clientY: 0 }];
        fireEvent.touchStart(canvas(), { touches: fingers(100), changedTouches: [{ screenX: 0, screenY: 0 }] });
        fireEvent.touchMove(canvas(), { touches: fingers(100 * by), changedTouches: [{ screenX: 0, screenY: 0 }] });
        fireEvent.touchEnd(canvas(), { touches: [], changedTouches: [{ screenX: 0, screenY: 0 }] });
    };

    it('has no zoom: not from + and -, not from a pinch, and no buttons for it', async () => {
        await open('Page 1 A');
        const before = img().style.cssText;
        press('+');
        press('-');
        press('+');
        pinch(2);
        await settle(20);
        expect(img().style.cssText).toBe(before);
        expect(screen.queryByLabelText('Zoom in')).not.toBeInTheDocument();
        // None of it was kept for later either.
        await openSettings();
        toggle('Guided View');
        await closeSettings();
        expect(screen.getByText('100%')).toBeInTheDocument();
        pinch(2);
        await waitFor(() => expect(screen.getByText('200%')).toBeInTheDocument());
    });

    it('turned on over a zoomed, dragged page: panels are centred, taps work, and the zoom is back afterwards', async () => {
        saved = null;
        render(<ReaderPage />);
        await waitFor(() => expect(page()).toBe('Page 1'));
        loadAs(1600, 2400);
        press('+');
        await waitFor(() => expect(screen.getByText('110%')).toBeInTheDocument());
        fireEvent.mouseDown(canvas(), { clientX: 200, clientY: 200 });
        const drag = new MouseEvent('mousemove', { bubbles: true, cancelable: true });
        Object.defineProperties(drag, { pageX: { value: 100 }, pageY: { value: 100 } });
        fireEvent(canvas(), drag);
        fireEvent.mouseUp(canvas());
        canvas().scrollLeft = 120;
        canvas().scrollTop = 80;

        await openSettings();
        toggle('Guided View');
        await closeSettings();
        await lands('Page 1 A');
        expect([canvas().scrollLeft, canvas().scrollTop]).toEqual([0, 0]);
        expect(canvas().className).toContain('overflow-hidden');
        const bar = screen.getByTitle('Reader Settings').closest('.absolute')!;
        expect(bar.className).toContain('opacity-0');
        fireEvent.click(img());
        await waitFor(() => expect(bar.className).toContain('opacity-100'));

        await openSettings();
        toggle('Guided View');
        await closeSettings();
        await waitFor(() => expect(screen.getByText('110%')).toBeInTheDocument());
        expect(light()).not.toBeInTheDocument();
    });

    it('shows one page of a saved double layout, turns one page at a time, and gives the spread back when off', async () => {
        saved = { guidedView: true, pageLayout: 'double' };
        nav.params = `${url('001.cbz')}&page=1`;
        await open('Page 2 whole');
        expect(document.querySelectorAll('img')).toHaveLength(1);
        press('ArrowRight');
        await lands('Page 3 D');
        press('ArrowLeft');
        await lands('Page 2 whole');

        await openSettings();
        toggle('Guided View');
        await waitFor(() => expect(document.querySelectorAll('img')).toHaveLength(2));
        await closeSettings();
        press('ArrowRight');
        await waitFor(() => expect(page()).toBe('Page 4'));
    });

    it("turns off the settings that don't apply, and says so", async () => {
        saved = { guidedView: true, pageLayout: 'double', cropMargins: true };
        await open('Page 1 A');
        await openSettings();
        const [mode, layout, gutter, scale] = screen.getAllByRole('combobox');
        expect(mode).toBeEnabled();
        for (const control of [layout, gutter, scale, screen.getByRole('switch', { name: 'Auto-Crop Margins' })]) expect(control).toBeDisabled();
        expect(screen.getByText(/zoom, Scale Type and Auto-Crop are off/)).toBeInTheDocument();
        toggle('Guided View');
        for (const control of [layout, gutter, scale, screen.getByRole('switch', { name: 'Auto-Crop Margins' })]) expect(control).toBeEnabled();
        // What was chosen is still chosen.
        expect(screen.getByRole('switch', { name: 'Auto-Crop Margins' })).toBeChecked();
        expect(layout).toHaveTextContent('Double Page');
    });

    it("isn't there for a webtoon", async () => {
        saved = { guidedView: true, readingMode: 'webtoon' };
        render(<ReaderPage />);
        await waitFor(() => expect(screen.getAllByAltText('Page')).toHaveLength(5));
        await settle(200);
        expect(asked).toEqual([]);
        await openSettings();
        expect(screen.getByRole('switch', { name: 'Guided View' })).toBeDisabled();
        expect(screen.getByText('Not available in Webtoon mode.')).toBeInTheDocument();
        expect(screen.queryByRole('switch', { name: 'Show the Whole Page First' })).not.toBeInTheDocument();
    });
});

describe('Guided view: asking for panels (beta.066)', () => {
    it('asks about the page on screen first, then the pages around it, one at a time and once each', async () => {
        nav.params = `${url('001.cbz')}&page=1`;
        await open('Page 2 whole');
        await waitFor(() => expect(asked).toHaveLength(5));
        expect(asked).toEqual(['p2.jpg', 'p3.jpg', 'p1.jpg', 'p4.jpg', 'p5.jpg'].map(p => `001.cbz ${p}`));
        expect(mostAtOnce).toBe(1);
        press('ArrowRight');
        await lands('Page 3 D');
        await settle(200);
        expect(asked).toHaveLength(5);
    });

    it("doesn't ask about pages the slider only passes", async () => {
        const many = Array.from({ length: 60 }, (_, i) => `p${i + 1}.jpg`);
        pagesOf[file('001.cbz')] = many;
        panelsOf[file('001.cbz')] = Object.fromEntries(many.map(p => [p, THREE]));
        await open('Page 1 A');
        await settle(200);
        asked = [];
        // The 100 ms a page has to stay on screen are held here, not timed: a busy machine can take longer than
        // that over one step of the slider.
        const { setTimeout: start, clearTimeout: stop } = globalThis;
        const held = new Map<unknown, () => void>();
        vi.stubGlobal('setTimeout', (run: () => void, ms?: number) => {
            if (ms !== 100) return start(run, ms);
            const id = { held: true };
            held.set(id, run);
            return id;
        });
        vi.stubGlobal('clearTimeout', (id: Parameters<typeof stop>[0]) => { if (!held.delete(id)) stop(id); });
        for (let i = 10; i <= 40; i++) {
            fireEvent.change(slider(), { target: { value: String(i) } });
            await settle(5); // a hand on the slider, not a jump
        }
        expect(asked).toEqual([]);
        await act(async () => held.forEach(run => run()));
        await waitFor(() => expect(asked).toHaveLength(5));
        await settle(50);
        expect(asked).toEqual(['p41.jpg', 'p42.jpg', 'p40.jpg', 'p43.jpg', 'p44.jpg'].map(p => `001.cbz ${p}`));
        await lands('Page 41 A');
    });

    it.each([
        ['an error', () => err(500)],
        ['an answer that says it failed', () => ok({ ...SPLASH, kind: 'none', width: 0, height: 0, failed: true })],
        ['no connection', () => Promise.reject(new Error('offline'))],
        ['nonsense', () => ok({})],
    ])('shows pages whole and says nothing on %s, and asks again next time', async (_what, answer) => {
        const real = panelsOf[file('001.cbz')];
        panelsOf[file('001.cbz')] = Object.fromEntries(Object.keys(real).map(p => [p, answer]));
        await open('Page 1 whole (size unknown)');
        await waitFor(() => expect(asked).toHaveLength(4));
        loadAs(1600, 2400);
        await lands('Page 1 whole');
        press('ArrowRight');
        await waitFor(() => expect(page()).toBe('Page 2'));
        expect(nav.toast).not.toHaveBeenCalled();

        // The engine is back: the next page has its panels.
        panelsOf[file('001.cbz')] = real;
        press('ArrowRight');
        await lands('Page 3 D');
    });
});

describe('Guided view: the switch (beta.066)', () => {
    it('is off by default: no panels asked for, and pages drawn and turned as before', async () => {
        saved = null;
        render(<ReaderPage />);
        await waitFor(() => expect(page()).toBe('Page 1'));
        await settle(200);
        expect(img().getAttribute('style') ?? '').toBe('');
        expect(img().className).toBe('shadow-2xl transition-all duration-300 h-full max-w-full object-contain');
        expect(img().getAttribute('src')).toContain('crop=false');
        expect(light()).not.toBeInTheDocument();
        expect(screen.getByLabelText('Next page')).toBeInTheDocument();
        expect(screen.getByLabelText('Zoom in')).toBeInTheDocument();
        press('ArrowRight');
        await waitFor(() => expect(page()).toBe('Page 2'));
        press('ArrowLeft');
        await waitFor(() => expect(page()).toBe('Page 1'));
        await settle(200);
        expect(asked).toEqual([]);
    });

    it('turns on in Reader Settings, right where the reader is, and is saved for the series', async () => {
        saved = null;
        render(<ReaderPage />);
        await waitFor(() => expect(page()).toBe('Page 1'));
        await openSettings();
        expect(screen.queryByRole('switch', { name: 'Show the Whole Page First' })).not.toBeInTheDocument();
        toggle('Guided View');
        await lands('Page 1 A');
        toggle('Show the Whole Page First');
        await lands('Page 1 whole');
        await waitFor(() => expect(prefPosts.at(-1)).toMatchObject({ seriesId: 's-1', settings: { guidedView: true, guidedWholeFirst: true } }), { timeout: 3000 });
        toggle('Guided View');
        await waitFor(() => expect(seen()).toBe('not guided'));
        expect(light()).not.toBeInTheDocument();
    });

    it('starts the page over when the order it is read in changes', async () => {
        await open('Page 1 A');
        press('ArrowRight');
        press('ArrowRight');
        await lands('Page 1 C');
        await openSettings();
        toggle('Show the Whole Page First');
        await lands('Page 1 whole');
        toggle('Show the Whole Page First');
        await closeSettings();
        press('ArrowRight');
        press('ArrowRight');
        await lands('Page 1 C');

        await openSettings();
        fireEvent.keyDown(screen.getAllByRole('combobox')[0], { key: 'Enter' });
        fireEvent.keyDown(await screen.findByRole('option', { name: 'Right to Left' }), { key: 'Enter' });
        await lands('Page 1 B');
    });

    it('turned off and on again, starts the page over', async () => {
        await open('Page 1 A');
        press('ArrowRight');
        await lands('Page 1 B');
        await openSettings();
        toggle('Guided View');
        toggle('Guided View');
        await lands('Page 1 A');
    });
});

describe('Reader: an arrow key turns once with the page slider focused (beta.066)', () => {
    it.each([['on', { guidedView: true }], ['off', null]])("keeps the slider from turning the page as well (guided view %s)", async (_what, prefs) => {
        saved = prefs;
        render(<ReaderPage />);
        await waitFor(() => expect(page()).toBe('Page 1'));
        // The browser moves a focused slider unless the key press is taken from it: fireEvent says whether it was.
        for (const key of ['ArrowRight', 'ArrowLeft']) expect(fireEvent.keyDown(slider(), { key })).toBe(false);
        for (const key of ['ArrowUp', 'Home', 'Tab']) expect(fireEvent.keyDown(slider(), { key })).toBe(true);
        expect(fireEvent.keyDown(window, { key: 'ArrowRight' })).toBe(true);
    });
});
