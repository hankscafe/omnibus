// @vitest-environment jsdom
// 15C: an unmatched finished download is often the answer to a request that is parked waiting for its
// issue - Not Found Yet, Awaiting Date, Unreleased - and the Admin Hub's "Link to request..." dropdown
// never listed those: it read the active list the request queues use. The Hub now asks for the
// waiting requests too; the dropdown offers them, saying what each waits for, and the queues and the
// download matching read the same requests as before.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { ok, stubFetchRouter } from '../../helpers/fetch';

vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('next-auth/react', () => ({
    useSession: () => ({ data: { user: { id: 'admin_1', role: 'ADMIN' } }, status: 'authenticated' }),
}));
vi.mock('next/navigation', () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
    usePathname: () => '/admin',
}));

import AdminPage from '@/app/admin/page';

const row = (id: string, status: string, name: string) => ({
    id, status, seriesName: name, activeDownloadName: name, userName: 'reader', createdAt: '2026-12-01T12:00:00.000Z',
    imageUrl: null, progress: 0, retryCount: 0, downloadLink: null, seriesPath: null,
});
const ACTIVE = [row('r_pending', 'PENDING', 'Batman #1')];
const WAITING = [
    row('r_nf', 'NOT_FOUND', 'Saga #61'),
    row('r_ar', 'AWAITING_RELEASE', 'Monstress #50'),
    row('r_un', 'UNRELEASED', 'Absolute Batman #20'),
];

describe('Admin Hub: "Link to request..." offers the requests waiting for their issue (15C)', () => {
    let asked: string[];

    beforeEach(() => {
        asked = [];
        stubFetchRouter([
            ['/api/admin/requests', (u) => {
                asked.push(u);
                const q = new URL(u, 'http://localhost').searchParams;
                return ok(q.get('includeWaiting') === 'true' ? [...ACTIVE, ...WAITING] : ACTIVE);
            }],
            ['/api/admin/stats', () => ok({ success: true, totalRequests: 4, completed30d: 0, failed30d: 0, totalUsers: 1 })],
            ['/api/admin/active-downloads', () => ok({ success: true, activeDownloads: [
                { id: 'hash1', name: 'Saga.061.2026.Digital.cbz', progress: '100', status: 'completed', clientName: 'qBittorrent', size: '48 MB' },
            ] })],
            ['/api/admin/health', () => ok({ checks: [] })],
        ]);
    });

    it('asks for the active requests and the waiting ones', async () => {
        await act(async () => { render(<AdminPage />); });

        // Request Management, on the same page, asks for every request; the Hub's own list is the active one.
        const hub = asked.map(u => new URL(u, 'http://localhost').searchParams).filter(q => q.get('activeOnly') === 'true');
        expect(hub.length).toBeGreaterThan(0);
        expect(hub.every(q => q.get('includeWaiting') === 'true')).toBe(true);
    });

    it('lists the waiting requests in the dropdown, saying what each waits for', async () => {
        await act(async () => { render(<AdminPage />); });

        const options = Array.from(screen.getByDisplayValue('Link to request...').querySelectorAll('option')).map(o => [o.value, o.textContent]);
        expect(options).toEqual([
            ['', 'Link to request...'],
            ['r_pending', 'Batman #1 (reader)'],
            ['r_nf', 'Saga #61 (reader) - Not Found Yet'],
            ['r_ar', 'Monstress #50 (reader) - Awaiting Date'],
            ['r_un', 'Absolute Batman #20 (reader) - Unreleased'],
        ]);
    });

    it('keeps the waiting requests out of the request queue', async () => {
        await act(async () => { render(<AdminPage />); });

        // The active request is a queue row as well as an option; a waiting one is an option alone.
        expect(screen.getAllByText(/Batman #1\b/).some(el => el.tagName !== 'OPTION')).toBe(true);
        for (const name of ['Saga #61', 'Monstress #50', 'Absolute Batman #20']) {
            expect(screen.getAllByText(new RegExp(name)).every(el => el.tagName === 'OPTION')).toBe(true);
        }
    });
});
