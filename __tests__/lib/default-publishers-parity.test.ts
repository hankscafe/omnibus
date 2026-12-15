import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { DEFAULT_MANGA_PUBLISHERS, DEFAULT_MIXED_PUBLISHERS, DEFAULT_WESTERN_PUBLISHERS } from '@/lib/utils/default-publishers';

// The default publisher lists live twice - here and in the engine (omnibus-engine/src/manga_detector.rs) -
// and nothing held them together. v1.4.12-beta.051 moved Titan between them, so this checks the twins match.
const rust = fs.readFileSync(path.join(process.cwd(), 'omnibus-engine', 'src', 'manga_detector.rs'), 'utf8');
const rustList = (name: string): string[] => {
    const m = rust.match(new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`));
    if (!m) throw new Error(`${name} not found in manga_detector.rs`);
    return [...m[1].matchAll(/"([^"]*)"/g)].map(x => x[1]);
};

describe('the default publisher lists', () => {
    it('are the same in the web app and the engine', () => {
        expect(rustList('DEFAULT_MANGA_PUBLISHERS')).toEqual(DEFAULT_MANGA_PUBLISHERS);
        expect(rustList('DEFAULT_WESTERN_PUBLISHERS')).toEqual(DEFAULT_WESTERN_PUBLISHERS);
        expect(rustList('DEFAULT_MIXED_PUBLISHERS')).toEqual(DEFAULT_MIXED_PUBLISHERS);
    });

    it('have Titan among the publishers of both, not the Western ones', () => {
        expect(DEFAULT_WESTERN_PUBLISHERS).not.toContain('titan comics');
        expect(DEFAULT_MIXED_PUBLISHERS).toEqual(expect.arrayContaining(['titan', 'dark horse']));
    });
});
