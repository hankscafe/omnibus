// POST /api/admin/manual-import: the Admin Hub's "Link to request..." on an unmatched finished
// download. It names the download on the request and runs the import.
//
// Needs Review slice: a download of an issue the library already has is never filed as a second copy
// (importer.ts, #295); when that issue is the one the request asked for, the import closes the request
// on the spot with a note saying where the download is. The import still says it filed nothing, so the
// Hub said "Import Failed" over a request that was done. The route now says what the import did - and
// when it filed nothing, the request's own note says why.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getServerSession } from 'next-auth/next';
import { auditLog } from '../helpers/setup-global';

const mocks = vi.hoisted(() => ({
    importRequest: vi.fn(),
    findRequest: vi.fn(),
    updateRequest: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/lib/db', () => ({
    prisma: { request: { findUnique: mocks.findRequest, update: mocks.updateRequest } },
}));
vi.mock('@/lib/importer', () => ({ Importer: { importRequest: mocks.importRequest } }));
vi.mock('next-auth/next', () => ({ getServerSession: vi.fn() }));

import { POST } from '@/app/api/admin/manual-import/route';

const post = (body: unknown) => POST(new Request('http://localhost/api/admin/manual-import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));
const LINK = { requestId: 'r1', torrentName: 'Batman.037.2016.Digital.cbz', torrentId: 'hash1' };
const SECOND_COPY = "#37 was already in the library (Batman #037.cbz), so this download wasn't filed as a second copy. It is still at /downloads/Batman.037.2016.Digital.cbz.";

beforeEach(() => {
    vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'u_admin', name: 'adam', role: 'ADMIN' } } as never);
    mocks.importRequest.mockReset();
    mocks.findRequest.mockReset();
    mocks.updateRequest.mockClear();
    auditLog.mockClear();
});

describe('POST /api/admin/manual-import', () => {
    it('names the download on the request, imports it and says so', async () => {
        mocks.importRequest.mockResolvedValue(true);

        const res = await post(LINK);

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, message: 'Import successful' });
        expect(mocks.updateRequest).toHaveBeenCalledWith({
            where: { id: 'r1' }, data: { activeDownloadName: 'Batman.037.2016.Digital.cbz', downloadLink: 'hash1' },
        });
        expect(mocks.importRequest).toHaveBeenCalledWith('r1');
        expect(auditLog).toHaveBeenCalledWith('MANUAL_IMPORT_TRIGGERED', { requestId: 'r1', torrentName: 'Batman.037.2016.Digital.cbz' }, 'u_admin');
    });

    it('says the request was closed without filing when its issue was already in the library', async () => {
        mocks.importRequest.mockResolvedValue(false);
        mocks.findRequest.mockResolvedValue({ status: 'COMPLETED', statusNote: SECOND_COPY });

        const res = await post(LINK);

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, filed: false, message: SECOND_COPY });
        expect(mocks.findRequest).toHaveBeenCalledWith({ where: { id: 'r1' }, select: { status: true, statusNote: true } });
        expect(auditLog).toHaveBeenCalledWith('MANUAL_IMPORT_TRIGGERED', { requestId: 'r1', torrentName: 'Batman.037.2016.Digital.cbz', filed: false }, 'u_admin');
    });

    it("gives the request's note as the reason when the import filed nothing", async () => {
        const note = "#1 already has a file in the library (Batman #001.cbz), so this download wasn't filed as a second copy. It is still at /downloads/x.cbz. The request is for #2.";
        mocks.importRequest.mockResolvedValue(false);
        mocks.findRequest.mockResolvedValue({ status: 'NEEDS_REVIEW', statusNote: note });

        const res = await post(LINK);

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ success: false, error: note });
        expect(auditLog).not.toHaveBeenCalled();
    });

    it('falls back to the general reason when the request has no note', async () => {
        mocks.importRequest.mockResolvedValue(false);
        mocks.findRequest.mockResolvedValue(null);

        const res = await post(LINK);

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ success: false, error: 'Import failed. Check system logs for path or mapping errors.' });
    });
});
