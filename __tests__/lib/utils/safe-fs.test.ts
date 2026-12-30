import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

// Logger writes to disk/console; stub it. Everything else uses the REAL filesystem in a temp dir so
// the test actually proves the non-destructive behavior (the whole point of the data-loss fix).

import { safeRelocateFolder, cleanupEmptyDirs, moveFileSafe, libraryDirMode, ensureLibraryDir, applyLibraryDirMode } from '@/lib/utils/safe-fs';

let root: string;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibus-safefs-'));
});
afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(root).catch(() => {});
});

describe('safeRelocateFolder', () => {
    // beta.069: with the destination already there it moved entry after entry, and failed at the one holding it.
    it.each([true, false])('refuses to move a folder into itself before moving anything (destination there: %s)', async (there) => {
        const dest = path.join(root, 'lib', 'Marvel', 'Loose');
        await fs.outputFile(path.join(root, 'lib', 'DC', 'Batman.cbz'), 'b');
        await fs.outputFile(path.join(root, 'lib', 'Loose.cbz'), 'l');
        if (there) await fs.ensureDir(dest);

        await expect(safeRelocateFolder(path.join(root, 'lib'), dest, root)).rejects.toThrow(/Nothing was moved/);

        expect(await fs.pathExists(path.join(root, 'lib', 'DC', 'Batman.cbz'))).toBe(true);
        expect(await fs.pathExists(path.join(root, 'lib', 'Loose.cbz'))).toBe(true);
        expect(await fs.pathExists(dest)).toBe(there);
    });

    it('merges into an existing target WITHOUT overwriting or deleting its files', async () => {
        const src = path.join(root, 'src');
        const dest = path.join(root, 'dest');
        await fs.ensureDir(src);
        await fs.ensureDir(dest);
        await fs.writeFile(path.join(src, 'A.cbz'), 'srcA');   // unique → should move
        await fs.writeFile(path.join(src, 'B.cbz'), 'srcB');   // conflicts with dest/B.cbz
        await fs.writeFile(path.join(dest, 'B.cbz'), 'destB'); // MUST survive untouched
        await fs.writeFile(path.join(dest, 'C.cbz'), 'destC'); // pre-existing, MUST survive

        const { conflicts } = await safeRelocateFolder(src, dest, root);

        expect(conflicts).toBe(1);
        // Destination keeps its originals AND gains the non-conflicting source file.
        expect(await fs.readFile(path.join(dest, 'A.cbz'), 'utf8')).toBe('srcA');
        expect(await fs.readFile(path.join(dest, 'B.cbz'), 'utf8')).toBe('destB'); // not clobbered
        expect(await fs.readFile(path.join(dest, 'C.cbz'), 'utf8')).toBe('destC');
        // The conflicting file is left behind in the source; the moved one is gone from source.
        expect(await fs.pathExists(path.join(src, 'A.cbz'))).toBe(false);
        expect(await fs.pathExists(path.join(src, 'B.cbz'))).toBe(true);
    });

    it('plain-moves when the target does not exist, then leaves no source folder', async () => {
        const src = path.join(root, 'src2');
        const dest = path.join(root, 'group', 'dest2');
        await fs.ensureDir(src);
        await fs.writeFile(path.join(src, 'A.cbz'), 'a');

        const { conflicts } = await safeRelocateFolder(src, dest, root);

        expect(conflicts).toBe(0);
        expect(await fs.readFile(path.join(dest, 'A.cbz'), 'utf8')).toBe('a');
        expect(await fs.pathExists(src)).toBe(false);
    });
});

