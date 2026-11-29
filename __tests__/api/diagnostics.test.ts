import { describe, it, expect, vi } from 'vitest';
import { POST } from '@/app/api/admin/diagnostics/route';
import { loggerLog } from '../helpers/setup-global';

const mocks = vi.hoisted(() => ({
    libraryFindMany: vi.fn(),
    fsRemove: vi.fn(),
    fsExistsSync: vi.fn(),
    log: vi.fn()
}));

vi.mock('@/lib/db', () => ({
    prisma: { library: { findMany: mocks.libraryFindMany } }
}));

vi.mock('fs-extra', () => ({
    default: { remove: mocks.fsRemove, existsSync: mocks.fsExistsSync }
}));

vi.mock('next-auth/next', () => ({
    getServerSession: vi.fn().mockResolvedValue({ user: { id: 'admin_1', role: 'ADMIN' } })
}));


describe('API Route: System Diagnostics', () => {

    it('SECURITY: should block directory traversal attempts when deleting orphans', async () => {
        mocks.libraryFindMany.mockResolvedValue([{ path: '/data/comics' }]);
        mocks.fsExistsSync.mockReturnValue(true);

        const req = new Request('http://localhost/api/admin/diagnostics', {
            method: 'POST',
            body: JSON.stringify({
                action: 'delete-orphans',
                payload: { paths: ['/data/comics/../../../etc/passwd'] }
            })
        });

        const res = await POST(req);
        const data = await res.json();

        expect(data.success).toBe(true); // Fails open to the client, but doesn't actually delete
        expect(mocks.fsRemove).not.toHaveBeenCalled(); // The actual physical deletion MUST be blocked
        expect(loggerLog).toHaveBeenCalledWith(
            expect.stringContaining('Blocked unauthorized path deletion'),
            'warn'
        );
    });

    it('should successfully delete orphans if within authorized bounds', async () => {
        mocks.libraryFindMany.mockResolvedValue([{ path: '/data/comics' }]);
        mocks.fsExistsSync.mockReturnValue(true);

        const req = new Request('http://localhost/api/admin/diagnostics', {
            method: 'POST',
            body: JSON.stringify({
                action: 'delete-orphans',
                payload: { paths: ['/data/comics/orphaned_file.cbz'] }
            })
        });

        await POST(req);

        expect(mocks.fsRemove).toHaveBeenCalledWith('/data/comics/orphaned_file.cbz');
    });

    // #284: the page drops only what was really deleted - a blocked path or a file already gone isn't.
    it('answers with exactly the files it deleted', async () => {
        mocks.libraryFindMany.mockResolvedValue([{ path: '/data/comics' }]);
        mocks.fsRemove.mockReset();
        mocks.fsExistsSync.mockImplementation((p: string) => p !== '/data/comics/already_gone.cbz');

        const req = new Request('http://localhost/api/admin/diagnostics', {
            method: 'POST',
            body: JSON.stringify({
                action: 'delete-orphans',
                payload: { paths: ['/data/comics/a.cbz', '/data/comics/../../../etc/passwd', '/data/comics/already_gone.cbz'] }
            })
        });

        const data = await (await POST(req)).json();

        expect(data.success).toBe(true);
        expect(data.deleted).toEqual(['/data/comics/a.cbz']);
        expect(mocks.fsRemove).toHaveBeenCalledTimes(1);
    });
});