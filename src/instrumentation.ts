export async function register() {
    if (process.env.NEXT_RUNTIME === 'nodejs') {
        // #199: honor the *arr-convention UMASK env var BEFORE anything touches disk, so everything
        // this process creates (library folders, the SQLite db, covers, logs) gets the operator's
        // chosen default modes. The container runs as a fixed uid; without this, new folders are
        // 0755 — read-only for every other account on shared storage. Unset/invalid = leave the
        // process umask alone. try/catch: setting a umask is POSIX-only, never let it stop boot.
        const umask = (process.env.UMASK || '').trim();
        if (/^[0-7]{1,4}$/.test(umask)) {
            try { process.umask(parseInt(umask, 8)); } catch { /* unsupported platform (Windows dev) */ }
        }

        const { initDatabase } = await import('./lib/db-init');
        await initDatabase();

        const { initCronJobs } = await import('./lib/cron');
        initCronJobs();

        // Initialize BullMQ Worker
        const { initWorker } = await import('./lib/queue');
        initWorker();

        // beta.036: fill manga series' types (manga-type-fill.ts) a minute after start. Not awaited: a
        // queue that can't be reached must never hold the start up.
        const { queueMangaTypeFill } = await import('./lib/manga-type-fill');
        void queueMangaTypeFill(60_000);
        // beta.045: and manga series' MangaUpdates links (manga-link.ts), two minutes after start.
        const { queueMangaLinkFill } = await import('./lib/manga-link');
        void queueMangaLinkFill(120_000);
        // beta.046: and undecided manga verdicts, three minutes after start.
        const { queueMangaVerdictFill } = await import('./lib/manga-verdict-fill');
        void queueMangaVerdictFill(180_000);
    }
}