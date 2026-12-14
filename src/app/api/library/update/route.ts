import { NextResponse } from 'next/server';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { applySeriesEdit } from '@/lib/series-edit';

// The series dialog's save. The work is in src/lib/series-edit.ts (v1.4.12-beta.043), which the bulk
// Manga / Comic action runs too.
export async function POST(request: Request) {
  try {
    const authOptions = await getAuthOptions();
    const session = await getServerSession(authOptions);
    // This route relocates folders, rewrites issue.filePath, mutates the Series record and queues jobs.
    // Middleware only role-gates /api/admin/*, so gate here too — otherwise any authenticated user reaches it.
    if (session?.user?.role !== 'ADMIN') return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
    const userId = session?.user?.id || 'System';

    const body = await request.json();
    return await applySeriesEdit(body, userId);

  } catch (error: unknown) {
    Logger.log(`[Library Update API] Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
  }
}
