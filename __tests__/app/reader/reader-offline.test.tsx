// @vitest-environment jsdom
// v1.4.12-beta.067: pages saved with the reader's Offline button. They were drawn from addresses already given
// back (nothing to see), the next issue could show the last one's page of the same name, only the next three
// turns were looked up, and the button said the whole issue was saved whatever had failed. Progress made
// without a connection was dropped.
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stubFetchRouter, ok, err } from '../../helpers/fetch';

const nav = vi.hoisted(() => {
    const router = { back: vi.fn(), replace: vi.fn(), push: vi.fn() };
    return { params: '', router, toast: vi.fn() };
});
vi.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(nav.params),
    useRouter: () => nav.router,
}));
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: nav.toast }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { role: 'USER' } } }) }));
const device = vi.hoisted(() => ({ kept: new Map<string, unknown>(), getItem: vi.fn(), setItem: vi.fn() }));
vi.mock('localforage', () => ({ default: { getItem: device.getItem, setItem: device.setItem } }));
global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.HTMLElement.prototype.scrollIntoView = vi.fn();

import ReaderPage from '@/app/reader/page';

const file = (name: string) => `/comics/Batman/${name}`;
const url = (name: string) => `?path=${encodeURIComponent(file(name))}`;
const PAGES = Array.from({ length: 60 }, (_, i) => `p${i + 1}.jpg`);
const keep = (name: string, pages: string[]) => pages.forEach(p =>
    device.kept.set(`omnibus_cache_${file(name)}_${p}`, new Blob([`${name} ${p}`])));
const isKept = (name: string, page: string) => device.kept.has(`omnibus_cache_${file(name)}_${page}`);

let pagesOf: Record<string, string[]>;
let settings: Record<string, unknown> | null;
let online: boolean;
let imageReply: (what: string) => Promise<unknown>;
let downloads: string[]; // pages the Offline button fetched, as "001.cbz p1.jpg"
let progress: { currentPage: number; isCompleted: boolean; issueId: string };
let saves: number[]; // progress saves that reached the server
let tries: number;
let addresses: Map<string, string>; // the blob: addresses that work now, and what each one shows
let given: number;
let preloaded: string[];

