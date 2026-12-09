// __tests__/lib/converter-damaged-rar.test.ts
//
// beta.028: the local conversion (the engine is down) of a RAR that unrar calls damaged - it exits
// non-zero, yet every page it listed came out - still converts, and keeps the original beside the
// CBZ under a hidden ".<name>.original-<hex>" name instead of removing it. unrar is played by a mock
// (the web test job has no unrar); the engine's own tests run the real binary on a real damaged RAR.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';

const mocks = vi.hoisted(() => ({
    findManySettings: vi.fn(),
    fetch: vi.fn(),
    log: vi.fn(),
    unrarExtractFails: false,
    cacheDir: `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/omnibus-conv-damaged-${process.pid}`,
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        systemSetting: { findMany: mocks.findManySettings },
        issue: { findFirst: vi.fn().mockResolvedValue(null), update: vi.fn() },
    },
}));
vi.mock('@/lib/utils/paths', async (importOriginal) => ({ ...(await importOriginal<any>()), CACHE_DIR: mocks.cacheDir }));
vi.mock('@/lib/logger', () => ({ Logger: { log: mocks.log } }));
vi.mock('@/lib/utils/archive-pages', () => ({ countArchivePages: vi.fn().mockResolvedValue(2) }));

// unrar: "lb" lists two pages and a notes file; "x" writes the two pages, then (when told to) fails
// the way a checksum error on notes.txt does - exit 3, every page already out.
vi.mock('child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('child_process')>();
    const execFile = (cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out?: { stdout: string; stderr: string }) => void) => {
        if (cmd === 'unrar' && args[0] === 'lb') {
            cb(null, { stdout: '01.jpg\n02.jpg\nnotes.txt\n', stderr: '' });
            return;
        }
        if (cmd === 'unrar' && args[0] === 'x') {
            const dest = args[args.length - 1];
            fs.writeFileSync(path.join(dest, '01.jpg'), 'page one');
            fs.writeFileSync(path.join(dest, '02.jpg'), 'page two');
            if (mocks.unrarExtractFails) {
                cb(Object.assign(new Error('Command failed: unrar x'), { code: 3, stdout: '', stderr: 'notes.txt - checksum error' }));
            } else {
                cb(null, { stdout: '', stderr: '' });
            }
            return;
        }
        cb(new Error(`unexpected ${cmd} ${args.join(' ')}`));
    };
    return { ...actual, execFile };
});

import { convertCbrToCbz, keptOriginalPath } from '@/lib/converter';

let dir: string;
const RAR_BYTES = Buffer.concat([Buffer.from('Rar!\x1a\x07\x01\x00', 'latin1'), Buffer.from('the original bytes')]);
const keptFiles = () => fs.readdirSync(dir).filter(n => n.includes('.original-'));

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibus-conv-damaged-'));
    vi.stubGlobal('fetch', mocks.fetch);
    mocks.fetch.mockRejectedValue(new Error('engine unavailable'));
    mocks.findManySettings.mockResolvedValue([]);
    mocks.log.mockClear();
    mocks.unrarExtractFails = false;
});
afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.remove(dir).catch(() => {});
    await fs.remove(mocks.cacheDir).catch(() => {});
});

describe('keptOriginalPath', () => {
    it('is a hidden sibling with a 12-hex token and never a comic extension, cut to fit a long name', () => {
        const kept = keptOriginalPath(path.join('lib', 'Batman', 'Batman 001.cbr'));
        expect(path.dirname(kept)).toBe(path.join('lib', 'Batman'));
        expect(path.basename(kept)).toMatch(/^\.Batman 001\.cbr\.original-[0-9a-f]{12}$/);
        expect(keptOriginalPath('a.cbr')).not.toBe(keptOriginalPath('a.cbr'));
        expect(Buffer.byteLength(path.basename(keptOriginalPath(`${'é'.repeat(200)}.cbr`)))).toBeLessThanOrEqual(255);
    });
});

describe('convertCbrToCbz on a RAR unrar calls damaged', () => {
    it('converts, and keeps the original beside the CBZ under a hidden name', async () => {
        mocks.unrarExtractFails = true;
        const cbr = path.join(dir, 'Damaged 001.cbr');
        fs.writeFileSync(cbr, RAR_BYTES);

        const out = await convertCbrToCbz(cbr);
        expect(out).toBe(path.join(dir, 'Damaged 001.cbz'));
        expect(new AdmZip(out!).getEntries().map(e => e.entryName).sort()).toEqual(['page_0001.jpg', 'page_0002.jpg']);
        expect(fs.existsSync(cbr)).toBe(false);
        const kept = keptFiles();
        expect(kept).toHaveLength(1);
        expect(kept[0]).toMatch(/^\.Damaged 001\.cbr\.original-[0-9a-f]{12}$/);
        expect(fs.readFileSync(path.join(dir, kept[0]))).toEqual(RAR_BYTES);
        expect(mocks.log).toHaveBeenCalledWith(expect.stringContaining('the original is kept beside the CBZ'), 'warn');
    });

    it('a clean extraction still removes the original and keeps nothing aside', async () => {
        const cbr = path.join(dir, 'Clean 001.cbr');
        fs.writeFileSync(cbr, RAR_BYTES);

        expect(await convertCbrToCbz(cbr)).toBe(path.join(dir, 'Clean 001.cbz'));
        expect(fs.existsSync(cbr)).toBe(false);
        expect(keptFiles()).toEqual([]);
    });
});
