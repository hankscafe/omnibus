// src/lib/series-companions.ts
//
// #286: the files Omnibus itself keeps in a series folder beside the issues - its series.json and a
// cover (the names ensureLocalCover and the engine's cover backfill use) - compared ignoring case.
// Standardize carries these with the issues, so the old folder empties and goes instead of staying
// beside the new one like a second copy of the series. Anything else in a folder is the user's and
// stays. Twinned with SERIES_COMPANION_FILES / moved_cover_url in the engine's renamer.rs.
import fs from 'fs-extra';
import path from 'path';

export const SERIES_COMPANION_FILES = ['series.json', 'cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'folder.jpg', 'folder.png'];

/** The companion files in `folder`, by their names as they are on disk. A folder that can't be read has none. */
export function seriesCompanions(folder: string): string[] {
    try {
        return fs.readdirSync(folder)
            .map(name => String(name))
            .filter(name => SERIES_COMPANION_FILES.includes(name.toLowerCase()))
            .sort();
    } catch {
        return [];
    }
}

const LOCAL_COVER_PREFIX = '/api/library/cover?path=';

/**
 * The series' cover URL once its cover file moved from `oldFolder` to `newFolder`: a local cover URL
 * (`/api/library/cover?path=...`) that named one of the `moved` files there now names it in the new
 * folder, keeping anything after the path. Any other URL - a provider's, a file elsewhere - null.
 */
export function movedCoverUrl(url: string | null | undefined, oldFolder: string, newFolder: string, moved: string[]): string | null {
    if (!url?.startsWith(LOCAL_COVER_PREFIX)) return null;
    const rest = url.slice(LOCAL_COVER_PREFIX.length);
    const amp = rest.indexOf('&');
    const encoded = amp === -1 ? rest : rest.slice(0, amp);
    const tail = amp === -1 ? '' : rest.slice(amp);
    let oldPath: string;
    try {
        oldPath = decodeURIComponent(encoded);
    } catch {
        return null;
    }
    const name = path.basename(oldPath);
    const inOldFolder = path.normalize(path.dirname(oldPath)).toLowerCase() === path.normalize(oldFolder).toLowerCase();
    if (!inOldFolder || !moved.includes(name)) return null;
    return LOCAL_COVER_PREFIX + encodeURIComponent(path.join(newFolder, name)) + tail;
}
