import { describe, it, expect, vi } from 'vitest';
import { POST } from '@/app/api/progress/route';
import { makePostJson } from '../helpers/request';

// 1. Hoist our mocks
const mocks = vi.hoisted(() => ({
    findManyIssues: vi.fn(),
    findFirstIssue: vi.fn(),
    findUniqueProgress: vi.fn(),
    upsertProgress: vi.fn(),
    upsertDailyStat: vi.fn(),
    upsertDailyIssueRead: vi.fn(),
    getServerSession: vi.fn(),
    log: vi.fn()
}));

// 2. Mock NextAuth
vi.mock('next-auth/next', () => ({ getServerSession: mocks.getServerSession }));

// 3. Mock Prisma
vi.mock('@/lib/db', () => ({
    prisma: {
        issue: { findMany: mocks.findManyIssues, findFirst: mocks.findFirstIssue },
        readProgress: { findUnique: mocks.findUniqueProgress, upsert: mocks.upsertProgress },
        dailyReadingStat: { upsert: mocks.upsertDailyStat },
        dailyIssueRead: { upsert: mocks.upsertDailyIssueRead }
    }
}));

// Prevent the trophy evaluator from running async during tests
vi.mock('@/lib/trophy-evaluator', () => ({ evaluateTrophies: vi.fn().mockResolvedValue(true) }));

const createReq = makePostJson('http://localhost/api/progress');

describe('API Route: Reading Progress Tracker', () => {

    it('should reject unauthenticated users', async () => {
        mocks.getServerSession.mockResolvedValueOnce(null);
        
        const req = createReq({ filePath: '/comics/test.cbz', currentPage: 1, totalPages: 100 });
        const res = await POST(req);
        
        expect(res.status).toBe(401);
    });

    it('should mark a book as completed if the user is within 2 pages of the end', async () => {
        mocks.getServerSession.mockResolvedValueOnce({ user: { id: 'user_1' } });
        
        // Mock the DB resolving the issue by its exact stored path (the indexed fast path)
        mocks.findFirstIssue.mockResolvedValueOnce({ id: 'issue_1' });
        // Mock that the user hasn't read this before
        mocks.findUniqueProgress.mockResolvedValueOnce(null);

        // The user reaches page 99 of 100
        const req = createReq({ filePath: '/comics/batman.cbz', currentPage: 99, totalPages: 100 });
        const res = await POST(req);
        const data = await res.json();

        expect(data.success).toBe(true);
        
        // Assert that the system automatically marked it as 100% complete
        expect(mocks.upsertProgress).toHaveBeenCalledWith(expect.objectContaining({
            create: expect.objectContaining({
                isCompleted: true,
                currentPage: 99
            })
        }));
    });
    
    it('should correctly calculate pages read today and update the heatmap stats', async () => {
        mocks.getServerSession.mockResolvedValueOnce({ user: { id: 'user_1' } });
        mocks.findFirstIssue.mockResolvedValueOnce({ id: 'issue_1' });

        // Simulate the user had previously stopped on page 10
        mocks.findUniqueProgress.mockResolvedValueOnce({ currentPage: 10 });
        
        // The user opens the app today and reads up to page 25
        const req = createReq({ filePath: '/comics/batman.cbz', currentPage: 25, totalPages: 100 });
        await POST(req);
        
        // The delta is 15 pages. It should log exactly 15 new pages read today!
        expect(mocks.upsertDailyStat).toHaveBeenCalledWith(expect.objectContaining({
            create: expect.objectContaining({ pagesRead: 15 }),
            update: expect.objectContaining({ pagesRead: { increment: 15 } })
        }));

        // It should also record WHICH issue was read today for the heatmap detail view
        expect(mocks.upsertDailyIssueRead).toHaveBeenCalledWith(expect.objectContaining({
            create: expect.objectContaining({ issueId: 'issue_1', pagesRead: 15 }),
            update: expect.objectContaining({ pagesRead: { increment: 15 } })
        }));
    });

    // beta.061: the reader saves page 0 about two seconds after opening, and "within 2 pages of the
    // end" counted that save as finishing any 1-2 page file.
    const saveAt = async (currentPage: number, totalPages: number) => {
        mocks.upsertProgress.mockClear();
        mocks.getServerSession.mockResolvedValueOnce({ user: { id: 'user_1' } });
        mocks.findFirstIssue.mockResolvedValueOnce({ id: 'issue_1' });
        mocks.findUniqueProgress.mockResolvedValueOnce(null);
        await POST(createReq({ filePath: '/comics/pinup.cbz', currentPage, totalPages }));
        return mocks.upsertProgress.mock.calls[0][0];
    };

    it('the opening save of a 1- or 2-page file does not finish it', async () => {
        for (const total of [1, 2, 3]) {
            const call = await saveAt(0, total);
            expect(call.create).toEqual(expect.objectContaining({ currentPage: 0, totalPages: total, isCompleted: false }));
            expect(call.update).toEqual(expect.objectContaining({ isCompleted: false }));
        }
    });

    it('a short file is finished on its last page, and by Mark as Read', async () => {
        expect((await saveAt(1, 2)).create.isCompleted).toBe(true);
        expect((await saveAt(1, 3)).create.isCompleted).toBe(false);
        expect((await saveAt(2, 3)).create.isCompleted).toBe(true);
        expect((await saveAt(1, 1)).create.isCompleted).toBe(true);
    });
});