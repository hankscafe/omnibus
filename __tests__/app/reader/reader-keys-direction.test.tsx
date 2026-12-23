// @vitest-environment jsdom
// beta.063: a key pressed in one of the reader's dialogs is the dialog's (Escape used to close the whole
// reader, and arrows typed in the tag box turned pages), and which way a book reads belongs to its series
// (going from a manga to a comic in a Reading List opened the comic right-to-left, and saved it so).
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stubFetchRouter, ok } from '../../helpers/fetch';

// The router and toast keep their identity between renders, as the app's do: new ones each time would
// re-bind the reader's key handler on every render and hide one left with an old state.
const nav = vi.hoisted(() => {
    const router = { back: vi.fn(), replace: vi.fn(), push: vi.fn() };
    return { params: '', router, back: router.back, replace: router.replace, toast: vi.fn() };
});
vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(nav.params),
    useRouter: () => nav.router,
}));
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: nav.toast }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { role: 'ADMIN' } } }) }));
vi.mock('localforage', () => ({ default: { getItem: vi.fn(), setItem: vi.fn() } }));
global.ResizeObserver = vi.fn().mockImplementation(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() }));
window.HTMLElement.prototype.scrollIntoView = vi.fn();
window.HTMLElement.prototype.hasPointerCapture = vi.fn();
window.HTMLElement.prototype.releasePointerCapture = vi.fn();

import ReaderPage from '@/app/reader/page';

const MANGA = '/manga/Blade';
const COMIC = '/comics/Batman';
const SERIES: Record<string, Record<string, unknown>> = {
    [MANGA]: { id: 's-manga', isManga: true, mangaType: null, downloadedIssues: [] },
    [COMIC]: { id: 's-comic', isManga: false, downloadedIssues: [] },
};
const at = (series: string | null, file: string) =>
    `?path=${encodeURIComponent(`${series ?? '/loose'}/${file}`)}${series ? `&series=${encodeURIComponent(series)}` : ''}`;

let saved: Record<string, Record<string, unknown> | null> = {};
let prefPosts: { seriesId: string; settings: Record<string, unknown> }[] = [];

const page = () => screen.getByAltText(/^Page \d+$/).getAttribute('alt');
const press = (key: string, target: Element | Window | Document = window) => fireEvent.keyDown(target, { key });
const loaded = () => waitFor(() => expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument());

beforeEach(() => {
    saved = {};
    prefPosts = [];
    nav.back.mockReset();
    nav.replace.mockReset();
    stubFetchRouter([
        ['/api/reader/pages', () => ok({ pages: ['p1.jpg', 'p2.jpg', 'p3.jpg'] })],
        ['/api/progress/bookmarks', () => ok({ bookmarks: [] })],
        ['/api/progress', () => ok({ currentPage: 0, isCompleted: false, issueId: 'issue-1' })],
        ['/api/library/series', (url: string) => ok(SERIES[new URL(url, 'http://x').searchParams.get('path') ?? ''] ?? {})],
        ['/api/reader/preferences', (url: string, init?: RequestInit) => {
            if (init?.method === 'POST') { prefPosts.push(JSON.parse(String(init.body))); return ok({ success: true }); }
            return ok({ settings: saved[new URL(url, 'http://x').searchParams.get('seriesId') ?? ''] ?? null });
        }],
        ['/api/admin', () => ok({ pages: [] })],
        ['/api/library', () => ok({})],
    ]);
});
afterEach(() => vi.unstubAllGlobals());

