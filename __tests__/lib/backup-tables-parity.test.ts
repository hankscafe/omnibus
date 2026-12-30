import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// v1.4.12-beta.052: the backup is written by two twins (the web app's admin/backup route and the engine's
// backup.rs) and read back by one (admin/restore). Nothing held the three together, and attached volumes,
// series credits, follows, For You's dismissals and (new) manga verdicts were silently left out.
const read = (...p: string[]) => fs.readFileSync(path.join(process.cwd(), ...p), 'utf8');
const webNames = [...read('src', 'app', 'api', 'admin', 'backup', 'route.ts').matchAll(/\{ name: '(\w+)', model: prisma\.\w+ \}/g)].map(m => m[1]);
const engine = read('omnibus-engine', 'src', 'backup.rs');
const engineBlock = engine.slice(engine.indexOf('fn backup_tables()'), engine.indexOf('pub async fn process_backup'));
const engineNames = [...engineBlock.matchAll(/\("(\w+)", "\w+"\)/g)].map(m => m[1]);
const restored = new Set([...read('src', 'app', 'api', 'admin', 'restore', 'route.ts').matchAll(/restore(?:Table|ByKey)\((?:backup\.)?data\.(\w+)/g)].map(m => m[1]));

describe('the backup tables', () => {
    it('are the same for the web app and the engine', () => {
        expect(webNames.length).toBeGreaterThan(30);
        expect(engineNames).toEqual(webNames);
    });

    it('are every one restored', () => {
        expect(webNames.filter(n => !restored.has(n))).toEqual([]);
    });

    it('include the ones that were missing', () => {
        expect(webNames).toEqual(expect.arrayContaining(['attachedVolumes', 'seriesCredits', 'seriesFollows', 'recommendationDismissals', 'mangaVerdicts']));
    });
});
