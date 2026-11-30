// @vitest-environment jsdom
// __tests__/components/diagnostics-orphans.test.tsx
//
// Issue #284: Diagnostics listed files no issue points at as "Wasted Files", and Select All + Delete
// removed them from disk at once, with no confirmation - though a file a scan skipped can be the
// only copy of an issue (the reporter found 130 of 156 were). Delete now asks first, says it's
// permanent and why these may not be spare copies, and the list only drops the files the server
// actually deleted.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import DiagnosticsPage from '@/app/admin/diagnostics/page';

const toastMock = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({
    useToast: () => ({ toast: toastMock }),
}));

global.ResizeObserver = vi.fn().mockImplementation(() => ({
    observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn()
}));
window.HTMLElement.prototype.scrollIntoView = vi.fn();
window.HTMLElement.prototype.hasPointerCapture = vi.fn();
window.HTMLElement.prototype.releasePointerCapture = vi.fn();

const fetchMock = vi.fn();
global.fetch = fetchMock as any;

const ORPHANS = [
    { path: '/comics/Valiant/Ninjak/Ninjak 001.cbz', name: 'Ninjak 001.cbz' },
    { path: '/comics/Valiant/Ninjak/Ninjak 002.cbz', name: 'Ninjak 002.cbz' },
];
let scanResults: typeof ORPHANS;

// The delete answer: by default the server deleted everything it was sent.
let deleteReply: (paths: string[]) => { ok: boolean; body: any } = (paths) => ({ ok: true, body: { success: true, deleted: paths } });

const deleteCalls = () => fetchMock.mock.calls
    .filter(([url, init]: any[]) => url === '/api/admin/diagnostics' && JSON.parse(init?.body || '{}').action === 'delete-orphans');

async function scanOrphans() {
    render(<DiagnosticsPage />);
    fireEvent.click(screen.getByRole('button', { name: /Orphaned Files/i }));
    fireEvent.click(screen.getByRole('button', { name: /Scan Disks/i }));
    await screen.findByText('Ninjak 001.cbz');
}

beforeEach(() => {
    toastMock.mockReset();
    fetchMock.mockReset();
    scanResults = ORPHANS;
    deleteReply = (paths) => ({ ok: true, body: { success: true, deleted: paths } });
    fetchMock.mockImplementation(async (url: string, init?: any) => {
        const body = JSON.parse(init?.body || '{}');
        if (url === '/api/admin/diagnostics' && body.action === 'scan-orphans') {
            return { ok: true, json: async () => ({ orphans: scanResults }) };
        }
        if (url === '/api/admin/diagnostics' && body.action === 'delete-orphans') {
            const r = deleteReply(body.payload.paths);
            return { ok: r.ok, json: async () => r.body };
        }
        return { ok: true, json: async () => ({}) };
    });
});

