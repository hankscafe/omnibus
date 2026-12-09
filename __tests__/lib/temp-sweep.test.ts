// __tests__/lib/temp-sweep.test.ts
//
// beta.029: the daily sweep of temp files a crash left behind. Real folders, with modified times set
// back: only the app's and the engine's own temp names go, only after 24 h untouched, and never a
// comic, a kept damaged original or a download's .part.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mocks = vi.hoisted(() => {
    const root = `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/omnibus-temp-sweep-job-${process.pid}`;
    return {
        libraries: vi.fn(),
        root,
        watched: `${root}/watched`,
        unmatched: `${root}/unmatched`,
        cache: `${root}/cache`,
    };
});
vi.mock('@/lib/db', () => ({ prisma: { library: { findMany: mocks.libraries } } }));
vi.mock('@/lib/utils/paths', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    WATCHED_DIR: mocks.watched,
    UNMATCHED_DIR: mocks.unmatched,
    CACHE_DIR: mocks.cache,
}));

import { sweepTempFiles, sweepTempLeftovers, isTempFileName, isTempFolderName, TEMP_MAX_AGE_MS } from '@/lib/temp-sweep';
import { tempSibling } from '@/lib/utils/temp-names';

const NOW = Date.now();
const OLD = NOW - TEMP_MAX_AGE_MS - 60_000;
const YOUNG = NOW - TEMP_MAX_AGE_MS + 60_000;
const UUID = '0b8f6d2e-3c4a-4f1e-9a7b-5d6c7e8f9a0b';

let base: string;
let library: string;
let cache: string;

function put(dir: string, name: string, at: number, body = 'x'): string {
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, name);
    fs.writeFileSync(p, body);
    fs.utimesSync(p, at / 1000, at / 1000);
    return p;
}
function putFolder(dir: string, name: string, at: number): string {
    const p = path.join(dir, name);
    put(p, 'page_0001.jpg', at);
    fs.utimesSync(p, at / 1000, at / 1000);
    return p;
}
const left = (dir: string) => fs.readdirSync(dir).sort();

// Every temp name the app and the engine make (see temp-sweep.ts for where each comes from).
const OURS = [
    '.Batman 001.cbz.convert-0123456789ab.tmp',
    '.Batman 001.cbz.pages-0123456789ab.tmp',
    '.Batman 001.cbz.cover-0123456789ab.tmp',
    '.Batman 001.cbz.embed-0123456789ab.tmp',
    '.Batman 001.cbz.move-0123456789ab.tmp',
    'Batman 001.cbz.a1b2c3d4.tmp',
    'Batman 001.cbz.1765200000000.k3j9x2.omnitmp',
    'Batman 001.cbz.1765200000000.omnitmp',
    `.${UUID}.omnitmp`,
    `omnibus-unmatched-check-${UUID}.tmp`,
];
// Names that must stay: comics, kept originals, downloads in progress, and look-alikes of ours.
const NOT_OURS = [
    'Batman 001.cbz',
    'Batman 001.cbr',
    '.Batman 001.cbr.original-0123456789ab',
    'Batman 001.cbz.part',
    'Batman 001.cbr.part',
    'Batman 001.tmp',
    '.hidden.tmp',
    'Batman 001.cbz.convert-0123456789ab.tmp', // not hidden
    '.Robin 001.cbz.convert-0123456789AB.tmp', // not our hex (its own name: Windows names ignore case)
    '.Batman 001.cbz.convert-0123456789a.tmp', // 11 hex
    '.Batman 001.cbz.rename-0123456789ab.tmp', // not one of our tags
    'Batman 001.cbz.a1b2c3d4e5.tmp',
    'notes.omnitmp',
    'omnibus-unmatched-check-1.tmp',
];

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibus-temp-sweep-'));
    library = path.join(base, 'library');
    cache = path.join(base, 'cache');
    fs.mkdirSync(library);
    fs.mkdirSync(cache);
});
afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
});

describe('the temp names', () => {
    it('knows every name the app and the engine make, and nothing else', () => {
        for (const name of OURS) expect(isTempFileName(name, false), name).toBe(true);
        for (const name of NOT_OURS) expect(isTempFileName(name, false), name).toBe(false);
        expect(isTempFileName(path.basename(tempSibling('/lib/Batman/Batman 001.cbz', 'convert')), false)).toBe(true);
    });

    it('knows a cache write only in the cache, and the cache folders by their exact names', () => {
        for (const name of ['abc123.jpg.1765200000000.k3j9x2.tmp', 'abc123.jpg.1765200000000..tmp']) {
            expect(isTempFileName(name, true), name).toBe(true);
            expect(isTempFileName(name, false), name).toBe(false);
        }
        for (const name of [`omnibus_extraction_${UUID}`, `omnibus_pages_${UUID}`, `omnibus_cover_${UUID}`, `omnibus_pack_${UUID}`, 'cbr_0123456789abcdef']) {
            expect(isTempFolderName(name), name).toBe(true);
        }
        for (const name of ['omnibus_extraction_mine', `omnibus_backup_${UUID}`, 'cbr_0123', 'covers', `omnibus_extraction_${UUID}.bak`]) {
            expect(isTempFolderName(name), name).toBe(false);
        }
    });
});

