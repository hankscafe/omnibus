import { describe, it, expect, vi, beforeEach } from 'vitest';

// The hosters that read a download page: MediaFire by `#downloadButton`, Rootz, TeraBox and VikingFile by their
// `a` tags. beta.058 pinned these reads; beta.072 reads the links with htmlparser2 instead of cheerio.
const axiosGet = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { get: axiosGet } }));

import { resolveMediaFire } from '@/lib/hosters/mediafire';
import { resolveRootz } from '@/lib/hosters/rootz';
import { resolveTerabox } from '@/lib/hosters/terabox';
import { resolveVikingfile } from '@/lib/hosters/vikingfile';
import { pageLinks } from '@/lib/hosters/page-links';

describe('the links of a page', () => {
    it('are its a tags in order, attributes and text decoded, tags inside them left out', () => {
        expect(pageLinks(`<!doctype html><p>before</p><A HREF="https://x.test/f?a=1&amp;b=2" ID='Get' class=btn>Get <b>Saga&nbsp;&#35;1</b><!-- not this --></A> after <a>no href</a><script>var s = '<a href="https://x.test/script">Download</a>';</script>`)).toEqual([
            { href: 'https://x.test/f?a=1&b=2', id: 'Get', className: 'btn', text: 'Get Saga\u00a0#1' },
            { href: undefined, id: '', className: '', text: 'no href' },
        ]);
    });

    it('end where the next one starts, closed or not', () => {
        expect(pageLinks('<div><a href="/1">Help<a href="/2">Download</a> later').map(l => [l.href, l.text])).toEqual([['/1', 'Help'], ['/2', 'Download']]);
    });

    it('leave out the ones a browser does not show', () => {
        expect(pageLinks('<noscript><a href="/ns">Download</a></noscript><a href="/1">A<noscript>x</noscript>B</a><template><a href="/t">Download</a></template><a href="/2">C</a>').map(l => [l.href, l.text])).toEqual([['/1', 'AB'], ['/2', 'C']]);
    });

    it.each([undefined, null, { error: 'not a page' }, ''])('are none when the answer is no page (%j)', (html) => {
        expect(pageLinks(html)).toEqual([]);
    });
});

describe('hoster download pages', () => {
    beforeEach(() => axiosGet.mockReset());

    it("finds MediaFire's #downloadButton link", async () => {
        axiosGet.mockResolvedValue({ data: '<html><body><a id="other" href="https://x.test/no">No</a><div><a class="input popsok" id="downloadButton" href="https://download2.mediafire.test/f/Saga%20001.cbz">Download (35MB)</a></div></body></html>' });
        expect(await resolveMediaFire('https://www.mediafire.com/file/abc')).toEqual({ success: true, directUrl: 'https://download2.mediafire.test/f/Saga%20001.cbz' });
    });

    it('says so when MediaFire has no download button', async () => {
        axiosGet.mockResolvedValue({ data: '<html><body><a href="https://x.test/">Home</a></body></html>' });
        expect(await resolveMediaFire('https://www.mediafire.com/file/abc')).toMatchObject({ success: false });
    });

    it("takes Rootz's first download link among its anchors", async () => {
        axiosGet.mockResolvedValue({ data: '<a href="/rel">Download</a><a href="https://rootz.test/help">Help</a><a class="btn-download" href="https://cdn.rootz.test/f/1">Get it</a><a href="https://cdn.rootz.test/Saga%20002.cbz">file</a>' });
        expect(await resolveRootz('https://rootz.so/d/abc')).toEqual({ success: true, directUrl: 'https://cdn.rootz.test/f/1' });
    });

    it.each([
        ['its text', '<a href="https://rootz.test/help">Help</a><a href="https://cdn.rootz.test/f/2"><span>Download</span></a>'],
        ['its id', '<a href="https://cdn.rootz.test/f/2" id="Download-Now">Go</a>'],
        ['its file name', '<a href="https://cdn.rootz.test/f/2">Go</a>'.replace('f/2', 'Saga.CBZ')],
    ])('knows a Rootz download link by %s', async (_what, data) => {
        axiosGet.mockResolvedValue({ data });
        expect(await resolveRootz('https://rootz.so/d/abc')).toMatchObject({ success: true, directUrl: expect.stringMatching(/cdn\.rootz\.test/) });
    });

    it("takes TeraBox's first link to a comic file, and no other", async () => {
        axiosGet.mockResolvedValue({ data: '<a href="https://tb.test/app">Download the app</a><a href="https://tb.test/a.cbr">a</a><a href="https://tb.test/b.cbz">b</a>' });
        expect(await resolveTerabox('https://terabox.com/s/abc')).toEqual({ success: true, directUrl: 'https://tb.test/a.cbr' });
        axiosGet.mockResolvedValue({ data: '<a href="https://tb.test/app">Download the app</a>' });
        expect(await resolveTerabox('https://terabox.com/s/abc')).toMatchObject({ success: false });
    });

    it("takes VikingFile's first download link, and names the captcha when the page has none", async () => {
        axiosGet.mockResolvedValue({ data: '<a href="https://vik.test/">Home</a><a href="https://cdn.vik.test/f/1">DOWNLOAD</a><a href="https://cdn.vik.test/2.zip">zip</a>' });
        expect(await resolveVikingfile('https://vikingfile.com/f/abc')).toEqual({ success: true, directUrl: 'https://cdn.vik.test/f/1' });
        axiosGet.mockResolvedValue({ data: '<a id="download-link">Download</a><div class="cf-turnstile"></div>' });
        expect(await resolveVikingfile('https://vikingfile.com/f/abc')).toMatchObject({ success: false, error: expect.stringContaining('Turnstile') });
    });
});
