"use client"

import { mangaDirection } from '@/lib/manga-type';
import { zoomedPageSize, spreadGapPx, type PageSize } from '@/lib/reader-zoom';
import { useGuidedView } from '@/hooks/use-guided-view';
import { useSavedPages } from '@/hooks/use-saved-pages';
import { useState, useEffect, useCallback, useRef, Suspense } from "react"
import { useSearchParams, useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  ChevronLeft, ChevronRight, X, Loader2, Maximize, Minimize, BookOpen,
  Settings as SettingsIcon, SkipBack, SkipForward, CheckCircle2,
  Paintbrush, LayoutTemplate, MonitorPlay, Zap, ZoomIn, ZoomOut, Search, AlignHorizontalSpaceAround,
  Sun, Bookmark, CloudDownload, Scissors, Flag, Tag, Plus, Focus
} from "lucide-react"
import { useSession } from "next-auth/react"
import PageManagerModal from "@/components/page-manager-modal"
import { useToast } from "@/components/ui/use-toast"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { readerHref, nextInList } from "@/lib/reading-list-nav"
import { getErrorMessage } from '@/lib/utils/error';
import type { BookmarksResponse } from '@/types/api/bookmarks';
import type { LibraryIssueDetailReply } from '@/types/api/library-issue';
import type { SeriesReply } from '@/types/api/series';

// In-reader tagging (#199 round 2, concept by CapitanoNemo78; admin-only): note characters,
// teams, locations, and credits spotted while reading. Nothing saves per-tag — additions
// accumulate and are written ONCE on close via the existing PATCH /api/library/issue (which
// also queues the ComicInfo.xml embed), so a six-tag session costs one archive rewrite, not six.
// Categories map 1:1 onto the route's ARRAY_FIELDS whitelist — all eleven ComicInfo credit and
// appearance roles since inker/editor/translator gained per-issue columns (Call-3 Beta A).
// Module-level: fixed data, so the hooks that use them don't list them as dependencies.
const TAG_CATEGORY_LABELS = {
  characters: 'Character', teams: 'Team', locations: 'Location',
  writers: 'Writer', artists: 'Penciller', inker: 'Inker', coverArtists: 'Cover Artist',
  colorists: 'Colorist', letterers: 'Letterer', editor: 'Editor', translator: 'Translator',
} as const;
type TagCategory = keyof typeof TAG_CATEGORY_LABELS;
const emptyPendingTags = (): Record<TagCategory, string[]> => ({
  characters: [], teams: [], locations: [], writers: [], artists: [], inker: [],
  coverArtists: [], colorists: [], letterers: [], editor: [], translator: [],
});

