import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { classifyManga, mangaModeShows, type MangaFacts } from '@/lib/manga-classify';

// v1.4.12-beta.044: the one manga classifier Discover, For You and the requests share, held to the same
// table as the engine's twin (omnibus-engine/src/manga_verdict.rs).
type Case = { why: string; facts: MangaFacts; verdict: string; source: string; shown: [boolean, boolean, boolean] };
const table: { cases: Case[] } = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'omnibus-engine', 'tests', 'fixtures', 'manga_verdict_parity.json'), 'utf8'));

describe('the shared manga classifier', () => {
    it('has enough cases', () => {
        expect(table.cases.length).toBeGreaterThanOrEqual(15);
    });

    it.each(table.cases.map(c => [c.why, c] as const))('%s', (_why, c) => {
        const got = classifyManga(c.facts);
        expect([got.verdict, got.source]).toEqual([c.verdict, c.source]);
        const shown = (['HIDE_ALL', 'ALLOWED_ONLY', 'SHOW_ALL'] as const).map(mode => mangaModeShows(mode, got.verdict, c.facts.publisher, '', ['viz media']));
        expect(shown).toEqual(c.shown);
    });

    it('Allowed Only also matches the title, and an empty allowed list hides every manga', () => {
        expect(mangaModeShows('ALLOWED_ONLY', 'MANGA', 'Unknown', 'Viz Media Sampler #1', ['viz media'])).toBe(true);
        expect(mangaModeShows('ALLOWED_ONLY', 'MANGA', 'VIZ Media', 'Naruto', [])).toBe(false);
        expect(mangaModeShows('ALLOWED_ONLY', 'COMIC', 'Marvel', 'X', [])).toBe(true);
    });
});
