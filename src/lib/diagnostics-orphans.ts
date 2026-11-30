import fs from 'fs-extra';
import path from 'node:path';
import { ENGINE_URL, engineHeaders } from '@/lib/engine';
import { isPathWithinRoots } from '@/lib/utils/paths';
import { moveFileSafe } from '@/lib/utils/safe-fs';
import type { OrphanFile } from '@/types/api/diagnostics';

export async function inspectOrphans(paths: string[]): Promise<OrphanFile[]> {
    if (paths.length === 0) return [];
    const response = await fetch(ENGINE_URL + '/api/diagnostics/orphans/inspect', {
        method: 'POST',
        headers: engineHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ paths }),
    });
    if (!response.ok) throw new Error(`Orphan inspection failed (${response.status})`);
    const details: Omit<OrphanFile, 'name' | 'destinationExists'>[] = await response.json();
    return Promise.all(details.map(async orphan => {
        const name = path.basename(orphan.path);
        const destination = !orphan.hasOtherCopy && orphan.owner && path.resolve(orphan.owner.folderPath, name);
        const destinationExists = !!destination && destination !== path.resolve(orphan.path)
            && await fs.lstat(destination).then(() => true, () => false);
        return { ...orphan, name, destinationExists };
    }));
}

export async function libraryPath(candidate: string, roots: string[], kind: 'file' | 'directory'): Promise<string | null> {
    if (!path.isAbsolute(candidate) || candidate.split(/[\\/]/).includes('..') || !isPathWithinRoots(candidate, roots)) return null;
    const resolved = path.resolve(candidate);
    const real = await fs.realpath(resolved).catch(() => null);
    if (!real) return null;

    for (const root of roots) {
        const relative = path.relative(path.resolve(root), resolved);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
        const realRoot = await fs.realpath(root).catch(() => null);
        if (!realRoot || path.join(realRoot, relative) !== real) continue;
        const stat = await fs.lstat(real).catch(() => null);
        if (kind === 'file' ? stat?.isFile() : stat?.isDirectory()) return real;
    }
    return null;
}

export async function moveOrphan(orphan: OrphanFile, roots: string[]): Promise<'moved' | 'original-retained' | 'unsafe'> {
    if (!orphan.owner) return 'unsafe';
    const source = await libraryPath(orphan.path, roots, 'file');
    const folder = await libraryPath(orphan.owner.folderPath, roots, 'directory');
    if (!source || !folder) return 'unsafe';
    const originalRetained = await moveFileSafe(source, path.join(folder, path.basename(source)), { noClobber: true });
    return originalRetained ? 'original-retained' : 'moved';
}

export function unconfirmedOnlyCopies(orphans: OrphanFile[], confirmedPaths: string[]): OrphanFile[] {
    const approved = new Set(confirmedPaths);
    return orphans.filter(orphan => !orphan.hasOtherCopy && !approved.has(orphan.path));
}