function ReaderContent() {
  if (typeof document !== 'undefined') {
    document.title = "Omnibus - Reader";
  }

  const searchParams = useSearchParams();
  const router = useRouter();
  const filePath = searchParams.get('path');
  const seriesPath = searchParams.get('series');
  const pageParam = searchParams.get('page'); // Support linking directly to a bookmarked page
  // #270: opened from a Reading List - the list and the entry, so "next" follows the list.
  const listId = searchParams.get('list');
  const listItemId = searchParams.get('item');
  const { toast } = useToast();

  const [pages, setPages] = useState<string[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isMarkedRead, setIsMarkedRead] = useState(false);
  
  const [isReadyToSync, setIsReadyToSync] = useState(false);
  
  // Bookmarks State
  const [bookmarks, setBookmarks] = useState<number[]>([]);

  // In-reader page flagging (issue #189 Phase 2, admin-only): flag junk pages while reading; on
  // close (or via the review chip) the flags pre-fill the Page Manager, which owns the explicit
  // delete confirmation — flags themselves never delete anything.
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === 'ADMIN';
  const [issueId, setIssueId] = useState<string | null>(null);
  const [flaggedPages, setFlaggedPages] = useState<Set<string>>(new Set());
  const [pageManagerOpen, setPageManagerOpen] = useState(false);
  const exitAfterManagerRef = useRef(false);
  const managerAppliedRef = useRef(false);

  // In-reader tagging (#199 round 2): the categories and the empty set live above the component.
  const [pendingTags, setPendingTags] = useState<Record<TagCategory, string[]>>(emptyPendingTags());
  const [tagDialogOpen, setTagDialogOpen] = useState(false);
  const [tagCategory, setTagCategory] = useState<TagCategory>('characters');
  const [tagInput, setTagInput] = useState("");
  const [isSavingTags, setIsSavingTags] = useState(false);
  const pendingTagCount = Object.values(pendingTags).reduce((n, arr) => n + arr.length, 0);

  const addPendingTag = () => {
    const val = tagInput.trim();
    if (!val) return;
    setPendingTags(prev => prev[tagCategory].includes(val) ? prev : { ...prev, [tagCategory]: [...prev[tagCategory], val] });
    setTagInput("");
  };
  const removePendingTag = (category: TagCategory, value: string) => {
    setPendingTags(prev => ({ ...prev, [category]: prev[category].filter(v => v !== value) }));
  };

  // Merges each edited category's new names into the issue's CURRENT values (fetched fresh — the
  // reader never loads full metadata) and saves through the metadata editor's endpoint: additive
  // only, deduplicated, absent categories untouched. useCallback with pendingTags in the deps so
  // the Escape-key handler below always closes over the latest pending set, never a stale one.
  const savePendingTagsIfAny = useCallback(async () => {
    if (!isAdmin || !issueId || pendingTagCount === 0) return;
    setIsSavingTags(true);
    try {
      const res = await fetch(`/api/library/issue?id=${issueId}`, { headers: getAuthHeaders() });
      const current: LibraryIssueDetailReply = await res.json();
      if (!res.ok || current.error) throw new Error(current.error || "Couldn't load current issue metadata");

      const payload: Record<string, unknown> = { issueId };
      (Object.keys(TAG_CATEGORY_LABELS) as TagCategory[]).forEach(cat => {
        if (pendingTags[cat].length === 0) return;
        const base: string[] = Array.isArray(current[cat]) ? current[cat] : [];
        const merged = [...base];
        pendingTags[cat].forEach(v => { if (!merged.includes(v)) merged.push(v); });
        payload[cat] = merged;
      });

      const saveRes = await fetch('/api/library/issue', {
        method: 'PATCH',
        headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const saveData = await saveRes.json().catch(() => ({}));
      if (!saveRes.ok) throw new Error(saveData.error || "Save failed");

      toast({
        title: "Tags saved",
        description: saveData.wroteToFile
          ? "Saved to the library and embedded into the comic's ComicInfo.xml."
          : "Saved to the library."
      });
      setPendingTags(emptyPendingTags());
    } catch (e) {
      toast({ title: "Couldn't save tags", description: getErrorMessage(e), variant: "destructive" });
    } finally {
      setIsSavingTags(false);
    }
    // getAuthHeaders is a stable useCallback declared further down: listing it here would read it
    // before its declaration (a render-time error), so the rule is told to leave it out.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, issueId, pendingTagCount, pendingTags, toast]);

  // The Offline button: pages saved on this device are drawn from it (use-saved-pages.ts).
  const { savedUrls, savePages } = useSavedPages(filePath, pages);
  const [isCaching, setIsCaching] = useState(false);
  const [cacheProgress, setCacheProgress] = useState(0);

  // UI States
  const [showUI, setShowUI] = useState(false); 
  const [hoverTop, setHoverTop] = useState(false);
  const [hoverBottom, setHoverBottom] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // New Reader Features State
  const [zoomLevel, setZoomLevel] = useState(100);
  // beta.060: a zoomed page is sized from its own pixels and the screen, so both sides scale by one
  // factor (reader-zoom.ts). Each page's size is read as it loads; the screen's on every resize.
  const [naturalSizes, setNaturalSizes] = useState<Record<string, PageSize>>({});
  const [viewport, setViewport] = useState<PageSize>({ w: 0, h: 0 });
  const [jumpInput, setJumpInput] = useState("");
  const [isJumping, setIsJumping] = useState(false);
  const [pageLoadError, setPageLoadError] = useState(false);

  // Mouse Panning State
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0, scrollLeft: 0, scrollTop: 0 });
  const [dragDistance, setDragDistance] = useState(0);

  // TOUCH/SWIPE STATE
  const touchStartX = useRef(0);
  const touchStartY = useRef(0);
  const touchEndX = useRef(0);
  const touchEndY = useRef(0);

  // PINCH-ZOOM STATE — a two-finger gesture drives zoomLevel; multiTouchRef suppresses the swipe
  // page-turn so a pinch can't flip the page. zoomRef mirrors zoomLevel for the native listener.
  const pinchRef = useRef({ active: false, startDist: 0, startZoom: 100 });
  const multiTouchRef = useRef(false);
  const zoomRef = useRef(100);
  const guidedRef = useRef(false); // guided view's twin of zoomRef: a pinch zooms nothing while it's on

  // Transient Page Indicator State
  const [showPageToast, setShowPageToast] = useState(false);
  const hideToastTimeout = useRef<NodeJS.Timeout | null>(null);

  // Mouse Idle State (for cursor hiding)
  const [isIdle, setIsIdle] = useState(false);
  const idleTimeout = useRef<NodeJS.Timeout | null>(null);

  // Settings State (Added Brightness, Contrast & Cropping)
  const [settings, setSettings] = useState({
      readingMode: 'ltr', 
      animateTransitions: 'true', 
      backgroundColor: 'black', 
      scaleType: 'fit-height', 
      pageLayout: 'single',
      spreadGap: 'none',
      brightness: 100,
      contrast: 100,
      cropMargins: false,
      guidedView: false,
      guidedWholeFirst: false
  });

  // Guided view (beta.066) shows one panel at a time (use-guided-view.ts). While it's on, pages show singly,
  // zoom is off, and pages come with their margins: the panels were found on the page as it is in the file.
  // Those settings keep what was chosen, and are back when it's turned off. A webtoon has no page turns.
  const guided = settings.guidedView && settings.readingMode !== 'webtoon';
  const pageLayout = guided ? 'single' : settings.pageLayout;
  const cropMargins = guided ? false : settings.cropMargins;
  const isZoomed = !guided && zoomLevel !== 100;

  // Where "next" goes: the series' next issue, or (#270) the list's next entry - `list` names the list
  // for the button and the toast, `skipped` the entries passed over that aren't in the library.
  const [nextIssue, setNextIssue] = useState<{ href: string, name: string, list?: { name: string, skipped: number } } | null>(null);

  // #270: the page last written to /api/progress (or the one the issue opened at), so Close can write
  // a page turn the 1.5 s debounce hadn't sent yet - and only that.
  const syncedPageRef = useRef<number | null>(null);

  // The issue was finished when it opened. It opens at page 1, and the progress API counts page 1 as
  // not finished, so the sync below writes nothing until a page is turned (a re-read) - opening a
  // finished issue just to look used to mark it unread about two seconds later.
  // Also set when the issue is finished on the page on screen (Mark as Read, or turning past the last
  // page - beta.061), so the opening save still pending from the debounce can't unfinish it.
  const openedFinishedRef = useRef(false);

  // The series whose reading direction is applied (its folder, as in the URL). Settings carry over from
  // issue to issue, but which way a book reads belongs to its series (beta.063).
  const directionSeriesRef = useRef<string | null | undefined>(undefined);

  // Per-series reader preferences: seriesId identifies the series; prefsLoaded gates saving until the
  // saved prefs have been fetched + merged, so we never overwrite them with defaults on first load.
  const [seriesId, setSeriesId] = useState<string | null>(null);
  const [prefsLoaded, setPrefsLoaded] = useState(false);

  const issueName = filePath ? filePath.split(/[\\/]/).pop()?.replace(/\.[^/.]+$/, "") : "Loading...";
  const seriesName = seriesPath ? seriesPath.split(/[\\/]/).pop() : "Comic Reader";

  const getAuthHeaders = useCallback(() => {
    return { 'Content-Type': 'application/json' };
  }, []);

  // Every progress save goes through here. Saved pages can be read without a connection, but a save made then
  // doesn't get through: the newest one is sent again once the browser is back online (beta.067). Before, your
  // place stayed where the connection went until the next page turn.
  const lastSaveRef = useRef<{ body: string, lost: boolean } | null>(null);
  const sendProgress = useCallback(async (body: string) => {
    const save = { body, lost: false };
    lastSaveRef.current = save;
    try {
        const res = await fetch('/api/progress', { method: 'POST', headers: getAuthHeaders(), body });
        save.lost = !res.ok;
    } catch {
        save.lost = true;
    }
  }, [getAuthHeaders]);
  const saveProgress = useCallback((currentPage: number) =>
    sendProgress(JSON.stringify({ filePath, currentPage, totalPages: pages.length })), [sendProgress, filePath, pages.length]);
  useEffect(() => {
    const sendAgain = () => { if (lastSaveRef.current?.lost) sendProgress(lastSaveRef.current.body); };
    window.addEventListener('online', sendAgain);
    return () => window.removeEventListener('online', sendAgain);
  }, [sendProgress]);

  // Flag/unflag the page on screen (by entry NAME — the unit the Page Manager works in).
  const toggleFlagCurrentPage = () => {
    const name = pages[currentIndex];
    if (!name) return;
    setFlaggedPages(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  // #270: the debounced progress sync is cancelled when the reader unmounts, so a page turned just
  // before Close used to be lost - and a Reading List's Continue point came back one issue behind.
  // Writes the page on screen if it isn't the one last written (or opened at); nothing otherwise, so
  // opening a finished issue and closing it again leaves it finished.
  const flushProgress = useCallback(async () => {
    if (!isReadyToSync || !filePath || pages.length === 0 || syncedPageRef.current === currentIndex) return;
    syncedPageRef.current = currentIndex;
    await saveProgress(currentIndex);
  }, [isReadyToSync, filePath, pages.length, currentIndex, saveProgress]);

  // Close intercept: pending tags save silently first (#199 round 2 — additive and non-destructive,
  // so no review step needed; a failed save toasts but never traps the user in the reader), then the
  // page you're on (#270). Flagged pages then go through the Page Manager for explicit confirm; the
  // exit continues when the manager closes. No flags → plain exit. useCallback so the Escape handler
  // always calls the current version.
  const handleReaderClose = useCallback(async () => {
    await savePendingTagsIfAny();
    await flushProgress();
    if (isAdmin && issueId && filePath && flaggedPages.size > 0) {
      exitAfterManagerRef.current = true;
      setPageManagerOpen(true);
      return;
    }
    router.back();
  }, [savePendingTagsIfAny, flushProgress, isAdmin, issueId, filePath, flaggedPages, router]);

  const handleManagerOpenChange = (open: boolean) => {
    setPageManagerOpen(open);
    if (!open) {
      const exit = exitAfterManagerRef.current;
      const applied = managerAppliedRef.current;
      exitAfterManagerRef.current = false;
      managerAppliedRef.current = false;
      if (exit) {
        router.back();
      } else if (applied) {
        // Pages changed under the open reader — reload so indices, progress, and the page list agree.
        window.location.reload();
      }
    }
  };

  // Fetch Pages, Context, & Exact Progress
  useEffect(() => {
    if (!filePath) return;
    setLoading(true);
    // Progress syncing starts half a second after the issue loads. That timer belongs to this load: it
    // is cancelled when the reader closes or moves to another issue, and a load that settles after that
    // starts none. Until beta.043 neither held - the Jobs page's twin fired after a test file's jsdom
    // teardown and failed a whole CI run.
    let alive = true;
    let readyTimer: ReturnType<typeof setTimeout> | undefined;

    // Reset reader state immediately when navigating to a new issue
    setCurrentIndex(0);
    setIsReadyToSync(false);
    setPrefsLoaded(false);
    setPages([]);
    setNaturalSizes({}); // page names repeat from issue to issue
    setFlaggedPages(new Set());
    setPendingTags(emptyPendingTags());
    setIssueId(null);
    syncedPageRef.current = null;
    openedFinishedRef.current = false;

    Promise.all([
      fetch(`/api/reader/pages?path=${encodeURIComponent(filePath)}`).then(res => res.json()),
      fetch(`/api/progress?path=${encodeURIComponent(filePath)}`, { headers: getAuthHeaders() }).then(res => res.json()),
      fetch(`/api/progress/bookmarks?path=${encodeURIComponent(filePath)}`, { headers: getAuthHeaders() }).then((res): Promise<BookmarksResponse> | BookmarksResponse => res.ok ? res.json() : { bookmarks: [] }),
      seriesPath ? fetch(`/api/library/series?path=${encodeURIComponent(seriesPath)}`, { headers: getAuthHeaders() }).then((res): Promise<SeriesReply> => res.json()) : Promise.resolve(null),
      // #270: the Reading List it was opened from - its items in reading order, only what this user
      // may see. A list that is gone or no longer visible just means the series decides "next".
      listId ? fetch(`/api/reading-lists?id=${encodeURIComponent(listId)}`).then(res => res.ok ? res.json() : null).catch(() => null) : Promise.resolve(null)
    ])
      .then(([pageData, progressData, bookmarkData, seriesData, listData]) => {
        if (pageData.error) throw new Error(pageData.error);
        setPages(pageData.pages);

        if (bookmarkData.bookmarks) {
            setBookmarks(bookmarkData.bookmarks.map((b) => b.pageIndex));
        }

        // beta.036: a manga reads right-to-left unless its type is a left-to-right one (manga-type.ts).
        // beta.063: a different series starts in its own direction. This only ever set right-to-left, so
        // a Reading List going from a manga to a comic opened the comic right-to-left, and the save below
        // kept it that way. What this user chose for the series (its saved preferences) still wins.
        if (directionSeriesRef.current !== seriesPath) {
            const known = !seriesPath || !!seriesData?.downloadedIssues;
            const direction = seriesData?.downloadedIssues ? mangaDirection(seriesData) : 'ltr';
            setSettings(s => ({ ...s, readingMode: direction }));
            directionSeriesRef.current = known ? seriesPath : undefined;
        }

        // #270: opened from a list that still holds this file → the list decides what's next, from any
        // series, and its last entry you have a file for is the end even when the series goes on.
        type ListEntry = { id: string, issue: { filePath: string | null, number: string, series: { name: string, folderPath: string | null } | null } | null };
        const inList = listId && listData && Array.isArray(listData.items)
            ? nextInList(listData.items as ListEntry[], { itemId: listItemId, filePath })
            : null;
        if (listId && inList?.found) {
            const next = inList.next;
            setNextIssue(next?.issue?.filePath ? {
                href: readerHref(next.issue.filePath, next.issue.series?.folderPath, { listId, itemId: next.id }),
                name: `${next.issue.series?.name ?? 'Issue'} #${next.issue.number}`,
                list: { name: String(listData.name || 'the list'), skipped: inList.skipped },
            } : null);
        } else if (seriesPath && seriesData && seriesData.downloadedIssues) {
            // #203: annuals read AFTER the main run — same order as the series page and OPDS, so
            // "next issue" from the run's finale is Annual #1, not a mid-run jump.
            const sortedIssues = [...seriesData.downloadedIssues].sort((a, b) =>
                ((a.isAnnual ? 1 : 0) - (b.isAnnual ? 1 : 0)) || ((a.parsedNum ?? 0) - (b.parsedNum ?? 0)));
            const currentIdx = sortedIssues.findIndex((issue) => issue.fullPath === filePath);
            if (currentIdx > -1 && currentIdx < sortedIssues.length - 1) {
                const next = sortedIssues[currentIdx + 1];
                setNextIssue({ href: readerHref(next.fullPath, seriesPath), name: next.name });
            } else {
                setNextIssue(null); // Ensure we clear it if it's the last issue
            }
        } else {
            setNextIssue(null);
        }

        // Load this user's saved reader preferences for the series (overriding the isManga RTL default
        // applied above). prefsLoaded gates the save effect so first load can't clobber saved prefs.
        const sid: string | null = seriesData?.id ?? null;
        setSeriesId(sid);
        if (sid) {
            fetch(`/api/reader/preferences?seriesId=${encodeURIComponent(sid)}`)
                .then(r => r.ok ? r.json() : { settings: null })
                .then(d => { if (d?.settings && typeof d.settings === 'object') setSettings(s => ({ ...s, ...d.settings })); })
                .catch(() => {})
                .finally(() => setPrefsLoaded(true));
        } else {
            setPrefsLoaded(true);
        }

        // Apply progress or URL query param for the specific issue
        let startPage = 0; // Explicitly start at 0 if no progress exists
        if (pageParam && !isNaN(parseInt(pageParam))) {
            startPage = Math.min(parseInt(pageParam), pageData.pages.length - 1);
        } else if (progressData && progressData.currentPage > 0 && !progressData.isCompleted) {
            startPage = Math.min(progressData.currentPage, pageData.pages.length - 1);
        }
        setCurrentIndex(startPage);
        syncedPageRef.current = startPage; // #270: closing on this page has nothing new to write
        openedFinishedRef.current = !!progressData?.isCompleted;

        setIsMarkedRead(progressData?.isCompleted || false);
        setIssueId(progressData?.issueId || null);
        if (alive) readyTimer = setTimeout(() => setIsReadyToSync(true), 500);
      })
      .catch(err => setError(err.message))
      .finally(() => setLoading(false));
    return () => {
      alive = false;
      if (readyTimer) clearTimeout(readyTimer);
    };
  }, [filePath, seriesPath, pageParam, listId, listItemId, getAuthHeaders]);

  // Sync Progress
  useEffect(() => {
    if (loading || !isReadyToSync || pages.length === 0) return;
    // A finished issue stays finished while it's still on the page it opened at (see openedFinishedRef).
    if (openedFinishedRef.current && currentIndex === syncedPageRef.current) return;

    const timer = setTimeout(() => {
        // Finished on this page while the debounce ran (Mark as Read, or turning past the last page):
        // writing the page now would unfinish it (beta.061).
        if (openedFinishedRef.current && currentIndex === syncedPageRef.current) return;
        syncedPageRef.current = currentIndex;
        saveProgress(currentIndex);
    }, 1500);

    return () => clearTimeout(timer);
  }, [currentIndex, pages.length, loading, isReadyToSync, saveProgress]);

  // Persist reader settings per series (debounced). Gated on prefsLoaded so the defaults/merge on
  // first load don't overwrite the user's saved prefs before they've been fetched.
  useEffect(() => {
    if (!prefsLoaded || !seriesId) return;
    const t = setTimeout(() => {
        fetch('/api/reader/preferences', {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ seriesId, settings })
        }).catch(() => {});
    }, 1000);
    return () => clearTimeout(t);
  }, [settings, prefsLoaded, seriesId, getAuthHeaders]);

  const getStep = useCallback(() => {
    if (pageLayout === 'single' || settings.readingMode === 'webtoon') return 1;
    if (pageLayout === 'double') return 2;
    if (pageLayout === 'double-no-cover') return currentIndex === 0 ? 1 : 2;
    return 1;
  }, [pageLayout, settings.readingMode, currentIndex]);

  // Where a page's picture comes from: this device when it's saved there, otherwise the server.
  const livePageUrl = (pageName: string) =>
    `/api/reader/image?path=${encodeURIComponent(filePath!)}&page=${encodeURIComponent(pageName)}&crop=${cropMargins}`;
  const getPageUrl = (pageName: string) => (pageName ? savedUrls[pageName] ?? livePageUrl(pageName) : "");

  // The next three turns' pages are loaded and decoded ahead, so a turn is instant.
  const ahead: string[] = [];
  for (let i = 1; i <= 3; i++) {
      const next = currentIndex + getStep() * i;
      ahead.push(...pages.slice(next, next + (pageLayout.includes('double') ? 2 : 1)).map(getPageUrl));
  }
  const preload = ahead.join('\n');
  useEffect(() => {
      if (!preload) return;
      for (const url of preload.split('\n')) {
          const img = new Image();
          img.src = url;
          if ('decode' in img) img.decode().catch(() => {});
      }
  }, [preload]);

  // Clear the page-load error overlay whenever the page changes or the pages reload.
  useEffect(() => { setPageLoadError(false); }, [currentIndex, pages]);

  const handleMakeOffline = async () => {
      if (isCaching || !filePath || pages.length === 0) return;
      setIsCaching(true);
      setCacheProgress(0);
      const missing = await savePages(livePageUrl, setCacheProgress);
      setIsCaching(false);
      // Opening an issue still asks the server for its page list, so what this gives is reading on in the open one.
      toast(missing === 0
          ? { title: "Saved on This Device", description: `Every page of ${issueName} is saved. Keep it open and you can read on without a connection.` }
          : { title: "Not Every Page Was Saved", description: `${missing} of ${pages.length} pages of ${issueName} couldn't be saved. Press Offline again to try those.`, variant: "destructive" });
  };

  // The route is /api/progress/bookmarks; from v1.0.7-beta.004 until beta.011 the reader called
  // /api/progress/bookmark, which doesn't exist, and a refused save showed nothing at all.
  const toggleBookmark = async () => {
    const isBookmarked = bookmarks.includes(currentIndex);
    const method = isBookmarked ? 'DELETE' : 'POST';

    try {
        const res = await fetch('/api/progress/bookmarks', {
            method,
            headers: getAuthHeaders(),
            body: JSON.stringify({ filePath, pageIndex: currentIndex })
        });

        if (res.ok) {
            if (isBookmarked) {
                setBookmarks(prev => prev.filter(i => i !== currentIndex));
                toast({ title: "Bookmark Removed" });
            } else {
                setBookmarks(prev => [...prev, currentIndex]);
                toast({ title: "Bookmark Added", description: `Page ${currentIndex + 1} is marked on the page slider.` });
            }
        } else {
            const data = await res.json().catch(() => ({}));
            toast({ title: "Couldn't save the bookmark", description: data.error || `The server answered ${res.status}.`, variant: "destructive" });
        }
    } catch (e) {
        toast({ title: "Error", description: "Failed to update bookmark", variant: "destructive" });
    }
  };

  useEffect(() => {
    const handleMouseMove = () => {
        setIsIdle(false);
        if (idleTimeout.current) clearTimeout(idleTimeout.current);
        idleTimeout.current = setTimeout(() => setIsIdle(true), 2500); 
    };
    idleTimeout.current = setTimeout(() => setIsIdle(true), 2500);
    window.addEventListener('mousemove', handleMouseMove);
    return () => {
        window.removeEventListener('mousemove', handleMouseMove);
        if (idleTimeout.current) clearTimeout(idleTimeout.current);
    };
  }, []);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
    else document.exitFullscreen().catch(() => {});
  };

  useEffect(() => {
      const handleFullscreenChange = () => setIsFullscreen(!!document.fullscreenElement);
      document.addEventListener('fullscreenchange', handleFullscreenChange);
      return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  const triggerPageToast = useCallback(() => {
      if (showUI) return; // the bottom bar says it
      setShowPageToast(true);
      if (hideToastTimeout.current) clearTimeout(hideToastTimeout.current);
      hideToastTimeout.current = setTimeout(() => setShowPageToast(false), 1500);
  }, [showUI]);

  const nextPage = useCallback(() => {
    // beta.071: an issue still opening, or one that couldn't be opened, has no page to turn. It counted as
    // past its last one, so the key (or a tap) marked the issue read.
    if (pages.length === 0) return;
    const step = getStep();
    if (currentIndex < pages.length - step) {
        setCurrentIndex(prev => prev + step);
        triggerPageToast();
    } else if (currentIndex < pages.length - 1) {
        setCurrentIndex(pages.length - 1);
        triggerPageToast();
    } else if (!nextIssue) {
        // Turning past the last page finishes the issue, as moving on to the next one does. A 1-page
        // file can't be finished by reaching its last page - that's the page it opens at (beta.061).
        if (!isMarkedRead) {
            setIsMarkedRead(true);
            openedFinishedRef.current = true;
            syncedPageRef.current = currentIndex; // Close mustn't overwrite the finish with the page on screen
            saveProgress(pages.length);
        }
    } else {
        // Force sync the current issue as 100% complete before moving on - and nothing after it writes the page
        // on screen over that, as above (beta.071).
        openedFinishedRef.current = true;
        syncedPageRef.current = currentIndex;
        saveProgress(pages.length);

        const skipped = nextIssue.list?.skipped ?? 0;
        toast(nextIssue.list
            ? { title: `Next in ${nextIssue.list.name}`, description: `${nextIssue.name}${skipped > 0 ? ` (skipped ${skipped} not in your library)` : ''}` }
            : { title: "Loading Next Issue...", description: nextIssue.name });
        // replace, not push: Close still goes Back to wherever the reading started (a series page, or the list).
        router.replace(nextIssue.href);
    }
  }, [currentIndex, pages.length, nextIssue, router, toast, getStep, triggerPageToast, saveProgress, isMarkedRead]);

  const prevPage = useCallback(() => {
    if (currentIndex > 0) {
        let step = (pageLayout === 'double') ? 2 : (pageLayout === 'double-no-cover' && currentIndex === 1) ? 1 : 2;
        if (pageLayout === 'single') step = 1;
        setCurrentIndex(prev => Math.max(0, prev - step));
        triggerPageToast();
    }
  }, [currentIndex, pageLayout, triggerPageToast]);

  // Next and back, a panel at a time while guided view is on; otherwise exactly nextPage and prevPage.
  const { view: guidedPage, panel, hasNext: panelsAhead, hasPrev: panelsBehind, goForward, goBack } = useGuidedView({
      on: guided, filePath, pages, currentIndex, readingMode: settings.readingMode, wholeFirst: settings.guidedWholeFirst,
      pictures: naturalSizes, screen: viewport, nextPage, prevPage, onStep: triggerPageToast,
  });

  // The top bar's button and the G key. It says so in words: on a page without panels nothing else would change.
  const toggleGuidedView = useCallback(() => {
      if (settings.readingMode === 'webtoon') {
          toast({ title: "Guided View isn't available in Webtoon mode" });
          return;
      }
      setSettings(s => ({ ...s, guidedView: !guided }));
      toast(guided
          ? { title: "Guided View Off" }
          : { title: "Guided View On", description: "One panel at a time. A page without clear panels is shown whole." });
  }, [guided, settings.readingMode, toast]);

  // The canvas doesn't scroll in guided view: how far a zoomed page was scrolled would push every panel off centre.
  useEffect(() => {
      if (guided && scrollRef.current) { scrollRef.current.scrollLeft = 0; scrollRef.current.scrollTop = 0; }
  }, [guided]);

  const handlePageJump = (e: React.FormEvent) => {
      e.preventDefault();
      let target = parseInt(jumpInput) - 1;
      if (isNaN(target)) return;
      target = Math.max(0, Math.min(target, pages.length - 1));
      setCurrentIndex(target);
      setIsJumping(false);
      setJumpInput("");
  };

  const toggleReadStatus = async () => {
      const newStatus = !isMarkedRead;
      setIsMarkedRead(newStatus);
      syncedPageRef.current = currentIndex; // #270: Close mustn't overwrite the mark with the page on screen
      openedFinishedRef.current = newStatus; // nor the opening save still pending from the debounce (beta.061)
      await saveProgress(newStatus ? pages.length : 0);
      toast({ title: newStatus ? "Marked as Read" : "Marked as Unread" });
  };

  // NATIVE TOUCH GESTURE LOGIC
  const handleTouchStart = (e: React.TouchEvent) => {
      if (e.touches.length > 1) return; // multi-touch is a pinch (handled natively), not a swipe
      touchStartX.current = e.changedTouches[0].screenX;
      touchStartY.current = e.changedTouches[0].screenY;
      touchEndX.current = e.changedTouches[0].screenX;
      touchEndY.current = e.changedTouches[0].screenY;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
      touchEndX.current = e.changedTouches[0].screenX;
      touchEndY.current = e.changedTouches[0].screenY;
  };

  const handleTouchEnd = () => {
      if (multiTouchRef.current) return; // a pinch just ended — don't treat it as a swipe
      if (isZoomed || settings.readingMode === 'webtoon') return;

      const deltaX = touchEndX.current - touchStartX.current;
      const deltaY = touchEndY.current - touchStartY.current;

      if (Math.abs(deltaX) > 50 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
          if (deltaX > 0) {
              if (settings.readingMode === 'rtl') goForward(); else goBack();
          } else {
              if (settings.readingMode === 'rtl') goBack(); else goForward();
          }
      }
  };

  useEffect(() => {
      const read = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
      read();
      window.addEventListener('resize', read);
      return () => window.removeEventListener('resize', read);
  }, []);

  // Keep a ref copy of the zoom level so the native pinch listener reads the latest value without re-binding.
  useEffect(() => { zoomRef.current = zoomLevel; }, [zoomLevel]);
  useEffect(() => { guidedRef.current = guided; }, [guided]);

  // Two-finger pinch-to-zoom on touch devices. Uses native non-passive listeners so preventDefault can
  // stop the container scrolling/native-gesturing mid-pinch (the app disables browser pinch globally via
  // the viewport meta, so the reader supplies its own). Single-finger pan/scroll + swipe are untouched.
  useEffect(() => {
      const el = scrollRef.current;
      if (!el || loading || settings.readingMode === 'webtoon') return;

      const distance = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

      const onStart = (e: TouchEvent) => {
          if (e.touches.length === 2) {
              multiTouchRef.current = true;
              pinchRef.current = { active: true, startDist: distance(e.touches) || 1, startZoom: zoomRef.current };
          }
      };
      const onMove = (e: TouchEvent) => {
          if (pinchRef.current.active && e.touches.length === 2) {
              e.preventDefault();
              if (guidedRef.current) return;
              const ratio = distance(e.touches) / pinchRef.current.startDist;
              setZoomLevel(Math.min(300, Math.max(50, Math.round(pinchRef.current.startZoom * ratio))));
          }
      };
      const onEnd = (e: TouchEvent) => {
          if (e.touches.length < 2) pinchRef.current.active = false;
          // Reset the multi-touch flag only after the event settles, so the React touchend handler
          // (swipe detection) still sees it was a pinch and skips the page turn.
          if (e.touches.length === 0) setTimeout(() => { multiTouchRef.current = false; }, 0);
      };

      el.addEventListener('touchstart', onStart, { passive: false });
      el.addEventListener('touchmove', onMove, { passive: false });
      el.addEventListener('touchend', onEnd);
      el.addEventListener('touchcancel', onEnd);
      return () => {
          el.removeEventListener('touchstart', onStart);
          el.removeEventListener('touchmove', onMove);
          el.removeEventListener('touchend', onEnd);
          el.removeEventListener('touchcancel', onEnd);
      };
  }, [loading, settings.readingMode]);

  const handleLeftClick = (e: React.MouseEvent) => { e.stopPropagation(); if (settings.readingMode === 'rtl') goForward(); else goBack(); };
  const handleRightClick = (e: React.MouseEvent) => { e.stopPropagation(); if (settings.readingMode === 'rtl') goBack(); else goForward(); };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // With a dialog open the keys are the dialog's: Escape closes it (not the reader), and arrows or
      // + / - typed in the tag box or used in Reader Settings don't turn or zoom the page behind it.
      // defaultPrevented as well: Radix uses the Escape first and marks it, and a real key press lets
      // React close the dialog before this listener runs - by then "is one open" already says no.
      if (isJumping || e.defaultPrevented || settingsOpen || tagDialogOpen || pageManagerOpen) return;
      // An arrow also moves the page slider while that has the focus (it does once it's been dragged): the
      // page would turn twice, or turn when only the panel should.
      if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.target instanceof HTMLInputElement && e.target.type === 'range') e.preventDefault();
      if (e.key === 'ArrowRight') { if (settings.readingMode === 'rtl') goBack(); else goForward(); }
      if (e.key === 'ArrowLeft') { if (settings.readingMode === 'rtl') goForward(); else goBack(); }
      if (e.key === 'Escape') { if (isFullscreen) document.exitFullscreen(); else handleReaderClose(); }
      // With Ctrl or Cmd it's the browser's own (find the next match); held down, it's still one press.
      if ((e.key === 'g' || e.key === 'G') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) toggleGuidedView();
      if (guided) return; // guided view is the zoom
      if (e.key === '=' || e.key === '+') setZoomLevel(z => Math.min(z + 10, 300));
      if (e.key === '-') setZoomLevel(z => Math.max(z - 10, 50));
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [goForward, goBack, router, settings.readingMode, guided, toggleGuidedView, isFullscreen, isJumping, handleReaderClose, settingsOpen, tagDialogOpen, pageManagerOpen]);

  const handleMouseDown = (e: React.MouseEvent) => {
      if (!isZoomed) return;
      setIsDragging(true);
      setDragDistance(0);
      if (scrollRef.current) {
          setDragStart({ x: e.pageX, y: e.pageY, scrollLeft: scrollRef.current.scrollLeft, scrollTop: scrollRef.current.scrollTop });
      }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
      if (!isDragging || !scrollRef.current) return;
      e.preventDefault(); 
      const dx = e.pageX - dragStart.x;
      const dy = e.pageY - dragStart.y;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) setDragDistance(10);
      scrollRef.current.scrollLeft = dragStart.scrollLeft - dx;
      scrollRef.current.scrollTop = dragStart.scrollTop - dy;
  };

  const handleMouseUp = () => setIsDragging(false);

  const handleClickCanvas = () => {
      if (isZoomed && dragDistance > 5) return;
      setShowUI(!showUI);
  };

  if (error) return <div className="p-10 text-center text-red-500 font-bold">Error: {error}</div>;
  if (loading) return <div className="flex h-screen w-screen items-center justify-center bg-black"><Loader2 className="w-10 h-10 animate-spin text-white" /></div>;

  const uiVisible = showUI || hoverTop || hoverBottom || settingsOpen;
  const hideCursor = isIdle && !uiVisible;
  const currentBg = settings.backgroundColor === 'white' ? 'bg-[#f0f0f0]' : settings.backgroundColor === 'grey' ? 'bg-[#1e1e1e]' : 'bg-black';

  const isDouble = pageLayout === 'double' || (pageLayout === 'double-no-cover' && currentIndex !== 0);
  
  const baseImgClass = `shadow-2xl ${settings.animateTransitions === 'true' ? 'transition-all duration-300' : ''}`;
  let fitClass = '';
  if (settings.scaleType === 'screen') fitClass = ' w-full h-full object-contain';
  if (settings.scaleType === 'fit-height') fitClass = isDouble ? ' h-full max-w-[50%] object-contain' : ' h-full max-w-full object-contain';
  if (settings.scaleType === 'fit-width') fitClass = ' w-full h-auto object-contain';
  if (settings.scaleType === 'original') fitClass = ' w-auto h-auto max-w-none max-h-none';
  // Guided view: the whole page on screen until its size is known, then a size and place of its own (below).
  if (guided) fitClass = guidedPage ? ' object-contain' : ' w-full h-full object-contain';

  // beta.060: zoomed, a page is its size at 100% times the zoom, both sides by the same factor, with no
  // max-width/max-height or flex shrink left to squeeze one side (reader-zoom.ts). A page whose size
  // isn't known yet (still loading) shows as it fits until it is.
  const zoomedSize = (page: string | undefined): PageSize | null => {
      const natural = page ? naturalSizes[page] : undefined;
      if (!isZoomed || !natural || viewport.w <= 0) return null;
      return zoomedPageSize(natural, viewport, settings.scaleType, isDouble, zoomLevel, spreadGapPx(settings.spreadGap));
  };
  const imgClassFor = (page: string | undefined) => baseImgClass + (zoomedSize(page) ? '' : fitClass);
  const px = (n: number) => `${Math.round(n * 100) / 100}px`; // a hundredth of a pixel: no float noise
  const imgStyleFor = (page: string | undefined): React.CSSProperties => {
      const size = guidedPage?.page ?? zoomedSize(page);
      const style: React.CSSProperties = size
          ? { width: px(size.w), height: px(size.h), maxWidth: 'none', maxHeight: 'none', flexShrink: 0 }
          : {};
      // Guided view: the page is centred on the screen, then moved so its panel is.
      if (guidedPage) style.transform = `translate(${px(guidedPage.dx)}, ${px(guidedPage.dy)})`;
      // CSS image filters for Brightness/Contrast
      if (settings.brightness !== 100 || settings.contrast !== 100) {
          style.filter = `brightness(${settings.brightness}%) contrast(${settings.contrast}%)`;
      }
      return style;
  };
  const noteNaturalSize = (page: string | undefined) => (e: React.SyntheticEvent<HTMLImageElement>) => {
      const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
      if (!page || !(w > 0 && h > 0)) return;
      setNaturalSizes(prev => (prev[page]?.w === w && prev[page]?.h === h ? prev : { ...prev, [page]: { w, h } }));
  };

  // Guided view: what isn't the panel is dimmed with the background's colour - the shadow of a box where the
  // panel is. For a whole page that box is the screen, so nothing is dimmed and the next step closes in.
  const lit = guidedPage && (guidedPage.panel ?? viewport);
  const dim = settings.backgroundColor === 'white' ? 'rgba(240, 240, 240, 0.85)' : settings.backgroundColor === 'grey' ? 'rgba(30, 30, 30, 0.85)' : 'rgba(0, 0, 0, 0.85)';
  const nextLabel = panelsAhead ? 'Next panel' : 'Next page';
  const backLabel = panelsBehind ? 'Previous panel' : 'Previous page';

  const gapClass = settings.spreadGap === 'small' ? 'gap-2' : settings.spreadGap === 'large' ? 'gap-8' : 'gap-0';

  return (
    <div className={`relative h-screen w-screen ${currentBg} overflow-hidden flex flex-col items-center justify-center select-none ${hideCursor ? 'cursor-none' : ''}`}
      // On a phone h-screen runs on under the browser's own bars, and a panel in its middle would be cut off by them.
      style={guided ? { height: '100dvh' } : undefined}
    >
      
      {/* TRIGGER ZONES */}
      <div className="absolute top-0 left-0 w-full h-20 z-40" onMouseEnter={() => setHoverTop(true)} onMouseLeave={() => setHoverTop(false)} />
      <div className="absolute bottom-0 left-0 w-full h-24 z-40" onMouseEnter={() => setHoverBottom(true)} onMouseLeave={() => setHoverBottom(false)} />

      {/* TOP BAR */}
      <div 
        className={`absolute top-0 left-0 w-full p-4 flex flex-wrap md:flex-nowrap justify-between items-center bg-gradient-to-b from-black/90 to-transparent transition-all duration-300 z-50 ${uiVisible ? 'translate-y-0 opacity-100' : '-translate-y-full opacity-0'}`}
        onMouseEnter={() => setHoverTop(true)} 
        onMouseLeave={() => setHoverTop(false)}
      >
        <div className="flex items-center gap-2">
            <Button variant="ghost" className="text-white hover:bg-white/20 font-bold" onClick={handleReaderClose} disabled={isSavingTags}>
                {isSavingTags ? <Loader2 className="w-5 h-5 md:mr-2 animate-spin" /> : <X className="w-5 h-5 md:mr-2" />} <span className="hidden md:inline">Close</span>
            </Button>
            
            {/* Zoom Controls */}
            {settings.readingMode !== 'webtoon' && !guided && (
                <div className="hidden md:flex items-center bg-white/10 rounded-md border border-white/20 p-0.5 ml-4">
                    <Button variant="ghost" size="icon" aria-label="Zoom out" className="h-8 w-8 text-white hover:bg-white/20" onClick={() => setZoomLevel(z => Math.max(z - 10, 50))}><ZoomOut className="w-4 h-4" /></Button>
                    <span className="text-white text-xs font-mono w-12 text-center">{zoomLevel}%</span>
                    <Button variant="ghost" size="icon" aria-label="Reset zoom" className="h-8 w-8 text-white hover:bg-white/20" onClick={() => setZoomLevel(100)}><Search className="w-3.5 h-3.5" /></Button>
                    <Button variant="ghost" size="icon" aria-label="Zoom in" className="h-8 w-8 text-white hover:bg-white/20" onClick={() => setZoomLevel(z => Math.min(z + 10, 300))}><ZoomIn className="w-4 h-4" /></Button>
                </div>
            )}
        </div>
        
        {/* On a phone a long title lay over the buttons and took their taps: there it has a line of its own (beta.068). */}
        <div className="flex flex-col items-center text-white text-center pointer-events-none order-last w-full md:order-none md:w-auto md:max-w-[50%] md:absolute md:left-1/2 md:-translate-x-1/2">
          <span className="font-bold text-sm md:text-base truncate w-full tracking-tight">{seriesName}</span>
          <span className="opacity-70 text-xs truncate w-full">{issueName}</span>
        </div>
        
        <div className="flex gap-1 md:gap-2 items-center">
            <Button 
                variant="ghost" 
                className="text-white hover:bg-white/20 hidden sm:flex font-bold text-xs" 
                onClick={handleMakeOffline} 
                disabled={isCaching}
                title="Save this issue's pages on this device, to read on without a connection"
            >
                {isCaching ? (
                    <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> {cacheProgress}%</>
                ) : (
                    <><CloudDownload className="w-4 h-4 mr-2" /> Offline</>
                )}
            </Button>
            {settings.readingMode !== 'webtoon' && (
                <Button
                    variant="ghost"
                    size="icon"
                    className={`text-white hover:bg-white/20 ${guided ? 'text-primary' : ''}`}
                    onClick={toggleGuidedView}
                    aria-label="Guided View"
                    aria-pressed={guided}
                    title="Guided View: one panel at a time (G)"
                >
                    <Focus className="w-5 h-5" />
                </Button>
            )}
            <Button
                variant="ghost"
                size="icon"
                className={`text-white hover:bg-white/20 ${bookmarks.includes(currentIndex) ? 'text-yellow-400' : ''}`}
                onClick={toggleBookmark}
                title="Bookmark Page"
            >
                <Bookmark className={`w-5 h-5 ${bookmarks.includes(currentIndex) ? 'fill-current' : ''}`} />
            </Button>
            {isAdmin && issueId && (
                <Button
                    variant="ghost"
                    size="icon"
                    className={`text-white hover:bg-white/20 ${flaggedPages.has(pages[currentIndex]) ? 'text-red-400' : ''}`}
                    onClick={toggleFlagCurrentPage}
                    title="Flag page for removal (reviewed before anything is deleted)"
                >
                    <Flag className={`w-5 h-5 ${flaggedPages.has(pages[currentIndex]) ? 'fill-current' : ''}`} />
                </Button>
            )}
            {isAdmin && issueId && flaggedPages.size > 0 && (
                <Button
                    variant="ghost"
                    className="text-red-300 hover:bg-white/20 font-bold text-xs px-2"
                    onClick={() => setPageManagerOpen(true)}
                    title="Review flagged pages in the Page Manager"
                >
                    Review {flaggedPages.size} flagged
                </Button>
            )}
            {isAdmin && issueId && (
                <Button
                    variant="ghost"
                    size="icon"
                    className={`relative text-white hover:bg-white/20 ${pendingTagCount > 0 ? 'text-primary' : ''}`}
                    onClick={() => setTagDialogOpen(true)}
                    disabled={isSavingTags}
                    title="Add a character, team, location or credit spotted while reading (saved when you leave the reader)"
                >
                    {isSavingTags ? <Loader2 className="w-5 h-5 animate-spin" /> : <Tag className="w-5 h-5" />}
                    {pendingTagCount > 0 && !isSavingTags && (
                        <span className="absolute -top-1 -right-1 bg-primary text-primary-foreground text-[9px] font-bold rounded-full w-4 h-4 flex items-center justify-center">
                            {pendingTagCount}
                        </span>
                    )}
                </Button>
            )}
            <Button variant="ghost" size="icon" className={`text-white hover:bg-white/20 ${isMarkedRead ? 'text-green-500' : ''}`} onClick={toggleReadStatus} title="Mark as Read">
                <CheckCircle2 className="w-5 h-5" />
            </Button>
            <Button variant="ghost" size="icon" className="text-white hover:bg-white/20 hidden sm:flex" onClick={toggleFullscreen} title="Toggle Fullscreen">
                {isFullscreen ? <Minimize className="w-5 h-5" /> : <Maximize className="w-5 h-5" />}
            </Button>
            <Button variant="ghost" size="icon" className="text-white hover:bg-white/20" onClick={() => setSettingsOpen(true)} title="Reader Settings">
                <SettingsIcon className="w-5 h-5" />
            </Button>
        </div>
      </div>

      {/* CANVAS */}
      {settings.readingMode === 'webtoon' ? (
          <div className={`w-full h-full overflow-y-auto flex flex-col items-center z-10 ${hideCursor ? 'cursor-none' : ''}`} onClick={() => setShowUI(!showUI)}>
              {pages.map(p => (
                  <img 
                      key={p} 
                      src={getPageUrl(p)} 
                      style={settings.brightness !== 100 || settings.contrast !== 100 ? { filter: `brightness(${settings.brightness}%) contrast(${settings.contrast}%)` } : undefined}
                      className="w-full max-w-4xl h-auto block m-0 p-0" 
                      loading="lazy" 
                      alt="Page" 
                  />
              ))}
          </div>
      ) : (
          <div 
              ref={scrollRef}
              className={`w-full h-full relative z-10 flex ${isZoomed ? 'overflow-auto cursor-grab active:cursor-grabbing items-start justify-start' : 'overflow-hidden items-center justify-center'}`}
              onMouseDown={isZoomed ? handleMouseDown : undefined}
              onMouseMove={isZoomed ? handleMouseMove : undefined}
              onMouseUp={isZoomed ? handleMouseUp : undefined}
              onMouseLeave={isZoomed ? handleMouseUp : undefined}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
          >
              <div 
                  className={`flex ${settings.readingMode === 'rtl' ? 'flex-row-reverse' : 'flex-row'} ${gapClass} ${isZoomed ? 'm-auto w-max h-max p-8 min-w-full min-h-full items-center justify-center' : 'w-full h-full items-center justify-center'}`}
                  onClick={handleClickCanvas}
              >
                  {/* Current Page */}
                  <img
                      key={`p1-${currentIndex}`}
                      src={getPageUrl(pages[currentIndex])}
                      style={imgStyleFor(pages[currentIndex])}
                      className={imgClassFor(pages[currentIndex])}
                      alt={`Page ${currentIndex + 1}`}
                      draggable={false}
                      onLoad={(e) => { setPageLoadError(false); noteNaturalSize(pages[currentIndex])(e); }}
                      onError={() => setPageLoadError(true)}
                  />
                  
                  {/* Optional Second Page */}
                  {isDouble && currentIndex + 1 < pages.length && (
                      <img 
                          key={`p2-${currentIndex+1}`} 
                          src={getPageUrl(pages[currentIndex + 1])} 
                          style={imgStyleFor(pages[currentIndex + 1])} 
                          className={imgClassFor(pages[currentIndex + 1])} 
                          alt="Page 2" 
                          draggable={false} 
                          onLoad={noteNaturalSize(pages[currentIndex + 1])}
                      />
                  )}
              </div>
              
              {/* GUIDED VIEW: everything but the panel, dimmed */}
              {lit && (
                  <div
                      key={`lit-${currentIndex}`}
                      aria-hidden="true"
                      data-testid="panel-light"
                      className={`absolute inset-0 m-auto z-10 pointer-events-none ${settings.animateTransitions === 'true' ? 'transition-all duration-300' : ''}`}
                      style={{ width: px(lit.w), height: px(lit.h), boxShadow: `0 0 0 200vmax ${dim}` }}
                  />
              )}

              {/* HOVER CLICK ZONES (Disabled when zooming to not interfere with panning) */}
              {!isZoomed && (
                  <>
                      <button type="button" aria-label={settings.readingMode === 'rtl' ? nextLabel : backLabel} className={`absolute inset-y-0 left-0 w-[25%] z-20 bg-transparent border-0 p-0 ${hideCursor ? 'cursor-none' : 'cursor-pointer'}`} onClick={handleLeftClick} title={settings.readingMode === 'rtl' ? "Next" : "Previous"} />
                      <button type="button" aria-label={settings.readingMode === 'rtl' ? backLabel : nextLabel} className={`absolute inset-y-0 right-0 w-[25%] z-20 bg-transparent border-0 p-0 ${hideCursor ? 'cursor-none' : 'cursor-pointer'}`} onClick={handleRightClick} title={settings.readingMode === 'rtl' ? "Previous" : "Next"} />
                  </>
              )}

              {/* PAGE LOAD ERROR OVERLAY */}
              {pageLoadError && (
                  <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-4 bg-black/70 text-white p-6 text-center">
                      <p className="font-bold text-sm max-w-sm">This page couldn&apos;t be loaded — it may be missing or corrupt in the archive.</p>
                      {currentIndex < pages.length - 1 && (
                          <Button className="bg-primary text-primary-foreground font-bold" onClick={() => nextPage()}>Skip Page</Button>
                      )}
                  </div>
              )}
          </div>
      )}

      {/* TRANSIENT PAGE INDICATOR */}
      {!uiVisible && settings.readingMode !== 'webtoon' && (
          <div className={`absolute bottom-6 right-6 z-40 bg-black/80 backdrop-blur-md text-white px-3 py-1.5 rounded-full text-xs font-bold tracking-widest uppercase transition-opacity duration-300 pointer-events-none ${showPageToast ? 'opacity-100' : 'opacity-0'}`}>
              Page {currentIndex + 1} / {pages.length}{panel && ` · Panel ${panel.number} / ${panel.of}`}
          </div>
      )}

      {/* The same, read out while guided view is on: what changed, so a step says only the panel. */}
      <div aria-live="polite" className="sr-only" data-testid="reader-place">
          <p aria-atomic="true">{guided && `Page ${currentIndex + 1} of ${pages.length}`}</p>
          <p aria-atomic="true">{panel && `Panel ${panel.number} of ${panel.of}`}</p>
      </div>

      {/* BOTTOM BAR / SCRUBBER */}
      {settings.readingMode !== 'webtoon' && (
          <div 
            className={`absolute bottom-0 left-0 w-full p-4 flex flex-col bg-gradient-to-t from-black/90 to-transparent transition-all z-50 ${uiVisible ? 'translate-y-0 opacity-100' : 'translate-y-full opacity-0'}`}
            onMouseEnter={() => setHoverBottom(true)} 
            onMouseLeave={() => setHoverBottom(false)}
          >
            <div className="flex justify-between items-center gap-2 md:gap-4 max-w-5xl mx-auto w-full pb-2 md:pb-0">
                <Button variant="ghost" size="icon" className="text-white hover:bg-white/20 shrink-0 hidden sm:flex" onClick={() => setCurrentIndex(0)} disabled={currentIndex === 0}><SkipBack className="w-5 h-5" /></Button>
                
                <Button variant="ghost" size="icon" className="text-white hover:bg-white/20 shrink-0" onClick={goBack} disabled={currentIndex === 0 && !panelsBehind}>
                    {settings.readingMode === 'rtl' ? <ChevronRight className="w-8 h-8" /> : <ChevronLeft className="w-8 h-8" />}
                </Button>
                
                <div className="flex flex-col flex-1 items-center gap-2 mx-2 relative">
                    {/* Render Bookmarks on the scrubber timeline */}
                    <div className="absolute w-full h-2 md:h-1.5 top-[22px] pointer-events-none z-10" style={{ direction: settings.readingMode === 'rtl' ? 'rtl' : 'ltr' }}>
                        {bookmarks.map(b => (
                            <div 
                                key={b} 
                                className="absolute h-full w-1.5 bg-yellow-400 rounded-full shadow-[0_0_4px_#facc15]" 
                                style={{ left: `${(b / (pages.length - 1)) * 100}%`, transform: 'translateX(-50%)' }} 
                            />
                        ))}
                    </div>

                    {/* Interactive Page Jumper */}
                    {isJumping ? (
                        <form onSubmit={handlePageJump} className="flex items-center gap-2 bg-black/50 p-1.5 rounded-md z-20">
                            <Input 
                                autoFocus
                                type="number" 
                                min="1" max={pages.length} 
                                value={jumpInput} 
                                onChange={(e) => setJumpInput(e.target.value)}
                                className="h-8 w-16 text-center text-sm bg-white text-black font-bold" 
                            />
                            <span className="text-white text-[10px] sm:text-xs font-bold opacity-80 uppercase">of {pages.length}</span>
                            <Button type="submit" size="sm" className="h-8 px-3 bg-primary hover:bg-primary/90 text-primary-foreground font-bold">Go</Button>
                            <Button type="button" size="sm" variant="ghost" className="h-8 w-8 p-0 text-white" onClick={() => setIsJumping(false)}><X className="w-4 h-4"/></Button>
                        </form>
                    ) : (
                        <span 
                            className="text-white text-[11px] sm:text-xs font-bold opacity-80 uppercase tracking-widest whitespace-nowrap cursor-pointer hover:text-primary hover:bg-white/10 px-3 py-1 rounded transition-colors z-20"
                            onClick={() => { setIsJumping(true); setJumpInput((currentIndex + 1).toString()); }}
                            title="Click to jump to page"
                        >
                            Page {currentIndex + 1} <span className="text-white/50">of</span> {pages.length}
                            {panel && <> <span className="text-white/50">·</span> Panel {panel.number} <span className="text-white/50">of</span> {panel.of}</>}
                        </span>
                    )}

                    <input 
                        type="range" 
                        min={0} 
                        max={pages.length - 1} 
                        value={currentIndex} 
                        onChange={(e) => setCurrentIndex(parseInt(e.target.value))} 
                        className="w-full h-2 md:h-1.5 bg-slate-700/50 rounded-lg appearance-none cursor-pointer accent-white hover:accent-primary transition-colors relative z-0"
                        style={{ direction: settings.readingMode === 'rtl' ? 'rtl' : 'ltr' }}
                    />
                </div>

                {currentIndex >= pages.length - 1 && nextIssue ? (
                    <Button variant="default" className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold shadow-lg shrink-0 gap-2 text-xs sm:text-sm border-0" onClick={nextPage} title={`Next: ${nextIssue.name}`}>{nextIssue.list ? 'Next in List' : 'Next Issue'} <BookOpen className="w-4 h-4 hidden sm:block" /></Button>
                ) : (
                    <>
                        <Button variant="ghost" size="icon" className="text-white hover:bg-white/20 shrink-0" onClick={goForward} disabled={currentIndex >= pages.length - 1 && !panelsAhead}>
                             {settings.readingMode === 'rtl' ? <ChevronLeft className="w-8 h-8" /> : <ChevronRight className="w-8 h-8" />}
                        </Button>
                        <Button variant="ghost" size="icon" className="text-white hover:bg-white/20 shrink-0 hidden sm:flex" onClick={() => setCurrentIndex(pages.length - 1)} disabled={currentIndex >= pages.length - 1}><SkipForward className="w-5 h-5" /></Button>
                    </>
                )}
            </div>
          </div>
      )}

      {/* SETTINGS MODAL */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
          <DialogContent className="sm:max-w-[425px] w-[95%] bg-background border-border rounded-xl">
              <DialogHeader><DialogTitle className="text-xl font-black tracking-tight text-foreground">Reader Settings</DialogTitle></DialogHeader>
              
              <div className="grid gap-6 py-4 max-h-[70vh] overflow-y-auto pr-2">
                  <div className="flex items-center justify-between bg-muted/50 p-3 rounded-lg border border-border">
                      <Label className="font-bold cursor-pointer text-sm" htmlFor="mark-read">Mark Issue as Completed</Label>
                      <Switch id="mark-read" checked={isMarkedRead} onCheckedChange={toggleReadStatus} />
                  </div>
                  
                  <div className="space-y-4">
                      <div className="grid grid-cols-[30px_1fr] items-center gap-3">
                          <LayoutTemplate className="w-5 h-5 text-muted-foreground justify-self-center" />
                          <div className="grid gap-1.5">
                              <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold">Reading Mode & Layout</Label>
                              <div className="grid grid-cols-2 gap-2">
                                  <Select value={settings.readingMode} onValueChange={(v) => setSettings(s => ({...s, readingMode: v}))}>
                                      <SelectTrigger className="h-10 text-xs sm:text-sm border-border bg-background"><SelectValue /></SelectTrigger>
                                      <SelectContent className="bg-popover border-border">
                                          <SelectItem value="ltr" className="focus:bg-primary/10 focus:text-primary">Left to Right</SelectItem>
                                          <SelectItem value="rtl" className="focus:bg-primary/10 focus:text-primary">Right to Left</SelectItem>
                                          <SelectItem value="webtoon" className="focus:bg-primary/10 focus:text-primary">Webtoon</SelectItem>
                                      </SelectContent>
                                  </Select>
                                  <Select value={settings.pageLayout} onValueChange={(v) => setSettings(s => ({...s, pageLayout: v}))} disabled={settings.readingMode === 'webtoon' || guided}>
                                      <SelectTrigger className="h-10 text-xs sm:text-sm border-border bg-background"><SelectValue /></SelectTrigger>
                                      <SelectContent className="bg-popover border-border">
                                          <SelectItem value="single" className="focus:bg-primary/10 focus:text-primary">Single Page</SelectItem>
                                          <SelectItem value="double" className="focus:bg-primary/10 focus:text-primary">Double Page</SelectItem>
                                          <SelectItem value="double-no-cover" className="focus:bg-primary/10 focus:text-primary">Double (No Cover)</SelectItem>
                                      </SelectContent>
                                  </Select>
                              </div>
                          </div>
                      </div>

                      {/* Guided View (beta.066) */}
                      <div className="grid grid-cols-[30px_1fr] items-center gap-3">
                          <Focus className="w-5 h-5 text-muted-foreground justify-self-center" />
                          <div className="grid gap-1.5">
                              <div className="flex items-center justify-between">
                                  <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold cursor-pointer" htmlFor="guided-view-toggle">Guided View</Label>
                                  <Switch id="guided-view-toggle" checked={settings.guidedView} onCheckedChange={(v) => setSettings(s => ({...s, guidedView: v}))} disabled={settings.readingMode === 'webtoon'} />
                              </div>
                              <p className="text-[10px] text-muted-foreground">
                                  {settings.readingMode === 'webtoon'
                                      ? "Not available in Webtoon mode."
                                      : "Zooms in on one panel at a time, in reading order. A page without clear panels is shown whole."}
                              </p>
                              {guided && (
                                  <>
                                      <div className="flex items-center justify-between">
                                          <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold cursor-pointer" htmlFor="guided-whole-first-toggle">Show the Whole Page First</Label>
                                          <Switch id="guided-whole-first-toggle" checked={settings.guidedWholeFirst} onCheckedChange={(v) => setSettings(s => ({...s, guidedWholeFirst: v}))} />
                                      </div>
                                      <p className="text-[10px] text-muted-foreground">While Guided View is on, pages show one at a time, and zoom, Scale Type and Auto-Crop are off.</p>
                                  </>
                              )}
                          </div>
                      </div>

                      {/* Manga Spread Gutter Setup */}
                      <div className="grid grid-cols-[30px_1fr] items-center gap-3">
                          <AlignHorizontalSpaceAround className="w-5 h-5 text-muted-foreground justify-self-center" />
                          <div className="grid gap-1.5">
                              <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold">2-Page Spread Gutter</Label>
                              <Select value={settings.spreadGap} onValueChange={(v) => setSettings(s => ({...s, spreadGap: v}))} disabled={pageLayout === 'single' || settings.readingMode === 'webtoon'}>
                                  <SelectTrigger className="h-10 text-xs sm:text-sm border-border bg-background"><SelectValue /></SelectTrigger>
                                  <SelectContent className="bg-popover border-border">
                                      <SelectItem value="none" className="focus:bg-primary/10 focus:text-primary">Seamless (No Gap)</SelectItem>
                                      <SelectItem value="small" className="focus:bg-primary/10 focus:text-primary">Book Binding (Small)</SelectItem>
                                      <SelectItem value="large" className="focus:bg-primary/10 focus:text-primary">Book Binding (Large)</SelectItem>
                                  </SelectContent>
                              </Select>
                          </div>
                      </div>

                      <div className="grid grid-cols-[30px_1fr] items-center gap-3">
                          <MonitorPlay className="w-5 h-5 text-muted-foreground justify-self-center" />
                          <div className="grid gap-1.5">
                              <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold">Scale Type</Label>
                              <Select value={settings.scaleType} onValueChange={(v) => setSettings(s => ({...s, scaleType: v}))} disabled={settings.readingMode === 'webtoon' || guided}>
                                  <SelectTrigger className="h-10 text-xs sm:text-sm border-border bg-background"><SelectValue /></SelectTrigger>
                                  <SelectContent className="bg-popover border-border">
                                      <SelectItem value="screen" className="focus:bg-primary/10 focus:text-primary">Screen (Fit Best)</SelectItem>
                                      <SelectItem value="fit-height" className="focus:bg-primary/10 focus:text-primary">Fit Height</SelectItem>
                                      <SelectItem value="fit-width" className="focus:bg-primary/10 focus:text-primary">Fit Width</SelectItem>
                                      <SelectItem value="original" className="focus:bg-primary/10 focus:text-primary">Original Size</SelectItem>
                                  </SelectContent>
                              </Select>
                          </div>
                      </div>

                      <div className="grid grid-cols-[30px_1fr] items-center gap-3">
                          <Scissors className="w-5 h-5 text-muted-foreground justify-self-center" />
                          <div className="grid gap-1.5">
                              <div className="flex items-center justify-between">
                                  <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold cursor-pointer" htmlFor="auto-crop-toggle">Auto-Crop Margins</Label>
                                  <Switch id="auto-crop-toggle" checked={settings.cropMargins} onCheckedChange={(v) => setSettings(s => ({...s, cropMargins: v}))} disabled={guided} />
                              </div>
                              <p className="text-[10px] text-muted-foreground">Automatically removes solid white or black borders from pages to maximize screen space.</p>
                          </div>
                      </div>

                      <div className="grid grid-cols-[30px_1fr] items-center gap-3">
                          <Paintbrush className="w-5 h-5 text-muted-foreground justify-self-center" />
                          <div className="grid gap-1.5">
                              <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold">Background Color</Label>
                              <Select value={settings.backgroundColor} onValueChange={(v) => setSettings(s => ({...s, backgroundColor: v}))}>
                                  <SelectTrigger className="h-10 text-xs sm:text-sm border-border bg-background"><SelectValue /></SelectTrigger>
                                  <SelectContent className="bg-popover border-border">
                                      <SelectItem value="black" className="focus:bg-primary/10 focus:text-primary">Pitch Black</SelectItem>
                                      <SelectItem value="grey" className="focus:bg-primary/10 focus:text-primary">Dark Gray</SelectItem>
                                      <SelectItem value="white" className="focus:bg-primary/10 focus:text-primary">Bright White</SelectItem>
                                  </SelectContent>
                              </Select>
                          </div>
                      </div>

                      <div className="grid grid-cols-[30px_1fr] items-center gap-3">
                          <Zap className="w-5 h-5 text-muted-foreground justify-self-center" />
                          <div className="grid gap-1.5">
                              <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold">Page Transitions</Label>
                              <Select value={settings.animateTransitions} onValueChange={(v) => setSettings(s => ({...s, animateTransitions: v}))}>
                                  <SelectTrigger className="h-10 text-xs sm:text-sm border-border bg-background"><SelectValue /></SelectTrigger>
                                  <SelectContent className="bg-popover border-border">
                                      <SelectItem value="true" className="focus:bg-primary/10 focus:text-primary">Smooth Fade</SelectItem>
                                      <SelectItem value="false" className="focus:bg-primary/10 focus:text-primary">Instant</SelectItem>
                                  </SelectContent>
                              </Select>
                          </div>
                      </div>

                      {/* --- Image Adjustments (Brightness/Contrast) --- */}
                      <div className="grid grid-cols-[30px_1fr] items-start gap-3 pt-2 border-t border-border">
                          <Sun className="w-5 h-5 text-muted-foreground justify-self-center mt-1" />
                          <div className="grid gap-4">
                              <div className="space-y-3">
                                  <div className="flex flex-col gap-1.5">
                                      <div className="flex items-center justify-between">
                                          <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold">Brightness</Label>
                                          <span className="text-[10px] font-mono text-muted-foreground">{settings.brightness}%</span>
                                      </div>
                                      <input 
                                          type="range" min="50" max="150" step="5" 
                                          value={settings.brightness} 
                                          onChange={(e) => setSettings(s => ({...s, brightness: parseInt(e.target.value)}))} 
                                          className="w-full h-1.5 bg-muted rounded-lg appearance-none cursor-pointer accent-primary"
                                      />
                                  </div>
                                  <div className="flex flex-col gap-1.5">
                                      <div className="flex items-center justify-between">
                                          <Label className="text-[10px] sm:text-xs uppercase tracking-wider text-muted-foreground font-bold">Contrast</Label>
                                          <span className="text-[10px] font-mono text-muted-foreground">{settings.contrast}%</span>
                                      </div>
                                      <input 
                                          type="range" min="50" max="150" step="5" 
                                          value={settings.contrast} 
                                          onChange={(e) => setSettings(s => ({...s, contrast: parseInt(e.target.value)}))} 
                                          className="w-full h-1.5 bg-muted rounded-lg appearance-none cursor-pointer accent-primary"
                                      />
                                  </div>
                                  
                                  {(settings.brightness !== 100 || settings.contrast !== 100) && (
                                      <div className="flex justify-end pt-1">
                                          <Button variant="ghost" size="sm" className="h-6 px-2 text-[10px] uppercase tracking-widest text-muted-foreground hover:bg-muted" onClick={() => setSettings(s => ({...s, brightness: 100, contrast: 100}))}>
                                              Reset Adjustments
                                          </Button>
                                      </div>
                                  )}
                              </div>
                          </div>
                      </div>

                  </div>
              </div>
          </DialogContent>
      </Dialog>

      {/* ADD TAG MODAL (#199 round 2, admin-only): note characters/teams/locations/credits while
          reading. Nothing saves here — additions accumulate for this session and are written on
          Close via savePendingTagsIfAny (additive merge into the issue's current values + the
          ComicInfo.xml embed, if enabled). */}
      <Dialog open={tagDialogOpen} onOpenChange={setTagDialogOpen}>
          <DialogContent className="sm:max-w-[425px] w-[95%] bg-background border-border rounded-xl">
              <DialogHeader><DialogTitle className="text-xl font-black tracking-tight text-foreground">Add to This Issue</DialogTitle></DialogHeader>

              <div className="grid gap-4 py-2">
                  <p className="text-xs text-muted-foreground">
                      Saved to the library when you close the reader — and embedded into the comic&apos;s ComicInfo.xml, if enabled. Like any manual edit, saving locks these fields so provider syncs won&apos;t overwrite them.
                  </p>

                  <div className="flex gap-2">
                      <Select value={tagCategory} onValueChange={(v) => setTagCategory(v as TagCategory)}>
                          <SelectTrigger className="w-[150px] h-10 text-xs bg-background border-border shrink-0"><SelectValue /></SelectTrigger>
                          <SelectContent className="bg-popover border-border">
                              {(Object.keys(TAG_CATEGORY_LABELS) as TagCategory[]).map(cat => (
                                  <SelectItem key={cat} value={cat} className="focus:bg-primary/10 focus:text-primary">{TAG_CATEGORY_LABELS[cat]}</SelectItem>
                              ))}
                          </SelectContent>
                      </Select>
                      <Input
                          autoFocus
                          value={tagInput}
                          onChange={e => setTagInput(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addPendingTag(); } }}
                          placeholder={`Add a ${TAG_CATEGORY_LABELS[tagCategory].toLowerCase()}…`}
                          className="flex-1 h-10 bg-background border-border"
                      />
                      <Button size="sm" className="h-10 shrink-0 bg-primary text-primary-foreground font-bold hover:bg-primary/90" onClick={addPendingTag} disabled={!tagInput.trim()} title="Add to this session's pending tags">
                          <Plus className="w-4 h-4" />
                      </Button>
                  </div>

                  {pendingTagCount > 0 ? (
                      <div className="grid gap-3 max-h-[40vh] overflow-y-auto pr-1">
                          {(Object.keys(TAG_CATEGORY_LABELS) as TagCategory[]).filter(cat => pendingTags[cat].length > 0).map(cat => (
                              <div key={cat} className="grid gap-1.5">
                                  <Label className="text-[10px] uppercase tracking-wider text-muted-foreground font-bold">{TAG_CATEGORY_LABELS[cat]}</Label>
                                  <div className="flex flex-wrap gap-1.5">
                                      {pendingTags[cat].map(val => (
                                          <span key={val} className="inline-flex items-center gap-1 pl-2.5 pr-1 py-1 rounded-full bg-primary/10 text-primary text-xs font-semibold">
                                              {val}
                                              <button type="button" aria-label={`Remove ${val}`} onClick={() => removePendingTag(cat, val)} className="hover:bg-primary/20 rounded-full p-0.5">
                                                  <X className="w-3 h-3" />
                                              </button>
                                          </span>
                                      ))}
                                  </div>
                              </div>
                          ))}
                      </div>
                  ) : (
                      <p className="text-xs text-muted-foreground italic">Nothing added yet this session.</p>
                  )}
              </div>
          </DialogContent>
      </Dialog>

      {/* PAGE MANAGER (issue #189 Phase 2): reviews the pages flagged while reading. Flags only
          pre-fill the grid — deletion happens solely through the manager's explicit confirm. */}
      {isAdmin && issueId && filePath && (
          <PageManagerModal
              open={pageManagerOpen}
              onOpenChange={handleManagerOpenChange}
              queue={[{ issueId, filePath, label: `${seriesName || 'Issue'}${issueName ? ' ' + issueName : ''}` }]}
              initialMarked={[...flaggedPages]}
              onApplied={() => { managerAppliedRef.current = true; setFlaggedPages(new Set()); }}
          />
      )}
    </div>
  )
}

export default function ReaderPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-black flex items-center justify-center text-white">Loading Reader...</div>}>
      <ReaderContent />
    </Suspense>
  )
}