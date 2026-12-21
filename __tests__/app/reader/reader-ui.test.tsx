// @vitest-environment jsdom
// __tests__/app/reader/reader-ui.test.tsx
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import ReaderPage from '@/app/reader/page';

// Mock hooks and routing
const backMock = vi.hoisted(() => vi.fn());
// The reader's URL; a test that needs the series loaded adds &series= (beta.036).
const readerQuery = vi.hoisted(() => ({ current: '?path=/comics/batman-001.cbz' }));
vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(readerQuery.current),
    useRouter: () => ({ back: backMock, replace: vi.fn(), push: vi.fn() })
}));

// Hoisted spies so tests can assert toasts and vary the role (#199 in-reader tagging is admin-only).
const toastMock = vi.hoisted(() => vi.fn());
const sessionRole = vi.hoisted(() => ({ current: 'ADMIN' }));
vi.mock('@/components/ui/use-toast', () => ({
    useToast: () => ({ toast: toastMock })
}));

// The reader reads the session for the admin-only page-flagging affordance (issue #189 Phase 2).
vi.mock('next-auth/react', () => ({
    useSession: () => ({ data: { user: { role: sessionRole.current } } })
}));

// Mock localforage to prevent indexedDB crash in JSDOM
vi.mock('localforage', () => ({
    default: { getItem: vi.fn(), setItem: vi.fn() }
}));

// Radix Dialog needs these in JSDOM (the Page Manager mounts in a portal).
global.ResizeObserver = vi.fn().mockImplementation(() => ({
    observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn()
}));
window.HTMLElement.prototype.scrollIntoView = vi.fn();
window.HTMLElement.prototype.hasPointerCapture = vi.fn();
window.HTMLElement.prototype.releasePointerCapture = vi.fn();