describe("Reader: a dialog's keys stay in the dialog (beta.063)", () => {
    const openSettings = async () => {
        nav.params = at(COMIC, '001.cbz');
        render(<ReaderPage />);
        await loaded();
        fireEvent.click(screen.getByTitle('Reader Settings'));
        await screen.findByText('Mark Issue as Completed');
    };

    it('Escape in Reader Settings closes the settings, and only them', async () => {
        await openSettings();
        press('Escape', document);
        await waitFor(() => expect(screen.queryByText('Mark Issue as Completed')).not.toBeInTheDocument());
        expect(nav.back).not.toHaveBeenCalled();

        press('Escape'); // nothing open now: this one closes the reader
        await waitFor(() => expect(nav.back).toHaveBeenCalledTimes(1));
    });

    it('an Escape a dialog has already used never reaches the reader, even once the dialog is gone', async () => {
        nav.params = at(COMIC, '001.cbz');
        render(<ReaderPage />);
        await loaded();
        const used = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        used.preventDefault();
        await act(async () => { window.dispatchEvent(used); });
        expect(used.defaultPrevented).toBe(true);
        expect(nav.back).not.toHaveBeenCalled();
    });

    it('arrows and + in Reader Settings turn and zoom nothing', async () => {
        await openSettings();
        const box = screen.getByRole('dialog');
        press('ArrowRight', box);
        press('+', box);
        press('Escape', document);
        await waitFor(() => expect(screen.queryByText('Mark Issue as Completed')).not.toBeInTheDocument());
        expect(page()).toBe('Page 1');
        expect(screen.getByText('100%')).toBeInTheDocument();
        press('ArrowRight');
        await waitFor(() => expect(page()).toBe('Page 2'));
    });

    it('arrows and - typed in the tag box stay in the box', async () => {
        nav.params = at(COMIC, '001.cbz');
        render(<ReaderPage />);
        await loaded();
        fireEvent.click(await screen.findByRole('button', { name: /Add a character, team, location or credit/i }));
        const input = await screen.findByPlaceholderText(/Add a character/i);
        press('ArrowRight', input);
        press('-', input);
        press('Escape', document);
        await waitFor(() => expect(screen.queryByText('Add to This Issue')).not.toBeInTheDocument());
        expect(page()).toBe('Page 1');
        expect(screen.getByText('100%')).toBeInTheDocument();
        expect(nav.back).not.toHaveBeenCalled();
    });

    it('Escape in the Page Manager leaves the reader open', async () => {
        nav.params = at(COMIC, '001.cbz');
        render(<ReaderPage />);
        await loaded();
        fireEvent.click(await screen.findByTitle(/Flag page for removal/i));
        fireEvent.click(await screen.findByText(/Review 1 flagged/i));
        press('ArrowRight', await screen.findByText(/Manage Pages/i));
        press('Escape', document);
        await waitFor(() => expect(screen.queryByText(/Manage Pages/i)).not.toBeInTheDocument());
        expect(nav.back).not.toHaveBeenCalled();
        expect(page()).toBe('Page 1');
    });
});

describe('Reader: the direction belongs to the series (beta.063)', () => {
    const go = async (view: ReturnType<typeof render>, params: string) => {
        nav.params = params;
        view.rerender(<ReaderPage />);
        await waitFor(() => expect(vi.mocked(global.fetch).mock.calls.some(([u]) => String(u) === `/api/reader/pages?path=${encodeURIComponent(new URLSearchParams(params).get('path')!)}`)).toBe(true));
        await loaded();
    };
    const settle = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
    // Forward is ArrowRight left-to-right, ArrowLeft right-to-left: the key that leaves page 1.
    const readsLeftToRight = async () => {
        press('ArrowLeft');
        await settle(20);
        const stayed = page() === 'Page 1';
        press('ArrowRight');
        await settle(20);
        return stayed && page() === 'Page 2';
    };

    it('a comic opened after a manga reads left-to-right, and is saved that way', async () => {
        nav.params = at(MANGA, 'v01.cbz');
        const view = render(<ReaderPage />);
        await loaded();
        await go(view, at(COMIC, '001.cbz'));
        await settle(1200); // the settings save is debounced a second
        const comic = prefPosts.filter(p => p.seriesId === 's-comic');
        expect(comic.length).toBeGreaterThan(0);
        expect(comic.every(p => p.settings.readingMode === 'ltr')).toBe(true);
        expect(await readsLeftToRight()).toBe(true);
    }, 10000);

    it('a manga opened after a comic reads right-to-left', async () => {
        nav.params = at(COMIC, '001.cbz');
        const view = render(<ReaderPage />);
        await loaded();
        await go(view, at(MANGA, 'v01.cbz'));
        await settle(20);
        press('ArrowLeft');
        await waitFor(() => expect(page()).toBe('Page 2'));
    });

    it("keeps the direction this reader chose for the comic", async () => {
        saved['s-comic'] = { readingMode: 'rtl' };
        nav.params = at(MANGA, 'v01.cbz');
        const view = render(<ReaderPage />);
        await loaded();
        await go(view, at(COMIC, '001.cbz'));
        await settle(50);
        press('ArrowLeft');
        await waitFor(() => expect(page()).toBe('Page 2'));
    });

    it('the next issue of the same series keeps the direction on screen', async () => {
        // The choice is only in the saved preferences for the first issue: the second must not fall back
        // to the series' own direction while (or if) its preferences can't be read again.
        saved['s-manga'] = { readingMode: 'ltr' };
        nav.params = at(MANGA, 'v01.cbz');
        const view = render(<ReaderPage />);
        await loaded();
        await settle(50);
        saved['s-manga'] = null;
        await go(view, at(MANGA, 'v02.cbz'));
        await settle(50);
        expect(await readsLeftToRight()).toBe(true);
    });

    it('a file with no series after a manga reads left-to-right', async () => {
        nav.params = at(MANGA, 'v01.cbz');
        const view = render(<ReaderPage />);
        await loaded();
        await go(view, at(null, 'loose.cbz'));
        await settle(20);
        expect(await readsLeftToRight()).toBe(true);
    });
});
