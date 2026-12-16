import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// beta.056: start-up (src/instrumentation.ts) queues the three manga fills - the type fill a minute after
// start, the MangaUpdates links after two, undecided manga verdicts after three - without waiting on the
// queue, so a queue that can't be reached never holds the start up.
const m = vi.hoisted(() => ({
    initDatabase: vi.fn(), initCronJobs: vi.fn(), initWorker: vi.fn(),
    queueType: vi.fn(), queueLink: vi.fn(), queueVerdict: vi.fn(),
}));
vi.mock('@/lib/db-init', () => ({ initDatabase: m.initDatabase }));
vi.mock('@/lib/cron', () => ({ initCronJobs: m.initCronJobs }));
vi.mock('@/lib/queue', () => ({ initWorker: m.initWorker }));
vi.mock('@/lib/manga-type-fill', () => ({ queueMangaTypeFill: m.queueType }));
vi.mock('@/lib/manga-link', () => ({ queueMangaLinkFill: m.queueLink }));
vi.mock('@/lib/manga-verdict-fill', () => ({ queueMangaVerdictFill: m.queueVerdict }));

import { register } from '@/instrumentation';

describe('start-up', () => {
    const runtime = process.env.NEXT_RUNTIME;
    beforeEach(() => {
        for (const f of Object.values(m)) f.mockReset().mockResolvedValue(undefined);
        process.env.NEXT_RUNTIME = 'nodejs';
    });
    afterEach(() => { process.env.NEXT_RUNTIME = runtime; });

    it('queues the manga type, MangaUpdates link and verdict fills, a minute apart', async () => {
        await register();
        expect(m.initWorker).toHaveBeenCalled();
        expect(m.queueType).toHaveBeenCalledWith(60_000);
        expect(m.queueLink).toHaveBeenCalledWith(120_000);
        expect(m.queueVerdict).toHaveBeenCalledWith(180_000);
    });

    it('is not held up by a queue that never answers', async () => {
        const never = () => new Promise<void>(() => {});
        m.queueType.mockImplementation(never);
        m.queueLink.mockImplementation(never);
        m.queueVerdict.mockImplementation(never);
        await expect(register()).resolves.toBeUndefined();
        expect(m.queueVerdict).toHaveBeenCalled();
    });

    it('queues nothing outside the Node runtime', async () => {
        process.env.NEXT_RUNTIME = 'edge';
        await register();
        expect(m.initWorker).not.toHaveBeenCalled();
        expect(m.queueLink).not.toHaveBeenCalled();
        expect(m.queueVerdict).not.toHaveBeenCalled();
    });
});
