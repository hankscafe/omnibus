"use client"

// Pages saved on this device with the reader's Offline button (v1.4.12-beta.067).
//
// While an issue is open, every page of it that's saved is drawn from the device, however the reader gets
// there: a turn, a jump, going back, a spread, a webtoon. The browser reads a saved page through a blob:
// address, which has to last until the issue is left, and is given back then. Page names repeat from issue to
// issue ("001.jpg"), so no address outlives its issue.
//
// Until beta.067 the addresses were given back each time one more page was found, so a saved page was often
// drawn from one that no longer worked, and the next issue could show the last one's page of the same name.
import { useCallback, useEffect, useRef, useState } from 'react';
import localforage from 'localforage';

/** Saved pages looked up at a time: a long issue isn't one redraw per page. */
const LOOK_UP = 25;

/** Where a page is kept. Pages saved by earlier versions are under the same name. */
const keyOf = (filePath: string, page: string) => `omnibus_cache_${filePath}_${page}`;

type Found = [page: string, picture: Blob];

export interface SavedPages {
    /** The open issue's saved pages: page name to an address the browser can draw. */
    savedUrls: Record<string, string>;
    /**
     * Saves every page of the open issue that isn't saved yet, from `addressOf(page)`, and carries on if the
     * reader moves to another issue. Resolves to how many pages couldn't be saved.
     */
    savePages: (addressOf: (page: string) => string, onProgress: (percent: number) => void) => Promise<number>;
}

export function useSavedPages(filePath: string | null, pages: string[]): SavedPages {
    const [savedUrls, setSavedUrls] = useState<Record<string, string>>({});
    const showRef = useRef<(found: Found[]) => void>(() => {}); // the open issue's

    useEffect(() => {
        if (!filePath || pages.length === 0) return;
        const urls = new Map<string, string>();
        let open = true;
        const show = (found: Found[]) => {
            const fresh = open ? found.filter(([page]) => !urls.has(page)) : [];
            if (fresh.length === 0) return;
            for (const [page, picture] of fresh) urls.set(page, URL.createObjectURL(picture));
            setSavedUrls(Object.fromEntries(urls));
        };
        showRef.current = show;

        const lookUp = async () => {
            for (let i = 0; open && i < pages.length; i += LOOK_UP) {
                const found: Found[] = [];
                await Promise.all(pages.slice(i, i + LOOK_UP).map(async (page) => {
                    try {
                        const picture = await localforage.getItem<Blob>(keyOf(filePath, page));
                        if (picture) found.push([page, picture]);
                    } catch { /* unreadable, or no storage at all (a private window): the page comes from the server */ }
                }));
                show(found);
            }
        };
        void lookUp();

        return () => {
            open = false;
            urls.forEach(url => URL.revokeObjectURL(url));
            setSavedUrls({});
        };
    }, [filePath, pages]);

    const savePages = useCallback<SavedPages['savePages']>(async (addressOf, onProgress) => {
        if (!filePath) return 0;
        const show = showRef.current; // of the issue being saved: once that's left, it shows nothing
        let missing = 0;
        for (const [i, page] of pages.entries()) {
            const key = keyOf(filePath, page);
            try {
                if (!(await localforage.getItem<Blob>(key))) {
                    const res = await fetch(addressOf(page));
                    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
                    await localforage.setItem(key, await res.blob());
                }
                // Drawn from what was stored, not from the download: a long issue is hundreds of megabytes in memory.
                const picture = await localforage.getItem<Blob>(key);
                if (!picture) throw new Error("The page didn't stay on the device.");
                show([[page, picture]]);
            } catch (e) {
                missing++;
                console.error('Failed to save page', page, e);
            }
            onProgress(Math.round(((i + 1) / pages.length) * 100));
        }
        return missing;
    }, [filePath, pages]);

    return { savedUrls, savePages };
}
