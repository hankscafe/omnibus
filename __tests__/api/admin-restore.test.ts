// __tests__/api/admin-restore.test.ts
// Backup restore and the folders it brings back (beta.018 follow-up). A restore writes every table as
// the backup has it - libraries, settings and download clients, but also every series folder and
// issue file path - so a folder the server can't use must NOT block it: a backup moved from a native
// Windows install to Docker has C:\ paths everywhere and has to come in before they can be fixed.
// The restore trims the folder settings Settings would have trimmed, restores everything, and says
// which folders need fixing.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST } from '@/app/api/admin/restore/route';
import { auditLog } from '../helpers/setup-global';

const mocks = vi.hoisted(() => ({
    getServerSession: vi.fn(),
    settingFindUnique: vi.fn(),
    transaction: vi.fn(),
    storedFolderProblem: vi.fn(),
    tx: {
        systemSetting: { upsert: vi.fn() },
        library: { upsert: vi.fn() },
        downloadClient: { upsert: vi.fn() },
        series: { upsert: vi.fn() },
        issue: { upsert: vi.fn() },
        attachedVolume: { upsert: vi.fn(), findMany: vi.fn(async (): Promise<{ id: string }[]> => []) },
        mangaVerdict: { upsert: vi.fn() },
        seriesFollow: { upsert: vi.fn() },
    },
}));

vi.mock('next-auth/next', () => ({ getServerSession: mocks.getServerSession }));
vi.mock('@/lib/db', () => ({
    prisma: {
        systemSetting: { findUnique: mocks.settingFindUnique },
        $transaction: mocks.transaction,
    }
}));
vi.mock('@/lib/utils/stored-folder', () => ({ storedFolderProblem: mocks.storedFolderProblem }));

const restore = (data: Record<string, unknown>) => {
    const form = new FormData();
    form.append('file', new File([JSON.stringify({ data })], 'omnibus-backup.json', { type: 'application/json' }));
    return POST(new Request('http://localhost/api/admin/restore', { method: 'POST', body: form }));
};

const upsertedRow = (model: { upsert: ReturnType<typeof vi.fn> }, id: string) =>
    model.upsert.mock.calls.map(([args]) => args).find(a => a.where.id === id || a.where.key === id);

