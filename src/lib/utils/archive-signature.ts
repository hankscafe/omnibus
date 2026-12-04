// src/lib/utils/archive-signature.ts
//
// An archive whose extension lies about its format (a ZIP named .cbr, a RAR or 7z named .cbz) is
// renamed to the extension its first bytes say it is. Moved out of importer.ts so it can be tested
// against real files.
import fs from 'fs-extra';
import path from 'path';
import { Logger } from '@/lib/logger';
import { resolveUniquePathSync } from '@/lib/utils/unique-path';
import { getErrorMessage } from '@/lib/utils/error';

/** How many leading bytes the signature check reads: enough for 7z's six-byte signature. */
export const SIGNATURE_BYTES = 8;

const RAR = Buffer.from([0x52, 0x61, 0x72, 0x21]); // "Rar!"
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // "PK\3\4"
const SEVEN_Z = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]); // "7z\xBC\xAF\x27\x1C"

const startsWith = (head: Buffer, sig: Buffer) => head.length >= sig.length && head.subarray(0, sig.length).equals(sig);

/** The comic extension a file's first bytes say it has - RAR .cbr, ZIP .cbz, 7z .cb7 - or null. */
export function signatureComicExt(head: Buffer): '.cbr' | '.cbz' | '.cb7' | null {
    if (startsWith(head, RAR)) return '.cbr';
    if (startsWith(head, ZIP)) return '.cbz';
    if (startsWith(head, SEVEN_Z)) return '.cb7';
    return null;
}

/**
 * The extension a comic archive's first bytes say it has, when its own name is wrong in a way
 * Omnibus corrects: a RAR (.cbr) or (#276) a 7z (.cb7) wearing a zip name, or a ZIP (.cbz) wearing a
 * RAR name. null = leave the name alone. Parity with the engine's magic_true_ext + should_fix_ext.
 */
export function correctedComicExt(head: Buffer, currentExt: string): '.cbr' | '.cbz' | '.cb7' | null {
    const ext = currentExt.toLowerCase();
    const real = signatureComicExt(head);
    if ((ext === '.cbz' || ext === '.zip') && (real === '.cbr' || real === '.cb7')) return real;
    if ((ext === '.cbr' || ext === '.rar') && real === '.cbz') return real;
    return null;
}

export function fixMagicNumberSync(filePath: string): string {
    try {
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return filePath;
        const buffer = Buffer.alloc(SIGNATURE_BYTES);
        const fd = fs.openSync(filePath, 'r');
        const bytesRead = fs.readSync(fd, buffer, 0, SIGNATURE_BYTES, 0);
        fs.closeSync(fd);

        const currentExt = path.extname(filePath).toLowerCase();
        const trueExt = correctedComicExt(buffer.subarray(0, bytesRead), currentExt);

        if (trueExt) {
            Logger.log(`[Importer] Detected fake extension (${currentExt} -> ${trueExt}) on destination file! Renaming to match true signature...`, 'info');
            // Never over a file that already has the corrected name ("X.cbr" that is really a ZIP,
            // beside a real "X.cbz"): rename alone replaces it. Same "(copy N)" rule as the uploads.
            const correctedName = path.basename(filePath).replace(/\.[^/.]+$/, trueExt);
            const correctedPath = resolveUniquePathSync(path.dirname(filePath), correctedName);
            fs.renameSync(filePath, correctedPath);
            return correctedPath;
        }
    } catch (e) {
        Logger.log(`[Importer Debug] Failed to verify file signature for ${filePath}: ${getErrorMessage(e)}`, 'warn');
    }
    return filePath;
}
