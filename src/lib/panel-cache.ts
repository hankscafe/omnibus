// src/lib/panel-cache.ts
//
// Guided view (beta.064): the engine keeps each page's panels in a small file under <cache>/panels
// (omnibus-engine/src/panel_cache.rs) and marks it as wanted when it's read. The daily CACHE_CLEANUP removes
// the ones nobody has read for a month, which also clears those of an older finder.
import fs from 'fs';
import path from 'path';
import { CACHE_DIR } from '@/lib/utils/paths';

export const PANEL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Only names the engine makes: "v1-c00a1b2c3-204800.json" (a page's checksum and size) or "v1-f<32 hex>.json". */
const PANEL_FILE = /^v\d+-(c[0-9a-f]{8}-\d+|f[0-9a-f]{32})\.json$/;

export async function sweepPanelCache(dir = path.join(CACHE_DIR, 'panels'), now = Date.now()): Promise<number> {
    let names: string[];
    try {
        names = await fs.promises.readdir(dir);
    } catch {
        return 0; // no page has been looked at yet
    }
    let removed = 0;
    for (const name of names) {
        if (!PANEL_FILE.test(name)) continue;
        const file = path.join(dir, name);
        try {
            if (now - (await fs.promises.stat(file)).mtimeMs <= PANEL_MAX_AGE_MS) continue;
            await fs.promises.unlink(file);
            removed++;
        } catch {
            // In use, or gone already: the next clean-up looks again.
        }
    }
    return removed;
}