describe('Component: Reader UI', () => {
    beforeEach(() => {

        // Mock API responses for pages and progress
        global.fetch = vi.fn().mockImplementation((url: string) => {
            if (url.includes('/api/reader/pages')) {
                return Promise.resolve({ ok: true, json: async () => ({ pages: ['page1.jpg', 'page2.jpg', 'page3.jpg'] }) });
            }
            if (url.includes('/api/progress')) {
                return Promise.resolve({ ok: true, json: async () => ({ currentPage: 0, isCompleted: false, bookmarks: [], issueId: 'issue-1' }) });
            }
            if (url.includes('/api/library/series')) {
                return Promise.resolve({ json: async () => ({ isManga: false, downloadedIssues: [] }) });
            }
            return Promise.resolve({ json: async () => ({}) });
        });
    });

    it('should render loading state initially', async () => {
        const { container } = render(<ReaderPage />);
        
        // Look for the loading spinner class
        expect(container.querySelector('.animate-spin')).toBeInTheDocument();

        // Wait for the component to finish loading to prevent act(...) warnings from background state updates
        await waitFor(() => {
            expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument();
        });
    });

    it('should navigate pages on arrow key press and respect bounds', async () => {
        render(<ReaderPage />);

        // Wait for pages to load and the image to render
        await waitFor(() => {
            expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument();
        });

        // Ensure we start on Page 1 (Using getAllByText because it exists in the toast AND scrubber)
        expect(screen.getAllByText(/Page 1/i).length).toBeGreaterThan(0);

        // Press Right Arrow to go to Page 2
        fireEvent.keyDown(window, { key: 'ArrowRight', code: 'ArrowRight' });
        await waitFor(() => {
            expect(screen.getAllByText(/Page 2/i).length).toBeGreaterThan(0);
        });

        // Press Left Arrow to go back to Page 1
        fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft' });
        await waitFor(() => {
            expect(screen.getAllByText(/Page 1/i).length).toBeGreaterThan(0);
        });

        // Press Left Arrow again (should NOT go out of bounds/negative)
        fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft' });
        await waitFor(() => {
            expect(screen.getAllByText(/Page 1/i).length).toBeGreaterThan(0);
        });
        
        // Press Right Arrow multiple times to hit the end (Page 3)
        fireEvent.keyDown(window, { key: 'ArrowRight', code: 'ArrowRight' });
        fireEvent.keyDown(window, { key: 'ArrowRight', code: 'ArrowRight' });

        await waitFor(() => {
            expect(screen.getAllByText(/Page 3/i).length).toBeGreaterThan(0);
        });
    });

    // ==== Issue #189 Phase 2: in-reader page flagging (admin) ====

    it('flags the current page, shows the review chip, and Close routes through the Page Manager', async () => {
        render(<ReaderPage />);
        await waitFor(() => {
            expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument();
        });

        // Flag the page on screen; the review chip appears with the count.
        fireEvent.click(screen.getByTitle(/Flag page for removal/i));
        expect(await screen.findByText(/Review 1 flagged/i)).toBeInTheDocument();

        // Close with flags pending opens the Page Manager (pre-marked) instead of leaving.
        fireEvent.click(screen.getByRole('button', { name: /Close/i }));
        expect(backMock).not.toHaveBeenCalled();
        expect(await screen.findByText(/Manage Pages/i)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByText(/1 of 3 pages marked/i)).toBeInTheDocument());

        // Closing the manager continues the interrupted exit.
        const dialogs = screen.getAllByRole('dialog');
        const manager = dialogs.find(d => /Manage Pages/.test(d.textContent || ''))!;
        const closeBtn = [...manager.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Close')!;
        fireEvent.click(closeBtn);
        await waitFor(() => expect(backMock).toHaveBeenCalled());
    });

    it('unflagging drops the chip, and Close leaves directly when nothing is flagged', async () => {
        render(<ReaderPage />);
        await waitFor(() => {
            expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument();
        });

        const flagBtn = screen.getByTitle(/Flag page for removal/i);
        fireEvent.click(flagBtn);
        expect(await screen.findByText(/Review 1 flagged/i)).toBeInTheDocument();
        fireEvent.click(flagBtn);
        await waitFor(() => expect(screen.queryByText(/Review 1 flagged/i)).not.toBeInTheDocument());

        fireEvent.click(screen.getByRole('button', { name: /Close/i }));
        // Close is async since #199 round 2 (pending tags save before the exit) — nothing is
        // pending here, so the exit follows on the next tick.
        await waitFor(() => expect(backMock).toHaveBeenCalled());
        expect(screen.queryByText(/Manage Pages/i)).not.toBeInTheDocument();
    });
});
describe('In-reader tagging (#199 round 2)', () => {
    let patchBodies: any[] = [];
    let issueGets = 0;

    beforeEach(() => {
        patchBodies = [];
        issueGets = 0;
        toastMock.mockClear();
        backMock.mockClear();
        sessionRole.current = 'ADMIN';

        global.fetch = vi.fn().mockImplementation((url: string, options?: any) => {
            if (url.includes('/api/reader/pages')) {
                return Promise.resolve({ ok: true, json: async () => ({ pages: ['page1.jpg', 'page2.jpg'] }) });
            }
            if (url.includes('/api/progress')) {
                return Promise.resolve({ ok: true, json: async () => ({ currentPage: 0, isCompleted: false, bookmarks: [], issueId: 'issue-1' }) });
            }
            if (url.includes('/api/library/series')) {
                return Promise.resolve({ json: async () => ({ isManga: false, downloadedIssues: [] }) });
            }
            if (url.includes('/api/library/issue')) {
                if (options?.method === 'PATCH') {
                    patchBodies.push(JSON.parse(options.body));
                    return Promise.resolve({ ok: true, json: async () => ({ success: true, changed: true, wroteToFile: true }) });
                }
                issueGets++;
                return Promise.resolve({ ok: true, json: async () => ({ characters: ['Groucho'], writers: [] }) });
            }
            return Promise.resolve({ ok: true, json: async () => ({}) });
        });
    });

    const openReaderWithTagButton = async () => {
        render(<ReaderPage />);
        await waitFor(() => expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument());
        return await screen.findByRole('button', { name: /Add a character, team, location or credit/i });
    };

    it('accumulates, dedupes, and removes pending tags without saving anything', async () => {
        const tagBtn = await openReaderWithTagButton();
        fireEvent.click(tagBtn);
        await screen.findByText('Add to This Issue');

        const input = screen.getByPlaceholderText(/Add a character/i);
        fireEvent.change(input, { target: { value: 'Dylan Dog' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(await screen.findByText('Dylan Dog')).toBeInTheDocument();

        // Same name again is a no-op…
        fireEvent.change(input, { target: { value: 'Dylan Dog' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(screen.getAllByText('Dylan Dog')).toHaveLength(1);

        // …and the chip's X withdraws it. Nothing was written at any point.
        fireEvent.click(screen.getByRole('button', { name: /Remove Dylan Dog/i }));
        await waitFor(() => expect(screen.queryByText('Dylan Dog')).not.toBeInTheDocument());
        expect(patchBodies).toHaveLength(0);
        expect(screen.getByText(/Nothing added yet this session/i)).toBeInTheDocument();
    });

    it('saves on Close: additive merge into current values, then exits', async () => {
        const tagBtn = await openReaderWithTagButton();
        fireEvent.click(tagBtn);
        await screen.findByText('Add to This Issue');
        const input = screen.getByPlaceholderText(/Add a character/i);
        fireEvent.change(input, { target: { value: 'Dylan Dog' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await screen.findByText('Dylan Dog');
        // Escape on document reaches Radix's dismissable layer (closes the dialog); the reader's
        // own Escape handler is guarded while the dialog is open, so nothing else happens.
        fireEvent.keyDown(document, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByText('Add to This Issue')).not.toBeInTheDocument());

        fireEvent.click(screen.getByRole('button', { name: /^Close$/ }));

        await waitFor(() => expect(patchBodies).toHaveLength(1));
        // Fetched fresh, merged additively (existing name kept, no dupes), absent categories untouched.
        expect(issueGets).toBe(1);
        expect(patchBodies[0]).toEqual({ issueId: 'issue-1', characters: ['Groucho', 'Dylan Dog'] });
        await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Tags saved' })));
        await waitFor(() => expect(backMock).toHaveBeenCalled());
    });

    it('the Escape exit path saves pending tags too', async () => {
        const tagBtn = await openReaderWithTagButton();
        fireEvent.click(tagBtn);
        await screen.findByText('Add to This Issue');
        const input = screen.getByPlaceholderText(/Add a character/i);
        fireEvent.change(input, { target: { value: 'Morgana' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await screen.findByText('Morgana');
        fireEvent.keyDown(document, { key: 'Escape' }); // closes the tag dialog only (reader guard)
        await waitFor(() => expect(screen.queryByText('Add to This Issue')).not.toBeInTheDocument());

        fireEvent.keyDown(window, { key: 'Escape' }); // now exits the reader

        await waitFor(() => expect(patchBodies).toHaveLength(1));
        expect(patchBodies[0].characters).toContain('Morgana');
        await waitFor(() => expect(backMock).toHaveBeenCalled());
    });

    it('closing with nothing pending writes nothing', async () => {
        await openReaderWithTagButton();
        fireEvent.click(screen.getByRole('button', { name: /^Close$/ }));
        await waitFor(() => expect(backMock).toHaveBeenCalled());
        expect(patchBodies).toHaveLength(0);
        expect(issueGets).toBe(0);
    });

    it('hides the Tag button from non-admins', async () => {
        sessionRole.current = 'USER';
        render(<ReaderPage />);
        await waitFor(() => expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument());
        expect(screen.queryByRole('button', { name: /Add a character, team, location or credit/i })).not.toBeInTheDocument();
    });
});

// beta.036: a manga opens right-to-left (ArrowLeft turns forward) unless its type reads left-to-right.
describe('Reader direction by manga type (beta.036)', () => {
    afterEach(() => { readerQuery.current = '?path=/comics/batman-001.cbz'; });

    const openWith = (series: Record<string, unknown>) => {
        readerQuery.current = '?path=/comics/batman-001.cbz&series=/comics';
        global.fetch = vi.fn().mockImplementation((url: string) => {
            if (url.includes('/api/reader/pages')) return Promise.resolve({ ok: true, json: async () => ({ pages: ['page1.jpg', 'page2.jpg', 'page3.jpg'] }) });
            if (url.includes('/api/progress')) return Promise.resolve({ ok: true, json: async () => ({ currentPage: 0, isCompleted: false, bookmarks: [], issueId: 'issue-1' }) });
            if (url.includes('/api/library/series')) return Promise.resolve({ json: async () => ({ ...series, downloadedIssues: [] }) });
            return Promise.resolve({ json: async () => ({}) });
        });
        render(<ReaderPage />);
    };

    it('turns forward with ArrowLeft for a manga with no type', async () => {
        openWith({ isManga: true, mangaType: null });
        await waitFor(() => expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument());
        fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft' });
        await waitFor(() => expect(screen.getAllByText(/Page 2/i).length).toBeGreaterThan(0));
    });

    it('turns forward with ArrowRight for a manhwa', async () => {
        openWith({ isManga: true, mangaType: 'MANHWA' });
        await waitFor(() => expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument());
        fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft' });
        expect(screen.queryAllByText(/Page 2/i)).toHaveLength(0);
        fireEvent.keyDown(window, { key: 'ArrowRight', code: 'ArrowRight' });
        await waitFor(() => expect(screen.getAllByText(/Page 2/i).length).toBeGreaterThan(0));
    });
});

// beta.060: a zoomed page keeps its shape - both sides from its size at 100% times the zoom, with nothing
// left to squeeze one side. Before, only its height (or its width) was set and the base max-width:100%
// held the width back, so a zoomed page was stretched.
describe('Reader zoom keeps the page in shape (beta.060)', () => {
    const loadAs = (img: HTMLElement, w: number, h: number) => {
        Object.defineProperty(img, 'naturalWidth', { configurable: true, value: w });
        Object.defineProperty(img, 'naturalHeight', { configurable: true, value: h });
        fireEvent.load(img);
    };
    const page = () => screen.getByAltText(/^Page \d+$/) as HTMLImageElement;

    beforeEach(() => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
        global.fetch = vi.fn().mockImplementation((url: string) => {
            if (url.includes('/api/reader/pages')) return Promise.resolve({ ok: true, json: async () => ({ pages: ['page1.jpg', 'page2.jpg', 'page3.jpg'] }) });
            if (url.includes('/api/progress')) return Promise.resolve({ ok: true, json: async () => ({ currentPage: 0, isCompleted: false, bookmarks: [], issueId: 'issue-1' }) });
            if (url.includes('/api/library/series')) return Promise.resolve({ json: async () => ({ isManga: false, downloadedIssues: [] }) });
            return Promise.resolve({ json: async () => ({}) });
        });
    });

    it('fits the page at 100%, and zooms both its sides by the same factor', async () => {
        render(<ReaderPage />);
        await waitFor(() => expect(page()).toBeInTheDocument());
        loadAs(page(), 1000, 1500);

        // 100%: the fit setting's classes (Fit Height by default), no size of its own.
        expect(page().className).toContain('object-contain');
        expect(page().style.width).toBe('');

        // 120%: Fit Height showed it 512 x 768 on a 1024 x 768 screen.
        fireEvent.keyDown(window, { key: '+' });
        fireEvent.keyDown(window, { key: '+' });
        await waitFor(() => expect(page().style.width).toBe('614.4px'));
        expect(page().style.height).toBe('921.6px');
        expect(page().style.maxWidth).toBe('none');
        expect(page().style.maxHeight).toBe('none');
        expect(page().style.flexShrink).toBe('0');
        expect(page().className).not.toContain('object-contain');

        // Back to 100%: fitted again.
        fireEvent.keyDown(window, { key: '-' });
        fireEvent.keyDown(window, { key: '-' });
        await waitFor(() => expect(page().style.width).toBe(''));
        expect(page().className).toContain('object-contain');
    });

    it('zooms a wide page from the size it was shown at, not from the screen\'s height', async () => {
        render(<ReaderPage />);
        await waitFor(() => expect(page()).toBeInTheDocument());
        loadAs(page(), 3000, 1500);

        fireEvent.keyDown(window, { key: '+' });
        // Shown 1024 x 512 at 100% (held to the screen's width); 110% of that, not 110vh tall.
        await waitFor(() => expect(page().style.width).toBe('1126.4px'));
        expect(page().style.height).toBe('563.2px');
    });

    it('a page whose size is not known yet shows fitted until it loads, then zoomed', async () => {
        render(<ReaderPage />);
        await waitFor(() => expect(page()).toBeInTheDocument());
        loadAs(page(), 1000, 1500);
        fireEvent.keyDown(window, { key: '+' });
        await waitFor(() => expect(page().style.width).toBe('563.2px'));

        fireEvent.keyDown(window, { key: 'ArrowRight' });
        await waitFor(() => expect(page().alt).toBe('Page 2'));
        expect(page().style.width).toBe('');
        expect(page().className).toContain('object-contain');

        loadAs(page(), 2000, 1000);
        // Fit Height showed it 1024 x 512 (held to the width); 110%.
        await waitFor(() => expect(page().style.width).toBe('1126.4px'));
        expect(page().style.height).toBe('563.2px');
    });
});

describe('Finishing an issue in the reader (beta.061)', () => {
    let posts: any[] = [];
    const useFile = (pages: string[]) => {
        posts = [];
        global.fetch = vi.fn().mockImplementation((url: string, options?: any) => {
            if (url.includes('/api/reader/pages')) return Promise.resolve({ ok: true, json: async () => ({ pages }) });
            if (url.includes('/api/progress')) {
                if (options?.method === 'POST') posts.push(JSON.parse(options.body));
                return Promise.resolve({ ok: true, json: async () => ({ currentPage: 0, isCompleted: false, bookmarks: [], issueId: 'issue-1' }) });
            }
            if (url.includes('/api/library/series')) return Promise.resolve({ json: async () => ({ isManga: false, downloadedIssues: [] }) });
            return Promise.resolve({ ok: true, json: async () => ({}) });
        });
    };
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    const open = async () => {
        render(<ReaderPage />);
        await waitFor(() => expect(screen.getByAltText(/^Page \d+$/)).toBeInTheDocument());
        // The opening save is armed 500 ms after load and sent 1.5 s later: be inside that window.
        await sleep(800);
    };

    it('turning past the last page finishes it, once, and the pending opening save does not undo it', async () => {
        useFile(['pinup.jpg']);
        await open();
        fireEvent.keyDown(window, { key: 'ArrowRight' });
        fireEvent.keyDown(window, { key: 'ArrowRight' });
        await sleep(1700);
        expect(posts).toEqual([{ filePath: '/comics/batman-001.cbz', currentPage: 1, totalPages: 1 }]);
        expect(screen.getByTitle('Mark as Read').className).toContain('text-green-500');
    }, 10000);

    it('Mark as Read right after opening is not undone by the pending opening save', async () => {
        useFile(['p1.jpg', 'p2.jpg', 'p3.jpg']);
        await open();
        fireEvent.click(screen.getByTitle('Mark as Read'));
        await sleep(1700);
        expect(posts).toEqual([{ filePath: '/comics/batman-001.cbz', currentPage: 3, totalPages: 3 }]);
    }, 10000);

    it('a file left open is still saved at the page it opened at', async () => {
        useFile(['p1.jpg', 'p2.jpg', 'p3.jpg']);
        await open();
        await sleep(1700);
        expect(posts).toEqual([{ filePath: '/comics/batman-001.cbz', currentPage: 0, totalPages: 3 }]);
    }, 10000);
});