describe('Backup restore: the folders it brings back', () => {
    beforeEach(() => {
        mocks.getServerSession.mockResolvedValue({ user: { id: 'admin_1', role: 'ADMIN' } });
        mocks.settingFindUnique.mockResolvedValue({ key: 'setup_complete', value: 'true' });
        mocks.transaction.mockImplementation(async (fn: (tx: typeof mocks.tx) => unknown) => fn(mocks.tx));
        mocks.storedFolderProblem.mockReturnValue(null);
        auditLog.mockResolvedValue(undefined);
    });

    it('trims the folder settings, as Settings would have, and leaves every other value alone', async () => {
        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: ' /data/comics ' }],
            downloadClients: [{ id: 'c_1', name: 'SABnzbd', localPath: '/data/downloads ', remotePath: ' /downloads' }],
            settings: [{ key: 'download_path', value: ' /data/downloads' }, { key: 'site_title', value: '  Omnibus  ' }],
        });

        expect(res.status).toBe(200);
        expect(upsertedRow(mocks.tx.library, 'lib_1')).toMatchObject({ create: { path: '/data/comics' }, update: { path: '/data/comics' } });
        expect(upsertedRow(mocks.tx.downloadClient, 'c_1')).toMatchObject({ create: { localPath: '/data/downloads', remotePath: ' /downloads' } });
        expect(upsertedRow(mocks.tx.systemSetting, 'download_path')).toMatchObject({ create: { value: '/data/downloads' } });
        expect(upsertedRow(mocks.tx.systemSetting, 'site_title')).toMatchObject({ create: { value: '  Omnibus  ' } });
    });

    it('restores a backup whose folders the server can\'t use, and says which ones to fix', async () => {
        mocks.storedFolderProblem.mockImplementation((p: string) => ({
            'C:\\Comics': '"C:\\Comics" is a Windows path, and Omnibus runs inside a Linux container that can\'t see it.',
            '/mnt/old-downloads': '"/mnt/old-downloads" doesn\'t exist on the server.',
            'D:\\SAB': '"D:\\SAB" is a Windows path.',
        } as Record<string, string>)[p] ?? null);

        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: 'C:\\Comics' }, { id: 'lib_2', name: 'Manga', path: '/data/manga' }],
            downloadClients: [{ id: 'c_1', name: 'SABnzbd', localPath: 'D:\\SAB' }, { id: 'c_2', name: 'qBittorrent', localPath: null }],
            settings: [{ key: 'download_path', value: '/mnt/old-downloads' }],
        });

        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.success).toBe(true);
        expect(json.warnings).toEqual([
            'Root Path of library "Comics": "C:\\Comics" is a Windows path, and Omnibus runs inside a Linux container that can\'t see it.',
            'Download Scan Root: "/mnt/old-downloads" doesn\'t exist on the server.',
            'Local Path of download client "SABnzbd": "D:\\SAB" is a Windows path.',
        ]);
        // Nothing was held back: the bad library is restored, to be fixed in Settings.
        expect(upsertedRow(mocks.tx.library, 'lib_1')).toMatchObject({ create: { path: 'C:\\Comics' } });
        // An empty Download Scan Root or an unmapped client isn't a problem (Settings allows both).
        expect(mocks.storedFolderProblem).not.toHaveBeenCalledWith(null, expect.anything());
    });

    // beta.022: series folders and issue files from another layout point outside every library and
    // can't be opened; the restore only checked the Root Paths.
    it('counts the series folders and issue files that point outside every library, with an example', async () => {
        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: '/data/comics' }],
            series: [
                { id: 's1', folderPath: 'C:\\Comics\\Batman (2016)' },
                { id: 's2', folderPath: '/data/comics/DC/Superman (2018)' },
            ],
            issues: [
                { id: 'i1', filePath: 'C:\\Comics\\Batman (2016)\\Batman 001.cbz' },
                { id: 'i2', filePath: 'C:\\Comics\\Batman (2016)\\Batman 002.cbz' },
                { id: 'i3', filePath: '/data/comics/DC/Superman (2018)/Superman 001.cbz' },
                { id: 'i4', filePath: null },
            ],
        });

        expect(res.status).toBe(200);
        expect((await res.json()).warnings).toEqual([
            '1 series folder and 2 issue files point outside every library\'s Root Path, for example "C:\\Comics\\Batman (2016)". They can\'t be opened from there: once the Root Paths are right, a library scan finds the files in the libraries.',
        ]);
        // Restored all the same.
        expect(mocks.tx.issue.upsert).toHaveBeenCalledTimes(4);
    });

    it('says nothing of paths under a Root Path that is itself wrong: its own warning covers them', async () => {
        mocks.storedFolderProblem.mockImplementation((p: string) => (p === 'C:\\Comics' ? '"C:\\Comics" is a Windows path.' : null));
        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: 'C:\\Comics' }],
            series: [{ id: 's1', folderPath: 'C:\\Comics\\Batman (2016)' }],
            issues: [{ id: 'i1', filePath: 'C:\\Comics\\Batman (2016)\\Batman 001.cbz' }],
        });

        expect((await res.json()).warnings).toEqual(['Root Path of library "Comics": "C:\\Comics" is a Windows path.']);
    });

    it('takes a series folder that is a Root Path itself as in its library', async () => {
        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: '/data/comics' }],
            series: [{ id: 's1', folderPath: '/data/comics' }],
        });

        expect((await res.json()).warnings).toEqual([]);
    });

    it('names an issue file as the example when no series folder is outside', async () => {
        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: '/data/comics' }],
            series: [{ id: 's1', folderPath: '/data/comics/Batman (2016)' }],
            issues: [{ id: 'i1', filePath: '/old/Batman (2016)/Batman 001.cbz' }],
        });

        expect((await res.json()).warnings).toEqual([expect.stringMatching(/^1 issue file points outside .*for example "\/old\/Batman \(2016\)\/Batman 001\.cbz"/)]);
    });

    it('takes a folder beside a Root Path that starts with its name as outside it', async () => {
        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: '/data/comics' }],
            series: [{ id: 's1', folderPath: '/data/comics-old/Batman (2016)' }],
        });

        expect((await res.json()).warnings).toEqual([expect.stringMatching(/^1 series folder points outside/)]);
    });

    // beta.071: backups made before v1.4.12 have the issues of attached volumes, not the volumes. The issue's link is a
    // real foreign key: the first one failed the whole restore on a fresh server.
    describe('issues of attached volumes', () => {
        const issues = [
            { id: 'i1', number: '1', filePath: null, attachedVolumeId: 'gone' },
            { id: 'i2', number: '2', filePath: null, attachedVolumeId: 'here' },
            { id: 'i3', number: '3', filePath: null, attachedVolumeId: null },
            { id: 'i4', number: '4', filePath: null },
        ];
        const links = () => Object.fromEntries(mocks.tx.issue.upsert.mock.calls.map(([a]) => [a.where.id, a.create.attachedVolumeId]));

        it("restores one whose volume is nowhere without it, and says so", async () => {
            mocks.tx.issue.upsert.mockClear();
            mocks.tx.attachedVolume.findMany.mockResolvedValueOnce([{ id: 'here' }]);
            const res = await restore({ issues });
            expect(res.status).toBe(200);
            expect(mocks.tx.attachedVolume.findMany).toHaveBeenLastCalledWith({ where: { id: { in: ['gone', 'here'] } }, select: { id: true } });
            expect(links()).toEqual({ i1: null, i2: 'here', i3: null, i4: undefined });
            expect(mocks.tx.issue.upsert.mock.calls[0][0].update).toMatchObject({ attachedVolumeId: null });
            expect((await res.json()).warnings).toEqual([expect.stringMatching(/^1 issue belongs to an attached annual volume or collected edition that isn't in this backup .*It is restored in the series itself/)]);
        });

        it("asks after the backup's own volumes are in, and keeps every link when they are", async () => {
            mocks.tx.issue.upsert.mockClear();
            const restored: string[] = [];
            mocks.tx.attachedVolume.upsert.mockImplementation(async (a: { create: { id: string } }) => { restored.push(a.create.id); });
            mocks.tx.attachedVolume.findMany.mockImplementationOnce(async () => restored.map(id => ({ id })));
            const res = await restore({ attachedVolumes: [{ id: 'gone' }, { id: 'here' }], issues });
            expect(links()).toEqual({ i1: 'gone', i2: 'here', i3: null, i4: undefined });
            expect((await res.json()).warnings).toEqual([]);
        });
    });

    it('counts nothing when the backup has no libraries to compare with', async () => {
        const res = await restore({
            series: [{ id: 's1', folderPath: '/somewhere/Batman (2016)' }],
            issues: [{ id: 'i1', filePath: '/somewhere/Batman (2016)/Batman 001.cbz' }],
        });

        expect((await res.json()).warnings).toEqual([]);
    });

    it('takes a folder spelled differently (trailing slash, case) as under its Root Path', async () => {
        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: '/Data/Comics/' }],
            series: [{ id: 's1', folderPath: '/data/comics/DC/Batman (2016)/' }],
            issues: [{ id: 'i1', filePath: '/data/comics/DC/Batman (2016)/Batman 001.cbz' }],
        });

        expect((await res.json()).warnings).toEqual([]);
    });

    it('answers with no warnings when every restored folder is usable', async () => {
        const res = await restore({
            libraries: [{ id: 'lib_1', name: 'Comics', path: '/data/comics' }],
            settings: [{ key: 'download_path', value: '' }],
        });

        expect(res.status).toBe(200);
        expect((await res.json()).warnings).toEqual([]);
        expect(mocks.storedFolderProblem).toHaveBeenCalledWith('/data/comics', expect.objectContaining({ example: '/data/comics' }));
    });
});