beforeEach(() => {
    device.kept.clear();
    device.getItem.mockReset().mockImplementation(async (key: string) => device.kept.get(key) ?? null);
    device.setItem.mockReset().mockImplementation(async (key: string, value: unknown) => { device.kept.set(key, value); return value; });
    pagesOf = { [file('001.cbz')]: PAGES.slice(0, 12), [file('002.cbz')]: PAGES.slice(0, 12), [file('003.cbz')]: PAGES.slice(0, 12) };
    settings = null;
    online = true;
    imageReply = async (what) => ({ ok: true, status: 200, blob: async () => new Blob([what]) });
    downloads = [];
    progress = { currentPage: 0, isCompleted: false, issueId: 'i1' };
    saves = [];
    tries = 0;
    addresses = new Map();
    given = 0;
    preloaded = [];
    nav.params = url('001.cbz');
    nav.toast.mockReset();
    nav.router.replace.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // What a blob: address shows is what was put in it, for as long as it isn't given back.
    vi.stubGlobal('URL', Object.assign(class extends URL {}, {
        createObjectURL: (blob: Blob) => { const a = `blob:http://x/${++given}`; addresses.set(a, labelOf(blob)); return a; },
        revokeObjectURL: (a: string) => { addresses.delete(a); },
    }));
    vi.stubGlobal('Image', class { set src(a: string) { preloaded.push(where(a)); } });
    const query = (u: string, name: string) => new URL(u, 'http://x').searchParams.get(name) ?? '';
    stubFetchRouter([
        ['/api/reader/pages', (u: string) => ok({ pages: pagesOf[query(u, 'path')] })],
        ['/api/reader/image', async (u: string) => {
            const what = `${query(u, 'path').split('/').pop()} ${query(u, 'page')}`;
            downloads.push(what);
            return online ? imageReply(what) : err(503);
        }],
        ['/api/progress/bookmarks', () => ok({ bookmarks: [] })],
        ['/api/progress', (_u: string, init?: RequestInit) => {
            if (init?.method !== 'POST') return ok(progress);
            tries++;
            if (!online) return err(503);
            saves.push(JSON.parse(String(init.body)).currentPage);
            return ok({ success: true });
        }],
        ['/api/library/series', () => ok({
            id: 's-1', isManga: false,
            downloadedIssues: ['001', '002'].map((n, i) => ({ fullPath: file(`${n}.cbz`), name: `Batman #${i + 1}`, parsedNum: i + 1, isAnnual: false })),
        })],
        ['/api/reader/preferences', () => ok({ settings })],
    ]);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// jsdom's Blob can't be read at once, so each one's text is noted as it's made.
const labels = new WeakMap<Blob, string>();
const labelOf = (blob: Blob) => labels.get(blob) ?? 'unknown';
const RealBlob = Blob;
global.Blob = class extends RealBlob {
    constructor(parts?: BlobPart[], options?: BlobPropertyBag) { super(parts, options); labels.set(this, String(parts?.[0])); }
} as typeof Blob;

/** What an address draws: "device: 001.cbz p1.jpg", "server: ...", or nothing for a blob: that was given back. */
const where = (address: string) => {
    if (address.startsWith('blob:')) return addresses.has(address) ? `device: ${addresses.get(address)}` : 'nothing';
    const q = new URLSearchParams(address.split('?')[1]);
    return `server: ${q.get('path')?.split('/').pop()} ${q.get('page')}`;
};
const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const images = () => screen.getAllByAltText(/^Page/) as HTMLImageElement[];
const drawn = () => images().map(i => where(i.getAttribute('src')!));
// The keys are bound again just after the page is drawn, so a press right then would still go to the old handler.
const shows = async (...what: string[]) => {
    await waitFor(() => expect(drawn()).toEqual(what));
    await wait(5);
};
const press = (key: string) => fireEvent.keyDown(window, { key });
const jumpTo = (n: number) => fireEvent.change(screen.getAllByRole('slider', { hidden: true })[0], { target: { value: String(n - 1) } });
const open = async () => {
    const view = render(<ReaderPage key="same" />);
    await screen.findAllByAltText(/^Page/);
    await wait(5);
    return view;
};
const goTo = async (view: Awaited<ReturnType<typeof open>>, name: string) => {
    nav.params = url(name);
    view.rerender(<ReaderPage key="same" />);
};
const offlineButton = () => screen.getByTitle(/Save this issue's pages on this device/);
const pressOffline = async () => {
    fireEvent.click(offlineButton());
    await waitFor(() => expect(nav.toast).toHaveBeenCalled());
};

describe('Reader: pages saved on this device (beta.067)', () => {
    it('draws every page from the device while turning through the issue', async () => {
        keep('001.cbz', PAGES.slice(0, 12));
        await open();
        const seen: string[][] = [];
        for (let i = 0; i < 12; i++) {
            await shows(`device: 001.cbz p${i + 1}.jpg`);
            seen.push(drawn());
            press('ArrowRight');
        }
        expect(seen).toHaveLength(12);
        expect(addresses.size).toBe(12);
    });

    it('has them after a jump and going back, pages far from the one it opened at included', async () => {
        pagesOf[file('001.cbz')] = PAGES;
        keep('001.cbz', PAGES);
        progress = { currentPage: 30, isCompleted: false, issueId: 'i1' };
        await open();
        await shows('device: 001.cbz p31.jpg');
        await waitFor(() => expect(addresses.size).toBe(60));
        jumpTo(60);
        expect(drawn()).toEqual(['device: 001.cbz p60.jpg']); // at once: nothing was asked of the server first
        jumpTo(2);
        expect(drawn()).toEqual(['device: 001.cbz p2.jpg']);
        press('ArrowLeft');
        expect(drawn()).toEqual(['device: 001.cbz p1.jpg']);
    });

    it('draws both pages of a spread, and every page of a webtoon, from the device', async () => {
        keep('001.cbz', PAGES.slice(0, 12));
        nav.params = `${url('001.cbz')}&series=${encodeURIComponent('/comics/Batman')}`;
        settings = { pageLayout: 'double' };
        const spread = await open();
        await shows('device: 001.cbz p1.jpg', 'device: 001.cbz p2.jpg');
        press('ArrowRight');
        await shows('device: 001.cbz p3.jpg', 'device: 001.cbz p4.jpg');
        spread.unmount();

        settings = { readingMode: 'webtoon' };
        await open();
        await shows(...PAGES.slice(0, 12).map(p => `device: 001.cbz ${p}`));
    });

    it('takes the pages that are missing on the device from the server', async () => {
        keep('001.cbz', ['p1.jpg', 'p3.jpg']);
        await open();
        await shows('device: 001.cbz p1.jpg');
        press('ArrowRight');
        await shows('server: 001.cbz p2.jpg');
        press('ArrowRight');
        await shows('device: 001.cbz p3.jpg');
    });

    it("never shows the last issue's page of the same name", async () => {
        keep('001.cbz', PAGES.slice(0, 12));
        keep('002.cbz', ['p2.jpg']);
        const view = await open();
        await shows('device: 001.cbz p1.jpg');
        await waitFor(() => expect(addresses.size).toBe(12));

        await goTo(view, '002.cbz');
        await shows('server: 002.cbz p1.jpg');
        await waitFor(() => expect([...addresses.values()]).toEqual(['002.cbz p2.jpg'])); // issue 1's are given back
        press('ArrowRight');
        await shows('device: 002.cbz p2.jpg');
        press('ArrowRight');
        await shows('server: 002.cbz p3.jpg');

        await goTo(view, '001.cbz');
        await shows('device: 001.cbz p1.jpg');
        press('ArrowRight');
        await shows('device: 001.cbz p2.jpg');

        await goTo(view, '003.cbz'); // nothing of this one is saved
        await shows('server: 003.cbz p1.jpg');
        press('ArrowRight');
        await shows('server: 003.cbz p2.jpg');
    });

    it("isn't mixed up by a page of the last issue that's only found after moving on", async () => {
        keep('001.cbz', PAGES.slice(0, 12));
        let find: () => void = () => {};
        const found = new Promise<void>(r => { find = r; });
        device.getItem.mockImplementation(async (key: string) => { if (key.includes('001.cbz')) await found; return device.kept.get(key) ?? null; });
        const view = await open();
        await goTo(view, '002.cbz');
        await shows('server: 002.cbz p1.jpg');
        find();
        await wait(20);
        expect(drawn()).toEqual(['server: 002.cbz p1.jpg']);
        expect(given).toBe(0);
    });

    it('gives every address back when the reader closes', async () => {
        keep('001.cbz', PAGES.slice(0, 12));
        const { unmount } = await open();
        await waitFor(() => expect(addresses.size).toBe(12));
        unmount();
        expect(addresses.size).toBe(0);
    });

    it('stops looking when the reader closes', async () => {
        pagesOf[file('001.cbz')] = PAGES;
        let find: () => void = () => {};
        const found = new Promise<void>(r => { find = r; });
        device.getItem.mockImplementation(async () => { await found; return null; });
        const { unmount } = await open();
        await waitFor(() => expect(device.getItem).toHaveBeenCalledTimes(25)); // a handful at a time, not all 60
        unmount();
        find();
        await wait(20);
        expect(device.getItem).toHaveBeenCalledTimes(25);
    });

    it('reads from the server where the browser keeps nothing', async () => {
        device.getItem.mockRejectedValue(new Error('storage is off'));
        await open();
        await wait(20);
        expect(drawn()).toEqual(['server: 001.cbz p1.jpg']);
    });

    it("shows the other saved pages when one can't be read", async () => {
        keep('001.cbz', PAGES.slice(0, 12));
        device.getItem.mockImplementation(async (key: string) => {
            if (key.endsWith('_p2.jpg')) throw new Error('unreadable');
            return device.kept.get(key) ?? null;
        });
        await open();
        await shows('device: 001.cbz p1.jpg');
        press('ArrowRight');
        await shows('server: 001.cbz p2.jpg');
        press('ArrowRight');
        await shows('device: 001.cbz p3.jpg');
    });

    it('loads the next three pages ahead, from the device when they are saved, and each once', async () => {
        await open();
        await wait(20);
        expect(preloaded).toEqual(['p2', 'p3', 'p4'].map(p => `server: 001.cbz ${p}.jpg`));
        preloaded = [];
        press('ArrowRight');
        await wait(20);
        expect(preloaded).toEqual(['p3', 'p4', 'p5'].map(p => `server: 001.cbz ${p}.jpg`));
        preloaded = [];
        jumpTo(11);
        await wait(20);
        expect(preloaded).toEqual(['server: 001.cbz p12.jpg']);
        preloaded = [];
        jumpTo(12);
        await wait(20);
        expect(preloaded).toEqual([]); // nothing past the last page

        keep('002.cbz', PAGES.slice(0, 12));
        nav.params = url('002.cbz');
        document.body.innerHTML = '';
        await open();
        await shows('device: 002.cbz p1.jpg');
        await waitFor(() => expect(preloaded.slice(-3)).toEqual(['p2', 'p3', 'p4'].map(p => `device: 002.cbz ${p}.jpg`)));
    });

    it('loads both pages of the next three spreads ahead', async () => {
        nav.params = `${url('001.cbz')}&series=${encodeURIComponent('/comics/Batman')}`;
        settings = { pageLayout: 'double' };
        await open();
        await waitFor(() => expect(preloaded.slice(-6)).toEqual([3, 4, 5, 6, 7, 8].map(n => `server: 001.cbz p${n}.jpg`)));
    });
});

describe('Reader: the Offline button (beta.067)', () => {
    it('saves the pages that are missing, says so, and the issue then reads without a connection', async () => {
        keep('001.cbz', ['p1.jpg', 'p5.jpg']);
        await open();
        await pressOffline();

        expect(downloads).toEqual(PAGES.slice(0, 12).filter(p => p !== 'p1.jpg' && p !== 'p5.jpg').map(p => `001.cbz ${p}`));
        expect(nav.toast).toHaveBeenCalledTimes(1);
        expect(nav.toast).toHaveBeenCalledWith({
            title: 'Saved on This Device',
            description: 'Every page of 001 is saved. Keep it open and you can read on without a connection.',
        });
        expect(offlineButton()).toBeEnabled();
        expect(given).toBe(12); // one address a page, those found when the issue opened included

        online = false;
        for (let i = 1; i < 12; i++) {
            press('ArrowRight');
            expect(drawn()).toEqual([`device: 001.cbz p${i + 1}.jpg`]);
        }
    });

    it('shows how far it is, and waits for it to finish', async () => {
        pagesOf[file('001.cbz')] = PAGES.slice(0, 4);
        const goOn: Array<() => void> = [];
        imageReply = (what) => new Promise(r => goOn.push(() => r({ ok: true, status: 200, blob: async () => new Blob([what]) })));
        await open();
        fireEvent.click(offlineButton());
        for (const percent of ['0%', '25%', '50%', '75%']) {
            await waitFor(() => expect(offlineButton()).toHaveTextContent(percent));
            expect(offlineButton()).toBeDisabled();
            await waitFor(() => expect(goOn).toHaveLength(1));
            goOn.pop()!();
        }
        await waitFor(() => expect(offlineButton()).toHaveTextContent('Offline'));
        expect(offlineButton()).toBeEnabled();
    });

    it('saves pages the way they are shown: trimmed while Auto-Crop is on', async () => {
        nav.params = `${url('001.cbz')}&series=${encodeURIComponent('/comics/Batman')}`;
        settings = { cropMargins: true };
        await open();
        const crop = (address: string) => new URLSearchParams(address.split('?')[1]).get('crop');
        await waitFor(() => expect(crop(images()[0].getAttribute('src')!)).toBe('true'));
        await pressOffline();
        const asked = vi.mocked(fetch).mock.calls.map(([u]) => String(u)).filter(u => u.startsWith('/api/reader/image'));
        expect(asked).toHaveLength(12);
        expect(new Set(asked.map(crop))).toEqual(new Set(['true']));
    });

    it("says how many pages couldn't be saved, keeps the rest, and gets those on the next press", async () => {
        const real = imageReply;
        imageReply = (what) => (/p[37]\.jpg$/.test(what)
            ? Promise.resolve({ ok: false, status: 500, blob: async () => new Blob(['Server Error']) }) : real(what));
        await open();
        await pressOffline();
        expect(nav.toast).toHaveBeenCalledWith({
            title: 'Not Every Page Was Saved',
            description: "2 of 12 pages of 001 couldn't be saved. Press Offline again to try those.",
            variant: 'destructive',
        });
        expect(isKept('001.cbz', 'p3.jpg')).toBe(false);
        expect(isKept('001.cbz', 'p12.jpg')).toBe(true);

        imageReply = real;
        downloads = [];
        nav.toast.mockReset();
        await pressOffline();
        expect(downloads).toEqual(['001.cbz p3.jpg', '001.cbz p7.jpg']);
        expect(nav.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Saved on This Device' }));
    });

    it.each([
        ['the device is full', () => device.setItem.mockRejectedValue(new Error('QuotaExceededError'))],
        ['the device keeps nothing', () => device.setItem.mockResolvedValue(undefined)],
        ['the connection drops', () => { imageReply = () => Promise.reject(new Error('offline')); }],
    ])('says none were saved when %s', async (_what, arrange) => {
        arrange();
        await open();
        await pressOffline();
        expect(nav.toast).toHaveBeenCalledWith(expect.objectContaining({
            title: 'Not Every Page Was Saved', description: expect.stringMatching(/^12 of 12 pages/),
        }));
        expect(offlineButton()).toBeEnabled();
    });

    it('finishes the issue it was pressed in after moving to the next one, which shows none of it', async () => {
        const goOn: Array<() => void> = [];
        imageReply = (what) => new Promise(r => goOn.push(() => r({ ok: true, status: 200, blob: async () => new Blob([what]) })));
        const view = await open();
        fireEvent.click(offlineButton());
        await waitFor(() => expect(goOn).toHaveLength(1));

        await goTo(view, '002.cbz');
        await shows('server: 002.cbz p1.jpg');
        for (let i = 0; i < 12; i++) {
            await waitFor(() => expect(goOn).toHaveLength(1));
            goOn.pop()!();
        }
        await waitFor(() => expect(nav.toast).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining('Every page of 001 ') })));
        expect(PAGES.slice(0, 12).every(p => isKept('001.cbz', p))).toBe(true);
        expect(PAGES.some(p => isKept('002.cbz', p))).toBe(false);
        expect(drawn()).toEqual(['server: 002.cbz p1.jpg']);
        expect(given).toBe(0);
    });
});

describe('Reader: progress made without a connection (beta.067)', () => {
    const backOnline = async () => { online = true; await act(async () => { window.dispatchEvent(new Event('online')); }); };
    const pastTheSync = async () => { await wait(700); await wait(1700); };

    it('is sent once the connection is back: the newest page, once', async () => {
        await open();
        await pastTheSync();
        expect(saves).toEqual([0]);

        online = false;
        press('ArrowRight');
        await wait(1700);
        press('ArrowRight');
        await wait(1700);
        expect([saves, tries]).toEqual([[0], 3]);

        await backOnline();
        expect(saves).toEqual([0, 2]);
        await backOnline();
        expect(saves).toEqual([0, 2]);
    });

    it('is tried again the next time when it still fails', async () => {
        await open();
        online = false;
        await pastTheSync();
        await act(async () => { window.dispatchEvent(new Event('online')); }); // online, but the server isn't reachable yet
        expect([saves, tries]).toEqual([[], 2]);
        await backOnline();
        expect(saves).toEqual([0]);
    });

    it('is sent when the request itself fails too, as without the service worker', async () => {
        await open();
        await pastTheSync();
        const reach = globalThis.fetch;
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
        fireEvent.click(screen.getByTitle('Mark as Read'));
        await wait(10);
        vi.stubGlobal('fetch', reach);
        await backOnline();
        expect(saves).toEqual([0, 12]);
    });

    it('finishing an issue by going on to the next one is saved as before', async () => {
        nav.params = `${url('001.cbz')}&series=${encodeURIComponent('/comics/Batman')}`;
        progress = { currentPage: 11, isCompleted: false, issueId: 'i1' };
        await open();
        press('ArrowRight');
        await wait(5);
        expect(saves).toEqual([12]);
        expect(nav.router.replace).toHaveBeenCalledTimes(1);
        expect(nav.router.replace.mock.calls[0][0]).toContain(encodeURIComponent('002.cbz'));
    });

    it("isn't sent again when it got through, nor after the reader has closed", async () => {
        const { unmount } = await open();
        await pastTheSync();
        await backOnline();
        expect(saves).toEqual([0]);

        online = false;
        press('ArrowRight');
        await wait(1700);
        unmount();
        await backOnline();
        expect(saves).toEqual([0]);
    });

    it("isn't put back by an older save that fails after a newer one got through", async () => {
        await open();
        await pastTheSync();
        let fail: () => void = () => {};
        const reach = globalThis.fetch;
        vi.stubGlobal('fetch', vi.fn(() => new Promise((_r, no) => { fail = () => no(new Error('timed out')); })));
        press('ArrowRight');
        await wait(1700);
        vi.stubGlobal('fetch', reach);
        press('ArrowRight');
        await wait(1700);
        expect(saves).toEqual([0, 2]);
        await act(async () => { fail(); });
        await backOnline();
        expect(saves).toEqual([0, 2]);
    });
});
