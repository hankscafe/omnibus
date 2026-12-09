// src/lib/converter.ts
import fs from 'fs-extra';
import path from 'path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { Logger } from '@/lib/logger';
import { prisma } from '@/lib/db';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getErrorMessage, errorMessageOr, errorCode } from './utils/error';
import { CACHE_DIR } from '@/lib/utils/paths';
import { IMAGE_EXT_REGEX } from '@/lib/utils/formats';
import { ENGINE_URL, engineHeaders } from '@/lib/engine';
import { countArchivePages } from '@/lib/utils/archive-pages';
import { cappedName, tempSibling } from '@/lib/utils/temp-names';

const execFileAsync = promisify(execFile);

// Reads the leading magic bytes of a file; returns an empty buffer on any failure
async function readFileSignature(filePath: string): Promise<Buffer> {
    try {
        const fd = await fs.open(filePath, 'r');
        const buffer = Buffer.alloc(4);
        try {
            await fs.read(fd, buffer, 0, 4, 0);
        } finally {
            await fs.close(fd);
        }
        return buffer;
    } catch {
        return Buffer.alloc(0);
    }
}

/**
 * beta.028: where a damaged original is kept: ".<name>.original-<12 hex>" beside it, the engine's
 * kept_original_path (converter.rs). Hidden, and never a comic's extension, so no scan or
 * watched-folder walk takes it for a comic. Nothing in the app deletes it.
 */
export function keptOriginalPath(original: string): string {
    return path.join(path.dirname(original), `.${cappedName(original)}.original-${crypto.randomBytes(6).toString('hex')}`);
}

