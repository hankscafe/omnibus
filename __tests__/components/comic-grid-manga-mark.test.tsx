// @vitest-environment jsdom
// v1.4.12-beta.044: an admin marks a Discover item manga or not manga from its dialog; nobody else sees
// the buttons.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ComicGrid } from '@/components/comic-grid';

const session = vi.hoisted(() => ({ role: 'ADMIN' }));
vi.mock('next-auth/react', () => ({
    useSession: () => ({ data: { user: { role: session.role, canRequest: true } } })
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/use-toast', () => ({
    useToast: () => ({ toast })
}));

global.ResizeObserver = vi.fn().mockImplementation(() => ({
    observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn()
}));
window.PointerEvent = class PointerEvent extends Event {} as any;
window.HTMLElement.prototype.scrollIntoView = vi.fn();
window.HTMLElement.prototype.hasPointerCapture = vi.fn();
window.HTMLElement.prototype.releasePointerCapture = vi.fn();

describe('ComicGrid: the manga mark (beta.044)', () => {
    beforeEach(() => {

        global.fetch = vi.fn(async (url: string) => {
            if (url.includes('/api/library/ids')) {
                return {
                    ok: true,
                    json: async () => ({
                        series: [],
                        monitored: [],
                        issues: [100], // Mock Issue ID 100 as owned
                        covered: [102], // #203 COLLECTED coverage: 102 is reprinted in an owned trade
                        requests: [
                            { volumeId: 200, name: 'Spider-Man #1', status: 'PENDING' }
                        ]
                    })
                };
            }
            if (url.includes('/api/discover')) {
                return {
                    ok: true,
                    json: async () => ({
                        results: [
                            { id: 100, volumeId: 50, name: 'Batman #1', image: 'batman.jpg', issueNumber: '1' },
                            { id: 101, volumeId: 200, name: 'Spider-Man #1', image: 'spiderman.jpg', issueNumber: '1' },
                            { id: 102, volumeId: 300, name: 'Superman #1', image: 'superman.jpg', issueNumber: '1' }
                        ],
                        nextOffset: null
                    })
                };
            }
            if (url.includes('/api/issue-details')) {
                return { ok: true, json: async () => ({ id: 102, name: 'Superman #1', description: 'Man of Steel' }) };
            }
            if (url.includes('/api/series-issues')) {
                return { ok: true, json: async () => ({ results: [] }) };
            }
            return { ok: true, json: async () => ({ success: true }) };
        }) as any;
    });

    const openSuperman = async () => {
        render(<ComicGrid title="New Releases" type="new" />);
        await waitFor(() => expect(screen.getByLabelText('View details for Superman #1')).toBeInTheDocument());
        fireEvent.click(screen.getByLabelText('View details for Superman #1'));
        await waitFor(() => expect(screen.getByText('Request Issue')).toBeInTheDocument());
    };

    it("lets an admin say an item is manga, and tells them what follows", async () => {
        session.role = 'ADMIN';
        await openSuperman();

        fireEvent.click(screen.getByText('This is manga'));

        await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/admin/manga-verdict', expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ metadataSource: 'COMICVINE', volumeId: '300', isManga: true }),
        })));
        await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Marked as manga' })));
    });

    it('lets an admin say it is not manga', async () => {
        session.role = 'ADMIN';
        await openSuperman();
        fireEvent.click(screen.getByText('This is not manga'));
        await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/admin/manga-verdict', expect.objectContaining({
            body: JSON.stringify({ metadataSource: 'COMICVINE', volumeId: '300', isManga: false }),
        })));
    });

    it('shows no mark to anyone else', async () => {
        session.role = 'USER';
        await openSuperman();
        expect(screen.queryByText('This is manga')).toBeNull();
        expect(screen.queryByText('This is not manga')).toBeNull();
    });
});