describe('Diagnostics: deleting orphaned files asks first (#284)', () => {
    it('lists only unverified copies in the single confirmation and offers Delete for a duplicate', async () => {
        const owner = { id: 'ninjak', name: 'Ninjak', folderPath: '/comics/Valiant/Ninjak' };
        scanResults = ORPHANS.map((orphan, index) => ({ ...orphan, owner, hasOtherCopy: index === 1 }));
        await scanOrphans();
        expect(screen.getAllByRole('button', { name: 'Move into series' })).toHaveLength(1);
        expect(screen.getByText('The series already has this issue.')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /Select All/i }));
        fireEvent.click(screen.getByRole('button', { name: /^Delete \(2\)$/ }));
        const dialog = within(await screen.findByRole('dialog'));
        expect(dialog.getByText(ORPHANS[0].path)).toBeInTheDocument();
        expect(dialog.queryByText(ORPHANS[1].path)).not.toBeInTheDocument();
        fireEvent.click(dialog.getByRole('button', { name: 'Delete 2 files' }));
        await waitFor(() => expect(deleteCalls()).toHaveLength(1));
        expect(JSON.parse(deleteCalls()[0][1].body).payload.confirmedOnlyCopies).toEqual([ORPHANS[0].path]);
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('renders the plain scan list without Move and warns for every selected file', async () => {
        await scanOrphans();
        expect(screen.queryByRole('button', { name: 'Move into series' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Select All/i }));
        fireEvent.click(screen.getByRole('button', { name: /^Delete \(2\)$/ }));
        const dialog = within(await screen.findByRole('dialog'));
        for (const orphan of ORPHANS) expect(dialog.getByText(orphan.path)).toBeInTheDocument();
    });

    it('says what the files are instead of calling them wasted', async () => {
        await scanOrphans();
        expect(screen.queryByText(/Wasted Files/i)).not.toBeInTheDocument();
        expect(screen.getByText(/Found 2 files no issue in Omnibus points to/i)).toBeInTheDocument();
        expect(screen.getByText(/can be the only copy of an issue/i)).toBeInTheDocument();
    });

    it('Delete opens a confirmation and deletes nothing yet', async () => {
        await scanOrphans();
        fireEvent.click(screen.getByRole('button', { name: /Select All/i }));
        fireEvent.click(screen.getByRole('button', { name: /^Delete \(2\)$/ }));

        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent(/Delete 2 files from disk\?/);
        expect(dialog).toHaveTextContent(/permanently/i);
        expect(dialog).toHaveTextContent(/only copy/i);
        expect(dialog).toHaveTextContent(/Ignore/);
        expect(deleteCalls()).toHaveLength(0);
    });

    it('Cancel deletes nothing and keeps the files listed', async () => {
        await scanOrphans();
        fireEvent.click(screen.getByRole('button', { name: /Select All/i }));
        fireEvent.click(screen.getByRole('button', { name: /^Delete \(2\)$/ }));
        await screen.findByRole('dialog');
        fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(deleteCalls()).toHaveLength(0);
        expect(screen.getByText('Ninjak 001.cbz')).toBeInTheDocument();
        expect(screen.getByText('Ninjak 002.cbz')).toBeInTheDocument();
    });

    it('confirming deletes the selected files once and drops them from the list', async () => {
        await scanOrphans();
        fireEvent.click(screen.getByRole('button', { name: /Select All/i }));
        fireEvent.click(screen.getByRole('button', { name: /^Delete \(2\)$/ }));
        await screen.findByRole('dialog');
        fireEvent.click(screen.getByRole('button', { name: /^Delete 2 files$/ }));

        await waitFor(() => expect(deleteCalls()).toHaveLength(1));
        expect(JSON.parse(deleteCalls()[0][1].body).payload.paths).toEqual(ORPHANS.map(o => o.path));
        await waitFor(() => expect(screen.queryByText('Ninjak 001.cbz')).not.toBeInTheDocument());
        expect(screen.queryByText('Ninjak 002.cbz')).not.toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('one file reads as one file', async () => {
        await scanOrphans();
        fireEvent.click(screen.getByText('Ninjak 001.cbz'));
        fireEvent.click(screen.getByRole('button', { name: /^Delete \(1\)$/ }));
        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent(/Delete 1 file from disk\?/);
        expect(screen.getByRole('button', { name: /^Delete 1 file$/ })).toBeInTheDocument();
    });

    it('a file the server did not delete stays on the list', async () => {
        deleteReply = (paths) => ({ ok: true, body: { success: true, deleted: paths.slice(0, 1) } });
        await scanOrphans();
        fireEvent.click(screen.getByRole('button', { name: /Select All/i }));
        fireEvent.click(screen.getByRole('button', { name: /^Delete \(2\)$/ }));
        await screen.findByRole('dialog');
        fireEvent.click(screen.getByRole('button', { name: /^Delete 2 files$/ }));

        await waitFor(() => expect(screen.queryByText('Ninjak 001.cbz')).not.toBeInTheDocument());
        expect(screen.getByText('Ninjak 002.cbz')).toBeInTheDocument();
        // The selection keeps only the file that's still there.
        expect(screen.getByRole('button', { name: /^Delete \(1\)$/ })).toBeInTheDocument();
    });

    it('a failed delete keeps every file listed and says so', async () => {
        deleteReply = () => ({ ok: false, body: { error: 'boom' } });
        await scanOrphans();
        fireEvent.click(screen.getByRole('button', { name: /Select All/i }));
        fireEvent.click(screen.getByRole('button', { name: /^Delete \(2\)$/ }));
        await screen.findByRole('dialog');
        fireEvent.click(screen.getByRole('button', { name: /^Delete 2 files$/ }));

        await waitFor(() => expect(deleteCalls()).toHaveLength(1));
        await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' })));
        expect(screen.getByText('Ninjak 001.cbz')).toBeInTheDocument();
        expect(screen.getByText('Ninjak 002.cbz')).toBeInTheDocument();
    });
});
