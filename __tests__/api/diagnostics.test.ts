import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { POST } from '@/app/api/admin/diagnostics/route';

const mocks = vi.hoisted(() => ({ libraryFindMany: vi.fn(), scan: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/db', () => ({
    prisma: {
        library: { findMany: mocks.libraryFindMany },
        systemSetting: { findUnique: vi.fn().mockResolvedValue(null) },
    },
}));
vi.mock('@/lib/library-scanner', () => ({ LibraryScanner: { scan: mocks.scan } }));
vi.mock('next-auth/next', () => ({
    getServerSession: vi.fn().mockResolvedValue({ user: { id: 'admin_1', role: 'ADMIN' } }),
}));

describe('Diagnostics orphan actions', () => {
    let scratch: string;
    let library: string;
    let folderPath: string;
    let source: string;
    let destination: string;
    let inspect: ReturnType<typeof vi.fn>;

    const request = (action: string, payload: object) => POST(new Request('http://localhost/api/admin/diagnostics', {
        method: 'POST',
        body: JSON.stringify({ action, payload }),
    }));

    const scanOrphans = async () => {
        inspect.mockImplementationOnce(async () => Response.json({ success: true, orphaned_files: [source] }));
        const res = await request('scan-orphans', {});
        expect(res.status).toBe(200);
        return (await res.json()).orphans;
    };

    const orphan = (file: string, hasOtherCopy = false) => ({
        path: file, owner: { id: 'nova', name: 'Nova', folderPath }, hasOtherCopy,
    });

    beforeEach(async () => {
        scratch = await mkdtemp(path.join(tmpdir(), 'omnibus-diagnostics-'));
        library = path.join(scratch, 'comics');
        folderPath = path.join(library, 'Nova');
        const alternate = path.join(library, 'Alternate');
        await Promise.all([mkdir(alternate, { recursive: true }), mkdir(folderPath, { recursive: true })]);
        source = path.join(alternate, 'Nova #002.cbz');
        destination = path.join(folderPath, path.basename(source));
        await writeFile(source, 'orphan');
        mocks.libraryFindMany.mockResolvedValue([{ path: library }]);
        inspect = vi.fn().mockImplementation(async () => Response.json([orphan(source)]));
        vi.stubGlobal('fetch', inspect);
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        await rm(scratch, { recursive: true, force: true });
    });

    it('moves the orphan into its matched series and requests a targeted scan', async () => {
        const res = await request('move-orphan', { path: source, seriesId: 'nova' });

        expect(await res.json()).toEqual({ success: true, scanAccepted: true, originalRetained: false });
        await expect(readFile(destination, 'utf8')).resolves.toBe('orphan');
        await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(mocks.scan).toHaveBeenCalledWith(folderPath);
    });

    it('refuses to move an orphan when the series already has another copy', async () => {
        inspect.mockImplementation(async () => Response.json([orphan(source, true)]));
        const res = await request('move-orphan', { path: source, seriesId: 'nova' });
        expect(res.status).toBe(409);
        await expect(readFile(source, 'utf8')).resolves.toBe('orphan');
        await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('returns the plain orphan list when inspection fails and blocks mutations', async () => {
        inspect.mockImplementation(async () => new Response(null, { status: 503 }));
        expect(await scanOrphans()).toEqual([{
            path: source, name: path.basename(source), owner: null, hasOtherCopy: false, destinationExists: false,
        }]);
        expect((await request('delete-orphans', { paths: [source], confirmedOnlyCopies: [source] })).status).toBe(500);
        expect((await request('move-orphan', { path: source, seriesId: 'nova' })).status).toBe(500);
        await expect(readFile(source, 'utf8')).resolves.toBe('orphan');
        await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('requests a targeted scan when the published file exists but unlinking the original fails', async () => {
        expect(await scanOrphans()).toMatchObject([{ destinationExists: false }]);
        const unlink = vi.spyOn(fs, 'unlink').mockRejectedValue(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));
        try {
            const res = await request('move-orphan', { path: source, seriesId: 'nova' });

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ success: true, scanAccepted: true, originalRetained: true });
            await expect(readFile(destination, 'utf8')).resolves.toBe('orphan');
            await expect(readFile(source, 'utf8')).resolves.toBe('orphan');
            expect(mocks.scan).toHaveBeenCalledWith(folderPath);
        } finally {
            unlink.mockRestore();
        }

        expect(await scanOrphans()).toMatchObject([{ destinationExists: true, hasOtherCopy: false }]);
        await rm(destination);
        expect(await scanOrphans()).toMatchObject([{ destinationExists: false }]);
    });

    it('checks the current destination after deleting an orphan and finding a replacement at its path', async () => {
        await writeFile(destination, 'unrelated file with the same name');
        expect(await scanOrphans()).toMatchObject([{ destinationExists: true, hasOtherCopy: false }]);

        const res = await request('delete-orphans', { paths: [source], confirmedOnlyCopies: [source] });
        expect(res.status).toBe(200);
        await rm(destination);
        await writeFile(source, 'replacement');
        expect(await scanOrphans()).toMatchObject([{ destinationExists: false }]);
    });

    it('does not treat an orphan already in the series folder as its own destination clash', async () => {
        folderPath = path.dirname(source);
        expect(await scanOrphans()).toMatchObject([{ destinationExists: false }]);
    });

    it('leaves both files untouched on a name clash', async () => {
        await writeFile(destination, 'existing');
        const res = await request('move-orphan', { path: source, seriesId: 'nova' });

        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: expect.stringContaining('already exists') });
        await expect(readFile(destination, 'utf8')).resolves.toBe('existing');
        await expect(readFile(source, 'utf8')).resolves.toBe('orphan');
        expect(mocks.scan).not.toHaveBeenCalled();
    });

    it('rejects a series folder that resolves outside the library', async () => {
        const outside = path.join(scratch, 'outside');
        await mkdir(outside);
        const symlinkFolder = path.join(library, 'outside-link');
        // A junction: Windows refuses a 'dir' symlink without Developer Mode (EPERM), and Node ignores
        // the type everywhere else.
        await symlink(outside, symlinkFolder, 'junction');
        folderPath = symlinkFolder;

        const res = await request('move-orphan', { path: source, seriesId: 'nova' });

        expect(res.status).toBe(409);
        await expect(readFile(source, 'utf8')).resolves.toBe('orphan');
        await expect(readFile(path.join(outside, path.basename(source)))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(mocks.scan).not.toHaveBeenCalled();
    });

    it('refuses a traversal path even if inspection returns a match', async () => {
        const outside = path.join(scratch, 'Outside.cbz');
        await writeFile(outside, 'outside');
        const traversal = library + '/Alternate/../../Outside.cbz';
        inspect.mockImplementation(async () => Response.json([orphan(traversal)]));

        expect((await request('move-orphan', { path: traversal, seriesId: 'nova' })).status).toBe(409);
        expect((await request('delete-orphans', { paths: [traversal], confirmedOnlyCopies: [traversal] })).status).toBe(409);
        await expect(readFile(outside, 'utf8')).resolves.toBe('outside');
        expect(mocks.scan).not.toHaveBeenCalled();
    });

    it('requires exact confirmation for the selected only copy before deleting any files', async () => {
        const duplicate = path.join(path.dirname(source), 'Nova #001.cbz');
        await writeFile(duplicate, 'duplicate');
        inspect.mockImplementation(async () => Response.json([orphan(source), orphan(duplicate, true)]));

        const paths = [source, duplicate];
        const blocked = await request('delete-orphans', { paths, confirmedOnlyCopies: [duplicate] });
        expect(blocked.status).toBe(409);
        expect(await blocked.json()).toEqual({
            onlyCopies: [{ ...orphan(source), name: path.basename(source), destinationExists: false }],
        });
        await expect(readFile(source, 'utf8')).resolves.toBe('orphan');
        await expect(readFile(duplicate, 'utf8')).resolves.toBe('duplicate');

        const allowed = await request('delete-orphans', { paths, confirmedOnlyCopies: [source] });
        expect(await allowed.json()).toEqual({ success: true, deleted: paths });
        await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(readFile(duplicate)).rejects.toMatchObject({ code: 'ENOENT' });
    });
});