describe('moveFileSafe', () => {
    it('moves a file normally when rename works (same device)', async () => {
        const src = path.join(root, 'a.cbz');
        const dest = path.join(root, 'lib', 'a.cbz');
        await fs.ensureDir(path.dirname(dest));
        await fs.writeFile(src, 'bytes');

        await moveFileSafe(src, dest);

        expect(await fs.readFile(dest, 'utf8')).toBe('bytes');
        expect(await fs.pathExists(src)).toBe(false);
    });

    it('falls back to copy+delete on EXDEV (cross-device Docker mounts, discussion #169)', async () => {
        const src = path.join(root, 'b.cbz');
        const dest = path.join(root, 'lib2', 'b.cbz');
        await fs.ensureDir(path.dirname(dest));
        await fs.writeFile(src, 'cross-device bytes');

        // Simulate the kernel refusing a cross-filesystem rename.
        const renameSpy = vi.spyOn(fs, 'rename')
            .mockRejectedValueOnce(Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }) as never);

        await moveFileSafe(src, dest);

        expect(renameSpy).toHaveBeenCalled();
        expect(await fs.readFile(dest, 'utf8')).toBe('cross-device bytes');
        expect(await fs.pathExists(src)).toBe(false); // source cleaned up after the copy
        // The staging temp file was renamed into place, not left behind.
        const leftovers = (await fs.readdir(path.dirname(dest))).filter(f => f.includes('.omnitmp'));
        expect(leftovers).toEqual([]);
    });

    it('cleans up the staging temp and keeps the source when the fallback copy fails', async () => {
        const src = path.join(root, 'd.cbz');
        const dest = path.join(root, 'lib4', 'd.cbz');
        await fs.ensureDir(path.dirname(dest));
        await fs.writeFile(src, 'original');

        vi.spyOn(fs, 'rename')
            .mockRejectedValueOnce(Object.assign(new Error('EXDEV'), { code: 'EXDEV' }) as never);
        vi.spyOn(fs, 'copy')
            .mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }) as never);

        await expect(moveFileSafe(src, dest)).rejects.toThrow('ENOSPC');

        // Source untouched, and neither a destination file nor a stale temp exists.
        expect(await fs.readFile(src, 'utf8')).toBe('original');
        expect(await fs.readdir(path.dirname(dest))).toEqual([]);
    });

    it('rethrows non-EXDEV errors without attempting a copy', async () => {
        const src = path.join(root, 'c.cbz');
        const dest = path.join(root, 'lib3', 'c.cbz');
        await fs.ensureDir(path.dirname(dest));
        await fs.writeFile(src, 'locked');

        vi.spyOn(fs, 'rename')
            .mockRejectedValueOnce(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) as never);

        await expect(moveFileSafe(src, dest)).rejects.toThrow('EPERM');
        // No sneaky copy behind the failure — source intact, destination untouched.
        expect(await fs.pathExists(src)).toBe(true);
        expect(await fs.pathExists(dest)).toBe(false);
    });
});

