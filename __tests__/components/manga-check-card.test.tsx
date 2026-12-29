// @vitest-environment jsdom
// v1.4.12-beta.047: Settings → Discovery's Manga check lists disagreements; a click applies or keeps one.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }));

import { MangaCheckCard } from '@/components/manga-check-card';

describe('MangaCheckCard', () => {
    beforeEach(() => {
        global.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
            if (!init) return { ok: true, json: async () => ({ rows: [{ id: 's1', name: 'Naruto', year: 2003, publisher: 'VIZ Media', isManga: false, suggestManga: true, reason: 'its publisher "VIZ Media" is on the manga list' }] }) };
            return { ok: true, json: async () => ({ success: true }) };
        }) as never;
    });

    it('lists nothing until asked, then each disagreement with its reason', async () => {
        render(<MangaCheckCard />);
        expect(screen.queryByText(/Naruto/)).toBeNull();
        fireEvent.click(screen.getByText('Check my library'));
        await waitFor(() => expect(screen.getByText(/Naruto/)).toBeInTheDocument());
        expect(screen.getByText(/looks like manga: its publisher "VIZ Media" is on the manga list/)).toBeInTheDocument();
    });

    it('applies the suggestion on a click and drops the row', async () => {
        render(<MangaCheckCard />);
        fireEvent.click(screen.getByText('Check my library'));
        await waitFor(() => expect(screen.getByText('Make it manga')).toBeInTheDocument());
        fireEvent.click(screen.getByText('Make it manga'));
        await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/admin/manga-check', expect.objectContaining({ method: 'POST', body: JSON.stringify({ seriesId: 's1', action: 'apply' }) })));
        await waitFor(() => expect(screen.queryByText(/Naruto \(2003\)/)).toBeNull());
    });

    it("says so when the series' folder stayed where it is (beta.069)", async () => {
        const list = global.fetch as unknown as (url: string, init?: RequestInit) => Promise<unknown>;
        global.fetch = vi.fn(async (url: string, init?: RequestInit) => init
            ? { ok: true, json: async () => ({ success: true, folderKept: "The folder stayed where it is: it's a library's main folder." }) }
            : list(url)) as never;
        render(<MangaCheckCard />);
        fireEvent.click(screen.getByText('Check my library'));
        fireEvent.click(await screen.findByText('Make it manga'));
        await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: 'Naruto is now manga', description: "The folder stayed where it is: it's a library's main folder." }));
    });

    it('keeps it as it is on "Keep"', async () => {
        render(<MangaCheckCard />);
        fireEvent.click(screen.getByText('Check my library'));
        await waitFor(() => expect(screen.getByText('Keep')).toBeInTheDocument());
        fireEvent.click(screen.getByText('Keep'));
        await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/admin/manga-check', expect.objectContaining({ body: JSON.stringify({ seriesId: 's1', action: 'keep' }) })));
    });
});