describe('sweepTempFiles', () => {
    it('removes our temp files older than a day, at any depth of a root, and keeps everything else', async () => {
        const series = path.join(library, 'DC Comics', 'Batman (2016)');
        for (const name of OURS) put(series, name, OLD);
        for (const name of NOT_OURS) put(series, name, OLD);
        put(library, '.Top 001.cbz.convert-0123456789ab.tmp', OLD);

        const result = await sweepTempFiles({ roots: [library], cacheDir: cache, now: NOW });

        expect(left(series)).toEqual([...NOT_OURS].sort());
        expect(left(library)).toEqual(['DC Comics']);
        expect(result).toEqual({ files: OURS.length + 1, folders: 0, failed: 0 });
    });

    it('leaves a temp file touched within the day: a write may still be going on', async () => {
        put(library, '.Batman 001.cbz.convert-0123456789ab.tmp', YOUNG);
        put(library, `.${UUID}.omnitmp`, YOUNG);

        const result = await sweepTempFiles({ roots: [library], cacheDir: cache, now: NOW });
        expect(left(library)).toHaveLength(2);
        expect(result.files).toBe(0);
    });

    it('removes old extraction folders and cache writes from the cache, and keeps the cache itself', async () => {
        putFolder(cache, `omnibus_extraction_${UUID}`, OLD);
        putFolder(cache, 'cbr_0123456789abcdef', OLD);
        putFolder(cache, `omnibus_pages_${UUID.replace('0b8f', '1c9a')}`, YOUNG);
        putFolder(cache, 'omnibus_extraction_mine', OLD);
        const covers = path.join(cache, 'covers');
        put(covers, 'abc123.jpg', OLD);
        put(covers, 'abc123.jpg.1765200000000.k3j9x2.tmp', OLD);
        put(covers, 'def456.jpg.1765200000000.q8.tmp', YOUNG);

        const result = await sweepTempFiles({ roots: [], cacheDir: cache, now: NOW });

        expect(left(cache)).toEqual(['covers', 'omnibus_extraction_mine', `omnibus_pages_${UUID.replace('0b8f', '1c9a')}`]);
        expect(left(covers)).toEqual(['abc123.jpg', 'def456.jpg.1765200000000.q8.tmp']);
        expect(result).toEqual({ files: 1, folders: 2, failed: 0 });
    });

    it('never treats a library folder as the cache: an extraction-shaped folder or cache-shaped file there stays', async () => {
        putFolder(library, `omnibus_extraction_${UUID}`, OLD);
        put(library, 'abc123.jpg.1765200000000.k3j9x2.tmp', OLD);

        const result = await sweepTempFiles({ roots: [library], cacheDir: cache, now: NOW });
        expect(left(library)).toEqual(['abc123.jpg.1765200000000.k3j9x2.tmp', `omnibus_extraction_${UUID}`]);
        expect(result).toEqual({ files: 0, folders: 0, failed: 0 });
    });

    it('does not follow a link out of a root', async () => {
        const outside = path.join(base, 'outside');
        put(outside, '.Elsewhere 001.cbz.convert-0123456789ab.tmp', OLD);
        try {
            fs.symlinkSync(outside, path.join(library, 'linked'), 'junction');
        } catch {
            return; // no links here (a Windows account without the right): nothing to check
        }

        await sweepTempFiles({ roots: [library], cacheDir: cache, now: NOW });
        expect(left(outside)).toEqual(['.Elsewhere 001.cbz.convert-0123456789ab.tmp']);
    });

    it('takes missing and repeated roots in its stride', async () => {
        put(library, '.Batman 001.cbz.convert-0123456789ab.tmp', OLD);

        const result = await sweepTempFiles({ roots: [path.join(base, 'missing'), library, library + path.sep, ''], cacheDir: path.join(base, 'no-cache'), now: NOW });
        expect(result).toEqual({ files: 1, folders: 0, failed: 0 });
    });
});

describe('sweepTempLeftovers (the daily cleanup\'s step)', () => {
    afterEach(() => fs.rmSync(mocks.root, { recursive: true, force: true }));

    it('sweeps every library root, the watched and unmatched folders, and the cache', async () => {
        const libA = path.join(mocks.root, 'Comics');
        const libB = path.join(mocks.root, 'Manga');
        mocks.libraries.mockResolvedValue([{ path: libA }, { path: libB }]);
        const tmpName = '.X 001.cbz.convert-0123456789ab.tmp';
        for (const dir of [libA, libB, mocks.watched, mocks.unmatched]) put(dir, tmpName, Date.now() - TEMP_MAX_AGE_MS - 60_000);
        putFolder(mocks.cache, `omnibus_extraction_${UUID}`, Date.now() - TEMP_MAX_AGE_MS - 60_000);

        expect(await sweepTempLeftovers()).toEqual({ files: 4, folders: 1, failed: 0 });
        for (const dir of [libA, libB, mocks.watched, mocks.unmatched, mocks.cache]) expect(left(dir), dir).toEqual([]);
        expect(mocks.libraries).toHaveBeenCalledWith({ select: { path: true } });
    });
});
