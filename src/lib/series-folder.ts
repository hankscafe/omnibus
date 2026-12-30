// src/lib/series-folder.ts
//
// Whether a series' folder is only that series' (v1.4.12-beta.069). A scan files a comic under the folder it
// sits in, so a loose comic in a library's main folder - or in a publisher's folder - makes a series whose
// folder holds every other series there too. Anything that moves or deletes a whole series folder asks here
// first: such a folder stays where it is.
import fs from 'fs-extra';
import path from 'path';
import { prisma } from '@/lib/db';

/** Why a folder isn't one series' alone: it is (or holds) a library's own folder, or another series' folder is in it. */
export type SharedFolder = { kind: 'library' } | { kind: 'series'; name: string };

export interface SeriesFolderRow {
    id: string;
    name: string | null;
    folderPath: string | null;
}

const norm = (p: string) => path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, '').toLowerCase();
const isInside = (child: string, parent: string) => child.startsWith(parent + '/');

/**
 * `roots`: the libraries' folders (and any other folder that isn't a series' own, like the awaiting-match one).
 * `others`: every series but the ones being moved or deleted. One whose folder is gone from disk doesn't count.
 */
export function sharedFolderAmong(folder: string, roots: string[], others: SeriesFolderRow[]): SharedFolder | null {
    const target = norm(folder);
    if (roots.map(norm).some(root => root === target || isInside(root, target))) return { kind: 'library' };
    const inside = others.find(s => !!s.folderPath?.trim() && isInside(norm(s.folderPath), target) && fs.existsSync(s.folderPath));
    return inside ? { kind: 'series', name: inside.name || path.basename(inside.folderPath!) } : null;
}

/** Every series' folder but those of `exceptIds`. Compared here, not in the query: the two databases don't agree on case. */
export async function otherSeriesFolders(exceptIds: string[]): Promise<SeriesFolderRow[]> {
    const except = new Set(exceptIds);
    const rows = await prisma.series.findMany({ select: { id: true, name: true, folderPath: true } });
    return rows.filter(r => !except.has(r.id));
}

export async function sharedFolder(folder: string, roots: string[], seriesIds: string[]): Promise<SharedFolder | null> {
    return sharedFolderAmong(folder, roots, await otherSeriesFolders(seriesIds));
}

/** The reason, for a sentence: "it's a library's main folder", "it holds other series too (Thor)". */
export function sharedFolderReason(shared: SharedFolder): string {
    return shared.kind === 'library' ? "it's a library's main folder" : `it holds other series too (${shared.name})`;
}
