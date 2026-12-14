// src/lib/manga-detector.ts
import fs from 'fs-extra';
import path from 'path';
import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';
import { Logger } from './logger';
import { getErrorMessage } from './utils/error';
import { prisma } from './db';
// Default publisher fallbacks — shared with the settings "Load Default Lists" button so they can't drift.
import { DEFAULT_MANGA_PUBLISHERS, DEFAULT_WESTERN_PUBLISHERS } from './utils/default-publishers';
import { aniListSilence, askAniList } from './anilist-manga';
import { recordMangaVerdict, type MangaVerdictInput } from './manga-verdict';
import { mangaTypeFromCountry } from './manga-type';

const MANGA_CONCEPTS = [
    "manga", "shonen", "seinen", "shojo", "josei", 
    "manhwa", "manhua", "webtoon", "tankobon", "doujinshi"
];

// --- NEW: In-Memory Cache to prevent N+1 DB queries during mass library scans ---
let cachedSettings: { manga: string[], western: string[] } | null = null;
let cacheTimestamp = 0;

async function getDetectorSettings() {
    // Return cache if it is less than 5 minutes old
    if (cachedSettings && Date.now() - cacheTimestamp < 5 * 60 * 1000) {
        return cachedSettings;
    }

    const settings = await prisma.systemSetting.findMany({
        where: { key: { in: ['manga_publishers', 'western_publishers'] } }
    });
    const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
    
    cachedSettings = {
        manga: config.manga_publishers 
            ? config.manga_publishers.split(',').map((s: string) => s.trim().toLowerCase()).filter(Boolean)
            : DEFAULT_MANGA_PUBLISHERS,
        western: config.western_publishers
            ? config.western_publishers.split(',').map((s: string) => s.trim().toLowerCase()).filter(Boolean)
            : DEFAULT_WESTERN_PUBLISHERS
    };
    cacheTimestamp = Date.now();

    return cachedSettings;
}

/**
 * Is it manga? The waterfall below, true only for a MANGA verdict. With `verdictKey` in the data (a provider
 * volume: mangaVerdictKey) the verdict is also kept (manga-verdict.ts, v1.4.12-beta.042) - including an
 * UNKNOWN, so a later beta can ask about it again.
 */
export async function detectManga(
    comicVineData: any,
    filePath: string | null = null
): Promise<boolean> {
    const decided = await decideManga(comicVineData, filePath);
    if (comicVineData?.verdictKey) await recordMangaVerdict(comicVineData.verdictKey, decided);
    return decided.verdict === 'MANGA';
}