export async function convertCbrToCbz(cbrPath: string): Promise<string | null> {
    if (!cbrPath || !cbrPath.toLowerCase().match(/\.(cbr|rar|cb7)$/)) return null;
    const cbzPath = cbrPath.replace(/\.(cbr|rar|cb7)$/i, '.cbz');

    // Never clobber an existing .cbz (the engine's rule for conversion, page removal and cover
    // insertion). Checked before the engine call too: a conversion the engine refuses answers 500,
    // and the local pipeline below must not then overwrite the file it protected. The original
    // stays as it is - CBR/CB7 read natively through the engine.
    if (fs.existsSync(cbzPath)) {
        Logger.log(`[Converter] ${path.basename(cbzPath)} already exists next to ${path.basename(cbrPath)} — keeping the original; resolve the duplicate first.`, 'warn');
        return null;
    }

    // --- ENGINE OFFLOAD ---
    // The Rust engine runs the identical pipeline (unrar-primary native extraction, WebP settings,
    // Issue.filePath repoint) without tying up the Node event loop or heap. Any failure falls
    // through to the local pipeline below, so conversion never breaks on an older/down engine.
    try {
        const engineRes = await fetch(ENGINE_URL + '/api/converter/convert-file', {
            method: 'POST',
            headers: engineHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ path: cbrPath }),
        });
        if (engineRes.ok) {
            const data = await engineRes.json();
            if (data?.path) {
                Logger.log(`[Converter] Engine converted ${path.basename(cbrPath)} -> ${path.basename(data.path)}`, 'success');
                return data.path;
            }
        }
    } catch (e) {
        Logger.log(`[Converter] Engine conversion unavailable, using local pipeline: ${getErrorMessage(e)}`, 'debug');
    }


    // --- THE FIX: Safe local fallback path to /config/cache ---
    const tempDir = path.join(CACHE_DIR, `cbr_${crypto.randomBytes(8).toString('hex')}`);
    // The new archive is built beside the original under this name, then moved into place. Hidden, in
    // the engine's shape, so the daily temp sweep (temp-sweep.ts) knows it if a crash leaves it.
    const tempCbzPath = tempSibling(cbzPath, 'convert');
    try {
        await fs.ensureDir(tempDir);
        Logger.log(`[Converter] Starting conversion for: ${path.basename(cbrPath)}`, 'info');
        
        // --- Fetch WEBP Conversion Settings ---
        const settings = await prisma.systemSetting.findMany({
            where: { key: { in: ['convert_to_webp', 'webp_quality'] } }
        });
        const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
        const convertToWebp = config.convert_to_webp === 'true';
        const webpQuality = parseInt(config.webp_quality || '80', 10);
        
        // --- NATIVE OS EXTRACTION ---
        // Official unrar is the primary decoder: unar/XADMaster corrupts some files
        // inside RAR 2.0 archives (common in vintage comic rips). unar remains the
        // fallback because it auto-detects other formats, e.g. genuine 7z archives
        // (.cb7). ZIPs in disguise are routed by magic bytes and never reach either.
        const execOpts = { maxBuffer: 10 * 1024 * 1024 };
        let expectedPages = -1;
        let unrarExitError: any = null;

        // Extensions lie: .cbr files are frequently ZIPs in disguise, and WinRAR's
        // UnRAR.exe exits 0 with an empty listing for them — so the real container
        // format, not the extension or exit code, picks the decoder.
        const signature = await readFileSignature(cbrPath);
        const isActuallyZip = signature.length >= 2 && signature[0] === 0x50 && signature[1] === 0x4B; // "PK"

        if (isActuallyZip) {
            Logger.log(`[Converter] ${path.basename(cbrPath)} is a ZIP in disguise — extracting natively`, 'info');
            new AdmZip(cbrPath).extractAllTo(tempDir, true);
        } else {
            let rarListing: string | null = null;
            try {
                const { stdout } = await execFileAsync('unrar', ['lb', '-p-', cbrPath], execOpts);
                // An empty listing means "not a RAR" even on exit 0 (WinRAR's UnRAR.exe
                // succeeds silently on non-RAR input) — route it to unar instead.
                rarListing = typeof stdout === 'string' && stdout.trim() !== '' ? stdout : null;
            } catch (err) {
                // unrar exits non-zero for benign structural quirks (e.g. a missing
                // end-of-archive block) even when the listing printed in full, so
                // salvage its stdout. A genuine non-RAR file yields an empty listing.
                const errStdout = (err as { stdout?: unknown } | null)?.stdout;
                rarListing = typeof errStdout === 'string' && errStdout.trim() !== '' ? errStdout : null;
            }
            if (rarListing !== null) {
                expectedPages = rarListing.split('\n')
                    .filter(line => IMAGE_EXT_REGEX.test(line.trim()))
                    .length;
            }

            if (expectedPages >= 0) {
                // Vintage archives often carry benign structural quirks (e.g. a missing
                // end-of-archive block) that make unrar exit non-zero even though every
                // file extracted OK. Success is judged by comparing extracted page count
                // against the listing below, not by the exit code.
                try {
                    await execFileAsync('unrar', ['x', '-y', '-o+', '-p-', '-idq', cbrPath, `${tempDir}/`], execOpts);
                } catch (err) {
                    unrarExitError = err;
                }
            } else {
                try {
                    await execFileAsync('unar', ['-q', '-p', '', '-o', tempDir, '-f', '-D', cbrPath], execOpts);
                } catch (unarErr) {
                    const detail = errorCode(unarErr) === 'ENOENT'
                        ? 'unar binary not found on PATH (is it installed in this environment?)'
                        : (unarErr as { stderr?: string } | null)?.stderr || errorMessageOr(unarErr, 'Unknown CLI error');
                    throw new Error(`Native extraction failed: ${detail}`);
                }
            }
        }
        // ----------------------------
        
        const allImages: string[] = [];
        
        async function findImages(currentDir: string) {
            const items = await fs.readdir(currentDir, { withFileTypes: true });
            for (const item of items) {
                const fullPath = path.join(currentDir, item.name);
                if (item.isDirectory()) {
                    await findImages(fullPath);
                } else if (IMAGE_EXT_REGEX.test(item.name)) {
                    allImages.push(fullPath);
                }
            }
        }
        await findImages(tempDir);
        Logger.log(`[Converter Debug] Found ${allImages.length} images inside CBR archive: ${path.basename(cbrPath)}`, 'debug');

        if (expectedPages >= 0 && allImages.length < expectedPages) {
            const detail = unrarExitError?.stderr || unrarExitError?.message || 'archive may be damaged';
            throw new Error(`Native extraction failed: only ${allImages.length} of ${expectedPages} pages extracted (${detail})`);
        }
        
        if (allImages.length === 0) {
            throw new Error("Archive contained no valid images after extraction.");
        }
        
        allImages.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
        const zip = new AdmZip();
        let imageCount = 1;
        
        // --- WEBP Conversion Logic ---
        for (const imgPath of allImages) {
            const imgExt = path.extname(imgPath);
                         
            if (convertToWebp && imgExt.toLowerCase() !== '.webp' && imgExt.toLowerCase() !== '.gif') {
                try {
                    Logger.log(`[Converter Debug] Converting ${path.basename(imgPath)} to WEBP at ${webpQuality}% quality...`, 'debug');
                    const newName = `page_${imageCount.toString().padStart(4, '0')}.webp`;
                    const tempWebpPath = path.join(tempDir, newName);
                                         
                    // Write to physical disk instead of memory buffer to prevent OOM
                    await sharp(imgPath)
                        .webp({ quality: webpQuality, effort: 4 })
                        .toFile(tempWebpPath);
                                         
                    zip.addLocalFile(tempWebpPath, "", newName);
                } catch (err) {
                    Logger.log(`[Converter] WEBP conversion failed for ${path.basename(imgPath)}, falling back to original.`, 'warn');
                    const newName = `page_${imageCount.toString().padStart(4, '0')}${imgExt}`;
                    zip.addLocalFile(imgPath, "", newName);
                }
            } else {
                const newName = `page_${imageCount.toString().padStart(4, '0')}${imgExt}`;
                zip.addLocalFile(imgPath, "", newName);
            }
            imageCount++;
        }
        
        const comicInfoPath = path.join(tempDir, 'ComicInfo.xml');
        if (fs.existsSync(comicInfoPath)) {
            zip.addLocalFile(comicInfoPath, "", "ComicInfo.xml");
        }

        // Written to a temp file and moved into place without overwriting: an interrupted run never
        // leaves a half-written .cbz, and an existing file is never written into (AdmZip's writeZip
        // truncates its target). A .cbz that arrived while this one was built wins; the original stays.
        zip.writeZip(tempCbzPath);
        try {
            await fs.move(tempCbzPath, cbzPath, { overwrite: false });
        } catch (moveErr) {
            await fs.remove(tempCbzPath).catch(() => {});
            if (fs.existsSync(cbzPath)) {
                Logger.log(`[Converter] ${path.basename(cbzPath)} appeared while converting ${path.basename(cbrPath)} — keeping the original; resolve the duplicate first.`, 'warn');
                return null;
            }
            throw moveErr;
        }

        // beta.028: when unrar exited non-zero yet every page it listed came out, the conversion went
        // ahead - the CBZ holds what unrar could read, and the original is the only copy of anything
        // it couldn't. So it is kept beside the CBZ under a hidden name, never removed.
        if (fs.existsSync(cbrPath)) {
            if (unrarExitError) {
                const kept = keptOriginalPath(cbrPath);
                await fs.move(cbrPath, kept, { overwrite: false });
                Logger.log(`[Converter] unrar reported damage in ${path.basename(cbrPath)} though every page it listed came out: the original is kept beside the CBZ as ${path.basename(kept)}`, 'warn');
            } else {
                await fs.remove(cbrPath);
            }
        }
        
        const existingIssue = await prisma.issue.findFirst({ where: { filePath: cbrPath } });
        if (existingIssue) {
            await prisma.issue.update({
                where: { id: existingIssue.id },
                // The CBR was uncountable (pageCount 0) — the new CBZ isn't, so refresh it for OPDS.
                data: { filePath: cbzPath, pageCount: await countArchivePages(cbzPath) }
            });
        }
        
        Logger.log(`[Converter] Success: Flattened ${imageCount - 1} pages into ${path.basename(cbzPath)}`, 'success');
        return cbzPath;
    } catch (error: unknown) {
        Logger.log(`[Converter] Failed to convert ${path.basename(cbrPath)}: ${getErrorMessage(error)}`, 'error');
        return null;
    } finally {
        if (fs.existsSync(tempCbzPath)) {
            await fs.remove(tempCbzPath).catch(() => {});
        }
        if (fs.existsSync(tempDir)) {
            await fs.remove(tempDir).catch(() => {});
        }
    }
}
