// __tests__/lib/annas-archive-removal.test.ts
//
// v1.4.12-beta.059: Anna's Archive was removed (the site was taken down). At start-up its saved order
// entries, settings and API key are cleared, and a request held for a manual download on one of its links
// is searched again with the other sources.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    findUnique: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    hosterDeleteMany: vi.fn(),
    requestFindMany: vi.fn(),
    requestUpdate: vi.fn(),
    requeue: vi.fn(),
    log: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        systemSetting: { findUnique: mocks.findUnique, update: mocks.update, delete: mocks.delete, deleteMany: mocks.deleteMany },
        hosterAccount: { deleteMany: mocks.hosterDeleteMany },
        request: { findMany: mocks.requestFindMany, update: mocks.requestUpdate },
    },
}));
vi.mock('@/lib/requeue', () => ({ requeueWithNextRelease: mocks.requeue }));
vi.mock('@/lib/logger', () => ({ Logger: { log: mocks.log } }));

import {
    withoutAnnasArchive, isAnnasArchiveLink, clearAnnasArchiveLeftovers, researchAnnasArchiveHolds, ANNAS_ARCHIVE_REMOVED_NOTE,
} from '@/lib/annas-archive-removal';

const AA_LINK = 'https://annas-archive.gl/md5/d6e1dc51a50726f00ec438af21952a45';

describe('withoutAnnasArchive', () => {
    it('takes Anna\'s Archive out of a saved search order, keeping the rest in order', () => {
        const saved = JSON.stringify([
            { source: 'annas_archive', enabled: true }, { source: 'prowlarr', enabled: false }, { source: 'getcomics', enabled: true },
        ]);
        expect(withoutAnnasArchive(saved, 'source')).toBe(JSON.stringify([{ source: 'prowlarr', enabled: false }, { source: 'getcomics', enabled: true }]));
        expect(withoutAnnasArchive('["getcomics","annas_archive","prowlarr"]', 'source')).toBe('["getcomics","prowlarr"]');
    });

    it('reads the hoster order by its hoster field', () => {
        const saved = JSON.stringify([{ hoster: 'getcomics_direct', enabled: true }, { hoster: 'annas_archive', enabled: true }]);
        expect(withoutAnnasArchive(saved, 'hoster')).toBe(JSON.stringify([{ hoster: 'getcomics_direct', enabled: true }]));
        expect(withoutAnnasArchive(saved, 'source')).toBeNull();
    });

    it('leaves alone an order with no Anna\'s Archive in it, and one it can\'t read', () => {
        expect(withoutAnnasArchive('[{"source":"getcomics","enabled":true}]', 'source')).toBeNull();
        expect(withoutAnnasArchive('not json', 'source')).toBeNull();
        expect(withoutAnnasArchive('{"source":"annas_archive"}', 'source')).toBeNull();
        expect(withoutAnnasArchive(null, 'source')).toBeNull();
        expect(withoutAnnasArchive('', 'source')).toBeNull();
    });

    it('leaves an empty order when Anna\'s Archive was all there was', () => {
        expect(withoutAnnasArchive('[{"source":"annas_archive","enabled":true}]', 'source')).toBe('[]');
    });
});

describe('isAnnasArchiveLink', () => {
    it('knows its links on any of its domains, and its /md5/ page on a mirror', () => {
        expect(isAnnasArchiveLink(AA_LINK)).toBe(true);
        expect(isAnnasArchiveLink('https://annas-archive.org/md5/0123')).toBe(true);
        expect(isAnnasArchiveLink('https://ANNAS-ARCHIVE.li/search?q=x')).toBe(true);
        expect(isAnnasArchiveLink('https://my-mirror.example/md5/d6e1dc51a50726f00ec438af21952a45')).toBe(true);
    });

    it('is not fooled by other links', () => {
        expect(isAnnasArchiveLink('https://getcomics.org/dls/saga-061')).toBe(false);
        expect(isAnnasArchiveLink('https://my-mirror.example/md5/short')).toBe(false);
        expect(isAnnasArchiveLink('https://pixeldrain.com/u/abc')).toBe(false);
        expect(isAnnasArchiveLink(null)).toBe(false);
    });
});