async function decideManga(comicVineData: Parameters<typeof detectManga>[0], filePath: string | null): Promise<MangaVerdictInput> {
    
    // Fetch settings (will hit RAM instantly 99% of the time)
    const { manga: mangaPublishers, western: westernPublishers } = await getDetectorSettings();

    // --------------------------------------------------------
    // WATERFALL STEP 1: Check Publisher
    // --------------------------------------------------------
    if (comicVineData?.publisher?.name) {
        const publisher = comicVineData.publisher.name.toLowerCase();
        if (mangaPublishers.some((mp: string) => publisher.includes(mp))) {
            Logger.log(`[Manga Engine] Identified via Publisher: ${publisher}`, 'info');
            return { verdict: 'MANGA', source: 'PUBLISHER', evidence: `publisher "${comicVineData.publisher.name}"` };
        }
    }

    // --------------------------------------------------------
    // WATERFALL STEP 2: Check ComicVine Concepts
    // --------------------------------------------------------
    if (comicVineData?.concepts && Array.isArray(comicVineData.concepts)) {
        const hasMangaConcept = comicVineData.concepts.some((concept: any) => 
            MANGA_CONCEPTS.includes(concept.name?.toLowerCase())
        );
        if (hasMangaConcept) {
            Logger.log(`[Manga Engine] Identified via ComicVine Concepts`, 'info');
            return { verdict: 'MANGA', source: 'CONCEPT', evidence: 'a ComicVine manga concept' };
        }
    }

    // --------------------------------------------------------
    // WATERFALL STEP 2b: Provider Genres (Metron genre list / Series.genres)
    // --------------------------------------------------------
    if (comicVineData?.genres && Array.isArray(comicVineData.genres)) {
        const hasMangaGenre = comicVineData.genres.some((g: any) =>
            MANGA_CONCEPTS.includes(String(g?.name ?? g).toLowerCase())
        );
        if (hasMangaGenre) {
            Logger.log(`[Manga Engine] Identified via Provider Genres`, 'info');
            return { verdict: 'MANGA', source: 'CONCEPT', evidence: 'a manga genre' };
        }
    }

    // --------------------------------------------------------
    // WATERFALL STEP 2.5: Western Publisher Hard-Bypass
    // --------------------------------------------------------
    if (comicVineData?.publisher?.name) {
        const publisher = comicVineData.publisher.name.toLowerCase();
        if (westernPublishers.some((wp: string) => publisher.includes(wp))) {
            Logger.log(`[Manga Engine] Bypassing AniList due to Western Publisher: ${publisher}`, 'info');
            
            if (filePath && fs.existsSync(filePath)) {
                const ext = path.extname(filePath).toLowerCase();
                if (ext === '.cbz' || ext === '.zip') {
                    try {
                        const zip = new AdmZip(filePath);
                        const xmlEntry = zip.getEntry("ComicInfo.xml");
                        if (xmlEntry) {
                            const xmlString = xmlEntry.getData().toString("utf8");
                            const parser = new XMLParser();
                            const jsonObj = parser.parse(xmlString);
                            const mangaTag = jsonObj?.ComicInfo?.Manga;
                            if (mangaTag === 'Yes' || mangaTag === 'YesAndRightToLeft') {
                                Logger.log(`[Manga Engine] Override: Identified via ComicInfo.xml`, 'info');
                                return { verdict: 'MANGA', source: 'COMICINFO', evidence: 'the file\'s ComicInfo <Manga>' };
                            }
                        }
                    } catch (e) {}
                }
            }
            return { verdict: 'COMIC', source: 'WESTERN', evidence: `publisher "${comicVineData.publisher.name}"` };
        }
    }

    // --------------------------------------------------------
    // WATERFALL STEP 3: AniList API Cross-Reference (anilist-manga.ts: a Japanese, Korean, Chinese or
    // Taiwanese manga - never a light novel - by its normalised title, within 4 years)
    // --------------------------------------------------------
    let unanswered = 'nothing to ask AniList about';
    if (comicVineData?.name) {
        try {
            const releaseYear = parseInt(comicVineData.year) || parseInt(comicVineData.start_year) || 0;
            const answer = await askAniList(comicVineData.name, releaseYear);
            if (answer.ok && answer.match) {
                Logger.log(`[Manga Engine] Identified via AniList API Match (${answer.match.country})`, 'info');
                return {
                    verdict: 'MANGA', source: 'ANILIST', mangaType: mangaTypeFromCountry(answer.match.country),
                    evidence: `AniList${answer.match.id ? ` ${answer.match.id}` : ''} (${answer.match.country})`,
                };
            }
            if (!answer.ok) {
                // Unknown, not "not manga": nothing is decided from silence (v1.4.12-beta.039).
                Logger.log(`[Manga Engine] AniList didn't answer for "${comicVineData.name}" (${aniListSilence(answer)}): left as a comic for now.`, 'warn');
                unanswered = `AniList didn't answer (${aniListSilence(answer)})`;
            } else {
                unanswered = 'not on AniList';
            }
        } catch (e) {
            Logger.log(`[Manga Engine] AniList check failed: ${getErrorMessage(e)}`, 'error');
        }
    }

    // --------------------------------------------------------
    // WATERFALL STEP 4: ComicInfo.xml Check
    // --------------------------------------------------------
    if (filePath && fs.existsSync(filePath)) {
        const ext = path.extname(filePath).toLowerCase();
        if (ext === '.cbz' || ext === '.zip') {
            try {
                const zip = new AdmZip(filePath);
                const xmlEntry = zip.getEntry("ComicInfo.xml");
                if (xmlEntry) {
                    const xmlString = xmlEntry.getData().toString("utf8");
                    const parser = new XMLParser();
                    const jsonObj = parser.parse(xmlString);
                    if (jsonObj?.ComicInfo?.Manga === 'Yes' || jsonObj?.ComicInfo?.Manga === 'YesAndRightToLeft') {
                        return { verdict: 'MANGA', source: 'COMICINFO', evidence: 'the file\'s ComicInfo <Manga>' };
                    }
                }
            } catch (e) {}
        }
    }

    // Nothing said manga: filed as a comic, kept as UNKNOWN - a later beta asks MangaUpdates about it.
    return { verdict: 'UNKNOWN', source: 'ANILIST', evidence: unanswered };
}