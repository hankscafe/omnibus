// @vitest-environment jsdom
// v1.4.12-beta.049: Edit Info's MangaUpdates link picker.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }));

import { MangaLinkPicker } from '@/components/manga-link-picker';

describe('MangaLinkPicker', () => {
    beforeEach(() => {
        global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
            if (!init) return { ok: true, json: async () => ({ results: [{ id: '9', title: 'Tower of God', type: 'Manhwa', year: 2010 }] }) };
            return { ok: true, json: async () => ({ success: true }) };
        }) as never;
    });

    it('says what the series is linked to', () => {
        const { unmount } = render(<MangaLinkPicker seriesId="s1" seriesName="Tower of God" linkedTitle="Tower of God" linkBy="AUTO" />);
        expect(screen.getByText('Tower of God (found automatically)')).toBeInTheDocument();
        unmount();
        render(<MangaLinkPicker seriesId="s1" seriesName="X" linkedTitle={null} linkBy="NONE" />);
        expect(screen.getByText('None (never looked up)')).toBeInTheDocument();
    });

    it('searches MangaUpdates and keeps the pick', async () => {
        render(<MangaLinkPicker seriesId="s1" seriesName="Tower of God" linkedTitle={null} linkBy={null} />);
        fireEvent.click(screen.getByRole('button', { name: 'Search' }));
        await waitFor(() => expect(screen.getByText('Tower of God')).toBeInTheDocument());
        expect(global.fetch).toHaveBeenCalledWith('/api/library/series/manga-link?q=Tower%20of%20God');
        fireEvent.click(screen.getByText('Tower of God'));
        await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/library/series/manga-link', expect.objectContaining({
            method: 'POST', body: JSON.stringify({ seriesId: 's1', by: 'ADMIN', id: '9' }),
        })));
        await waitFor(() => expect(screen.getByText('Tower of God (your pick)')).toBeInTheDocument());
    });

    it("says there is none", async () => {
        render(<MangaLinkPicker seriesId="s1" seriesName="X" linkedTitle={null} linkBy="AUTO" />);
        fireEvent.click(screen.getByRole('button', { name: 'None' }));
        await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/library/series/manga-link', expect.objectContaining({ body: JSON.stringify({ seriesId: 's1', by: 'NONE' }) })));
    });
});
