// @vitest-environment jsdom
// __tests__/components/panel-check-modal.test.tsx
//
// beta.064 (guided view): the admin's panel check. It draws what the engine found on every page, in either
// reading order, says why a page is shown whole, and copies a report with no titles or file names in it.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import PanelCheckModal, { summarizePanels } from '@/components/panel-check-modal';
import PageManagerModal from '@/components/page-manager-modal';
import type { PagePanelsPayload } from '@/types/api/reader-panels';

const spies = vi.hoisted(() => ({ toast: vi.fn(), copy: vi.fn() }));
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: spies.toast }) }));
vi.mock('@/lib/utils/clipboard', () => ({ copyText: spies.copy }));
global.ResizeObserver = vi.fn().mockImplementation(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() }));

const box = (x: number) => ({ x, y: 0.1, w: 0.4, h: 0.8 });
const ANSWERS: Record<string, PagePanelsPayload> = {
    'art/01.jpg': { v: 1, kind: 'panels', panels: [box(0.05), box(0.55)], order: { ltr: [0, 1], rtl: [1, 0] }, width: 1000, height: 1500, ms: 90, cached: false },
    'art/02.jpg': { v: 1, kind: 'single', panels: [], order: { ltr: [], rtl: [] }, width: 1000, height: 1500, why: 'one panel fills the page', ms: 40, cached: false },
    'art/03.jpg': { v: 1, kind: 'skipped', panels: [], order: { ltr: [], rtl: [] }, width: 800, height: 9000, why: 'a long strip, not a page', ms: 2, cached: true },
};
const fetchMock = vi.fn();
let busiest = 0;
const source = { filePath: '/comics/Secret Title/Secret Title 001.cbz', label: 'Secret Title #1' };

beforeEach(() => {
    vi.clearAllMocks();
    spies.copy.mockResolvedValue(true);
    vi.stubGlobal('fetch', fetchMock);
    busiest = 0;
    let busy = 0;
    fetchMock.mockImplementation(async (url: string) => {
        const u = new URL(url, 'http://x');
        if (u.pathname === '/api/reader/pages') return { ok: true, status: 200, json: async () => ({ pages: Object.keys(ANSWERS) }) };
        busiest = Math.max(busiest, ++busy);
        await new Promise(r => setTimeout(r, 5));
        busy--;
        return { ok: true, status: 200, json: async () => ANSWERS[u.searchParams.get('page')!] };
    });
});

const steps = () => screen.getAllByTestId('panel-box').map(b => [b.style.left, b.textContent]);

