// v1.4.12-beta.069: a series' folder can hold more than that series - a comic loose in a library's main folder,
// or in a publisher's folder, is filed under it. Moving it took every other series there along. Real folders in
// a temp directory and the real save, so what is on disk afterwards is what's checked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

type Row = { id: string; name: string; folderPath: string; [k: string]: unknown };
const db = vi.hoisted(() => ({ libraries: [] as unknown[], series: [] as Row[], updates: [] as { where: unknown; data: Record<string, unknown> }[], embeds: 0 }));
vi.mock('@/lib/db', () => ({
    prisma: {
        library: { findMany: async () => db.libraries },
        systemSetting: { findMany: async () => [], findUnique: async () => null },
        series: {
            findMany: async () => db.series,
            findFirst: async ({ where }: { where: { folderPath: string } }) => db.series.find(s => s.folderPath === where.folderPath) ?? null,
            update: async (args: { where: unknown; data: Record<string, unknown> }) => { db.updates.push(args); return {}; },
        },
        issue: { findMany: async () => [], update: async () => ({}) },
        $transaction: async () => [],
    },
}));
vi.mock('@/lib/manga-verdict', () => ({ mangaVerdictKey: () => ({}), setAdminMangaVerdict: async () => undefined }));
vi.mock('@/lib/queue', () => ({ omnibusQueue: { add: async () => { db.embeds++; } } }));

import { applySeriesEdit } from '@/lib/series-edit';
import { sharedFolder, sharedFolderAmong, sharedFolderReason } from '@/lib/series-folder';

let root: string;
const at = (rel: string) => path.join(root, rel).replace(/\\/g, '/');
const put = (...files: string[]) => files.forEach(f => fs.outputFileSync(at(f), f));
const onDisk = (dir = root): string[] => fs.readdirSync(dir).flatMap(name => {
    const p = path.join(dir, name);
    return fs.statSync(p).isDirectory() ? onDisk(p) : [path.relative(root, p).replace(/\\/g, '/')];
}).sort();
const series = (id: string, name: string, folder: string, more: Record<string, unknown> = {}): Row => ({
    id, name, folderPath: at(folder), year: 2020, publisher: 'Marvel', isManga: false, isMangaSource: null, monitored: false,
    status: 'Ongoing', metadataSource: 'COMICVINE', metadataId: id, libraryId: 'comics', ...more,
});

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibus-series-folder-'));
    db.libraries = [
        { id: 'comics', path: at('comics'), isDefault: true, isManga: false },
        { id: 'manga', path: at('manga'), isDefault: true, isManga: true },
    ];
    db.updates = [];
    db.embeds = 0;
    fs.ensureDirSync(at('manga'));
});
afterEach(() => fs.removeSync(root));

describe('saving a series whose folder holds more than that series', () => {
    const FILES = ['comics/DC/Batman (2016)/Batman 001.cbz', 'comics/Marvel/Thor (2020)/Thor 001.cbz'];
    const makeManga = (folder: string) => applySeriesEdit({ currentPath: at(folder), isManga: true }, 'admin1', { claimMangaFlag: true });

    it.each([
        ['the main folder of a library', 'comics', "it's a library's main folder"],
        ["a publisher's folder", 'comics/Marvel', 'it holds other series too (Thor)'],
    ])('leaves %s and everything in it alone, and saves the rest', async (_what, folder, reason) => {
        put(`${folder}/Loose 001.cbz`, ...FILES);
        db.series = [series('s1', 'Loose', folder), series('s2', 'Thor', 'comics/Marvel/Thor (2020)'), series('s3', 'Batman', 'comics/DC/Batman (2016)')];
        const before = onDisk();

        const body = await (await makeManga(folder)).json();

        expect(onDisk()).toEqual(before);
        expect(body).toEqual({ success: true, changed: true, newPath: at(folder), folderKept: `The folder stayed where it is: ${reason}.` });
        // The admin's flag is kept; the series stays in the library its folder is in.
        expect(db.updates).toHaveLength(1);
        expect(db.updates[0].data).toMatchObject({ isManga: true, isMangaSource: 'ADMIN', folderPath: at(folder), libraryId: 'comics' });
    });

    it('moves nothing either when the folder it would take is already there', async () => {
        put('comics/Loose 001.cbz', 'comics/Marvel/Loose (2020)/Loose 002.cbz', ...FILES);
        db.libraries = [db.libraries[0]];
        db.series = [series('s1', 'Loose', 'comics')];
        const before = onDisk();

        expect((await applySeriesEdit({ currentPath: at('comics'), name: 'Loose', year: 2020, monitored: true }, 'admin1')).status).toBe(200);
        expect(onDisk()).toEqual(before);
        expect(db.updates[0].data).toMatchObject({ monitored: true, folderPath: at('comics') });
    });

    it("still moves a series' own folder, with folders of its own in it", async () => {
        put('comics/Marvel/Naruto (2020)/Naruto 001.cbz', 'comics/Marvel/Naruto (2020)/Extras/Sketches.cbz', ...FILES);
        db.series = [series('s1', 'Naruto', 'comics/Marvel/Naruto (2020)'), series('s2', 'Thor', 'comics/Marvel/Thor (2020)')];

        const body = await (await makeManga('comics/Marvel/Naruto (2020)')).json();

        expect(body).toEqual({ success: true, changed: true, newPath: at('manga/Marvel/Naruto (2020)') });
        expect(onDisk()).toEqual([...FILES, 'manga/Marvel/Naruto (2020)/Extras/Sketches.cbz', 'manga/Marvel/Naruto (2020)/Naruto 001.cbz'].sort());
        expect(db.updates[0].data).toMatchObject({ libraryId: 'manga', folderPath: at('manga/Marvel/Naruto (2020)') });
    });
});

