// __tests__/api/reader-panels.test.ts
//
// beta.064 (guided view): the panels route asks the engine on the reader's behalf. It lets in exactly who
// reader/image lets in, and whatever the engine does, a reader gets an answer it can show: the whole page.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), canAccess: vi.fn(), accessible: vi.fn(), libraries: vi.fn() }));
vi.mock('@/lib/db', () => ({ prisma: { library: { findMany: mocks.libraries } } }));
vi.mock('next-auth/next', () => ({ getServerSession: vi.fn().mockResolvedValue({ user: { id: 'u1', role: 'USER' } }) }));
vi.mock('@/app/api/auth/[...nextauth]/options', () => ({ getAuthOptions: vi.fn().mockResolvedValue({}) }));
vi.mock('@/lib/library-access', () => ({ getAccessibleLibraryPaths: mocks.accessible, canAccessPath: mocks.canAccess }));

import { GET } from '@/app/api/reader/panels/route';
import { ENGINE_URL } from '@/lib/engine';

const ask = (path?: string, page?: string) => {
    const q = new URLSearchParams();
    if (path) q.set('path', path);
    if (page) q.set('page', page);
    return GET(new Request(`http://localhost/api/reader/panels?${q}`));
};
const FOUND = {
    v: 1, kind: 'panels', width: 1988, height: 3056, key: 'c0a1b2c3-1', entry: 'x/01.jpg', cached: false, ms: 84,
    panels: [{ x: 0.05, y: 0.05, w: 0.4, h: 0.4 }, { x: 0.5, y: 0.05, w: 0.4, h: 0.4 }], order: { ltr: [0, 1], rtl: [1, 0] },
};
const engine = (status: number, body: unknown = {}) => mocks.fetch.mockResolvedValue(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', mocks.fetch);
    mocks.libraries.mockResolvedValue([{ path: '/comics' }]);
    mocks.accessible.mockResolvedValue(['/comics']);
    mocks.canAccess.mockReturnValue(true);
    engine(200, FOUND);
});

describe('GET /api/reader/panels', () => {
    it("passes on the engine's boxes and both orders, and lets the browser keep them a while", async () => {
        const res = await ask('/comics/Saga/Saga 001.cbz', 'x/01.jpg');
        expect(res.status).toBe(200);
        const { key: _key, entry: _entry, ...shown } = FOUND;
        expect(await res.json()).toEqual(shown);
        expect(res.headers.get('Cache-Control')).toBe('private, max-age=300');
        const [url, init] = mocks.fetch.mock.calls[0];
        expect(url).toBe(`${ENGINE_URL}/api/reader/panels`);
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body)).toEqual({ path: '/comics/Saga/Saga 001.cbz', entry: 'x/01.jpg' });
    });

    it('refuses what reader/image refuses, without asking the engine', async () => {
        expect((await ask('/comics/a.cbz')).status).toBe(400);
        expect((await ask(undefined, '01.jpg')).status).toBe(400);
        expect((await ask('/etc/a.cbz', '01.jpg')).status).toBe(403);
        expect((await ask('/comics/../etc/a.cbz', '01.jpg')).status).toBe(403);
        expect((await ask('/comics/a.pdf', '01.jpg')).status).toBe(400);
        mocks.canAccess.mockReturnValue(false);
        expect((await ask('/comics/a.cbz', '01.jpg')).status).toBe(403);
        expect(mocks.accessible).toHaveBeenCalledWith('u1', 'USER');
        expect(mocks.canAccess).toHaveBeenLastCalledWith(['/comics'], '/comics/a.cbz');
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it.each(['cbz', 'CBR', 'cb7', 'epub', 'zip', 'rar'])('looks at a .%s', async ext => {
        expect((await (await ask(`/comics/a.${ext}`, '01.jpg')).json()).kind).toBe('panels');
    });

    it.each([
        ['an engine older than the route, or a page that is gone', () => engine(404)],
        ['a page the engine cannot read', () => engine(422)],
        ['an answer without boxes', () => engine(200, { kind: 'panels', order: { ltr: [0], rtl: [0] } })],
        ['an answer without both orders', () => engine(200, { kind: 'panels', panels: FOUND.panels, order: { ltr: [0, 1] } })],
        ['an empty answer', () => engine(200, {})],
        ['an engine that is down', () => mocks.fetch.mockRejectedValue(new Error('ECONNREFUSED'))],
    ])('shows the page whole for %s, and asks again next time', async (_what, set) => {
        set();
        const res = await ask('/comics/a.cbz', '01.jpg');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ kind: 'none', panels: [], order: { ltr: [], rtl: [] }, width: 0, height: 0, why: expect.any(String), failed: true });
        expect(res.headers.get('Cache-Control')).toBe('no-store');
    });

    it('answers 500 when the access check itself fails', async () => {
        mocks.libraries.mockRejectedValue(new Error('db'));
        expect((await ask('/comics/a.cbz', '01.jpg')).status).toBe(500);
        expect(mocks.fetch).not.toHaveBeenCalled();
    });
});
