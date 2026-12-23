// __tests__/lib/panel-cache.test.ts
//
// beta.064 (guided view): the engine keeps each page's panels in <cache>/panels; the daily clean-up removes
// those nobody has read for a month, and nothing else.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sweepPanelCache, PANEL_MAX_AGE_MS } from '@/lib/panel-cache';

const NOW = Date.now();
let dir: string;
const put = (name: string, age: number) => {
    fs.writeFileSync(path.join(dir, name), '{}');
    const at = (NOW - age) / 1000;
    fs.utimesSync(path.join(dir, name), at, at);
};

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibus-panels-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('sweepPanelCache', () => {
    it('removes panel files unread for over 30 days, whichever finder wrote them', async () => {
        const old = PANEL_MAX_AGE_MS + 60_000;
        put('v1-c00a1b2c3-204800.json', old);
        put(`v2-f${'0'.repeat(32)}.json`, old);
        put('v1-cffffffff-9.json', PANEL_MAX_AGE_MS - 60_000);
        expect(await sweepPanelCache(dir, NOW)).toBe(2);
        expect(fs.readdirSync(dir)).toEqual(['v1-cffffffff-9.json']);
    });

    it('leaves every other file alone, however old', async () => {
        for (const name of ['notes.json', 'v1-c00a1b2c3.json', 'v1-c00a1b2c3-1.json.1700000000000.abc.tmp', 'cover.webp']) put(name, PANEL_MAX_AGE_MS * 3);
        fs.mkdirSync(path.join(dir, 'v1-c00a1b2c3-5.json')); // a folder can't be unlinked: left, not thrown
        expect(await sweepPanelCache(dir, NOW + PANEL_MAX_AGE_MS * 2)).toBe(0);
        expect(fs.readdirSync(dir)).toHaveLength(5);
    });

    it('has nothing to do before the first page was looked at', async () => {
        expect(await sweepPanelCache(path.join(dir, 'missing'), NOW)).toBe(0);
    });
});