// #199: UMASK-derived folder modes. The env var is the *arr convention for shared-storage setups
// where the container's 0755 default leaves new/relocated folders read-only for other accounts.
describe('UMASK library dir modes (#199)', () => {
    beforeEach(() => { delete process.env.UMASK; });
    afterEach(() => { delete process.env.UMASK; });

    it('libraryDirMode derives 0777 & ~UMASK; unset or invalid → null', () => {
        expect(libraryDirMode()).toBeNull(); // unset = feature off, today's behavior
        process.env.UMASK = '000';
        expect(libraryDirMode()).toBe(0o777);
        process.env.UMASK = '002';
        expect(libraryDirMode()).toBe(0o775);
        process.env.UMASK = '0022';
        expect(libraryDirMode()).toBe(0o755);
        process.env.UMASK = ' 022 '; // docker env values arrive with stray whitespace
        expect(libraryDirMode()).toBe(0o755);
        for (const bad of ['', '   ', '8', 'abc', '00000', '0o22']) {
            process.env.UMASK = bad;
            expect(libraryDirMode()).toBeNull();
        }
    });

    it('ensureLibraryDir creates the dir and chmods it to the derived mode', async () => {
        process.env.UMASK = '000';
        const chmodSpy = vi.spyOn(fs, 'chmod').mockResolvedValue(undefined as never);
        const dir = path.join(root, 'made');

        await ensureLibraryDir(dir);

        expect(await fs.pathExists(dir)).toBe(true);
        expect(chmodSpy).toHaveBeenCalledWith(dir, 0o777);
    });

    it('never chmods when UMASK is unset — today\'s behavior byte-for-byte', async () => {
        const chmodSpy = vi.spyOn(fs, 'chmod');
        const src = path.join(root, 'srcU');
        const dest = path.join(root, 'groupU', 'destU');
        await fs.ensureDir(src);
        await fs.writeFile(path.join(src, 'A.cbz'), 'a');

        await ensureLibraryDir(path.join(root, 'plain'));
        await applyLibraryDirMode(dest);
        await safeRelocateFolder(src, dest, root);

        expect(chmodSpy).not.toHaveBeenCalled();
        expect(await fs.readFile(path.join(dest, 'A.cbz'), 'utf8')).toBe('a');
    });

    it('relocation normalizes the moved folder AND its new parent (fs.move keeps the source mode)', async () => {
        process.env.UMASK = '022';
        const chmodSpy = vi.spyOn(fs, 'chmod').mockResolvedValue(undefined as never);
        const src = path.join(root, 'srcV');
        const dest = path.join(root, 'groupV', 'destV');
        await fs.ensureDir(src);
        await fs.writeFile(path.join(src, 'A.cbz'), 'a');

        await safeRelocateFolder(src, dest, root);

        expect(chmodSpy).toHaveBeenCalledWith(path.dirname(dest), 0o755);
        expect(chmodSpy).toHaveBeenCalledWith(dest, 0o755);
        expect(await fs.readFile(path.join(dest, 'A.cbz'), 'utf8')).toBe('a');
    });

    it('a rejected chmod (SMB/FAT mounts) never breaks the move', async () => {
        process.env.UMASK = '000';
        vi.spyOn(fs, 'chmod').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }) as never);
        const src = path.join(root, 'srcW');
        const dest = path.join(root, 'groupW', 'destW');
        await fs.ensureDir(src);
        await fs.writeFile(path.join(src, 'A.cbz'), 'a');

        const { conflicts } = await safeRelocateFolder(src, dest, root);

        expect(conflicts).toBe(0);
        expect(await fs.readFile(path.join(dest, 'A.cbz'), 'utf8')).toBe('a');
        expect(await fs.pathExists(src)).toBe(false);
    });

    it('merge path normalizes the existing destination folders too', async () => {
        process.env.UMASK = '002';
        const chmodSpy = vi.spyOn(fs, 'chmod').mockResolvedValue(undefined as never);
        const src = path.join(root, 'srcM');
        const dest = path.join(root, 'destM');
        await fs.ensureDir(src);
        await fs.ensureDir(dest);
        await fs.writeFile(path.join(src, 'A.cbz'), 'srcA');
        await fs.writeFile(path.join(dest, 'B.cbz'), 'destB');

        await safeRelocateFolder(src, dest, root);

        expect(chmodSpy).toHaveBeenCalledWith(dest, 0o775);
        expect(await fs.readFile(path.join(dest, 'A.cbz'), 'utf8')).toBe('srcA');
        expect(await fs.readFile(path.join(dest, 'B.cbz'), 'utf8')).toBe('destB');
    });
});

describe('cleanupEmptyDirs', () => {
    it('removes empty dirs up the tree but never one that still holds files', async () => {
        const keep = path.join(root, 'pub', 'keep');
        const empty = path.join(root, 'pub', 'group', 'empty');
        await fs.ensureDir(keep);
        await fs.ensureDir(empty);
        await fs.writeFile(path.join(keep, 'x.cbz'), 'x');

        await cleanupEmptyDirs(empty, root);

        // The empty leaf + its now-empty parent are removed...
        expect(await fs.pathExists(empty)).toBe(false);
        expect(await fs.pathExists(path.join(root, 'pub', 'group'))).toBe(false);
        // ...but 'pub' survives (it still contains 'keep'), and 'keep' + its file are untouched.
        expect(await fs.pathExists(keep)).toBe(true);
        expect(await fs.readFile(path.join(keep, 'x.cbz'), 'utf8')).toBe('x');
    });
});