describe('clearAnnasArchiveLeftovers', () => {
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
        vi.clearAllMocks();
        for (const k of Object.keys(saved)) delete saved[k];
        mocks.findUnique.mockImplementation(async ({ where }: any) => (saved[where.key] !== undefined ? { key: where.key, value: saved[where.key] } : null));
        mocks.deleteMany.mockResolvedValue({ count: 0 });
        mocks.hosterDeleteMany.mockResolvedValue({ count: 0 });
    });

    it('rewrites the search order without it, deletes a hoster order it alone was in, and clears its settings and key', async () => {
        saved.search_source_priority = JSON.stringify([{ source: 'getcomics', enabled: true }, { source: 'annas_archive', enabled: true }, { source: 'prowlarr', enabled: true }]);
        saved.hoster_priority = JSON.stringify([{ hoster: 'annas_archive', enabled: true }]);
        mocks.deleteMany.mockResolvedValue({ count: 3 });
        mocks.hosterDeleteMany.mockResolvedValue({ count: 1 });

        const cleared = await clearAnnasArchiveLeftovers();

        expect(mocks.update).toHaveBeenCalledTimes(1);
        expect(mocks.update).toHaveBeenCalledWith({
            where: { key: 'search_source_priority' },
            data: { value: JSON.stringify([{ source: 'getcomics', enabled: true }, { source: 'prowlarr', enabled: true }]) },
        });
        expect(mocks.delete).toHaveBeenCalledTimes(1);
        expect(mocks.delete).toHaveBeenCalledWith({ where: { key: 'hoster_priority' } });
        expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { key: { startsWith: 'annas_archive' } } });
        expect(mocks.hosterDeleteMany).toHaveBeenCalledWith({ where: { hoster: 'annas_archive' } });
        expect(cleared).toEqual(['its place in the search order', 'its place in the hoster order', '3 settings', 'its saved API key']);
        expect(mocks.log).toHaveBeenCalledWith(
            "[DB Init] Anna's Archive was removed in v1.4.12; cleared its place in the search order, its place in the hoster order, 3 settings, its saved API key.",
            'success',
        );
    });

    it('changes nothing and says nothing on a later start, when there is nothing left', async () => {
        saved.search_source_priority = JSON.stringify([{ source: 'getcomics', enabled: true }, { source: 'prowlarr', enabled: true }]);

        expect(await clearAnnasArchiveLeftovers()).toEqual([]);

        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.delete).not.toHaveBeenCalled();
        expect(mocks.log).not.toHaveBeenCalled();
    });

    it('counts one setting as one', async () => {
        mocks.deleteMany.mockResolvedValue({ count: 1 });
        expect(await clearAnnasArchiveLeftovers()).toEqual(['1 setting']);
    });
});

describe('researchAnnasArchiveHolds', () => {
    const held = (id: string, downloadLink: string | null) => ({ id, status: 'MANUAL_DDL', downloadLink, activeDownloadName: `${id}.cbz`, retryCount: 2 });
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.requestUpdate.mockResolvedValue({});
        mocks.requeue.mockResolvedValue('requeued');
    });

    it('asks only for requests held for a manual download on an Anna\'s Archive link', async () => {
        mocks.requestFindMany.mockResolvedValue([]);
        await researchAnnasArchiveHolds();
        expect(mocks.requestFindMany).toHaveBeenCalledWith({
            where: { status: 'MANUAL_DDL', OR: [{ downloadLink: { contains: 'annas-archive' } }, { downloadLink: { contains: '/md5/' } }] },
        });
    });

    it('searches each one again in an admin\'s name, blocking the dead link but not the release title', async () => {
        const a = held('req_a', AA_LINK);
        const b = held('req_b', 'https://my-mirror.example/md5/0123456789abcdef0123456789abcdef');
        mocks.requestFindMany.mockResolvedValue([a, b]);

        expect(await researchAnnasArchiveHolds()).toBe(2);

        expect(mocks.requestUpdate).toHaveBeenCalledWith({ where: { id: 'req_a' }, data: { statusNote: ANNAS_ARCHIVE_REMOVED_NOTE } });
        expect(mocks.requeue).toHaveBeenNthCalledWith(1, a, { title: null }, { byAdmin: true });
        expect(mocks.requeue).toHaveBeenNthCalledWith(2, b, { title: null }, { byAdmin: true });
        expect(mocks.log).toHaveBeenCalledWith("[DB Init] Anna's Archive was removed in v1.4.12; 2 request(s) held on its links are searched again.", 'success');
    });

    it('skips a match that isn\'t really an Anna\'s Archive link', async () => {
        mocks.requestFindMany.mockResolvedValue([held('req_c', 'https://example.com/md5/short')]);

        expect(await researchAnnasArchiveHolds()).toBe(0);

        expect(mocks.requestUpdate).not.toHaveBeenCalled();
        expect(mocks.requeue).not.toHaveBeenCalled();
        expect(mocks.log).not.toHaveBeenCalled();
    });

    it('goes on to the next request when one fails, and says which', async () => {
        mocks.requestFindMany.mockResolvedValue([held('req_a', AA_LINK), held('req_b', AA_LINK)]);
        mocks.requeue.mockRejectedValueOnce(new Error('queue down'));

        expect(await researchAnnasArchiveHolds()).toBe(1);

        expect(mocks.requeue).toHaveBeenCalledTimes(2);
        expect(mocks.log).toHaveBeenCalledWith(expect.stringContaining('"req_a.cbz"'), 'error');
        expect(mocks.log).toHaveBeenCalledWith(expect.stringContaining('queue down'), 'error');
    });

    it('says the note a searched request carries', () => {
        expect(ANNAS_ARCHIVE_REMOVED_NOTE).toBe("Anna's Archive was removed in v1.4.12 (the site was taken down), so this request is searched again with your other sources.");
    });
});