// beta.052: the tables backups used to leave out come back - attached volumes before the issues that point at
// them, and the tables nothing points at matched on their own unique key.
describe('Backup restore: the tables that were missing', () => {
    beforeEach(() => {
        mocks.getServerSession.mockResolvedValue({ user: { id: 'admin_1', role: 'ADMIN' } });
        mocks.settingFindUnique.mockResolvedValue({ key: 'setup_complete', value: 'true' });
        mocks.transaction.mockImplementation(async (fn: (tx: typeof mocks.tx) => unknown) => fn(mocks.tx));
        mocks.storedFolderProblem.mockReturnValue(null);
        auditLog.mockResolvedValue(undefined);
        for (const m of Object.values(mocks.tx)) m.upsert.mockReset().mockResolvedValue({});
    });

    it('restores the attached volumes after their series and before the issues', async () => {
        await restore({
            series: [{ id: 's1', folderPath: '/x' }],
            attachedVolumes: [{ id: 'av1', seriesId: 's1', metadataSource: 'COMICVINE', volumeId: '9' }],
            issues: [{ id: 'i1', seriesId: 's1', attachedVolumeId: 'av1' }],
        });
        const order = (m: { upsert: ReturnType<typeof vi.fn> }) => m.upsert.mock.invocationCallOrder[0];
        expect(mocks.tx.attachedVolume.upsert).toHaveBeenCalledWith({ where: { id: 'av1' }, update: expect.anything(), create: expect.anything() });
        expect(order(mocks.tx.series)).toBeLessThan(order(mocks.tx.attachedVolume));
        expect(order(mocks.tx.attachedVolume)).toBeLessThan(order(mocks.tx.issue));
    });

    it("matches a manga verdict and a follow on their own unique key, the backup's row winning", async () => {
        await restore({
            mangaVerdicts: [{ id: 'v1', metadataSource: 'COMICVINE', volumeId: '4050', verdict: 'MANGA', source: 'ADMIN' }],
            seriesFollows: [{ id: 'f1', userId: 'u1', seriesId: 's1' }],
        });
        expect(mocks.tx.mangaVerdict.upsert).toHaveBeenCalledWith({
            where: { metadataSource_volumeId: { metadataSource: 'COMICVINE', volumeId: '4050' } },
            update: { metadataSource: 'COMICVINE', volumeId: '4050', verdict: 'MANGA', source: 'ADMIN' },
            create: { id: 'v1', metadataSource: 'COMICVINE', volumeId: '4050', verdict: 'MANGA', source: 'ADMIN' },
        });
        expect(mocks.tx.seriesFollow.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { userId_seriesId: { userId: 'u1', seriesId: 's1' } } }));
    });

    it('restores an older backup without these tables as before', async () => {
        const res = await restore({ series: [{ id: 's1', folderPath: '/x' }] });
        expect(res.status).toBe(200);
        expect(mocks.tx.attachedVolume.upsert).not.toHaveBeenCalled();
        expect(mocks.tx.mangaVerdict.upsert).not.toHaveBeenCalled();
    });
});