describe('"Keep", and the bulk action on a series already of that kind', () => {
    it("writes the claim alone: a folder off the naming pattern isn't renamed, its files aren't rewritten", async () => {
        put('comics/My Thor Folder/Thor 001.cbz');
        db.series = [series('s1', 'Thor', 'comics/My Thor Folder')];

        const body = await (await applySeriesEdit({ currentPath: at('comics/My Thor Folder'), isManga: false }, 'admin1', { claimMangaFlag: true })).json();

        expect(body).toEqual({ success: true, changed: true, newPath: at('comics/My Thor Folder') });
        expect(onDisk()).toEqual(['comics/My Thor Folder/Thor 001.cbz']);
        expect(db.updates).toEqual([{ where: { id: 's1' }, data: { isMangaSource: 'ADMIN' } }]);
        expect(db.embeds).toBe(0);
    });
});

describe('sharedFolder', () => {
    const others = (...folders: string[]) => folders.map((folderPath, i) => ({ id: `o${i}`, name: `Other ${i}`, folderPath: at(folderPath) }));

    it('a library folder, or a folder a library is in, is never one series\' own - however it is spelled', () => {
        const roots = [at('data/comics') + '/', ''];
        for (const f of [at('data/comics'), at('data/COMICS') + '/', at('data'), at('data/comics/Image/..'), at('data/comics').replace(/\//g, '\\')]) {
            expect(sharedFolderAmong(f, roots, [])).toEqual({ kind: 'library' });
        }
        expect(sharedFolderAmong(at('data/comics/Image/Saga (2012)'), roots, [])).toBeNull();
        expect(sharedFolderAmong(at('data/comics-old'), roots, [])).toBeNull();
    });

    it("counts a series strictly inside it that is on disk - not itself, a name that only starts the same, or one that's gone", () => {
        fs.ensureDirSync(at('c/Marvel/Thor'));
        fs.ensureDirSync(at('c/Marvel Knights/Daredevil'));
        const hit = (folder: string, ...o: string[]) => sharedFolderAmong(at(folder), [at('c')], others(...o));
        expect(hit('c/Marvel', 'c/Marvel/Thor')).toEqual({ kind: 'series', name: 'Other 0' });
        expect(hit('c/marvel', 'c/Marvel/Thor')).toEqual({ kind: 'series', name: 'Other 0' });
        expect(hit('c/Marvel', 'c/Marvel')).toBeNull();
        expect(hit('c/Marvel', 'c/Marvel Knights/Daredevil')).toBeNull();
        expect(hit('c/Marvel', 'c/Marvel/Gone')).toBeNull();
        expect(sharedFolderAmong(at('c/Marvel'), [], [{ id: 'x', name: 'No folder', folderPath: '' }, { id: 'y', name: null, folderPath: null }])).toBeNull();
    });

    it('leaves out the series being moved, and says why', async () => {
        fs.ensureDirSync(at('c/Marvel/Thor'));
        db.series = [series('s1', 'Loose', 'c/Marvel'), series('s2', 'Thor', 'c/Marvel/Thor')];
        expect(await sharedFolder(at('c/Marvel'), [at('c')], ['s1', 's2'])).toBeNull();
        const shared = await sharedFolder(at('c/Marvel'), [at('c')], ['s1']);
        expect(shared).toEqual({ kind: 'series', name: 'Thor' });
        expect(sharedFolderReason(shared!)).toBe('it holds other series too (Thor)');
    });
});
