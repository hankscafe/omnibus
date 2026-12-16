import { describe, it, expect, vi, beforeEach } from 'vitest';

// v1.4.12-beta.058: the hosters that read a download page with cheerio (MediaFire by `#downloadButton`, Rootz,
// TeraBox and VikingFile by their `a` tags) had no test of that read. beta.058 moved cheerio's selector parser
// (css-what) from 6.2.2 to 8.1.0, its first fixed release - these pin the reads it serves.
const axiosGet = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { get: axiosGet } }));

import { resolveMediaFire } from '@/lib/hosters/mediafire';
import { resolveRootz } from '@/lib/hosters/rootz';

describe('hoster download pages read with cheerio', () => {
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
});
