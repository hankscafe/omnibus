// __tests__/lib/archive-signature.test.ts
// fixMagicNumberSync renames an archive whose extension lies about its format to the extension its
// first bytes say it is - on real files, because the danger is the rename itself: a ZIP named
// "X.cbr" beside a real "X.cbz" used to be renamed straight over it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fixMagicNumberSync, correctedComicExt, signatureComicExt } from '@/lib/utils/archive-signature';

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a, 0x00]); // "PK\3\4" - a ZIP's first bytes
const RAR = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]); // "Rar!" - a RAR's first bytes
const SEVEN_Z = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]); // "7z\xBC\xAF\x27\x1C" - a 7z's first bytes

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibus-signature-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('fixMagicNumberSync', () => {
    it('renames a ZIP named .cbr to .cbz', () => {
        const fake = path.join(dir, 'Batman 001.cbr');
        fs.writeFileSync(fake, ZIP);

        const result = fixMagicNumberSync(fake);

        expect(result).toBe(path.join(dir, 'Batman 001.cbz'));
        expect(fs.readFileSync(result)).toEqual(ZIP);
        expect(fs.existsSync(fake)).toBe(false);
    });

    it('renames a RAR named .cbz to .cbr', () => {
        const fake = path.join(dir, 'Batman 001.cbz');
        fs.writeFileSync(fake, RAR);

        expect(fixMagicNumberSync(fake)).toBe(path.join(dir, 'Batman 001.cbr'));
    });

    it('leaves a file whose extension is already right alone', () => {
        const real = path.join(dir, 'Batman 001.cbz');
        fs.writeFileSync(real, ZIP);

        expect(fixMagicNumberSync(real)).toBe(real);
        expect(fs.readdirSync(dir)).toEqual(['Batman 001.cbz']);
    });

    it('never renames over a file that already has the corrected name', () => {
        const fake = path.join(dir, 'Batman 001.cbr');
        const existing = path.join(dir, 'Batman 001.cbz');
        fs.writeFileSync(existing, 'the comic that was already here');
        fs.writeFileSync(fake, ZIP);

        const result = fixMagicNumberSync(fake);

        expect(fs.readFileSync(existing, 'utf8')).toBe('the comic that was already here');
        expect(result).toBe(path.join(dir, 'Batman 001 (copy 1).cbz'));
        expect(fs.readFileSync(result)).toEqual(ZIP);
        expect(fs.existsSync(fake)).toBe(false);
    });

    // #276: a 7z named .cbz (or .zip) is renamed .cb7, so Auto-Convert makes it a real .cbz the way it
    // does any .cb7, and with Auto-Convert off nothing takes it for a zip.
    it.each(['.cbz', '.zip'])('renames a 7z named %s to .cb7', (ext) => {
        const fake = path.join(dir, `X-Factor Forever #004 (2010)${ext}`);
        fs.writeFileSync(fake, SEVEN_Z);

        const result = fixMagicNumberSync(fake);

        expect(result).toBe(path.join(dir, 'X-Factor Forever #004 (2010).cb7'));
        expect(fs.readFileSync(result)).toEqual(SEVEN_Z);
        expect(fs.existsSync(fake)).toBe(false);
    });

    it('leaves a 7z named .cbr alone (the converter reads it by its signature)', () => {
        const file = path.join(dir, 'Batman 001.cbr');
        fs.writeFileSync(file, SEVEN_Z);

        expect(fixMagicNumberSync(file)).toBe(file);
    });
});

describe('signatureComicExt', () => {
    it.each([
        { kind: 'RAR', head: RAR, expected: '.cbr' },
        { kind: 'ZIP', head: ZIP, expected: '.cbz' },
        { kind: '7z', head: SEVEN_Z, expected: '.cb7' },
        { kind: 'cut-short 7z', head: SEVEN_Z.subarray(0, 5), expected: null },
        { kind: 'PNG', head: Buffer.from([0x89, 0x50, 0x4e, 0x47]), expected: null },
        { kind: 'empty', head: Buffer.alloc(0), expected: null },
    ])('a $kind → $expected', ({ head, expected }) => {
        expect(signatureComicExt(head)).toBe(expected);
    });
});

describe('correctedComicExt', () => {
    it.each([
        { kind: 'RAR', head: RAR, ext: '.cbz', expected: '.cbr' },
        { kind: 'RAR', head: RAR, ext: '.ZIP', expected: '.cbr' },
        { kind: '7z', head: SEVEN_Z, ext: '.cbz', expected: '.cb7' },
        { kind: '7z', head: SEVEN_Z, ext: '.zip', expected: '.cb7' },
        { kind: 'ZIP', head: ZIP, ext: '.cbr', expected: '.cbz' },
        { kind: 'ZIP', head: ZIP, ext: '.rar', expected: '.cbz' },
        { kind: 'ZIP', head: ZIP, ext: '.cbz', expected: null },
        { kind: '7z', head: SEVEN_Z, ext: '.cbr', expected: null },
        { kind: '7z', head: SEVEN_Z, ext: '.cb7', expected: null },
        { kind: 'ZIP', head: ZIP, ext: '.cb7', expected: null },
        { kind: 'cut-short 7z', head: SEVEN_Z.subarray(0, 4), ext: '.cbz', expected: null },
        { kind: 'empty', head: Buffer.alloc(0), ext: '.cbz', expected: null },
    ])('a $kind named $ext → $expected', ({ head, ext, expected }) => {
        expect(correctedComicExt(head, ext)).toBe(expected);
    });
});
