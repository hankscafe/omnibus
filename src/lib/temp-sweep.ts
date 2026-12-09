// src/lib/temp-sweep.ts
//
// beta.029: temp files a crash left behind, removed by the daily CACHE_CLEANUP. Every rewrite of a
// library file is built under a temp name and moved into place, and a failure removes the temp file -
// but a crash or a restart mid-write (a container stop, an out-of-memory kill) leaves it, and nothing
// ever removed it: hidden ".X.cbz.convert-<hex>.tmp" files beside comics, staged ".omnitmp" copies,
// extraction folders in the cache, each as big as the comic it was made from.
//
// Only names the app or the engine makes are removed (the exact patterns below), and only once
// nothing has touched them for 24 hours: a write in progress keeps its file's modified time fresh.
// A kept damaged original (".X.cbr.original-<hex>", beta.028) and a download's ".part" match none of
// them, and that is tested.
import fs from 'fs';
import path from 'path';
import { prisma } from '@/lib/db';
import { CACHE_DIR, UNMATCHED_DIR, WATCHED_DIR } from '@/lib/utils/paths';

export const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Library layouts are a few folders deep; this only stops a pathological tree. Links are never followed. */
const MAX_DEPTH = 16;

const HEX = '[0-9a-f]';
const UUID = `${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}`;

/** Temp files made beside library files, and in the watched and unmatched folders. */
const FILE_PATTERNS: RegExp[] = [
    // converter.rs temp_sibling and utils/temp-names.ts tempSibling: ".<name>.<tag>-<12 hex>.tmp".
    new RegExp(`^\\..+\\.(convert|pages|cover|embed|move)-${HEX}{12}\\.tmp$`),
    // The app's conversion before beta.029: "<name>.cbz.<8 hex>.tmp".
    new RegExp(`^.+\\.cbz\\.${HEX}{8}\\.tmp$`),
    // A cross-device move's staged copy (the source is only removed after it is in place):
    // safe-fs.ts moveFileSafe "<name>.<ms>.<random>.omnitmp", renamer.rs move_file "<name>.<ms>.omnitmp",
    // safe-fs.ts publishFileExclusive ".<uuid>.omnitmp".
    /^.+\.\d{12,}\.[0-9a-z]+\.omnitmp$/,
    /^.+\.\d{12,}\.omnitmp$/,
    new RegExp(`^\\.${UUID}\\.omnitmp$`),
    // The unmatched-folder probe (#261, ingest-folders.ts / watched_sync.rs probe_reaches).
    new RegExp(`^omnibus-unmatched-check-${UUID}\\.tmp$`),
];

/**
 * Temp files made in the cache folder: a cover or page cache write, "<file>.<ms>.<random>.tmp" (the
 * random part can come out empty).
 */
const CACHE_FILE_PATTERNS: RegExp[] = [/^.+\.\d{12,}\.[0-9a-z]*\.tmp$/];

/** Temp folders made in the cache folder: the engine's extraction folders and the app's conversion. */
const CACHE_FOLDER_PATTERNS: RegExp[] = [
    new RegExp(`^omnibus_(extraction|pages|cover|pack)_${UUID}$`),
    new RegExp(`^cbr_${HEX}{16}$`),
];

export function isTempFileName(name: string, inCache: boolean): boolean {
    return FILE_PATTERNS.some(p => p.test(name)) || (inCache && CACHE_FILE_PATTERNS.some(p => p.test(name)));
}

export function isTempFolderName(name: string): boolean {
    return CACHE_FOLDER_PATTERNS.some(p => p.test(name));
}

export interface TempSweepResult {
    files: number;
    folders: number;
    /** Leftovers that couldn't be removed (permissions, a busy file); the next run tries again. */
    failed: number;
}

/**
 * Removes the temp files and folders described above that are older than TEMP_MAX_AGE_MS: files
 * anywhere under `roots` (the library roots, the watched and unmatched folders) and files and
 * folders under `cacheDir`. A folder that can't be read is skipped; a missing root is fine.
 */
export async function sweepTempFiles(opts: { roots: string[]; cacheDir: string; now?: number }): Promise<TempSweepResult> {
    const cutoff = (opts.now ?? Date.now()) - TEMP_MAX_AGE_MS;
    const result: TempSweepResult = { files: 0, folders: 0, failed: 0 };
    const seen = new Set<string>();

    const isOld = async (p: string): Promise<boolean> => {
        try {
            return (await fs.promises.lstat(p)).mtimeMs < cutoff;
        } catch {
            return false;
        }
    };

    const walk = async (dir: string, inCache: boolean, depth: number): Promise<void> => {
        if (depth > MAX_DEPTH) return;
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (inCache && isTempFolderName(entry.name)) {
                    if (await isOld(p)) {
                        try {
                            await fs.promises.rm(p, { recursive: true, force: true });
                            result.folders++;
                        } catch {
                            result.failed++;
                        }
                    }
                    continue;
                }
                await walk(p, inCache, depth + 1);
            } else if (entry.isFile() && isTempFileName(entry.name, inCache) && (await isOld(p))) {
                try {
                    await fs.promises.unlink(p);
                    result.files++;
                } catch {
                    result.failed++;
                }
            }
        }
    };

    const visit = async (root: string | null | undefined, inCache: boolean) => {
        if (!root) return;
        const key = `${inCache}:${path.resolve(root)}`;
        if (seen.has(key)) return;
        seen.add(key);
        await walk(root, inCache, 0);
    };

    for (const root of opts.roots) await visit(root, false);
    await visit(opts.cacheDir, true);
    return result;
}

/** The daily CACHE_CLEANUP's step (queue.ts): every library root, the watched and unmatched folders, and the cache. */
export async function sweepTempLeftovers(): Promise<TempSweepResult> {
    const libraries = await prisma.library.findMany({ select: { path: true } });
    return sweepTempFiles({ roots: [...libraries.map(l => l.path), WATCHED_DIR, UNMATCHED_DIR], cacheDir: CACHE_DIR });
}