describe('Check Panels', () => {
    it('draws the boxes numbered in the chosen reading order, and says why a page is whole', async () => {
        render(<PanelCheckModal open onOpenChange={vi.fn()} source={source} />);
        await screen.findByText(/2 panels · 90 ms/);
        expect(steps()).toEqual([['5%', '1'], ['55%', '2']]);
        expect(screen.getAllByTestId('panel-box')[0]).toHaveStyle({ top: '10%', width: '40%', height: '80%' });
        fireEvent.click(screen.getByRole('button', { name: 'Right to left' }));
        expect(steps()).toEqual([['55%', '1'], ['5%', '2']]);

        expect(await screen.findByText(/Shown whole: one panel fills the page · 40 ms/)).toBeInTheDocument();
        expect(await screen.findByText(/Shown whole: a long strip, not a page · kept/)).toBeInTheDocument();
        expect(screen.getByTestId('panel-summary')).toHaveTextContent('3 pages · 1 with panels · 1 shown whole · 1 not searched · 90 ms a page, 90 ms at most');
        expect(busiest).toBeLessThanOrEqual(2);
        expect(fetchMock.mock.calls.filter(c => String(c[0]).startsWith('/api/reader/panels'))).toHaveLength(3);
    });

    it('shows one page larger, with the pages either side of it', async () => {
        render(<PanelCheckModal open onOpenChange={vi.fn()} source={source} />);
        await screen.findByText(/2 panels · 90 ms/);
        fireEvent.click(screen.getByRole('button', { name: 'Show page 1 larger' }));
        expect(screen.getByText(/Page 1 of 3 · 2 panels/)).toBeInTheDocument();
        expect(screen.getAllByTestId('panel-box')).toHaveLength(2);
        expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        expect(screen.getByText(/Page 2 of 3/)).toBeInTheDocument();
        expect(screen.queryAllByTestId('panel-box')).toHaveLength(0);
        fireEvent.click(screen.getByRole('button', { name: 'All pages' }));
        expect(screen.getByRole('button', { name: 'Show page 3 larger' })).toBeInTheDocument();
    });

    it('copies a report with the boxes of the pages marked wrong, and no title or file name', async () => {
        render(<PanelCheckModal open onOpenChange={vi.fn()} source={source} />);
        await screen.findByText(/a long strip/);
        await screen.findByText(/2 panels · 90 ms/);
        fireEvent.click(screen.getAllByRole('button', { name: /Wrong/ })[0]);
        expect(screen.getByTestId('panel-summary')).toHaveTextContent('1 marked wrong');
        fireEvent.click(screen.getByRole('button', { name: /Copy report/ }));
        await waitFor(() => expect(spies.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Report copied' })));
        const text = spies.copy.mock.calls[0][0] as string;
        expect(text).not.toMatch(/Secret|art\/|\.jpg|\.cbz/);
        const report = JSON.parse(text);
        expect(report).toMatchObject({ finder: 1, direction: 'ltr', pages: 3, looked: 3, wrong: 1, withPanels: 1, whole: 1, skipped: 1 });
        expect(report.list[0]).toMatchObject({ page: 1, wrong: true, size: [1000, 1500], boxes: ANSWERS['art/01.jpg'].panels });
        expect(report.list[1]).toEqual({ page: 2, kind: 'single', panels: 0, ms: 40, cached: false, why: 'one panel fills the page' });
        // A second press takes the mark off again.
        fireEvent.click(screen.getAllByRole('button', { name: /Wrong/ })[0]);
        expect(screen.getByTestId('panel-summary')).not.toHaveTextContent('marked wrong');
    });

    it('carries on past a page that fails, and says so when the pages cannot be listed', async () => {
        const answer = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url: string) => url.includes('01.jpg') ? { ok: false, status: 500, json: async () => ({ error: 'Server Error' }) } : answer(url));
        const { unmount } = render(<PanelCheckModal open onOpenChange={vi.fn()} source={source} />);
        expect(await screen.findByText(/Shown whole: Server Error/)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByTestId('panel-summary')).toHaveTextContent('3 pages · 0 with panels · 1 shown whole · 1 not searched · 1 failed'));
        unmount();
        fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({ error: 'File not found' }) });
        render(<PanelCheckModal open onOpenChange={vi.fn()} source={source} />);
        expect(await screen.findByText('File not found')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Copy report/ })).toBeDisabled();
    });

    it('stops asking once it is closed, and asks for nothing until it is opened', async () => {
        const { rerender } = render(<PanelCheckModal open={false} onOpenChange={vi.fn()} source={source} />);
        expect(fetchMock).not.toHaveBeenCalled();
        rerender(<PanelCheckModal open onOpenChange={vi.fn()} source={source} />);
        await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(1));
        const signal = fetchMock.mock.calls[1][1].signal as AbortSignal;
        const asked = fetchMock.mock.calls.length;
        rerender(<PanelCheckModal open={false} onOpenChange={vi.fn()} source={source} />);
        expect(signal.aborted).toBe(true);
        await new Promise(r => setTimeout(r, 30));
        expect(fetchMock.mock.calls.length).toBe(asked);
    });

    it('opens from the Page Manager, over it', async () => {
        render(<PageManagerModal open onOpenChange={vi.fn()} queue={[{ issueId: 'i1', ...source }]} />);
        await screen.findByTitle('art/01.jpg');
        expect(fetchMock.mock.calls.some(c => String(c[0]).startsWith('/api/reader/panels'))).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: /Check Panels/ }));
        const dialog = await screen.findByRole('dialog', { name: /Check Panels — Secret Title #1/ });
        expect(await within(dialog).findByText(/2 panels · 90 ms/)).toBeInTheDocument();
    });
});

describe('summarizePanels', () => {
    it('times only pages looked at now', () => {
        const a = ANSWERS['art/01.jpg'];
        expect(summarizePanels([a, { ...a, ms: 10 }, { ...a, ms: 300 }, { ...a, ms: 1, cached: true }, { ...a, kind: 'none', ms: 9000, failed: true }]))
            .toEqual({ withPanels: 4, whole: 0, skipped: 0, failed: 1, typicalMs: 90, longestMs: 300 });
        expect(summarizePanels([])).toMatchObject({ typicalMs: null, longestMs: null });
    });
});
