// src/app/library/series/page.tsx
"use client"

import { useState, useEffect, Suspense, useMemo, type SyntheticEvent } from "react"
import { IssueSortControl } from "@/components/issue-sort-control"
import { sortIssuesForDisplay, laneLabel, parseIssueSortMode, DEFAULT_ISSUE_SORT, ISSUE_SORT_STORAGE_KEY, type IssueSortMode } from "@/lib/utils/issue-sort"
import { useSearchParams, useRouter } from "next/navigation"
import { useSession } from "next-auth/react"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { 
  ChevronLeft, BookOpen, Layers, Loader2, Image as ImageIcon, 
  PenTool, Paintbrush, Download, ExternalLink, 
  RefreshCw, Search, Edit, Copy, Check, CloudDownload, CloudOff, Heart, Trash2,
  CheckCircle2, DownloadCloud, Users, Sparkles, AlertTriangle,
  LayoutGrid, List, CheckSquare, Square, EyeOff, Tags, BookMarked, Star,
  MapPin, Shield, FolderSearch, Upload, RotateCcw, FolderInput, Bell, BellRing
} from "lucide-react"
import Link from "next/link"
import { Badge } from "@/components/ui/badge"
import { useToast } from "@/components/ui/use-toast"
import { copyText } from "@/lib/utils/clipboard"
import { groupCollectedShelves } from "@/lib/utils/collected-edition"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Logger } from "@/lib/logger"
import { getErrorMessage } from "@/lib/utils/error"
import { runBulk } from "@/lib/utils/bulk"
import { cn } from "@/lib/utils"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import MetadataEditorModal from "@/components/metadata-editor-modal"
import PageManagerModal from "@/components/page-manager-modal"
import { AttachedVolumesManager } from "@/components/attached-volumes-manager"
import { FolderCollisionDialog, type FolderCollision, type CollisionResolution } from "@/components/folder-collision-dialog"
import { CoverageField } from "@/components/coverage-field"
import { CollectedReadButton, CollectedProgressBadge } from "@/components/collected-read-button"
import { CoveredIssuesSection } from "@/components/covered-issues-section"
import { requestNameFor, requestLaneFor } from "@/lib/utils/request-name"
import { hasMetronCredentials } from "@/lib/metron/credentials"
import { dialogBookTypePayload, dialogChoice } from "@/lib/book-type"
import { MANGA_TYPES, MANGA_TYPE_LABELS, automaticMangaLabel, dialogMangaChoice, dialogMangaTypePayload } from "@/lib/manga-type"
import { RefreshMetadataButton } from "@/components/refresh-metadata-button"
import { RefillBlanksButton } from "@/components/refill-blanks-button"
import type { AdminConfigResponse } from '@/types/api/config';
import type { SeriesReply, SeriesIssue, OwnedSeriesIssue, CoveredIssue, DuplicateGroup } from '@/types/api/series';
import type { LibraryIssueDetail, LibraryIssueDetailReply } from '@/types/api/library-issue';
import type { SearchReply, SearchResult } from '@/types/api/search';
import type { ReviewsReply, SeriesReview } from '@/types/api/reviews';
import type { LibrarySearchReply, RenamePreviewReply, RenamePreviewRow } from '@/types/api/library';
import { MangaInfoCard } from '@/components/manga-info-card';
import { MangaLinkPicker } from '@/components/manga-link-picker';
import type { MangaInfoView } from '@/lib/manga-info';

// The issue the detail panel shows: a shelf row (any shelf, or a covered issue), topped up from
// GET /api/library/issue with the credits and the description the shelf rows don't carry, and by the
// issue-cover actions.
type ActiveIssue = SeriesIssue
    & Partial<Pick<LibraryIssueDetail, 'coverArtists' | 'colorists' | 'letterers' | 'teams' | 'locations' | 'description'>>
    & { hasCustomCover?: boolean };

// The Edit Info dialog's fields; bookType is the dialog's choice - 'AUTO' or a type (src/lib/book-type.ts).
interface SeriesEditForm {
  name: string;
  publisher: string;
  year: string;
  cvId: string;
  monitored: boolean;
  isManga: boolean;
  status: string;
  bookType: string;
  mangaType: string;
}

// One row of the Bulk Issue Editor, as text fields.
interface BulkEditRow {
  id: string;
  number: string;
  name: string;
  releaseDate: string;
}

// A Match Series result's cover: the cover URL /api/search sends, or a provider image object (sizes).
type MatchResultImage = string | { medium_url?: string; screen_url?: string; icon_url?: string } | null;

// Loop-safe fallback for cover <img>s: on a broken cover, swap to the series cover; if that also fails,
// hide the element rather than show the browser's broken-image glyph. (The issue grid had no onError, so
// a single bad issue cover — e.g. a stale custom-cover upload that 404s — rendered as a broken image.)
const coverImgError = (fallback: string | null) => (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (img.dataset.fb === '1') { img.style.visibility = 'hidden'; return; }
    img.dataset.fb = '1';
    if (fallback) img.src = fallback; else img.style.visibility = 'hidden';
};

// The Edit Info dialog's "Automatic" choice names what was detected (src/lib/book-type.ts).
const BOOK_TYPE_LABELS: Record<string, string> = { Print: 'Print', OneShot: 'One-Shot', TPB: 'Trade Paperback', GN: 'Graphic Novel' };

function SeriesDetailSkeleton() {
  return (
    <div className="animate-pulse space-y-8">
      <div className="space-y-3">
        <div className="h-9 w-64 bg-muted rounded" />
        <div className="flex gap-3">
          <div className="h-5 w-20 bg-muted rounded-full" />
          <div className="h-5 w-32 bg-muted rounded-full" />
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-[280px_1fr] gap-10">
        <div className="aspect-[2/3] w-full bg-muted rounded-2xl" />
        <div className="space-y-6">
          <div className="h-40 w-full bg-muted rounded-2xl" />
          <div className="h-60 w-full bg-muted rounded-2xl" />
        </div>
      </div>
    </div>
  );
}

function SeriesContent() {
  const { data: session } = useSession();
  const searchParams = useSearchParams();
  const router = useRouter();
  const folderPath = searchParams.get('path');
  
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  // #203 round 3: the issue lists' order — by number (the run, then the annuals) or by release
  // date (annuals fall in between). One remembered choice for every series page, like the view.
  const [sortMode, setSortMode] = useState<IssueSortMode>(DEFAULT_ISSUE_SORT);

  const [downloadedIssues, setDownloadedIssues] = useState<OwnedSeriesIssue[]>([]);
  const [missingIssues, setMissingIssues] = useState<SeriesIssue[]>([]);
  const [activeIssue, setActiveIssue] = useState<ActiveIssue | null>(null);
  const [duplicates, setDuplicates] = useState<DuplicateGroup[]>([]);
  // #203 COLLECTED: trades/omnibuses attached to this series — their own shelf, out of the run.
  const [collectedEditions, setCollectedEditions] = useState<OwnedSeriesIssue[]>([]);
  const [missingCollectedEditions, setMissingCollectedEditions] = useState<SeriesIssue[]>([]);
  // #255: Specials — one-shots attached to the series — are their own section, never the run.
  const [specials, setSpecials] = useState<OwnedSeriesIssue[]>([]);
  const [missingSpecials, setMissingSpecials] = useState<SeriesIssue[]>([]);
  // #203 COLLECTED coverage: main-run issues an OWNED collected edition reprints — not missing,
  // not on disk; each carries `coveredBy` naming the book.
  const [coveredIssues, setCoveredIssues] = useState<CoveredIssue[]>([]);

  const [seriesInfo, setSeriesInfo] = useState<{name: string, cover: string | null, cvId: number | null, metadataId: string | null, metadataSource: string, path: string | null, id: string | null, isFavorite: boolean, isFollowing: boolean, publisher: string | null, year: string | null, description: string | null, status: string | null, bookType: string | null, bookTypeSource?: string | null, mangaType?: string | null, mangaTypeSource?: string | null, mangaInfo?: MangaInfoView | null, mangaLinkBy?: string | null, monitored: boolean, isManga: boolean, universe?: string | null, seriesGroup?: string | null, matchState?: string, hasCustomCover?: boolean, genres?: string[]}>({
    name: "", cover: null, cvId: null, metadataId: null, metadataSource: 'COMICVINE', path: null, id: null, isFavorite: false, isFollowing: false, publisher: null, year: null, description: null, status: null, bookType: null, monitored: false, isManga: false, matchState: 'MATCHED', hasCustomCover: false, genres: []
  });

  const [coverUploading, setCoverUploading] = useState(false);
  // Issue #189 follow-up: picking an issue cover stages it into a confirm dialog with an
  // "embed into the archive" choice (default on, remembered across sessions).
  const [pendingIssueCover, setPendingIssueCover] = useState<string | null>(null);
  const [embedCoverInArchive, setEmbedCoverInArchive] = useState(true);
  // beta.062: an EPUB never gets a cover inserted (the engine refuses: it would break the book).
  const activeIsEpub = /\.epub$/i.test(activeIssue?.fullPath || '');
  useEffect(() => {
    try { if (localStorage.getItem('omnibus-embed-issue-cover') === '0') setEmbedCoverInArchive(false); } catch { /* private mode */ }
  }, []);

  const [searchProvider, setSearchProvider] = useState("COMICVINE");
  const [metronConfigured, setMetronConfigured] = useState(false);
  
  const [copied, setCopied] = useState(false);
  const [isScanningDirectory, setIsScanningDirectory] = useState(false);

  const [matchModalOpen, setMatchModalOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isMatching, setIsMatching] = useState(false);
  // A re-match whose folder another series already owns (409 from match-series): attach or rename.
  const [collisionPrompt, setCollisionPrompt] = useState<{ item: SearchResult; collision: FolderCollision } | null>(null);
  
  const [searchPage, setSearchPage] = useState(1);
  const [hasMoreSearch, setHasMoreSearch] = useState(false);
  const [isSearchingMore, setIsSearchingMore] = useState(false);

  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editForm, setEditForm] = useState<SeriesEditForm>({ name: "", publisher: "", year: "", cvId: "", monitored: false, isManga: false, status: "Ongoing", bookType: "AUTO", mangaType: "AUTO" });
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [metaModalOpen, setMetaModalOpen] = useState(false);
  const [metaMode, setMetaMode] = useState<'series' | 'issue'>('series');
  const [metaIssue, setMetaIssue] = useState<ActiveIssue | null>(null);

  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [reportDescription, setReportDescription] = useState("");
  const [isSubmittingReport, setIsSubmittingReport] = useState(false);

  // Issue ids are strings (row ids); the old Set<number> typing predated that and only survived on `any`.
  const [requestingIds, setRequestingIds] = useState<Set<string>>(new Set());
  const [requestedIds, setRequestedIds] = useState<Set<string>>(new Set());

  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  // #200 follow-up (anacronismo): destructive file deletion is OPT-IN — removing a series from
  // the library must not silently take the files with it. Matches the bulk-delete default.
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [isBulkDownloading, setIsBulkDownloading] = useState(false);
  const [seriesDownloadProgress, setSeriesDownloadProgress] = useState<number | null>(null);

  const [deleteIssueModalOpen, setDeleteIssueModalOpen] = useState(false);
  // Page Manager (issue #189): exploded page view for the selected issue, admin-only.
  const [pageManagerOpen, setPageManagerOpen] = useState(false);
  const [issueToDelete, setIssueToDelete] = useState<OwnedSeriesIssue | null>(null);
  // Same opt-in rule as the series delete above (#200 follow-up) — one control, one default.
  const [deleteIssueFile, setDeleteIssueFile] = useState(false);
  const [isDeletingIssue, setIsDeletingIssue] = useState(false);

  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedIssues, setSelectedIssues] = useState<Set<string>>(new Set());
  const [isBulkProcessing, setIsBulkProcessing] = useState(false);

  // "Move issues to another series" — re-file mis-matched issues without delete/re-import.
  const [moveDialogOpen, setMoveDialogOpen] = useState(false);
  const [moveSearch, setMoveSearch] = useState("");
  const [moveResults, setMoveResults] = useState<{ id: string; name: string; year?: string | number | null }[]>([]);
  const [moveTargetId, setMoveTargetId] = useState<string | null>(null);
  const [moveNewName, setMoveNewName] = useState("");
  const [isMoving, setIsMoving] = useState(false);

  const [bulkEditModalOpen, setBulkEditModalOpen] = useState(false);
  const [bulkEditData, setBulkEditData] = useState<BulkEditRow[]>([]);

  const [linkingState, setLinkingState] = useState<Record<string, string>>({});
  const [isLinking, setIsLinking] = useState<string | null>(null);
  
  // Calculate unmatched issues
  // Files the scan or an import couldn't match to a provider issue (the series reply marks them) - the
  // admin's "Unrecognized Files Detected" panel offers to link each one to a missing issue.
  const unmatchedIssues = downloadedIssues.filter(i => i.isUnmatched);

  const [reviews, setReviews] = useState<SeriesReview[]>([]);
  // The reply's average is text ("4.5"); it's only shown once there are ratings.
  const [communityRating, setCommunityRating] = useState<{avg: number | string, total: number}>({ avg: 0, total: 0 });
  const [userReview, setUserReview] = useState({ rating: 0, text: "" });
  const [submittingReview, setSubmittingReview] = useState(false);

  const { toast } = useToast();

  const isAdmin = session?.user?.role === 'ADMIN';
  const canDownload = isAdmin || session?.user?.canDownload;
  const canRequest = isAdmin || session?.user?.canRequest;

  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const [folderPattern, setFolderPattern] = useState("{Publisher}/{Series} ({Year})");
  const [filePattern, setFilePattern] = useState("{Series} #{Issue}");
  const [renamePreviews, setRenamePreviews] = useState<RenamePreviewRow[]>([]);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);

  const [matchSort, setMatchSort] = useState("relevance");

  useEffect(() => {
      if (renameModalOpen && seriesInfo.id) {
          setIsLoadingPreview(true);
          fetch('/api/library/rename/preview', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              // This dialog pre-fills its single pattern field with the manga template when the
              // series is manga — route the edited value through the matching server-side slot.
              body: JSON.stringify({ seriesIds: [seriesInfo.id], folderPattern, filePattern, mangaFilePattern: seriesInfo.isManga ? filePattern : undefined })
          })
          .then(res => res.json())
          .then((data: RenamePreviewReply) => { if (data.previews) setRenamePreviews(data.previews); })
          .catch(() => {})
          .finally(() => setIsLoadingPreview(false));
      } else {
          setRenamePreviews([]);
      }
  }, [renameModalOpen, folderPattern, filePattern, seriesInfo.id, seriesInfo.isManga]);

  // Admin-only, like the Rename dialog these patterns pre-fill: the admin settings refuse a regular
  // user, and that refusal used to read as an expired session and sign them out.
  useEffect(() => {
      if (!isAdmin) return;
      fetch('/api/admin/config')
          .then(res => res.ok ? res.json() : null)
          .then((data: AdminConfigResponse | null) => {
              if (data?.settings) {
                  const savedFolder = data.settings.find((s) => s.key === 'folder_naming_pattern')?.value;
                  const savedFile = data.settings.find((s) => s.key === 'file_naming_pattern')?.value;
                  const savedMangaFile = data.settings.find((s) => s.key === 'manga_file_naming_pattern')?.value;
                  
                  if (savedFolder) setFolderPattern(savedFolder);
                  
                  // Automatically pick the right file pattern based on whether the series is Manga
                  if (seriesInfo.isManga && savedMangaFile) {
                      setFilePattern(savedMangaFile);
                  } else if (savedFile) {
                      setFilePattern(savedFile);
                  }
              }
          })
          .catch(() => {});
  }, [isAdmin, seriesInfo.isManga]); // Re-run if the manga status loads/changes

  const handleRenameSave = async () => {
      setIsBulkProcessing(true);
      try {
          const res = await fetch('/api/library/rename', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ seriesIds: [seriesInfo.id], folderPattern, filePattern, mangaFilePattern: seriesInfo.isManga ? filePattern : undefined })
          });
          if (res.ok) {
              const data = await res.json();
              toast({ title: "Files Standardized" });
              setRenameModalOpen(false);
              
              // --- NEW: Dynamically route to the new path if it changed! ---
              if (data.newPath && data.newPath !== folderPath) {
                  window.location.href = `/library/series?path=${encodeURIComponent(data.newPath)}`;
              } else {
                  window.location.reload();
              }
              // -------------------------------------------------------------
          } else throw new Error("Failed to rename");
      } catch (e) {
          toast({ title: "Rename Failed", variant: "destructive" });
      } finally {
          setIsBulkProcessing(false);
      }
  };

  useEffect(() => {
    if (isAdmin) {
        fetch('/api/admin/config')
            .then(res => res.ok ? res.json() : null)
            .then(data => {
                if (data?.settings && hasMetronCredentials(data.settings)) setMetronConfigured(true);
            })
            .catch(() => {});
    }
  }, [isAdmin]);

  useEffect(() => {
    document.title = "Omnibus - Series";
    const savedView = localStorage.getItem('omnibus-series-view') as 'grid' | 'list';
    if (savedView === 'grid' || savedView === 'list') setViewMode(savedView);
    try {
        const savedSort = parseIssueSortMode(localStorage.getItem(ISSUE_SORT_STORAGE_KEY));
        if (savedSort) setSortMode(savedSort);
    } catch { /* private mode */ }
  }, [loading]);

  const toggleViewMode = (mode: 'grid' | 'list') => {
      setViewMode(mode);
      localStorage.setItem('omnibus-series-view', mode);
  };

  const changeSortMode = (mode: IssueSortMode) => {
      setSortMode(mode);
      try { localStorage.setItem(ISSUE_SORT_STORAGE_KEY, mode); } catch { /* private mode */ }
  };

  const sortedDownloaded = useMemo(() => sortIssuesForDisplay(downloadedIssues, sortMode), [downloadedIssues, sortMode]);
  const sortedMissing = useMemo(() => sortIssuesForDisplay(missingIssues, sortMode), [missingIssues, sortMode]);

  useEffect(() => {
    if (!folderPath) return;
    setLoading(true);
    
    fetch(`/api/library/series?path=${encodeURIComponent(folderPath)}&t=${Date.now()}`)
        .then(res => res.json())
        .then((data: SeriesReply) => {
            if (data.error) throw new Error(data.error);
            setDownloadedIssues(data.downloadedIssues || []);
            setMissingIssues(data.missingIssues || []);
            setDuplicates(data.duplicates || []);
          setCollectedEditions(data.collectedEditions || []);
          setMissingCollectedEditions(data.missingCollectedEditions || []);
          setSpecials(data.specials || []);
          setMissingSpecials(data.missingSpecials || []);
          setCoveredIssues(data.coveredIssues || []);
            
            setSeriesInfo({
                name: data.seriesName || "Unknown Series",
                cover: data.coverUrl,
                hasCustomCover: data.hasCustomCover || false,
                cvId: data.cvId,
                metadataId: data.metadataId,
                metadataSource: data.metadataSource || 'COMICVINE',
                path: data.path || folderPath,
                id: data.id || null,
                isFavorite: data.isFavorite || false,
                isFollowing: data.isFollowing || false,
                publisher: data.publisher || null,
                year: data.year ? data.year.toString() : null,
                description: data.description || null,
                status: data.status || null,
                bookType: data.bookType || null,
                bookTypeSource: data.bookTypeSource || null,
                mangaType: data.mangaType || null,
                mangaTypeSource: data.mangaTypeSource || null,
                mangaInfo: data.mangaInfo || null,
                mangaLinkBy: data.mangaLinkBy || null,
                monitored: data.monitored || false,
                isManga: data.isManga || false,
                universe: data.universe || null,
                seriesGroup: data.seriesGroup || null,
                matchState: data.matchState || 'MATCHED',
                genres: Array.isArray(data.genres) ? data.genres : []
            });

            setEditForm({
                name: data.seriesName || "",
                publisher: data.publisher || "",
                year: data.year ? data.year.toString() : "",
                cvId: data.metadataId ? data.metadataId.toString() : (data.cvId ? data.cvId.toString() : ""),
                monitored: data.monitored || false,
                isManga: data.isManga || false,
                status: data.status || 'Ongoing',
                bookType: dialogChoice({ bookType: data.bookType || null, bookTypeSource: data.bookTypeSource || null }),
                mangaType: dialogMangaChoice({ mangaType: data.mangaType || null, mangaTypeSource: data.mangaTypeSource || null })
            });

            // --- FIX: Intelligently fallback to the first missing issue if nothing is downloaded yet ---
            const current = data.downloadedIssues.find((i) => !i.isRead && i.readProgress < 100)
                || data.downloadedIssues[0] 
                || (data.missingIssues && data.missingIssues.length > 0 ? data.missingIssues[0] : null);
            
            setActiveIssue(current);
        })
        .catch(e => { Logger.log(`Scan Failed: ${e.message}`, 'error'); })
        .finally(() => setLoading(false));
  }, [folderPath]);

  useEffect(() => {
      if (!seriesInfo.id) return;
      fetch(`/api/reviews?seriesId=${seriesInfo.id}`)
          .then(res => res.json())
          .then((data: ReviewsReply) => {
              if (data.reviews) {
                  setReviews(data.reviews);
                  setCommunityRating({ avg: data.avgRating, total: data.total });
                  const myReview = data.reviews.find((r) => r.userId === session?.user?.id);
                  if (myReview) setUserReview({ rating: myReview.rating, text: myReview.text || "" });
              }
          });
  }, [seriesInfo.id, session]);

  useEffect(() => {
    if (!activeIssue?.id) return;
    
    let isMounted = true;
    
    fetch(`/api/library/issue?id=${activeIssue.id}`)
        .then(res => res.json())
        .then((data: LibraryIssueDetailReply) => {
            if (isMounted && !data.error) {
                // A reply for the issue still shown (isMounted); if it was cleared in the same moment
                // (a series-cover upload), it stays cleared.
                setActiveIssue((prev) => prev ? ({
                    ...prev,
                    writers: data.writers?.length > 0 ? data.writers : prev.writers,
                    artists: data.artists?.length > 0 ? data.artists : prev.artists,
                    coverArtists: data.coverArtists?.length > 0 ? data.coverArtists : prev.coverArtists,
                    colorists: data.colorists?.length > 0 ? data.colorists : prev.colorists,
                    letterers: data.letterers?.length > 0 ? data.letterers : prev.letterers,
                    characters: data.characters?.length > 0 ? data.characters : prev.characters,
                    genres: data.genres?.length > 0 ? data.genres : prev.genres,
                    storyArcs: data.storyArcs?.length > 0 ? data.storyArcs : prev.storyArcs, 
                    teams: data.teams?.length > 0 ? data.teams : prev.teams,
                    locations: data.locations?.length > 0 ? data.locations : prev.locations,
                    description: data.description || prev.description
                }) : prev);
            }
        })
        .catch(() => {});
        
    return () => { isMounted = false; };
  }, [activeIssue?.id]);

  const writers = activeIssue?.writers || [];
  const artists = activeIssue?.artists || [];
  const coverArtists = activeIssue?.coverArtists || [];
  const colorists = activeIssue?.colorists || [];
  const letterers = activeIssue?.letterers || [];
  const characters = activeIssue?.characters || [];
  // Issue genres when the selected issue has them; otherwise fall back to the series-level genres
  // (Metron series genres / CV volume concepts, issue #180) so the chips aren't blank for
  // freshly-synced or Metron-sourced libraries.
  const genres = (activeIssue?.genres?.length ? activeIssue.genres : seriesInfo.genres) || [];
  const storyArcs = activeIssue?.storyArcs || [];
  const teams = activeIssue?.teams || [];
  const locations = activeIssue?.locations || [];

  // beta.048: a manga series with no synopsis of its own shows its MangaUpdates one (sanitised by the route).
  const displayDescription = activeIssue?.description || seriesInfo.description || seriesInfo.mangaInfo?.description || "No synopsis available.";
  const displayCover = activeIssue?.coverUrl || seriesInfo.cover;
  
  const hasCreators = writers.length > 0 || artists.length > 0 || coverArtists.length > 0 || colorists.length > 0 || letterers.length > 0;

  // #203 Phase 1: a quiet re-read of the series payload after an attach/detach — the issue lists
  // change (claimed rows, new missing entries) but nothing else on the page should flicker.
  const reloadIssues = async () => {
      if (!folderPath) return;
      try {
          const res = await fetch(`/api/library/series?path=${encodeURIComponent(folderPath)}&t=${Date.now()}`, { cache: 'no-store' });
          const data: SeriesReply = await res.json();
          if (data.error) return;
          setDownloadedIssues(data.downloadedIssues || []);
          setMissingIssues(data.missingIssues || []);
          setDuplicates(data.duplicates || []);
          setCollectedEditions(data.collectedEditions || []);
          setMissingCollectedEditions(data.missingCollectedEditions || []);
          setSpecials(data.specials || []);
          setMissingSpecials(data.missingSpecials || []);
          setCoveredIssues(data.coveredIssues || []);
      } catch (e) {
          Logger.log(`[Series] Couldn't refresh the issue lists after an attachment change: ${getErrorMessage(e)}`, 'debug');
      }
  };

  // #203 COLLECTED coverage: the Covers field saved (the server's canonical value comes back).
  // The book keeps it locally at once; an owned book's coverage moves issues between missing and
  // covered, so the lists are re-read quietly.
  const handleCoverageSaved = (bookId: string, next: string | null) => {
      const patch = <T extends SeriesIssue>(list: T[]) => list.map(b => b.id === bookId ? { ...b, coversIssues: next } : b);
      setCollectedEditions(prev => patch(prev));
      setMissingCollectedEditions(prev => patch(prev));
      void reloadIssues();
  };

  const handleScanDirectory = async () => {
      if (!folderPath) return;
      setIsScanningDirectory(true);
      toast({ title: "Scanning Directory", description: "Looking for new or removed files..." });
      
      try {
          const res = await fetch(`/api/library/series?path=${encodeURIComponent(folderPath)}&t=${Date.now()}`);
          const data: SeriesReply = await res.json();
          
          if (data.error) throw new Error(data.error);
          
          setDownloadedIssues(data.downloadedIssues || []);
          setMissingIssues(data.missingIssues || []);
          
          setCoveredIssues(data.coveredIssues || []);
          setSeriesInfo(prev => ({
              ...prev,
              name: data.seriesName || prev.name,
              cover: data.coverUrl !== undefined ? data.coverUrl : prev.cover,
              hasCustomCover: data.hasCustomCover !== undefined ? data.hasCustomCover : prev.hasCustomCover,
              cvId: data.cvId !== undefined ? data.cvId : prev.cvId,
              metadataId: data.metadataId !== undefined ? data.metadataId : prev.metadataId,
              metadataSource: data.metadataSource || prev.metadataSource,
              path: data.path || folderPath,
              id: data.id || prev.id,
              isFavorite: data.isFavorite !== undefined ? data.isFavorite : prev.isFavorite,
              isFollowing: data.isFollowing !== undefined ? data.isFollowing : prev.isFollowing,
              publisher: data.publisher || prev.publisher,
              year: data.year ? data.year.toString() : prev.year,
              description: data.description || prev.description,
              status: data.status || prev.status,
              monitored: data.monitored !== undefined ? data.monitored : prev.monitored,
              matchState: data.matchState || prev.matchState
          }));
          
          toast({ title: "Scan Complete", description: "Directory contents updated." });
      } catch (e) {
          toast({ title: "Scan Failed", description: getErrorMessage(e), variant: "destructive" });
      } finally {
          setIsScanningDirectory(false);
      }
  };

  // Debounced search for an existing target series in the "move" dialog.
  useEffect(() => {
    if (!moveDialogOpen) return;
    const q = moveSearch.trim();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/library?q=${encodeURIComponent(q)}&type=TITLE&limit=15`, { cache: 'no-store' });
        const data: LibrarySearchReply = await res.json();
        const rows = (data.series || [])
          .filter((s) => s.id !== seriesInfo.id) // don't offer the series we're already on
          .map((s) => ({ id: s.id, name: s.name, year: s.year }));
        setMoveResults(rows);
      } catch { setMoveResults([]); }
    }, 350);
    return () => clearTimeout(t);
  }, [moveSearch, moveDialogOpen, seriesInfo.id]);

  // Admin: move the selected issues to an existing series (moveTargetId) or a new one (moveNewName).
  const handleMoveIssues = async () => {
    const issueIds = Array.from(selectedIssues);
    if (issueIds.length === 0) return;
    if (!moveTargetId && !moveNewName.trim()) {
      toast({ title: "Pick a destination", description: "Choose an existing series or enter a new series name.", variant: "destructive" });
      return;
    }
    setIsMoving(true);
    try {
      const res = await fetch('/api/library/issue/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(moveTargetId ? { issueIds, targetSeriesId: moveTargetId } : { issueIds, newSeriesName: moveNewName.trim() })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Move failed');

      // Refresh this series' issue lists — moved issues now live elsewhere.
      try {
        const ref = await fetch(`/api/library/series?path=${encodeURIComponent(folderPath || '')}&t=${Date.now()}`, { cache: 'no-store' });
        const refData: SeriesReply = await ref.json();
        if (!refData.error) {
          setDownloadedIssues(refData.downloadedIssues || []);
          setMissingIssues(refData.missingIssues || []);
          setCoveredIssues(refData.coveredIssues || []);
        }
      } catch {}

      const extra = data.conflicts ? ` (${data.conflicts} skipped — a file with that name already existed at the destination)` : '';
      toast({ title: "Issues moved", description: `Moved ${data.moved} issue(s) to "${data.targetName}".${extra}` });
      setSelectedIssues(new Set());
      setIsSelectionMode(false);
      setMoveDialogOpen(false);
      setMoveSearch(""); setMoveResults([]); setMoveTargetId(null); setMoveNewName("");
    } catch (err) {
      toast({ title: "Move failed", description: getErrorMessage(err), variant: "destructive" });
    } finally {
      setIsMoving(false);
    }
  };

  const handleRequestMissing = async (issue: SeriesIssue) => {
        if (!canRequest) {
            toast({ title: "Requests not enabled", description: "Ask an admin to grant you the Request permission.", variant: "destructive" });
            return;
        }
        // The composite is built by the ONE shared helper (request-name.ts): the library-wide
        // Missing Issues view files through the same function, so both doors hand the downloader
        // the identical search string. The #200 / #203 rules live there now, with their tests.
        const { composite: compositeName, reqNum } = requestNameFor({
            seriesName: seriesInfo.name, number: issue.number, parsedNum: issue.parsedNum,
            name: issue.name, isAnnual: issue.isAnnual, isCollected: issue.isCollected, collectionName: issue.collectionName,
            isSpecial: issue.isSpecial, specialName: issue.specialName,
        });
        // 15D: which of the series' lanes this row is in, so a request for Annual #1 is never the run's #1.
        const lane = requestLaneFor(issue);

        setRequestingIds(prev => new Set(prev).add(issue.id));
        try {
            const res = await fetch('/api/request', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'issue',
                    cvId: seriesInfo.metadataId || seriesInfo.cvId, 
                    name: compositeName, 
                  year: seriesInfo.year || new Date().getFullYear().toString(),
                  publisher: seriesInfo.publisher || "Unknown",
                  image: issue.coverUrl || seriesInfo.cover,
                  issueNumber: reqNum || undefined,
                  metadataSource: seriesInfo.metadataSource,
                  ...(lane ?? {}),
              })
          });
          if (res.ok) {
              setRequestedIds(prev => new Set(prev).add(issue.id));
              return true;
          }
          return false;
      } catch (error: unknown) {
          return false;
      } finally {
          setRequestingIds(prev => {
              const next = new Set(prev);
              next.delete(issue.id);
              return next;
          });
      }
  }

  const handleDownloadAllMissing = async () => {
    if (missingIssues.length === 0) return;
    setIsBulkDownloading(true);
    toast({ title: "Bulk Request Started", description: `Queuing ${missingIssues.length} issues...` });
    
    let successCount = 0;
    for (const issue of missingIssues) {
      const success = await handleRequestMissing(issue);
      if (success) successCount++;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    toast({
      title: "Bulk Request Complete",
      description: `Successfully queued ${successCount} of ${missingIssues.length} missing issues.`
    });
    setIsBulkDownloading(false);
  }

  // Downloads every issue file in the series to the user's device, one at a time.
  // Reuses the per-issue download endpoint, so each file arrives as its original .cbz.
  const handleDownloadSeries = async () => {
    const files = downloadedIssues.filter(i => i.fullPath);
    if (files.length === 0) return;
    setSeriesDownloadProgress(0);
    toast({ title: "Series Download Started", description: `Downloading ${files.length} issues. Your browser may ask permission to download multiple files.` });

    try {
        for (let idx = 0; idx < files.length; idx++) {
            const link = document.createElement('a');
            link.href = `/api/library/download?path=${encodeURIComponent(files[idx].fullPath)}`;
            link.download = '';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            setSeriesDownloadProgress(idx + 1);
            // Space out the triggers so the browser doesn't drop downloads
            await new Promise(resolve => setTimeout(resolve, 700));
        }
    } finally {
        setSeriesDownloadProgress(null);
    }
  }

  const toggleFavorite = async () => {
    if (!seriesInfo.id) return;
    const currentStatus = seriesInfo.isFavorite;
    setSeriesInfo(prev => ({ ...prev, isFavorite: !currentStatus }));
    try {
        await fetch('/api/library/favorite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seriesId: seriesInfo.id })
        });
    } catch (e) {
        setSeriesInfo(prev => ({ ...prev, isFavorite: currentStatus }));
        toast({ title: "Error", description: "Failed to update favorites.", variant: "destructive" });
    }
  };

  // Follow = subscription (feeds the Updates feed). Orthogonal to Favorite (curation) and to the
  // global monitored flag (download automation) — same optimistic-toggle shape as the favorite.
  const toggleFollow = async () => {
    if (!seriesInfo.id) return;
    const currentStatus = seriesInfo.isFollowing;
    setSeriesInfo(prev => ({ ...prev, isFollowing: !currentStatus }));
    try {
        await fetch('/api/library/follow', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seriesId: seriesInfo.id })
        });
    } catch (e) {
        setSeriesInfo(prev => ({ ...prev, isFollowing: currentStatus }));
        toast({ title: "Error", description: "Failed to update follows.", variant: "destructive" });
    }
  };

  // Admin: upload a custom cover (writes <folder>/cover.jpg + locks it from auto-sync/extraction).
  const handleCoverFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // let the same file be re-picked later
    if (!file || !seriesInfo.path) return;
    if (file.size > 15 * 1024 * 1024) {
      toast({ title: "Image too large", description: "Please choose an image under 15MB.", variant: "destructive" });
      return;
    }
    setCoverUploading(true);
    try {
      const imageBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(new Error("Could not read the image file."));
        reader.readAsDataURL(file);
      });
      const res = await fetch('/api/library/cover-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPath: seriesInfo.path, imageBase64 })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      setSeriesInfo(prev => ({ ...prev, cover: data.coverUrl, hasCustomCover: true }));
      setActiveIssue(null); // show the new series cover, not an issue cover
      toast({ title: "Cover updated", description: "Your custom cover has been saved." });
    } catch (err) {
      toast({ title: "Upload failed", description: getErrorMessage(err), variant: "destructive" });
    } finally {
      setCoverUploading(false);
    }
  };

  // Admin: drop the custom cover so the next scan/sync re-resolves it (archive or provider).
  const handleRevertCover = async () => {
    if (!seriesInfo.path) return;
    setCoverUploading(true);
    try {
      const res = await fetch('/api/library/cover-upload', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPath: seriesInfo.path })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Revert failed');
      setSeriesInfo(prev => ({ ...prev, cover: null, hasCustomCover: false }));
      toast({ title: "Reverted to automatic", description: "The cover will be regenerated on the next scan or metadata refresh." });
    } catch (err) {
      toast({ title: "Revert failed", description: getErrorMessage(err), variant: "destructive" });
    } finally {
      setCoverUploading(false);
    }
  };

  // Admin: reset a single issue's cover — clears a stale Smart-Matcher custom cover (which the sync is
  // locked out of) and re-fetches the provider image, so a broken/wrong issue cover is restored in place.
  const handleResetIssueCover = async () => {
    if (!activeIssue?.id) return;
    setCoverUploading(true);
    try {
      const res = await fetch('/api/library/issue/cover-upload', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueId: activeIssue.id })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Reset failed');
      const restored = !!data.coverUrl;
      setActiveIssue((prev) => prev ? { ...prev, coverUrl: data.coverUrl ?? null, hasCustomCover: false } : prev);
      toast({
        title: restored ? "Cover reset" : "Custom cover cleared",
        description: restored
          ? "Re-fetched this issue's cover from the metadata provider."
          : "No provider cover found — falling back to the series cover. A metadata refresh may restore it."
      });
    } catch (err) {
      toast({ title: "Reset failed", description: getErrorMessage(err), variant: "destructive" });
    } finally {
      setCoverUploading(false);
    }
  };

  // Admin: pick a custom cover for the active issue — stages it into the confirm dialog below
  // (issue #189 follow-up) instead of uploading immediately, so the admin can choose whether to
  // also embed it into the archive as page 0.
  const handleIssueCoverFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // let the same file be re-picked later
    if (!file || !activeIssue?.id) return;
    if (file.size > 15 * 1024 * 1024) {
      toast({ title: "Image too large", description: "Please choose an image under 15MB.", variant: "destructive" });
      return;
    }
    try {
      const imageBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(new Error("Could not read the image file."));
        reader.readAsDataURL(file);
      });
      setPendingIssueCover(imageBase64);
    } catch (err) {
      toast({ title: "Could not read image", description: getErrorMessage(err), variant: "destructive" });
    }
  };

  // Uploads the staged cover (writes uploads/issue-covers/<id>.jpg + locks it), optionally baking
  // it into the archive as page 0 — insert-only; an old cover page is removed via Manage Pages.
  const confirmIssueCoverUpload = async () => {
    if (!pendingIssueCover || !activeIssue?.id) return;
    const embed = embedCoverInArchive && !!activeIssue?.fullPath && !/\.epub$/i.test(activeIssue.fullPath);
    try { localStorage.setItem('omnibus-embed-issue-cover', embedCoverInArchive ? '1' : '0'); } catch { /* private mode */ }
    setCoverUploading(true);
    try {
      const res = await fetch('/api/library/issue/cover-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueId: activeIssue.id, imageBase64: pendingIssueCover, embedInArchive: embed })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      setActiveIssue((prev) => prev ? {
        ...prev,
        coverUrl: data.coverUrl,
        hasCustomCover: true,
        ...(data.embed?.newFilePath ? { fullPath: data.embed.newFilePath } : {}),
      } : prev);
      setPendingIssueCover(null);
      if (data.embedded) {
        toast({
          title: "Cover saved & embedded",
          description: `The cover is now page 1 of the archive${data.embed?.convertedToCbz ? ' (repacked as CBZ)' : ''}. The old cover page, if any, can be removed via Manage Pages.`
        });
      } else if (data.embedError) {
        toast({ title: "Cover saved for display only", description: `Embedding into the archive failed: ${data.embedError}`, variant: "destructive" });
      } else {
        toast({ title: "Issue cover updated", description: "Your custom cover has been saved for this issue." });
      }
    } catch (err) {
      toast({ title: "Upload failed", description: getErrorMessage(err), variant: "destructive" });
    } finally {
      setCoverUploading(false);
    }
  };

  const copyToClipboard = async () => {
    if (seriesInfo.path) {
      if (await copyText(seriesInfo.path)) {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
        toast({ title: "Path Copied" });
      } else {
        toast({ title: "Copy failed", description: seriesInfo.path, variant: "destructive" });
      }
    }
  };

  const performSearch = async (e?: React.FormEvent, isLoadMore = false) => {
      if (e) e.preventDefault();
      if (searchQuery.trim().length < 2) return;

      const nextPage = isLoadMore ? searchPage + 1 : 1;

      if (!isLoadMore) setIsSearching(true);
      else setIsSearchingMore(true);

      try {
          const res = await fetch(`/api/search?q=${encodeURIComponent(searchQuery)}&page=${nextPage}&provider=${searchProvider}`);
          const data: SearchReply = await res.json();
          
          if (isLoadMore) setSearchResults(prev => [...prev, ...(data.results || [])]);
          else setSearchResults(data.results || []);
          
          setHasMoreSearch(data.hasMore || false);
          setSearchPage(nextPage);
      } catch (e) {
          toast({ title: "Search failed", variant: "destructive" });
      } finally {
          setIsSearching(false);
          setIsSearchingMore(false);
      }
  }

  const handleMatch = async (item: SearchResult, resolution?: CollisionResolution) => {
      setIsMatching(true);
      try {
          const safeYear = item.year ? item.year.toString() : new Date().getFullYear().toString();
          const safePublisher = item.publisher || "Unknown";

          const res = await fetch('/api/library/match-series', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                  oldFolderPath: folderPath,
                  // /api/search already names the provider's id `id` (Metron's own field is sourceId).
                  metadataId: item.id,
                  metadataSource: searchProvider,
                  name: item.name || "Unknown",
                  year: safeYear,
                  publisher: safePublisher,
                  ...(resolution ? { collision: resolution } : {})
              })
          });
          const data = await res.json();
          if (res.status === 409 && data.collision) {
              // The folder another series owns: ask — attach as a collected edition, or a name of its own.
              setCollisionPrompt({ item, collision: data.collision });
              setIsMatching(false);
              return;
          }
          if (data.success) {
              setCollisionPrompt(null);
              if (data.attachedTo) {
                  toast({ title: "Added as a collected edition", description: `${item.name} now sits under ${data.attachedTo.name} — ${data.moved} file(s) moved into its folder${data.conflicts > 0 ? `, ${data.conflicts} left in place` : ''}.` });
              } else {
                  toast({ title: "Series Matched!" });
              }
              // No autoSync param: match-series already queued the METADATA_SYNC server-side, and a
              // second queue from this page raced it — two concurrent syncs interleaving on the same
              // issue rows was the corruption vector of issue #194.
              window.location.href = `/library/series?path=${encodeURIComponent(data.newPath)}`;
          } else throw new Error(data.error);
      } catch (e) {
          toast({ title: "Match Failed", description: getErrorMessage(e), variant: "destructive" });
          setIsMatching(false);
      }
  }

  const handleManualEditSave = async () => {
      setIsSavingEdit(true);
      try {
          const res = await fetch('/api/library/update', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ 
                  currentPath: folderPath, 
                  name: editForm.name,
                  year: editForm.year,
                  publisher: editForm.publisher,
                  cvId: editForm.cvId || "",
                  monitored: editForm.monitored,
                  isManga: editForm.isManga,
                  status: editForm.status,
                  ...dialogBookTypePayload(editForm.bookType, seriesInfo),
                  ...dialogMangaTypePayload(editForm.mangaType, seriesInfo)
              })
          });
          if (!res.ok) throw new Error("Failed to save info.");
          const data = await res.json();
          toast({ title: "Info Updated!", ...(data.folderKept ? { description: data.folderKept } : {}) });
          window.location.href = `/library/series?path=${encodeURIComponent(data.newPath)}`;
      } catch (e) {
          toast({ title: "Update Failed", description: getErrorMessage(e), variant: "destructive" });
          setIsSavingEdit(false);
      }
  }

  const handleDeleteSeries = async () => {
      setIsDeleting(true);
      try {
          const res = await fetch('/api/library/series', {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ 
                  seriesIds: seriesInfo.id ? [seriesInfo.id] : [], 
                  deleteFiles: deleteFiles,
                  folderPath: folderPath 
              })
          });
          
          if (!res.ok) throw new Error("Failed to delete series");
          
          const { keptFolders } = await res.json().catch(() => ({})) as { keptFolders?: string[] };
          toast({ title: "Series Deleted", description: `The series has been removed from your library.${keptFolders?.length ? ` Its files are still on disk: ${keptFolders[0]} holds more than this series.` : ''}` });
          
          setIsDeleting(false);
          setDeleteModalOpen(false);
          router.push('/library?refetch=true');
      } catch (e) {
          toast({ title: "Delete Failed", description: getErrorMessage(e), variant: "destructive" });
          setIsDeleting(false);
          setDeleteModalOpen(false);
      }
  }

  const handleDeleteIssue = async () => {
      if (!issueToDelete) return;
      setIsDeletingIssue(true);
      try {
          const res = await fetch('/api/library/issue', {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ 
                  issueId: issueToDelete.id, 
                  fullPath: issueToDelete.fullPath,
                  deleteFile: deleteIssueFile 
              })
          });
          
          if (!res.ok) throw new Error("Failed to delete issue");
          
          toast({ title: "Issue Deleted", description: "The issue has been successfully removed." });
          
          // Force a reload to seamlessly transition the issue back to the Missing grid
          window.location.reload();

      } catch (e) {
          toast({ title: "Delete Failed", description: getErrorMessage(e), variant: "destructive" });
          setIsDeletingIssue(false);
      }
  }

  const handleSubmitReport = async () => {
      if (!seriesInfo.id) return;
      if (!reportDescription.trim()) {
          toast({ title: "Error", description: "Please enter a description.", variant: "destructive" });
          return;
      }
      setIsSubmittingReport(true);
      try {
          const res = await fetch('/api/reports', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ seriesId: seriesInfo.id, description: reportDescription.trim() })
          });
          if (!res.ok) throw new Error("Failed to submit report.");
          toast({ title: "Report Submitted", description: "An admin will review this shortly." });
          setReportModalOpen(false);
          setReportDescription("");
      } catch (e) {
          toast({ title: "Error", description: getErrorMessage(e), variant: "destructive" });
      } finally {
          setIsSubmittingReport(false);
      }
  }

  const handleToggleRead = async (issue: OwnedSeriesIssue, markAsRead: boolean) => {
    try {
        await fetch('/api/progress', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                filePath: issue.fullPath,
                currentPage: markAsRead ? 100 : 0,
                totalPages: 100
            })
        });

        setDownloadedIssues(prev => prev.map(i => {
            if (i.id === issue.id) {
                return { ...i, isRead: markAsRead, readProgress: markAsRead ? 100 : 0 };
            }
            return i;
        }));
        
        if (activeIssue?.id === issue.id) {
            setActiveIssue((prev) => prev ? { ...prev, isRead: markAsRead, readProgress: markAsRead ? 100 : 0 } : prev);
        }

        toast({ title: "Success", description: `Issue marked as ${markAsRead ? 'read' : 'unread'}.` });
    } catch (e) {
        toast({ title: "Error", description: "Failed to update status.", variant: "destructive" });
    }
  }

  const handleBulkProgress = async (markAsRead: boolean) => {
    setIsBulkProcessing(true);
    try {
        const issuesToUpdate = downloadedIssues.filter(i => selectedIssues.has(i.id));
        const { succeeded, failed, firstError } = await runBulk(issuesToUpdate, issue =>
            fetch('/api/progress', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    filePath: issue.fullPath,
                    currentPage: markAsRead ? 100 : 0,
                    totalPages: 100
                })
            })
        );

        // Only what the server saved changes on screen; the rest stay selected for another try.
        const updated = new Set(succeeded.map(i => i.id));
        setDownloadedIssues(prev => prev.map(i => {
            if (updated.has(i.id)) {
                return { ...i, isRead: markAsRead, readProgress: markAsRead ? 100 : 0 };
            }
            return i;
        }));

        const state = markAsRead ? 'read' : 'unread';
        if (failed.length === 0) {
            toast({ title: "Bulk Update Success", description: `Marked ${succeeded.length} issue${succeeded.length === 1 ? '' : 's'} as ${state}.` });
            setSelectedIssues(new Set());
            setIsSelectionMode(false);
        } else {
            toast({ title: `${failed.length} of ${issuesToUpdate.length} issues weren't marked ${state}`, description: firstError ?? undefined, variant: "destructive" });
            setSelectedIssues(new Set(failed.map(i => i.id)));
        }
    } catch (e) {
        toast({ title: "Error", description: "Failed to bulk update.", variant: "destructive" });
    } finally {
        setIsBulkProcessing(false);
    }
  }

  const handleSpreadsheetSave = async () => {
      setIsBulkProcessing(true);
      try {
          const res = await fetch('/api/library/issue/bulk', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ updates: bulkEditData })
          });
          if (res.ok) {
              toast({ title: "Issues Updated Successfully" });
              setBulkEditModalOpen(false);
              setSelectedIssues(new Set());
              setIsSelectionMode(false);
              window.location.reload(); 
          } else {
              toast({ title: "Save Failed", variant: "destructive" });
          }
      } catch(e) {
          toast({ title: "Error", variant: "destructive" });
      } finally {
          setIsBulkProcessing(false);
      }
  }

  // Until beta.045 the save's answer was never read (a refused save said "Review Saved!"), and the re-read's
  // was put into the list as it came - a re-read answering { error } left the list undefined, and the page
  // errored on its next render. A refused save now says why; a failed re-read keeps the reviews shown.
  const submitReview = async () => {
    setSubmittingReview(true);
    try {
        const saved = await fetch('/api/reviews', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seriesId: seriesInfo.id, rating: userReview.rating, text: userReview.text })
        });
        if (!saved.ok) {
            const refusal: { error?: string } = await saved.json().catch(() => ({}));
            throw new Error(refusal.error || `The server answered ${saved.status}.`);
        }
    } catch (e) {
        toast({ title: "Failed to save review", description: getErrorMessage(e), variant: "destructive" });
        setSubmittingReview(false);
        return;
    }
    toast({ title: "Review Saved!" });
    try {
        const res = await fetch(`/api/reviews?seriesId=${seriesInfo.id}`);
        const data: ReviewsReply = await res.json();
        if (res.ok && Array.isArray(data.reviews)) {
            setReviews(data.reviews);
            setCommunityRating({ avg: data.avgRating, total: data.total });
        }
    } catch {
        // The review is saved; the list just isn't refreshed until the next visit.
    } finally {
        setSubmittingReview(false);
    }
  }

  const handleLinkIssue = async (unmatchedId: string) => {
      const targetId = linkingState[unmatchedId];
      if (!targetId) return toast({ title: "Please select an issue to link to.", variant: "destructive" });

      // NEW FRONTEND DEBUG TRACE
      if (typeof window !== 'undefined') {
          console.debug(`[Series Page Debug] Initiating link for unmatched file [${unmatchedId}] to target metadata record [${targetId}]`);
      }
      
      setIsLinking(unmatchedId);
      try {
          const res = await fetch('/api/library/issue/link', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ unmatchedId, targetId })
          });
          if (res.ok) {
              toast({ title: "Issue Linked Successfully", description: "The file has been attached to the official metadata record." });
              window.location.reload(); // Quick refresh to update the missing/downloaded arrays
          } else {
              throw new Error("Failed to link issue.");
          }
      } catch (e) {
          toast({ title: "Error", description: getErrorMessage(e), variant: "destructive" });
      } finally {
          setIsLinking(null);
      }
  };

  const handleRestoreDefaults = async () => {
      setIsBulkProcessing(true);
      try {
          const res = await fetch('/api/library/issue/bulk', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ updates: Array.from(selectedIssues), action: 'restore' })
          });
          if (res.ok) {
              toast({ title: "Defaults Restored", description: "Fetching official names from provider in the background." });
              // Trigger a background refresh so the names update immediately
              if (seriesInfo.metadataId || seriesInfo.cvId) {
                    fetch('/api/library/refresh-metadata', { 
                        method: 'POST', 
                        headers: { 'Content-Type': 'application/json' }, 
                        body: JSON.stringify({ 
                            metadataId: seriesInfo.metadataId || seriesInfo.cvId, 
                            metadataSource: seriesInfo.metadataSource || 'COMICVINE',
                            folderPath 
                        }) 
                    });
                }
              setBulkEditModalOpen(false);
              setSelectedIssues(new Set());
              setIsSelectionMode(false);
          }
      } catch(e) { toast({ title: "Error", variant: "destructive" }); }
      finally { setIsBulkProcessing(false); }
  };

  const getImageUrl = (imageObj: MatchResultImage) => {
      if (!imageObj) return null;
      if (typeof imageObj === 'string') return imageObj;
      return imageObj.medium_url || imageObj.screen_url || imageObj.icon_url || null;
  };

  const getReadButtonLabel = (issue: Pick<SeriesIssue, 'isRead' | 'readProgress'> | null) => {
    if (!issue) return "Read";
    const isActuallyRead = issue.isRead || (issue.readProgress || 0) >= 100;
    if (issue.readProgress > 0 && !isActuallyRead) return "Resume";
    return "Read";
  };

  const sortedMatchResults = useMemo(() => {
    const sorted = [...searchResults];
    // Metron's years are numbers, ComicVine's text; parseInt reads both as text.
    if (matchSort === 'year_desc') sorted.sort((a, b) => parseInt(String(b.year || '0')) - parseInt(String(a.year || '0')));
    if (matchSort === 'year_asc') sorted.sort((a, b) => parseInt(String(a.year || '0')) - parseInt(String(b.year || '0')));
    if (matchSort === 'name_asc') sorted.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    if (matchSort === 'name_desc') sorted.sort((a, b) => (b.name || '').localeCompare(a.name || ''));
    if (matchSort === 'issues_desc') sorted.sort((a, b) => (b.count || 0) - (a.count || 0));
    return sorted;
  }, [searchResults, matchSort]);

  // All hooks must run before any early return so their call order stays stable across renders (Rules of Hooks).
  if (!folderPath) return <div className="p-10 text-center text-muted-foreground">No series selected.</div>;
  
  return (
    <div className="container mx-auto py-10 px-6 max-w-[1400px] transition-colors duration-300">
      <Button variant="ghost" asChild className="mb-6 -ml-4 text-muted-foreground hover:text-foreground">
          <Link href="/library"><ChevronLeft className="w-4 h-4 mr-1" /> Back to Library</Link>
      </Button>

      {loading ? (
        <SeriesDetailSkeleton />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-[280px_1fr] gap-10">
          
          <div className="space-y-6">
              <div className="space-y-3">
                  
                  {(seriesInfo.publisher || seriesInfo.year) && (
                      <div className="flex items-center justify-between text-[11px] font-black text-muted-foreground uppercase tracking-widest px-1 mb-1">
                          <span className="truncate pr-2 text-muted-foreground">{seriesInfo.publisher || "Unknown Publisher"}</span>
                          <span className="shrink-0 text-muted-foreground">{seriesInfo.year}</span>
                      </div>
                  )}

                  <div className="aspect-[2/3] w-full bg-muted rounded-2xl border border-border shadow-xl flex items-center justify-center overflow-hidden relative">
                      {displayCover || seriesInfo.cover ? (
                          <img src={displayCover || seriesInfo.cover || undefined} onError={coverImgError(seriesInfo.cover)} alt="Cover" className="object-cover w-full h-full transition-opacity duration-300" />
                      ) : (
                          <ImageIcon className="w-16 h-16 text-muted-foreground/30" />
                      )}

                      {/* --- NEW PENDING/UNMATCHED BADGES --- */}
                      <div className="absolute top-3 left-3 flex flex-col gap-2 z-20 pointer-events-none">
                          {downloadedIssues.length === 0 ? (
                              <Badge className="bg-blue-500 hover:bg-blue-600 text-white border-0 shadow-lg px-2.5 py-1 text-[10px] font-black uppercase tracking-widest">
                                  Pending
                              </Badge>
                          ) : seriesInfo.matchState === 'UNMATCHED' ? (
                              <Badge className="bg-orange-500 hover:bg-orange-600 text-white border-0 shadow-lg px-2.5 py-1 text-[10px] font-black uppercase tracking-widest">
                                  Unmatched
                              </Badge>
                          ) : null}
                      </div>

                      {/* Admin: reset the active issue's cover, or change/revert the series cover */}
                      {isAdmin && (
                          <div className="absolute bottom-2 right-2 z-30 flex items-center gap-1.5">
                              {activeIssue?.id ? (
                                  <>
                                      <label className={cn("flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-black/60 hover:bg-black/80 backdrop-blur-sm text-white text-[11px] font-bold cursor-pointer transition-colors shadow-lg", coverUploading && "pointer-events-none opacity-70")} title="Upload a custom cover for this issue">
                                          <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={handleIssueCoverFile} disabled={coverUploading} />
                                          {coverUploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                                          <span>Cover</span>
                                      </label>
                                      <button onClick={handleResetIssueCover} disabled={coverUploading} className="p-1.5 rounded-lg bg-black/60 hover:bg-black/80 backdrop-blur-sm text-white shadow-lg transition-colors disabled:pointer-events-none disabled:opacity-70" title="Reset this issue's cover — clears a custom cover and re-fetches the provider image">
                                          <RotateCcw className="w-3.5 h-3.5" />
                                      </button>
                                  </>
                              ) : (
                                  <>
                                      <label className={cn("flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-black/60 hover:bg-black/80 backdrop-blur-sm text-white text-[11px] font-bold cursor-pointer transition-colors shadow-lg", coverUploading && "pointer-events-none opacity-70")} title="Upload a custom cover">
                                          <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={handleCoverFile} disabled={coverUploading} />
                                          {coverUploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                                          <span>Cover</span>
                                      </label>
                                      {seriesInfo.hasCustomCover && !coverUploading && (
                                          <button onClick={handleRevertCover} className="p-1.5 rounded-lg bg-black/60 hover:bg-black/80 backdrop-blur-sm text-white shadow-lg transition-colors" title="Revert to automatic cover">
                                              <RotateCcw className="w-3.5 h-3.5" />
                                          </button>
                                      )}
                                  </>
                              )}
                          </div>
                      )}
                  </div>
                  
                  <div className="text-center md:text-left space-y-1">
                      <h1 className="text-2xl font-black tracking-tight text-foreground">{seriesInfo.name}</h1>
                  </div>
              </div>

              <div className="flex flex-col gap-2">
                  <div className="flex flex-col gap-2 pb-1">
                      {(seriesInfo.status || (seriesInfo.bookType && seriesInfo.bookType !== 'Print')) && (
                          <div className="flex gap-2">
                              {seriesInfo.status && (
                                  <Badge variant={seriesInfo.status === 'Ongoing' ? 'default' : 'secondary'} className={cn("w-full flex-1 justify-center uppercase tracking-wider text-[10px] h-7 font-black", seriesInfo.status === 'Ongoing' ? 'bg-green-600 hover:bg-green-700 text-white border-0' : 'bg-muted text-foreground border-border')}>
                                      {seriesInfo.status}
                                  </Badge>
                              )}
                              {seriesInfo.bookType && seriesInfo.bookType !== 'Print' && (
                                  <Badge variant="secondary" className="w-full flex-1 justify-center uppercase tracking-wider text-[10px] h-7 font-black bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/20">
                                      {seriesInfo.bookType === 'OneShot' ? 'One-Shot' : seriesInfo.bookType}
                                  </Badge>
                              )}
                          </div>
                      )}
                      {seriesInfo.id && (
                          <Badge variant={seriesInfo.monitored ? 'default' : 'outline'} className={cn("w-full justify-center uppercase tracking-wider text-[10px] h-7 font-black", seriesInfo.monitored ? 'bg-primary hover:bg-primary/90 text-primary-foreground border-0' : 'text-muted-foreground border-border')}>
                              {seriesInfo.monitored ? 'Monitored' : 'Not Monitored'}
                          </Badge>
                      )}
                  </div>
                  
                  {/* DYNAMIC ACTION BUTTON */}
                  {activeIssue && !activeIssue.fullPath ? (
                      <Button 
                          className="w-full font-black shadow-md bg-primary hover:bg-primary/90 text-primary-foreground border-0" 
                          size="lg" 
                          disabled={requestingIds.has(activeIssue.id) || requestedIds.has(activeIssue.id)}
                          onClick={() => handleRequestMissing(activeIssue)}
                      >
                          {requestingIds.has(activeIssue.id) ? (
                              <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                          ) : requestedIds.has(activeIssue.id) ? (
                              <Check className="w-5 h-5 mr-2" />
                          ) : (
                              <CloudDownload className="w-5 h-5 mr-2" />
                          )}
                          {requestedIds.has(activeIssue.id) ? "Issue Requested" : "Request Selected"}
                      </Button>
                  ) : (
                      <Button 
                        className={cn("w-full font-black shadow-md", (activeIssue?.readProgress ?? 0) > 0 && !(activeIssue?.isRead || (activeIssue?.readProgress ?? 0) >= 100) && "bg-primary hover:bg-primary/90 text-primary-foreground border-0")}
                        size="lg" 
                        disabled={!activeIssue || !activeIssue.fullPath} 
                        onClick={() => router.push(`/reader?path=${encodeURIComponent(activeIssue?.fullPath || '')}&series=${encodeURIComponent(folderPath || '')}`)}>
                          <BookOpen className="w-5 h-5 mr-2" /> 
                          {getReadButtonLabel(activeIssue)} Selected
                      </Button>
                  )}
                  
                  <Button variant={seriesInfo.isFavorite ? "default" : "outline"} className={cn("w-full font-bold transition-all", seriesInfo.isFavorite ? 'bg-primary hover:bg-primary/90 text-primary-foreground border-0' : 'border-border hover:bg-muted')} onClick={toggleFavorite} disabled={!seriesInfo.id}>
                      <Heart className={cn("w-4 h-4 mr-2", seriesInfo.isFavorite && "fill-current")} /> Favorite
                  </Button>

                  <Button variant={seriesInfo.isFollowing ? "default" : "outline"} className={cn("w-full font-bold transition-all", seriesInfo.isFollowing ? 'bg-primary hover:bg-primary/90 text-primary-foreground border-0' : 'border-border hover:bg-muted')} onClick={toggleFollow} disabled={!seriesInfo.id} title="Follow this series — new arrivals show in your Updates feed. Never triggers downloads.">
                      {seriesInfo.isFollowing ? <BellRing className="w-4 h-4 mr-2" /> : <Bell className="w-4 h-4 mr-2" />} {seriesInfo.isFollowing ? "Following" : "Follow"}
                  </Button>
                  
                  {isAdmin && (
                      <Button variant="outline" className="w-full border-border hover:bg-muted text-foreground font-bold" onClick={() => setEditModalOpen(true)}>
                          <Edit className="w-4 h-4 mr-2" /> Edit Info
                      </Button>
                  )}

                  {isAdmin && activeIssue?.id && (
                      <Button variant="outline" className="w-full border-border hover:bg-muted text-foreground font-bold" onClick={() => { setMetaMode('issue'); setMetaIssue(activeIssue); setMetaModalOpen(true); }}>
                          <Tags className="w-4 h-4 mr-2" /> Edit Issue Metadata
                          {activeIssue?.parsedNum != null ? <span className="ml-1 opacity-70">#{activeIssue.parsedNum}</span> : null}
                      </Button>
                  )}

                  {isAdmin && activeIssue?.id && activeIssue?.fullPath && (
                      <Button variant="outline" className="w-full border-border hover:bg-muted text-foreground font-bold" onClick={() => setPageManagerOpen(true)}>
                          <Layers className="w-4 h-4 mr-2" /> Manage Pages
                          {activeIssue?.parsedNum != null ? <span className="ml-1 opacity-70">#{activeIssue.parsedNum}</span> : null}
                      </Button>
                  )}

                  {isAdmin && (
                      <Button variant={seriesInfo.metadataId && seriesInfo.matchState !== 'UNMATCHED' ? "outline" : "default"} className={cn("w-full font-bold", seriesInfo.metadataId && seriesInfo.matchState !== 'UNMATCHED' && 'border-border hover:bg-muted text-foreground')} onClick={() => { setSearchQuery(seriesInfo.name); setMatchModalOpen(true); }}>
                          <Search className="w-4 h-4 mr-2" /> {seriesInfo.metadataId && seriesInfo.matchState !== 'UNMATCHED' ? "Fix Match" : "Match Series"}
                      </Button>
                  )}

                  {isAdmin && (
                      <Button 
                          variant="outline" 
                          className="w-full border-border hover:bg-muted text-foreground font-bold" 
                          disabled={isScanningDirectory} 
                          onClick={handleScanDirectory}
                      >
                          {isScanningDirectory ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <FolderSearch className="w-4 h-4 mr-2" />}
                          Scan Directory
                      </Button>
                  )}

                  {isAdmin && (
                      <Button 
                          variant="outline" 
                          className="w-full border-border hover:bg-muted text-foreground font-bold" 
                          onClick={() => setRenameModalOpen(true)}
                      >
                          <FolderSearch className="w-4 h-4 mr-2" /> Standardize Names
                      </Button>
                  )}
                  
                  {seriesInfo.metadataId && (
    <>
      <Button variant="outline" className="w-full border-border hover:bg-muted text-foreground font-bold" asChild>
        <Link 
          href={seriesInfo.metadataSource === 'METRON' 
              ? `https://metron.cloud/series/${seriesInfo.metadataId}/` 
              : `https://comicvine.gamespot.com/volume/4050-${seriesInfo.cvId}/`} 
          target="_blank" 
          rel="noopener noreferrer"
        >
          <ExternalLink className="w-4 h-4 mr-2" /> 
          View on {seriesInfo.metadataSource === 'METRON' ? 'Metron' : 'ComicVine'}
        </Link>
      </Button>
                        
                        {/* Asks before fetching per-issue Metron credits while that setting is off (Metron beta 4). */}
                        {isAdmin && (seriesInfo.metadataId || seriesInfo.cvId) && (
                            <RefreshMetadataButton
                                metadataId={seriesInfo.metadataId || seriesInfo.cvId?.toString() || ''}
                                metadataSource={seriesInfo.metadataSource || 'COMICVINE'}
                                folderPath={folderPath}
                            />
                        )}

                        {/* beta.031: fills blank fields from the files, then Inker/Editor/Translator from Metron; keeps every lock. */}
                        {isAdmin && seriesInfo.id && <RefillBlanksButton seriesId={seriesInfo.id} />}

                        {isAdmin && (
                            <Button 
                                variant="outline" 
                                className={cn("w-full transition-all shadow-sm active:scale-95", missingIssues.length > 0 ? 'bg-primary/10 text-primary border-primary/30 hover:bg-primary/20' : 'opacity-50 grayscale cursor-not-allowed font-bold')}
                                disabled={missingIssues.length === 0 || isBulkDownloading}
                                onClick={handleDownloadAllMissing}
                            >
                                {isBulkDownloading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <DownloadCloud className="w-4 h-4 mr-2" />}
                                Missing ({missingIssues.length})
                            </Button>
                        )}
                      </>
                  )}

                  <Button variant="outline" className="w-full border-border font-bold text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-900/20 mt-4" onClick={() => setReportModalOpen(true)} disabled={!seriesInfo.id}>
                      <AlertTriangle className="w-4 h-4 mr-2" /> Report Issue
                  </Button>
                  
                  {isAdmin && (
                      <Button variant="destructive" className="w-full font-bold transition-all shadow-sm active:scale-95 hover:bg-red-600 dark:hover:bg-red-700" onClick={() => setDeleteModalOpen(true)}>
                          <Trash2 className="w-4 h-4 mr-2" /> Delete Series
                      </Button>
                  )}
              </div>
          </div>

          <div className="space-y-10 min-w-0">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  <div className="flex flex-col h-full bg-background p-6 rounded-2xl border border-border shadow-sm">
                      <h4 className="font-black text-[10px] uppercase tracking-[0.2em] text-muted-foreground mb-4 flex items-center gap-2">
                          <PenTool className="w-3.5 h-3.5 text-primary"/> Issue Credits
                      </h4>
                      {hasCreators ? (
                          <div className="grid grid-cols-2 gap-4">
                              {writers.length > 0 && (
                                  <div>
                                      <p className="text-xs font-bold uppercase text-muted-foreground mb-1 flex items-center gap-1"><PenTool className="w-3 h-3" /> Writer</p>
                                      <p className="text-sm font-medium text-foreground">{writers.join(", ")}</p>
                                  </div>
                              )}
                              {artists.length > 0 && (
                                  <div>
                                      <p className="text-xs font-bold uppercase text-muted-foreground mb-1 flex items-center gap-1"><Paintbrush className="w-3 h-3" /> Artist</p>
                                      <p className="text-sm font-medium text-foreground">{artists.join(", ")}</p>
                                  </div>
                              )}
                              {coverArtists.length > 0 && (
                                  <div>
                                      <p className="text-xs font-bold uppercase text-muted-foreground mb-1 flex items-center gap-1"><ImageIcon className="w-3 h-3" /> Cover Artist</p>
                                      <p className="text-sm font-medium text-foreground">{coverArtists.join(", ")}</p>
                                  </div>
                              )}
                              {colorists.length > 0 && (
                                  <div>
                                      <p className="text-xs font-bold uppercase text-muted-foreground mb-1 flex items-center gap-1"><Paintbrush className="w-3 h-3" /> Colorist</p>
                                      <p className="text-sm font-medium text-foreground">{colorists.join(", ")}</p>
                                  </div>
                              )}
                              {letterers.length > 0 && (
                                  <div>
                                      <p className="text-xs font-bold uppercase text-muted-foreground mb-1 flex items-center gap-1"><PenTool className="w-3 h-3" /> Letterer</p>
                                      <p className="text-sm font-medium text-foreground">{letterers.join(", ")}</p>
                                  </div>
                              )}
                          </div>
                      ) : (
                          <p className="text-sm italic text-muted-foreground opacity-50 py-4 text-center">No credits found for this issue.</p>
                      )}
                  </div>

                  <div className="flex flex-col h-full bg-background p-6 rounded-2xl border border-border shadow-sm">
    <h4 className="font-black text-[10px] uppercase tracking-[0.2em] text-muted-foreground mb-4 flex items-center gap-2">
        <Users className="w-3.5 h-3.5 text-primary"/> Key Appearances
    </h4>
    <div className="flex flex-wrap gap-2">
        {characters.length > 0 ? (
            characters.slice(0,10).map((char, i) => (
                <Link key={i} href={`/library?q=${encodeURIComponent(`character:"${char}"`)}`}>
                    <Badge variant="secondary" className="bg-muted text-foreground font-bold px-3 py-1 border border-border hover:bg-primary/20 hover:text-primary transition-colors cursor-pointer">
                        <Sparkles className="w-3 h-3 mr-1.5 text-primary" /> {char}
                    </Badge>
                </Link>
            ))
        ) : (
            <p className="text-sm italic text-muted-foreground opacity-50 py-4 text-center w-full">No character metadata found.</p>
        )}
    </div>

    {teams.length > 0 && (
        <div className="space-y-2 mt-4 pt-4 border-t border-border">
            <h4 className="font-semibold flex items-center gap-2 text-sm text-foreground"><Shield className="w-4 h-4 text-primary"/> Teams</h4>
            <div className="flex flex-wrap gap-1.5">
                {teams.map((team: string) => (
                    <Link key={team} href={`/library?q=${encodeURIComponent(`team:"${team}"`)}`}>
                        <Badge variant="secondary" className="font-medium text-[10px] bg-primary/5 text-primary border-primary/20 hover:bg-primary/20 cursor-pointer">{team}</Badge>
                    </Link>
                ))}
            </div>
        </div>
    )}

    {locations.length > 0 && (
        <div className="space-y-2 mt-4 pt-4 border-t border-border">
            <h4 className="font-semibold flex items-center gap-2 text-sm text-foreground"><MapPin className="w-4 h-4 text-primary"/> Locations</h4>
            <div className="flex flex-wrap gap-1.5">
                {locations.map((loc: string) => (
                    <Link key={loc} href={`/library?q=${encodeURIComponent(`location:"${loc}"`)}`}>
                        <Badge variant="outline" className="font-medium text-[10px] bg-background text-muted-foreground border-border hover:bg-muted hover:text-foreground cursor-pointer">{loc}</Badge>
                    </Link>
                ))}
            </div>
        </div>
    )}

    {genres.length > 0 && (
        <div className="space-y-2 mt-4 pt-4 border-t border-border">
            <h4 className="font-semibold flex items-center gap-2 text-sm text-foreground"><Tags className="w-4 h-4 text-primary"/> Genres & Concepts</h4>
            <div className="flex flex-wrap gap-1.5">
                {genres.map((genre: string) => (
                    <Link key={genre} href={`/library?q=${encodeURIComponent(`genre:"${genre}"`)}`}>
                        <Badge variant="outline" className="font-medium text-[10px] bg-background text-muted-foreground border-border hover:bg-muted hover:text-foreground cursor-pointer">{genre}</Badge>
                    </Link>
                ))}
            </div>
        </div>
    )}

    {storyArcs.length > 0 && (
        <div className="space-y-2 mt-4 pt-4 border-t border-border">
            <h4 className="font-semibold flex items-center gap-2 text-sm text-foreground"><BookMarked className="w-4 h-4 text-primary"/> Story Arcs</h4>
            <div className="flex flex-wrap gap-1.5">
                {storyArcs.map((arc: string) => (
                    <Link key={arc} href={`/library?q=${encodeURIComponent(`arc:"${arc}"`)}`}>
                        <Badge className="font-medium text-[10px] bg-primary/10 text-primary border-primary/30 hover:bg-primary/20 cursor-pointer">{arc}</Badge>
                    </Link>
                ))}
            </div>
        </div>
    )}
</div>
              </div>

              {!activeIssue && <MangaInfoCard isManga={seriesInfo.isManga} info={seriesInfo.mangaInfo} />}

              <div className="space-y-3">
                  <h4 className="font-black text-[10px] uppercase tracking-[0.2em] text-muted-foreground px-1">
                    {activeIssue ? `${activeIssue.name} Synopsis` : 'Synopsis'}
                  </h4>
                  <div className="text-sm leading-relaxed bg-muted/30 p-6 rounded-2xl border border-border min-h-[120px] text-foreground shadow-sm break-words">
                      {displayDescription ? (
                          <div 
                              className="prose prose-sm dark:prose-invert max-w-none"
                              dangerouslySetInnerHTML={{ __html: displayDescription }} 
                          />
                      ) : (
                          <span className="italic opacity-50">No synopsis available.</span>
                      )}
                  </div>
              </div>

              {/* --- COMMUNITY REVIEWS SECTION --- */}
              <div className="space-y-6 mt-8 pt-8 border-t border-border">
                  <div className="flex items-center justify-between">
                      <h4 className="font-black text-xl text-foreground tracking-tight">Community Reviews</h4>
                      {communityRating.total > 0 && (
                          <div className="flex items-center gap-2">
                              <Star className="w-5 h-5 fill-yellow-500 text-yellow-500" />
                              <span className="font-bold text-lg">{communityRating.avg} / 5</span>
                              <span className="text-sm text-muted-foreground">({communityRating.total} ratings)</span>
                          </div>
                      )}
                  </div>

                  {/* Review Form */}
                  <div className="bg-muted/30 p-4 rounded-xl border border-border space-y-4">
                      <h5 className="text-sm font-bold">Leave a Review</h5>
                      <div className="flex gap-1">
                          {[1, 2, 3, 4, 5].map(star => (
                              <Star 
                                  key={star} 
                                  className={cn("w-6 h-6 cursor-pointer transition-colors", userReview.rating >= star ? 'fill-yellow-500 text-yellow-500' : 'text-muted-foreground')}
                                  onClick={() => setUserReview({ ...userReview, rating: star })}
                              />
                          ))}
                      </div>
                      <Textarea 
                          placeholder="Write your thoughts here (optional)..." 
                          value={userReview.text}
                          onChange={(e) => setUserReview({ ...userReview, text: e.target.value })}
                          className="bg-background"
                      />
                      <Button onClick={submitReview} disabled={submittingReview || userReview.rating === 0}>
                          {submittingReview ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null} Submit Review
                      </Button>
                  </div>

                  {/* Review List */}
                  <div className="space-y-4">
                      {reviews.map(r => (
                          <div key={r.id} className="p-4 border border-border rounded-lg bg-background shadow-sm">
                              <div className="flex items-center justify-between mb-2">
                                  <div className="flex items-center gap-2">
                                      <div className="w-6 h-6 bg-primary/20 rounded-full flex items-center justify-center font-bold text-[10px] text-primary">
                                          {r.user.username.charAt(0).toUpperCase()}
                                      </div>
                                      <span className="font-bold text-sm">{r.user.username}</span>
                                  </div>
                                  <div className="flex gap-0.5">
                                      {[...Array(r.rating)].map((_, i) => <Star key={i} className="w-3 h-3 fill-yellow-500 text-yellow-500" />)}
                                  </div>
                              </div>
                              {r.text && <p className="text-sm text-muted-foreground">{r.text}</p>}
                          </div>
                      ))}
                  </div>
              </div>

              {/* --- UNMATCHED FILES WARNING & RESOLUTION --- */}
              {isAdmin && seriesInfo.matchState !== 'IGNORED' && unmatchedIssues.length > 0 && (
                  <div className="space-y-4 mb-8 bg-orange-50/50 dark:bg-orange-950/20 border border-orange-200 dark:border-orange-900/50 rounded-xl p-4 sm:p-6 animate-in fade-in">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="flex items-center gap-3 text-orange-600 dark:text-orange-400">
                              <AlertTriangle className="w-6 h-6" />
                              <h4 className="font-bold text-lg">Unrecognized Files Detected ({unmatchedIssues.length})</h4>
                          </div>
                          <Button 
                              variant="outline" 
                              size="sm"
                              className="border-orange-300 text-orange-700 bg-orange-100 hover:bg-orange-200 dark:bg-orange-900/40 dark:border-orange-800 dark:text-orange-400 dark:hover:bg-orange-900/60 font-bold w-full sm:w-auto"
                              disabled={isScanningDirectory}
                              onClick={handleScanDirectory}
                          >
                              {isScanningDirectory ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <FolderSearch className="w-4 h-4 mr-2" />}
                              Rescan Directory
                          </Button>
                      </div>
                      <p className="text-sm text-muted-foreground">
                          Omnibus found files in this folder that it could not automatically map to ComicVine. Please select the correct missing issue for each file below.
                      </p>

                      <div className="space-y-3 pt-2">
                          {unmatchedIssues.map(issue => (
                              <div key={issue.id} className="flex flex-col md:flex-row md:items-center justify-between gap-3 bg-background p-3 rounded-lg border border-border shadow-sm">
                                  <div className="min-w-0 flex-1">
                                      <p className="text-xs font-mono text-muted-foreground truncate">{issue.fullPath?.split(/[\\/]/).pop()}</p>
                                  </div>
                                  <div className="flex gap-2 w-full md:w-auto shrink-0">
                                      <Select 
                                          value={linkingState[issue.id] ? String(linkingState[issue.id]) : undefined} 
                                          onValueChange={(val) => setLinkingState(prev => ({ ...prev, [issue.id]: val }))}
                                      >
                                          <SelectTrigger className="w-full md:w-[250px] bg-background border-border h-9 text-xs">
                                              <SelectValue placeholder={missingIssues?.length ? "Select missing issue..." : "No missing issues"} />
                                          </SelectTrigger>
                                          <SelectContent>
                                              {missingIssues && missingIssues.length > 0 ? (
                                                  missingIssues.map((missing) => (
                                                      <SelectItem key={String(missing.id)} value={String(missing.id)}>
                                                          Issue #{missing.parsedNum} - {missing.name}
                                                      </SelectItem>
                                                  ))
                                              ) : (
                                                  <SelectItem value="none" disabled>
                                                      No missing issues available
                                                  </SelectItem>
                                              )}
                                          </SelectContent>
                                      </Select>
                                      <Button 
                                          size="sm" 
                                          className="h-9 px-4 font-bold shrink-0" 
                                          disabled={!linkingState[issue.id] || isLinking === issue.id}
                                          onClick={() => handleLinkIssue(issue.id)}
                                      >
                                          {isLinking === issue.id ? <Loader2 className="w-4 h-4 animate-spin" /> : "Link"}
                                      </Button>
                                  </div>
                              </div>
                          ))}
                      </div>
                  </div>
              )}

              {/* --- DUPLICATE FILES WARNING --- */}
              {isAdmin && duplicates.length > 0 && (
                  <div className="space-y-4 mb-8 bg-red-50/50 dark:bg-red-950/20 border border-red-200 dark:border-red-900/50 rounded-xl p-4 sm:p-6 animate-in fade-in">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="flex items-center gap-3 text-red-600 dark:text-red-400">
                              <AlertTriangle className="w-6 h-6" />
                              <h4 className="font-bold text-lg">Duplicate Files Detected ({duplicates.length})</h4>
                          </div>
                      </div>
                      <p className="text-sm text-muted-foreground">
                          Multiple physical files mapped to the exact same issue number. This usually happens if a download restarts, an alternate release is added, or files are dumped manually. You can safely delete these via the Admin Diagnostics panel.
                      </p>
                      <div className="space-y-3 pt-2">
                          {duplicates.map(dup => (
                              // #203: annual and main-run duplicates are different slots — the key
                              // must carry the domain too, and the label should name it.
                              <div key={`${dup.isAnnual ? 'annual' : 'issue'}_${dup.issueNumber}`} className="flex flex-col bg-background p-3 rounded-lg border border-border shadow-sm">
                                  <p className="font-bold text-sm mb-2 text-foreground">{dup.isAnnual ? 'Annual' : 'Issue'} #{dup.issueNumber}</p>
                                  <div className="flex flex-col gap-2 pl-4 border-l-2 border-muted">
                                      {dup.files.map((file: string, idx: number) => (
                                          <p key={idx} className="text-xs font-mono text-muted-foreground break-all">{file}</p>
                                      ))}
                                  </div>
                              </div>
                          ))}
                      </div>
                  </div>
              )}

              {/* --- ATTACHED VOLUMES (#203 Phase 1): annuals, and collected editions --- */}
              {isAdmin && seriesInfo.id && (
                  <>
                      <AttachedVolumesManager
                          seriesId={seriesInfo.id}
                          seriesName={seriesInfo.name}
                          kind="ANNUAL"
                          defaultProvider={seriesInfo.metadataSource}
                          unattachedAnnuals={downloadedIssues.filter(i => i.isAnnual && !i.attachedVolumeId).length}
                          onChanged={reloadIssues}
                      />
                      <AttachedVolumesManager
                          seriesId={seriesInfo.id}
                          seriesName={seriesInfo.name}
                          kind="SPECIAL"
                          defaultProvider={seriesInfo.metadataSource}
                          onChanged={reloadIssues}
                      />
                      <AttachedVolumesManager
                          seriesId={seriesInfo.id}
                          seriesName={seriesInfo.name}
                          kind="COLLECTED"
                          defaultProvider={seriesInfo.metadataSource}
                          onChanged={reloadIssues}
                      />
                  </>
              )}

              {/* #255: Specials read as their own section — never the run's "#1", never in its Missing
                  count or Request Missing. A missing one is requested under its own name. */}
              {(specials.length > 0 || missingSpecials.length > 0) && (
                  <div className="space-y-4 mb-8">
                      <div className="flex items-center justify-between border-b-2 border-border pb-4">
                          <h4 className="font-black flex items-center gap-2 text-xl text-foreground tracking-tight">
                              <Sparkles className="w-6 h-6 text-primary" /> Specials ({specials.length}{missingSpecials.length > 0 ? ` of ${specials.length + missingSpecials.length}` : ''})
                          </h4>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-4">
                          {[...specials, ...missingSpecials].map(book => {
                              const owned = !!book.fullPath;
                              const isRequesting = requestingIds.has(book.id);
                              const isRequested = requestedIds.has(book.id);
                              return (
                                  <div
                                      key={book.id}
                                      onClick={() => owned && setActiveIssue(book)}
                                      className={cn(
                                          "flex items-center gap-3 p-3 rounded-xl border bg-background shadow-sm transition-all",
                                          owned ? "cursor-pointer hover:border-primary/50" : "opacity-80",
                                          activeIssue?.id === book.id ? "border-primary ring-2 ring-primary/30" : "border-border"
                                      )}
                                  >
                                      <div className="w-12 h-[68px] shrink-0 rounded overflow-hidden bg-muted border border-border relative">
                                          {book.coverUrl
                                              ? <img loading="lazy" decoding="async" src={book.coverUrl} alt="" className="w-full h-full object-cover" onError={coverImgError(seriesInfo.cover)} />
                                              : null}
                                          {owned && <CollectedProgressBadge book={book as OwnedSeriesIssue} />}
                                      </div>
                                      <div className="min-w-0 flex-1">
                                          <p className="text-sm font-bold text-foreground truncate" title={book.name}>{book.name}</p>
                                          <p className="text-xs text-muted-foreground truncate">{laneLabel({ isSpecial: true, attachmentName: book.specialName })} #{book.number}</p>
                                          {/* A Special kept as its own series (#239) lives in that series. */}
                                          {book.retainedSeries && (
                                              <Link
                                                  href={`/library/series?path=${encodeURIComponent(book.retainedSeries.folderPath)}`}
                                                  onClick={(e) => e.stopPropagation()}
                                                  className="text-xs text-muted-foreground underline-offset-2 hover:underline block truncate"
                                              >
                                                  In {book.retainedSeries.name}
                                              </Link>
                                          )}
                                      </div>
                                      {owned && <CollectedReadButton book={book as OwnedSeriesIssue} seriesFolder={book.retainedSeries?.folderPath || folderPath || ''} />}
                                      {!owned && canRequest && (
                                          <Button
                                              size="sm"
                                              variant="outline"
                                              className="h-8 px-2 text-[10px] font-black uppercase tracking-wider shrink-0 border-primary/30 text-primary hover:bg-primary/10"
                                              disabled={isRequesting || isRequested}
                                              onClick={(e) => { e.stopPropagation(); handleRequestMissing(book); }}
                                          >
                                              {isRequesting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : (isRequested ? 'Requested' : 'Request')}
                                          </Button>
                                      )}
                                  </div>
                              );
                          })}
                      </div>
                  </div>
              )}

              {/* Collected editions read as their own shelves — never mixed into the run, and never
                  counted among it (a trade reprints issues you may already own). #257: one shelf per
                  edition (TPB, HC, Omnibus, GN), so two editions' "Vol. 1" never look alike. */}
              {groupCollectedShelves([...collectedEditions, ...missingCollectedEditions], seriesInfo.name || '').map(shelf => {
                  const ownedCount = shelf.books.filter(b => !!b.fullPath).length;
                  return (
                  <div key={shelf.key} className="space-y-4 mb-8" data-testid="collected-shelf">
                      <div className="flex items-center justify-between border-b-2 border-border pb-4">
                          <h4 className="font-black flex items-center gap-2 text-xl text-foreground tracking-tight">
                              <BookMarked className="w-6 h-6 text-primary" /> {shelf.title} ({ownedCount}{ownedCount < shelf.books.length ? ` of ${shelf.books.length}` : ''})
                              {shelf.name && shelf.title.toLowerCase() !== shelf.format.toLowerCase() && (
                                  <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full border border-primary/30 text-primary">{shelf.format}</span>
                              )}
                          </h4>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-4">
                          {shelf.books.map(book => {
                              const owned = !!book.fullPath;
                              const isRequesting = requestingIds.has(book.id);
                              const isRequested = requestedIds.has(book.id);
                              return (
                                  <div
                                      key={book.id}
                                      onClick={() => owned && setActiveIssue(book)}
                                      className={cn(
                                          "flex items-center gap-3 p-3 rounded-xl border bg-background shadow-sm transition-all",
                                          owned ? "cursor-pointer hover:border-primary/50" : "opacity-80",
                                          activeIssue?.id === book.id ? "border-primary ring-2 ring-primary/30" : "border-border"
                                      )}
                                  >
                                      <div className="w-12 h-[68px] shrink-0 rounded overflow-hidden bg-muted border border-border relative">
                                          {book.coverUrl
                                              ? <img loading="lazy" decoding="async" src={book.coverUrl} alt="" className="w-full h-full object-cover" onError={coverImgError(seriesInfo.cover)} />
                                              : null}
                                          {owned && <CollectedProgressBadge book={book as OwnedSeriesIssue} />}
                                      </div>
                                      <div className="min-w-0 flex-1">
                                          <p className="text-sm font-bold text-foreground truncate" title={book.name}>{book.name}</p>
                                          <p className="text-xs text-muted-foreground">Vol. {book.number}</p>
                                          {/* #239: a book of a volume kept as its own series lives in that series. */}
                                          {book.retainedSeries && (
                                              <Link
                                                  href={`/library/series?path=${encodeURIComponent(book.retainedSeries.folderPath)}`}
                                                  onClick={(e) => e.stopPropagation()}
                                                  className="text-xs text-muted-foreground underline-offset-2 hover:underline block truncate"
                                              >
                                                  In {book.retainedSeries.name}
                                              </Link>
                                          )}
                                          {/* #203 COLLECTED coverage: which run issues this book reprints. Admins edit it in place. */}
                                          <CoverageField
                                              issueId={book.id}
                                              bookLabel={book.name || `Vol. ${book.number}`}
                                              value={book.coversIssues ?? null}
                                              canEdit={isAdmin}
                                              onSaved={(next) => handleCoverageSaved(book.id, next)}
                                              className="mt-1"
                                          />
                                      </div>
                                      {/* #215: an owned collection reads like any issue — straight into the reader. */}
                                      {owned && <CollectedReadButton book={book as OwnedSeriesIssue} seriesFolder={book.retainedSeries?.folderPath || folderPath || ''} />}
                                      {/* Collections sit outside the run's missing-issue math, so they
                                          need their own way to be asked for — searched by the book's
                                          own title, never as "{Series} #N". */}
                                      {!owned && canRequest && (
                                          <Button
                                              size="sm"
                                              variant="outline"
                                              className="h-8 px-2 text-[10px] font-black uppercase tracking-wider shrink-0 border-primary/30 text-primary hover:bg-primary/10"
                                              disabled={isRequesting || isRequested}
                                              onClick={(e) => { e.stopPropagation(); handleRequestMissing(book); }}
                                          >
                                              {isRequesting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : (isRequested ? 'Requested' : 'Request')}
                                          </Button>
                                      )}
                                  </div>
                              );
                          })}
                      </div>
                  </div>
                  );
              })}

              {/* --- DOWNLOADED ISSUES SECTION --- */}
              <div className="space-y-6">
                  <div className="flex items-center justify-between border-b-2 border-border pb-4">
                      <h4 className="font-black flex items-center gap-2 text-xl text-foreground tracking-tight"><Layers className="w-6 h-6 text-primary"/> Downloaded Issues ({downloadedIssues.length})</h4>
                      <div className="flex items-center gap-2 shrink-0">
                      <IssueSortControl value={sortMode} onChange={changeSortMode} />
                      {canDownload && downloadedIssues.some(i => i.fullPath) && (
                          <Button
                              size="sm"
                              variant="secondary"
                              className="h-8 px-3 text-xs font-bold bg-muted hover:bg-muted/80 text-foreground border border-border"
                              onClick={handleDownloadSeries}
                              disabled={seriesDownloadProgress !== null || isSelectionMode}
                          >
                              {seriesDownloadProgress !== null
                                  ? (<><Loader2 className="w-4 h-4 sm:mr-1 animate-spin" /><span className="hidden sm:inline">Downloading {seriesDownloadProgress}/{downloadedIssues.filter(i => i.fullPath).length}</span></>)
                                  : (<><Download className="w-4 h-4 sm:mr-1" /><span className="hidden sm:inline">Download Series</span></>)}
                          </Button>
                      )}
                      <div className="flex items-center gap-1 border border-border rounded-md p-1 bg-background shadow-sm shrink-0">
                          <Button variant={isSelectionMode ? "secondary" : "ghost"} size="sm" className="h-8 px-2 text-xs font-bold" onClick={() => { setIsSelectionMode(!isSelectionMode); setSelectedIssues(new Set()); }}>
                              {isSelectionMode ? <Square className="w-4 h-4 sm:mr-1" /> : <CheckSquare className="w-4 h-4 sm:mr-1" />}
                              <span className="hidden sm:inline">{isSelectionMode ? "Cancel" : "Select"}</span>
                          </Button>
                          <div className="w-px h-4 bg-border mx-1" />
                          <Button variant={viewMode === 'grid' ? "secondary" : "ghost"} size="icon" className="h-8 w-8 sm:h-7 sm:w-7" onClick={() => toggleViewMode('grid')}><LayoutGrid className="w-4 h-4" /></Button>
                          <Button variant={viewMode === 'list' ? "secondary" : "ghost"} size="icon" className="h-8 w-8 sm:h-7 sm:w-7" onClick={() => toggleViewMode('list')}><List className="w-4 h-4" /></Button>
                      </div>
                      </div>
                  </div>

                  {viewMode === 'grid' ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-6 pb-4">
                          {sortedDownloaded.map((issue) => {
                              const isSelected = activeIssue?.id === issue.id || selectedIssues.has(issue.id);
                              const isRead = issue.isRead || (issue.readProgress || 0) >= 100;
                              return (
                                  <div 
                                    key={issue.id} 
                                    onClick={() => {
                                        if (isSelectionMode) {
                                            const next = new Set(selectedIssues);
                                            if (next.has(issue.id)) next.delete(issue.id);
                                            else next.add(issue.id);
                                            setSelectedIssues(next);
                                        } else {
                                            setActiveIssue(issue);
                                        }
                                    }}
                                    className={cn("flex gap-4 p-4 bg-background border-2 rounded-xl shadow-sm relative overflow-hidden transition-all cursor-pointer", isSelected ? (isSelectionMode ? 'border-primary ring-2 ring-primary/20 scale-[0.98]' : 'border-primary ring-4 ring-primary/10') : 'border-border hover:border-primary/50')}
                                  >
                                    {isSelectionMode && (
                                       <div className="absolute top-2 left-2 z-40 bg-black/50 backdrop-blur-sm rounded p-1 pointer-events-none">
                                           {selectedIssues.has(issue.id) ? <CheckSquare className="w-5 h-5 text-primary" /> : <Square className="w-5 h-5 text-white/80" />}
                                       </div>
                                    )}
                                    <div className="w-20 h-28 shrink-0 rounded-md overflow-hidden bg-muted border border-border relative">
                                      {issue.coverUrl || seriesInfo.cover ? <img loading="lazy" decoding="async" src={(issue.coverUrl || seriesInfo.cover)!} onError={coverImgError(seriesInfo.cover)} className={cn("w-full h-full object-cover", isRead && "opacity-60")} alt="" /> : <ImageIcon className="w-8 h-8 m-auto mt-10 text-muted-foreground/50" />}
                                      <div className="absolute top-1 right-1 z-10">{isRead ? <Badge className="bg-green-600 border-0 text-[9px] px-1 h-4"><Check className="w-3 h-3"/></Badge> : issue.readProgress > 0 ? <Badge className="bg-primary border-0 text-primary-foreground text-[9px] px-1 h-4">{Math.round(issue.readProgress)}%</Badge> : null}</div>
                                      {issue.readProgress > 0 && !isRead && <div className="absolute bottom-0 left-0 right-0 h-1.5 bg-black/50"><div className="h-full bg-primary" style={{ width: `${issue.readProgress}%` }} /></div>}
                                    </div>
                                    <div className="flex flex-col justify-between flex-1 py-1 min-w-0">
                                      <div><h5 className={cn("font-bold text-base line-clamp-2 leading-tight", isRead ? 'text-muted-foreground' : 'text-foreground')}>{issue.name}</h5>{issue.parsedNum !== null && <span className="text-[10px] mt-1 font-black text-muted-foreground uppercase tracking-widest">{laneLabel(issue)} #{issue.parsedNum}</span>}</div>
                                      <div className="flex flex-wrap items-center gap-1.5 mt-3">
                                        <Button size="sm" variant={isSelected && !isSelectionMode ? "default" : "outline"} className="flex-1 font-bold shadow-md min-w-[70px]" asChild onClick={(e) => { if (isSelectionMode) { e.preventDefault(); } else { e.stopPropagation(); } }}>
                                            <Link href={`/reader?path=${encodeURIComponent(issue.fullPath)}&series=${encodeURIComponent(folderPath || '')}`}>
                                                {getReadButtonLabel(issue)}
                                            </Link>
                                        </Button>

                                        {!isSelectionMode && (
                                            <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-foreground hover:bg-muted shrink-0" onClick={(e) => { e.stopPropagation(); handleToggleRead(issue, !isRead); }} title={isRead ? "Mark Unread" : "Mark Read"}>
                                                {isRead ? <EyeOff className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />}
                                            </Button>
                                        )}

                                        {canDownload && !isSelectionMode && (
                                            <Button size="icon-sm" variant="secondary" className="shrink-0" asChild onClick={(e) => e.stopPropagation()}>
                                                <a href={`/api/library/download?path=${encodeURIComponent(issue.fullPath)}`} download>
                                                    <Download className="w-4 h-4" />
                                                </a>
                                            </Button>
                                        )}

                                        {isAdmin && !isSelectionMode && (
                                            <Button size="icon-sm" variant="ghost" className="text-red-500 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-900/20 shrink-0" onClick={(e) => { e.stopPropagation(); setIssueToDelete(issue); setDeleteIssueModalOpen(true); }}>
                                                <Trash2 className="w-4 h-4" />
                                            </Button>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                );
                          })}
                      </div>
                  ) : (
                      <div className="border border-border rounded-lg overflow-hidden bg-background shadow-sm mt-4">
                          <div className="overflow-x-auto">
                              <table className="w-full text-sm text-left">
                                  <thead className="text-xs text-muted-foreground uppercase bg-muted/50 border-b border-border">
                                      <tr>
                                          {isSelectionMode && <th className="w-12 px-4 py-3 text-center">Select</th>}
                                          <th className="w-16 px-4 py-3 text-center">Cover</th>
                                          <th className="px-4 py-3">Issue</th>
                                          <th className="px-4 py-3 text-center">Progress</th>
                                          <th className="px-4 py-3 text-right">Actions</th>
                                      </tr>
                                  </thead>
                                  <tbody className="divide-y divide-border">
                                      {sortedDownloaded.map((issue) => {
                                          const isSelected = activeIssue?.id === issue.id || selectedIssues.has(issue.id);
                                          const isRead = issue.isRead || (issue.readProgress || 0) >= 100;
                                          return (
                                              <tr 
                                                key={issue.id} 
                                                onClick={() => {
                                                    if (isSelectionMode) {
                                                        const next = new Set(selectedIssues);
                                                        if (next.has(issue.id)) next.delete(issue.id);
                                                        else next.add(issue.id);
                                                        setSelectedIssues(next);
                                                    } else {
                                                        setActiveIssue(issue);
                                                    }
                                                }} 
                                                className={cn("cursor-pointer transition-colors", isSelected ? (isSelectionMode ? 'bg-primary/10' : 'bg-muted/50') : 'hover:bg-muted/50')}
                                              >
                                                  {isSelectionMode && (
                                                      <td className="px-4 py-3 text-center">
                                                          {selectedIssues.has(issue.id) ? <CheckSquare className="w-5 h-5 text-primary mx-auto" /> : <Square className="w-5 h-5 text-muted-foreground mx-auto" />}
                                                      </td>
                                                  )}
                                                  <td className="px-4 py-2">
                                                      <div className="w-10 h-14 bg-muted rounded overflow-hidden flex items-center justify-center shrink-0 border border-border relative">
                                                          {issue.coverUrl || seriesInfo.cover ? <img loading="lazy" decoding="async" src={(issue.coverUrl || seriesInfo.cover)!} onError={coverImgError(seriesInfo.cover)} className={cn("w-full h-full object-cover", isRead && "opacity-60")} alt="" /> : <ImageIcon className="w-4 h-4 text-muted-foreground/50" />}
                                                          {isRead && <div className="absolute inset-0 flex items-center justify-center bg-green-500/20 z-20"><Check className="w-4 h-4 text-green-500 font-bold"/></div>}
                                                      </div>
                                                  </td>
                                                  <td className="px-4 py-3 font-bold">
                                                      <div className={cn("line-clamp-2 leading-tight", isRead ? 'text-muted-foreground' : 'text-foreground')}>{issue.name}</div>
                                                      {issue.parsedNum !== null && <div className="text-[10px] mt-1 font-black text-muted-foreground uppercase tracking-widest">{laneLabel(issue)} #{issue.parsedNum}</div>}
                                                  </td>
                                                  <td className="px-4 py-3 text-center">
                                                      {isRead ? <Badge className="bg-green-600 border-0 text-[9px] px-1 h-4"><Check className="w-3 h-3 mr-1"/> Read</Badge> : issue.readProgress > 0 ? <Badge className="bg-primary border-0 text-primary-foreground text-[9px] px-1 h-4">{Math.round(issue.readProgress)}%</Badge> : <span className="text-muted-foreground text-xs">-</span>}
                                                  </td>
                                                  <td className="px-4 py-3 text-right">
                                                      <div className="flex items-center justify-end gap-2">
                                                          {!isSelectionMode && (
                                                              <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-foreground hover:bg-muted shrink-0" onClick={(e) => { e.stopPropagation(); handleToggleRead(issue, !isRead); }} title={isRead ? "Mark Unread" : "Mark Read"}>
                                                                  {isRead ? <EyeOff className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />}
                                                              </Button>
                                                          )}
                                                          <Button size="sm" variant={isSelected && !isSelectionMode ? "default" : "outline"} className="font-bold shadow-md" asChild onClick={(e) => { if (isSelectionMode) { e.preventDefault(); } else { e.stopPropagation(); } }}>
                                                              <Link href={`/reader?path=${encodeURIComponent(issue.fullPath)}&series=${encodeURIComponent(folderPath || '')}`}>
                                                                  {getReadButtonLabel(issue)}
                                                              </Link>
                                                          </Button>
                                                          {canDownload && !isSelectionMode && <Button size="icon-sm" variant="secondary" className="shrink-0 hidden sm:flex" asChild onClick={(e) => e.stopPropagation()}><a href={`/api/library/download?path=${encodeURIComponent(issue.fullPath)}`} download><Download className="w-4 h-4" /></a></Button>}
                                                          {isAdmin && !isSelectionMode && (
                                                              <Button size="icon-sm" variant="ghost" className="text-red-500 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-900/20 shrink-0 hidden sm:flex" onClick={(e) => { e.stopPropagation(); setIssueToDelete(issue); setDeleteIssueModalOpen(true); }}>
                                                                  <Trash2 className="w-4 h-4" />
                                                              </Button>
                                                          )}
                                                      </div>
                                                  </td>
                                              </tr>
                                          )
                                      })}
                                  </tbody>
                              </table>
                          </div>
                      </div>
                  )}

                  {/* BULK SELECTION FLOATING BAR */}
                  {isSelectionMode && (
                      <div className="fixed bottom-6 left-1/2 -translate-x-1/2 bg-background text-foreground px-4 sm:px-6 py-3 rounded-full shadow-[0_10px_40px_-10px_rgba(0,0,0,0.5)] flex items-center gap-3 sm:gap-4 z-50 animate-in slide-in-from-bottom-8 border border-border w-[95%] sm:w-auto overflow-x-auto">
                          <Button variant="ghost" size="sm" className="h-10 sm:h-8 shrink-0 hover:bg-muted text-foreground font-medium" onClick={() => {
                              if (selectedIssues.size === downloadedIssues.length) setSelectedIssues(new Set());
                              else setSelectedIssues(new Set(downloadedIssues.map(i => i.id)));
                          }}>
                              {selectedIssues.size === downloadedIssues.length && downloadedIssues.length > 0 ? "Deselect All" : "Select All"}
                          </Button>
                          <div className="h-5 w-px bg-border shrink-0" />
                          <span className="font-black whitespace-nowrap min-w-[60px] sm:min-w-[100px] text-center text-sm sm:text-base shrink-0">{selectedIssues.size} Selected</span>
                          
                          <div className="flex gap-2 shrink-0">
                              <Button size="sm" variant="outline" className={cn("h-10 sm:h-8 shadow-sm font-bold transition-all", selectedIssues.size > 0 ? 'text-foreground hover:bg-muted' : 'bg-muted text-muted-foreground cursor-not-allowed border-border')} disabled={selectedIssues.size === 0 || isBulkProcessing} onClick={() => handleBulkProgress(true)}>
                                  {isBulkProcessing ? <Loader2 className="w-4 h-4 sm:mr-2 animate-spin" /> : <CheckCircle2 className="w-4 h-4 sm:mr-2" />} <span className="hidden sm:inline">Mark Read</span>
                              </Button>
                              <Button size="sm" variant="outline" className={cn("h-10 sm:h-8 shadow-sm font-bold transition-all", selectedIssues.size > 0 ? 'text-foreground hover:bg-muted' : 'bg-muted text-muted-foreground cursor-not-allowed border-border')} disabled={selectedIssues.size === 0 || isBulkProcessing} onClick={() => handleBulkProgress(false)}>
                                  {isBulkProcessing ? <Loader2 className="w-4 h-4 sm:mr-2 animate-spin" /> : <EyeOff className="w-4 h-4 sm:mr-2" />} <span className="hidden sm:inline">Mark Unread</span>
                              </Button>
                              
                              {isAdmin && (
                                  <Button size="sm" variant="outline" className={cn("h-10 sm:h-8 shadow-sm font-bold transition-all", selectedIssues.size > 0 ? 'text-foreground hover:bg-muted' : 'bg-muted text-muted-foreground cursor-not-allowed border-border')} disabled={selectedIssues.size === 0 || isBulkProcessing} onClick={() => {
                                      // Populate local state with the exact objects selected
                                      const itemsToEdit = downloadedIssues.filter(i => selectedIssues.has(i.id)).map(i => ({
                                          id: i.id, number: i.parsedNum?.toString() || "", name: i.name || "", releaseDate: i.releaseDate || ""
                                      }));
                                      setBulkEditData(itemsToEdit);
                                      setBulkEditModalOpen(true);
                                  }}>
                                      <Edit className="w-4 h-4 sm:mr-2" /> <span className="hidden sm:inline">Bulk Edit</span>
                                  </Button>
                              )}

                              {isAdmin && (
                                  <Button size="sm" variant="outline" className={cn("h-10 sm:h-8 shadow-sm font-bold transition-all", selectedIssues.size > 0 ? 'text-foreground hover:bg-muted' : 'bg-muted text-muted-foreground cursor-not-allowed border-border')} disabled={selectedIssues.size === 0 || isBulkProcessing} onClick={() => { setMoveTargetId(null); setMoveNewName(""); setMoveSearch(""); setMoveResults([]); setMoveDialogOpen(true); }} title="Move the selected issues to another series">
                                      <FolderInput className="w-4 h-4 sm:mr-2" /> <span className="hidden sm:inline">Move</span>
                                  </Button>
                              )}
                          </div>
                      </div>
                  )}
              </div>

              {/* --- MISSING ISSUES SECTION --- */}
              {seriesInfo.cvId && (
                  <div className="space-y-6 pt-4 border-t-2 border-border">
                      <h4 className="font-black flex items-center gap-2 text-xl text-muted-foreground opacity-80 tracking-tight"><CloudOff className="w-6 h-6"/> Missing Issues ({missingIssues.length})</h4>
                      
                      {missingIssues.length === 0 ? (
                          <div className="p-10 text-center border border-dashed border-green-200 bg-green-50/20 dark:border-green-900/30 dark:bg-green-900/10 rounded-2xl flex flex-col items-center justify-center transition-all hover:bg-green-50/30">
                              <CheckCircle2 className="w-10 h-10 text-green-500 mb-3" />
                              <p className="text-lg font-black text-green-800 dark:text-green-400 uppercase tracking-tight">Your collection is complete!</p>
                              <p className="text-sm text-green-700/70 dark:text-green-500/70 mt-1">All known issues are currently in your library.</p>
                              {coveredIssues.length > 0 && (
                                  <p className="text-xs text-green-700/70 dark:text-green-500/70 mt-1">{coveredIssues.length} of them only as part of a collected edition you own — listed below.</p>
                              )}
                          </div>
                      ) : viewMode === 'grid' ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-6 pb-10">
                              {sortedMissing.map((issue) => {
                                  const isRequesting = requestingIds.has(issue.id);
                                  const isAlreadyRequested = requestedIds.has(issue.id);
                                  return (
                                      <div key={issue.id} onClick={() => setActiveIssue(issue)} className="flex gap-4 p-4 bg-muted/30 border border-border/50 rounded-xl shadow-sm opacity-80 hover:opacity-100 transition-all cursor-pointer">
                                        <div className="w-20 h-28 shrink-0 rounded-md overflow-hidden bg-muted border border-border grayscale">{issue.coverUrl || seriesInfo.cover ? <img loading="lazy" decoding="async" src={(issue.coverUrl || seriesInfo.cover)!} onError={coverImgError(seriesInfo.cover)} className="w-full h-full object-cover" alt="" /> : <ImageIcon className="w-8 h-8 m-auto mt-10 text-muted-foreground/50" />}</div>
                                        <div className="flex flex-col justify-between flex-1 py-1 min-w-0">
                                            <div><h5 className="font-bold text-base line-clamp-2 text-foreground leading-tight">{issue.name}</h5><span className="text-[10px] mt-1 font-black text-muted-foreground uppercase tracking-widest">{laneLabel(issue)} #{issue.parsedNum}</span></div>
                                            <div className="flex flex-wrap items-center gap-2 mt-3">{isAlreadyRequested ? <Button size="sm" variant="secondary" disabled className="flex-1 h-9 bg-green-50 text-green-700 dark:bg-green-900/20 border-green-200 opacity-100 cursor-not-allowed"><Check className="w-4 h-4 mr-2"/> Queued</Button> : <Button size="sm" variant="outline" className="flex-1 h-9 font-black text-[10px] border-border hover:bg-muted uppercase tracking-wider min-w-[80px]" onClick={(e) => { e.stopPropagation(); handleRequestMissing(issue); }} disabled={isRequesting}>{isRequesting ? <Loader2 className="w-4 h-4 animate-spin mr-2"/> : <CloudDownload className="w-4 h-4 mr-2"/>}Request</Button>}</div>
                                        </div>
                                      </div>
                                  );
                              })}
                          </div>
                      ) : (
                          <div className="border border-border rounded-lg overflow-hidden bg-background shadow-sm mt-4 pb-10">
                              <div className="overflow-x-auto">
                                  <table className="w-full text-sm text-left">
                                      <thead className="text-xs text-muted-foreground uppercase bg-muted/50 border-b border-border">
                                          <tr>
                                              <th className="w-16 px-4 py-3 text-center">Cover</th>
                                              <th className="px-4 py-3">Issue</th>
                                              <th className="px-4 py-3 text-right">Actions</th>
                                          </tr>
                                      </thead>
                                      <tbody className="divide-y divide-border">
                                          {sortedMissing.map((issue) => {
                                              const isRequesting = requestingIds.has(issue.id);
                                              const isAlreadyRequested = requestedIds.has(issue.id);
                                              return (
                                                  <tr key={issue.id} onClick={() => setActiveIssue(issue)} className={cn("cursor-pointer transition-colors", requestingIds.has(issue.id) ? 'opacity-50' : 'hover:bg-muted/50')}>
                                                      <td className="px-4 py-2">
                                                          <div className="w-10 h-14 bg-muted rounded overflow-hidden flex items-center justify-center shrink-0 border border-border grayscale relative">
                                                              {issue.coverUrl || seriesInfo.cover ? <img loading="lazy" decoding="async" src={(issue.coverUrl || seriesInfo.cover)!} onError={coverImgError(seriesInfo.cover)} className="w-full h-full object-cover" alt="" /> : <ImageIcon className="w-4 h-4 text-muted-foreground/50" />}
                                                          </div>
                                                      </td>
                                                      <td className="px-4 py-3 font-bold">
                                                          <div className="line-clamp-2 leading-tight text-foreground">{issue.name}</div>
                                                          {issue.parsedNum !== null && <div className="text-[10px] mt-1 font-black text-muted-foreground uppercase tracking-widest">{laneLabel(issue)} #{issue.parsedNum}</div>}
                                                      </td>
                                                      <td className="px-4 py-3 text-right">
                                                          {isAlreadyRequested ? (
                                                              <Button size="sm" variant="secondary" disabled className="h-8 bg-green-50 text-green-700 dark:bg-green-900/20 border-green-200 opacity-100 cursor-not-allowed">
                                                                  <Check className="w-3.5 h-3.5 mr-1"/> Requested
                                                              </Button>
                                                          ) : (
                                                              <Button size="sm" variant="outline" className="h-8 font-bold border-border hover:bg-muted text-[10px] uppercase tracking-wider" onClick={(e) => { e.stopPropagation(); handleRequestMissing(issue); }} disabled={isRequesting}>
                                                                  {isRequesting ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1"/> : <CloudDownload className="w-3.5 h-3.5 mr-1"/>} Request
                                                              </Button>
                                                          )}
                                                      </td>
                                                  </tr>
                                              )
                                          })}
                                      </tbody>
                                  </table>
                              </div>
                          </div>
                      )}
                  </div>
              )}

              {/* #203 COLLECTED coverage: the singles an owned collection reprints — not missing, not on disk. */}
              {seriesInfo.cvId && (
                  <CoveredIssuesSection
                      issues={coveredIssues}
                      seriesName={seriesInfo.name}
                      seriesCover={seriesInfo.cover}
                      canRequest={!!canRequest}
                      requestingIds={requestingIds}
                      requestedIds={requestedIds}
                      onRequest={(issue) => { void handleRequestMissing(issue); }}
                      onSelect={(issue) => setActiveIssue(issue)}
                  />
              )}
          </div>
        </div>
      )}

      {/* --- DIALOGS --- */}

      {/* A re-match whose folder another series already owns: attach as a collected edition, or a folder name of its own. */}
      <FolderCollisionDialog
          open={!!collisionPrompt}
          collision={collisionPrompt?.collision ?? null}
          busy={isMatching}
          onCancel={() => { if (!isMatching) setCollisionPrompt(null); }}
          onResolve={(resolution) => { if (collisionPrompt) void handleMatch(collisionPrompt.item, resolution); }}
      />

      {/* Admin: move the selected issues to another series (fixes mis-filed/merged issues) */}
      <Dialog open={moveDialogOpen} onOpenChange={(o) => { setMoveDialogOpen(o); if (!o) { setMoveSearch(""); setMoveResults([]); setMoveTargetId(null); setMoveNewName(""); } }}>
          <DialogContent className="sm:max-w-lg bg-background border-border">
              <DialogHeader>
                  <DialogTitle>Move {selectedIssues.size} issue{selectedIssues.size === 1 ? '' : 's'} to another series</DialogTitle>
                  <DialogDescription>Re-file mis-matched issues. The files are relocated into the destination series folder on disk.</DialogDescription>
              </DialogHeader>

              <div className="space-y-4 py-2">
                  <div>
                      <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Pick an existing series</Label>
                      <div className="relative mt-1">
                          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                          <Input value={moveSearch} onChange={(e) => { setMoveSearch(e.target.value); setMoveTargetId(null); }} placeholder="Search series by title…" className="pl-9 bg-muted/50 border-border" />
                      </div>
                      {moveResults.length > 0 && (
                          <div className="mt-2 max-h-48 overflow-y-auto rounded-lg border border-border divide-y divide-border">
                              {moveResults.map((s) => (
                                  <button key={s.id} type="button" onClick={() => { setMoveTargetId(s.id); setMoveNewName(""); }} className={cn("w-full text-left px-3 py-2 text-sm transition-colors", moveTargetId === s.id ? 'bg-primary/10 text-primary font-bold' : 'hover:bg-muted')}>
                                      {s.name}{s.year ? <span className="text-muted-foreground"> ({s.year})</span> : null}
                                  </button>
                              ))}
                          </div>
                      )}
                  </div>

                  <div className="flex items-center gap-2 text-[11px] uppercase tracking-widest text-muted-foreground/60 font-black">
                      <div className="h-px flex-1 bg-border" /> or <div className="h-px flex-1 bg-border" />
                  </div>

                  <div>
                      <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Create a new series</Label>
                      <Input value={moveNewName} onChange={(e) => { setMoveNewName(e.target.value); if (e.target.value) setMoveTargetId(null); }} placeholder="New series name…" className="mt-1 bg-muted/50 border-border" />
                      <p className="text-[11px] text-muted-foreground mt-1">Creates an unmatched series you can then match in the Smart Matcher.</p>
                  </div>
              </div>

              <DialogFooter className="gap-2">
                  <Button variant="outline" onClick={() => setMoveDialogOpen(false)} className="border-border">Cancel</Button>
                  <Button onClick={handleMoveIssues} disabled={isMoving || (!moveTargetId && !moveNewName.trim())} className="bg-primary text-primary-foreground font-bold hover:bg-primary/90">
                      {isMoving ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <FolderInput className="w-4 h-4 mr-2" />} Move
                  </Button>
              </DialogFooter>
          </DialogContent>
      </Dialog>

      <Dialog open={matchModalOpen} onOpenChange={setMatchModalOpen}>
          <DialogContent className="sm:max-w-4xl max-h-[85vh] flex flex-col bg-background border-border">
              <DialogHeader><DialogTitle>Match Series</DialogTitle></DialogHeader>
              
              {/* --- NEW: Hide dropdown if Metron isn't configured, but keep the search bar functioning perfectly --- */}
              <form onSubmit={(e) => performSearch(e, false)} className="flex flex-wrap gap-2">
                {metronConfigured && (
                    <Select value={searchProvider} onValueChange={setSearchProvider}>
                        <SelectTrigger className="w-[140px] bg-background border-border shrink-0">
                            <SelectValue placeholder="Source" />
                        </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="COMICVINE">ComicVine</SelectItem>
                        <SelectItem value="METRON">Metron.Cloud</SelectItem>
                    </SelectContent>
                </Select>
              )}
              <Input placeholder="Search..." value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} className="bg-background border-border w-full flex-1" />
  
              <Select value={matchSort} onValueChange={setMatchSort}>
                <SelectTrigger className="w-[140px] bg-background border-border shrink-0">
                    <SelectValue placeholder="Sort By" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="relevance">Relevance</SelectItem>
                            <SelectItem value="year_desc">Newest Year</SelectItem>
                            <SelectItem value="year_asc">Oldest Year</SelectItem>
                            <SelectItem value="name_asc">Name (A-Z)</SelectItem>
                            <SelectItem value="name_desc">Name (Z-A)</SelectItem>
                            <SelectItem value="issues_desc">Most Issues</SelectItem>
                        </SelectContent>
                    </Select>
  
                    <Button type="submit" disabled={isSearching}><Search className="w-4 h-4" /></Button>
              </form>
              
              <div className="flex-1 overflow-y-auto mt-4 pb-4 px-1">
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                      {sortedMatchResults.map((item) => (
                          <div key={item.id} className="cursor-pointer space-y-2 group flex flex-col" onClick={() => handleMatch(item)}>
                              <div className="aspect-[2/3] bg-muted rounded-lg overflow-hidden border border-border relative shadow-sm">
                                  {item.image && <img src={getImageUrl(item.image) || ""} className="object-cover w-full h-full" alt="" />}
                                  <div className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                                      <Button size="sm" className="font-bold shadow-md" disabled={isMatching}>
                                          {isMatching ? <Loader2 className="animate-spin w-4 h-4" /> : "Select"}
                                      </Button>
                                  </div>
                              </div>
                              <div className="flex flex-col items-center text-center px-1">
                                  <h4 className="text-xs font-black line-clamp-1 text-foreground" title={item.name}>{item.name}</h4>
                                  <span className="text-[10px] font-bold text-muted-foreground line-clamp-1" title={item.publisher}>{item.publisher || "Unknown"}</span>
                                  <span className="text-[9px] font-bold text-muted-foreground uppercase tracking-wider mt-0.5">
                                      {item.year || "????"} • {item.count || 0} Issues
                                  </span>
                              </div>
                          </div>
                      ))}
                  </div>

                  {hasMoreSearch && (
                      <div className="mt-8 mb-4 flex justify-center">
                          <Button 
                              variant="secondary" 
                              onClick={() => performSearch(undefined, true)} 
                              disabled={isSearchingMore}
                              className="font-bold shadow-sm"
                          >
                              {isSearchingMore ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                              Load More Results
                          </Button>
                      </div>
                  )}

              </div>
              </DialogContent>
      </Dialog>
      
          <Dialog open={renameModalOpen} onOpenChange={setRenameModalOpen}>
          <DialogContent className="sm:max-w-[700px] bg-background border-border">
              <DialogHeader>
                  <DialogTitle className="flex items-center gap-2">
                      <FolderSearch className="w-5 h-5 text-primary" /> Standardize File Names
                  </DialogTitle>
                  <DialogDescription>
                      This will physically move and rename the files on your hard drive to match your selected naming conventions.
                      <br/><br/>
                      <span className="text-[11px] font-mono opacity-80">Available tags: {"{Publisher}"}, {"{Imprint}"}, {"{Series}"}, {"{VolumeYear}"}, {"{IssueYear}"}, {"{Issue}"}</span>
                  </DialogDescription>
              </DialogHeader>
              
              <div className="py-4 space-y-6">
                  {/* Dropdowns */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div className="space-y-2">
                          <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Series Folder Format</Label>
                          <Input 
                              value={folderPattern} 
                              onChange={(e) => setFolderPattern(e.target.value)}
                              className="bg-background border-border h-12 sm:h-10 font-mono text-sm"
                          />
                      </div>

                      <div className="space-y-2">
                          <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">File Naming Convention</Label>
                          <Input 
                              value={filePattern} 
                              onChange={(e) => setFilePattern(e.target.value)}
                              className="bg-background border-border h-12 sm:h-10 font-mono text-sm"
                          />
                      </div>
                  </div>

                  {/* Real-time Preview Table */}
                  <div className="space-y-2">
                      <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Path Preview (Sample)</Label>
                      <div className="border border-border rounded-lg overflow-hidden bg-muted/20">
                          {isLoadingPreview ? (
                              <div className="flex flex-col items-center justify-center p-8 text-muted-foreground">
                                  <Loader2 className="w-6 h-6 animate-spin mb-2" />
                                  <span className="text-sm font-medium">Generating preview...</span>
                              </div>
                          ) : renamePreviews.length === 0 ? (
                              <div className="p-8 text-center text-sm text-muted-foreground italic">
                                  No downloaded files found for the selected series.
                              </div>
                          ) : (
                              <div className="max-h-[250px] overflow-y-auto">
                                  <table className="w-full text-xs text-left">
                                      <thead className="bg-muted sticky top-0 border-b border-border shadow-sm">
                                          <tr>
                                              <th className="px-3 py-2 font-semibold">Current Physical Path</th>
                                              <th className="px-3 py-2 font-semibold text-primary">New Proposed Path</th>
                                          </tr>
                                      </thead>
                                      <tbody className="divide-y divide-border/50">
                                          {renamePreviews.map((preview, i) => (
                                              <tr key={i} className="hover:bg-muted/30 transition-colors">
                                                  <td className="px-3 py-2 text-red-500/80 break-all font-mono align-top">
                                                      {preview.oldPath}
                                                  </td>
                                                  <td className="px-3 py-2 text-green-500/90 break-all font-mono font-medium align-top">
                                                      {preview.newPath}
                                                  </td>
                                              </tr>
                                          ))}
                                      </tbody>
                                  </table>
                              </div>
                          )}
                      </div>
                  </div>
              </div>

              <DialogFooter>
                  <Button variant="outline" onClick={() => setRenameModalOpen(false)} disabled={isBulkProcessing}>Cancel</Button>
                  <Button className="bg-primary font-bold hover:bg-primary/90 text-primary-foreground" onClick={handleRenameSave} disabled={isBulkProcessing || isLoadingPreview || renamePreviews.length === 0}>
                      {isBulkProcessing ? <Loader2 className="animate-spin mr-2" /> : "Standardize Files"}
                  </Button>
              </DialogFooter>
          </DialogContent>
      </Dialog>

      <Dialog open={editModalOpen} onOpenChange={setEditModalOpen}>
          <DialogContent className="sm:max-w-[520px] w-[95%] max-h-[90vh] overflow-y-auto bg-background border-border">
              <DialogHeader><DialogTitle>Edit Series Info</DialogTitle></DialogHeader>
              <div className="grid gap-4 py-4">
                  <div className="grid gap-2"><Label>Source Folder Path</Label><div className="flex gap-2"><Input readOnly value={seriesInfo.path || folderPath!} className="bg-muted border-border text-xs truncate text-muted-foreground" /><Button variant="secondary" size="icon" onClick={copyToClipboard} className="border border-border hover:bg-muted">{copied ? <Check className="w-4 h-4 text-green-500" /> : <Copy className="w-4 h-4" />}</Button></div></div>
                  <div className="grid gap-2">
    <Label htmlFor="cvId">
        {seriesInfo.metadataSource === 'METRON' ? 'Metron ID' : 'ComicVine ID'}
    </Label>
    <Input 
        id="cvId" 
        type="text" // Changed from number in case of string IDs
        value={editForm.cvId || ""} 
        onChange={e => setEditForm({...editForm, cvId: e.target.value})} 
        className="bg-background border-border h-12 sm:h-10 text-lg" 
    />
</div>
                  <div className="grid gap-2"><Label>Publisher</Label><Input value={editForm.publisher} onChange={(e) => setEditForm({...editForm, publisher: e.target.value})} className="bg-background border-border" /></div>
                  <div className="grid gap-2"><Label>Series Name</Label><Input value={editForm.name} onChange={(e) => setEditForm({...editForm, name: e.target.value})} className="bg-background border-border" /></div>
                  <div className="grid gap-2"><Label>Year</Label><Input value={editForm.year} onChange={(e) => setEditForm({...editForm, year: e.target.value})} className="bg-background border-border" /></div>
                  
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div className="grid gap-2">
                          <Label>Status</Label>
                          <Select value={editForm.status} onValueChange={(v) => setEditForm({...editForm, status: v})}>
                              <SelectTrigger className="bg-background border-border h-12 sm:h-10">
                                  <SelectValue placeholder="Ongoing" />
                              </SelectTrigger>
                              <SelectContent className="bg-popover border-border">
                                  <SelectItem value="Ongoing">Ongoing</SelectItem>
                                  <SelectItem value="Ended">Ended</SelectItem>
                              </SelectContent>
                          </Select>
                      </div>
                      <div className="grid gap-2">
                          <Label>Book Type</Label>
                          <Select value={editForm.bookType} onValueChange={(v) => setEditForm({...editForm, bookType: v})}>
                              <SelectTrigger aria-label="Book Type" className="bg-background border-border h-12 sm:h-10">
                                  <SelectValue placeholder="Automatic" />
                              </SelectTrigger>
                              <SelectContent className="bg-popover border-border">
                                  <SelectItem value="AUTO">
                                      {seriesInfo.bookTypeSource === 'ADMIN'
                                          ? 'Automatic (let the files and Metron decide)'
                                          : `Automatic (${seriesInfo.bookType ? BOOK_TYPE_LABELS[seriesInfo.bookType] ?? seriesInfo.bookType : 'not detected'})`}
                                  </SelectItem>
                                  <SelectItem value="Print">Print (Standard Series)</SelectItem>
                                  <SelectItem value="OneShot">One-Shot</SelectItem>
                                  <SelectItem value="TPB">Trade Paperback</SelectItem>
                                  <SelectItem value="GN">Graphic Novel</SelectItem>
                              </SelectContent>
                          </Select>
                      </div>
                  </div>
                  
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-2">
                      <div className="flex items-center gap-2 bg-muted p-3 rounded-lg border border-border">
                          <Switch id="monitored" checked={editForm.monitored} onCheckedChange={v => setEditForm({...editForm, monitored: v})} />
                          <Label htmlFor="monitored" className="cursor-pointer">Monitor Series</Label>
                      </div>
                      <div className="flex items-center gap-2 bg-muted p-3 rounded-lg border border-border">
                          <Switch id="isManga" checked={editForm.isManga} onCheckedChange={v => setEditForm({...editForm, isManga: v})} />
                          <Label htmlFor="isManga" className="cursor-pointer">Flag as Manga</Label>
                      </div>
                  </div>
                  {editForm.isManga && (
                      <div className="grid gap-2">
                          <Label>Manga Type</Label>
                          <Select value={editForm.mangaType} onValueChange={(v) => setEditForm({...editForm, mangaType: v})}>
                              <SelectTrigger aria-label="Manga Type" className="bg-background border-border h-12 sm:h-10">
                                  <SelectValue placeholder="Automatic" />
                              </SelectTrigger>
                              <SelectContent className="bg-popover border-border">
                                  <SelectItem value="AUTO">{automaticMangaLabel(seriesInfo)}</SelectItem>
                                  {MANGA_TYPES.map(t => <SelectItem key={t} value={t}>{MANGA_TYPE_LABELS[t]}</SelectItem>)}
                              </SelectContent>
                          </Select>
                          <p className="text-[11px] text-muted-foreground leading-snug">The reading direction in the reader and Komga apps, and the files&apos; ComicInfo. A reader setting you saved for this series still wins.</p>
                      </div>
                  )}
                  {editForm.isManga && seriesInfo.isManga && seriesInfo.id && (
                      <MangaLinkPicker
                          seriesId={seriesInfo.id}
                          seriesName={seriesInfo.name}
                          linkedTitle={seriesInfo.mangaInfo?.title ?? null}
                          linkBy={seriesInfo.mangaLinkBy ?? null}
                      />
                  )}

                  <Button variant="secondary" className="w-full border border-border hover:bg-muted font-semibold mt-1 h-auto py-2.5 whitespace-normal leading-snug text-center" onClick={() => { setEditModalOpen(false); setMetaMode('series'); setMetaModalOpen(true); }}>
                      <Tags className="w-4 h-4 mr-2 shrink-0" /> Edit Metadata (Description, Universe, Series Group)
                  </Button>
              </div>
              <div className="flex justify-end gap-2"><Button variant="outline" onClick={() => setEditModalOpen(false)} className="border-border hover:bg-muted">Cancel</Button><Button className="bg-primary font-bold hover:bg-primary/90 text-primary-foreground" onClick={handleManualEditSave} disabled={isSavingEdit}>{isSavingEdit ? <Loader2 className="animate-spin mr-2" /> : "Save Changes"}</Button></div>
          </DialogContent>
      </Dialog>

      {/* Issue #189 follow-up: confirm a picked issue cover + choose whether to embed it into the archive. */}
      <Dialog open={!!pendingIssueCover} onOpenChange={(open) => { if (!open) setPendingIssueCover(null); }}>
          <DialogContent className="sm:max-w-[420px]">
              <DialogHeader>
                  <DialogTitle>Set Issue Cover</DialogTitle>
                  <DialogDescription>This cover applies to {activeIssue?.name || 'the selected issue'} and is locked against metadata syncs.</DialogDescription>
              </DialogHeader>
              <div className="flex gap-4 items-start">
                  <div className="w-28 aspect-[2/3] shrink-0 rounded-md overflow-hidden border border-border bg-muted">
                      {pendingIssueCover && <img src={pendingIssueCover} alt="Cover preview" className="w-full h-full object-cover" />}
                  </div>
                  <div className="flex-1 space-y-3">
                      <label className={`flex items-start gap-2.5 ${activeIssue?.fullPath && !activeIsEpub ? 'cursor-pointer' : 'opacity-60'}`}>
                          <Switch
                              checked={embedCoverInArchive && !!activeIssue?.fullPath && !activeIsEpub}
                              onCheckedChange={(c) => setEmbedCoverInArchive(!!c)}
                              disabled={!activeIssue?.fullPath || activeIsEpub}
                          />
                          <span className="text-sm leading-snug">
                              <span className="font-medium block">Also embed as the first page of the archive</span>
                              <span className="text-muted-foreground text-xs block mt-0.5">
                                  {activeIsEpub
                                      ? 'This issue is an EPUB, and Omnibus doesn\'t insert pages into an EPUB, so the cover will be display-only.'
                                      : activeIssue?.fullPath
                                      ? 'Bakes the image into the file as page 1 so external readers and OPDS see it too. Existing pages are never touched — remove a superseded cover page via Manage Pages. CBR/CB7 files are repacked as CBZ.'
                                      : 'This issue has no file on disk, so the cover will be display-only.'}
                              </span>
                          </span>
                      </label>
                  </div>
              </div>
              <DialogFooter>
                  <Button variant="outline" className="border-border hover:bg-muted" onClick={() => setPendingIssueCover(null)} disabled={coverUploading}>Cancel</Button>
                  <Button className="bg-primary font-bold hover:bg-primary/90 text-primary-foreground" onClick={confirmIssueCoverUpload} disabled={coverUploading}>
                      {coverUploading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Upload className="w-4 h-4 mr-2" />} Save Cover
                  </Button>
              </DialogFooter>
          </DialogContent>
      </Dialog>

      <MetadataEditorModal
          open={metaModalOpen}
          onOpenChange={setMetaModalOpen}
          mode={metaMode}
          series={metaMode === 'series' ? {
              currentPath: seriesInfo.path || folderPath || '',
              name: seriesInfo.name,
              publisher: seriesInfo.publisher || '',
              year: seriesInfo.year || '',
              status: seriesInfo.status || undefined,
              bookType: seriesInfo.bookType || undefined,
              monitored: seriesInfo.monitored,
              isManga: seriesInfo.isManga,
              description: seriesInfo.description,
              universe: seriesInfo.universe,
              seriesGroup: seriesInfo.seriesGroup,
          } : undefined}
          issue={metaMode === 'issue' && metaIssue ? {
              id: metaIssue.id,
              seriesName: seriesInfo.name,
              number: metaIssue.parsedNum != null ? String(metaIssue.parsedNum) : (metaIssue.number || ''),
          } : undefined}
          onSaved={(r) => {
              if (metaMode === 'series' && r?.newPath) {
                  window.location.href = `/library/series?path=${encodeURIComponent(r.newPath)}`;
              } else {
                  window.location.reload();
              }
          }}
      />

      {/* PAGE MANAGER (issue #189): exploded page view of the selected issue */}
      {activeIssue?.id && activeIssue?.fullPath && (
          <PageManagerModal
              open={pageManagerOpen}
              onOpenChange={setPageManagerOpen}
              queue={[{
                  issueId: activeIssue.id,
                  filePath: activeIssue.fullPath,
                  label: `${seriesInfo.name} #${activeIssue.parsedNum != null ? activeIssue.parsedNum : (activeIssue.number || '?')}`,
              }]}
              onApplied={() => window.location.reload()}
          />
      )}

      {/* SPREADSHEET BULK EDITOR MODAL */}
      <Dialog open={bulkEditModalOpen} onOpenChange={setBulkEditModalOpen}>
          <DialogContent className="sm:max-w-4xl w-[95%] bg-background border-border rounded-xl">
              <DialogHeader>
                  <DialogTitle className="flex items-center gap-2 text-primary">
                      <LayoutGrid className="w-5 h-5" /> Bulk Issue Editor
                  </DialogTitle>
                  <DialogDescription>
                      Quickly edit the numbering, names, and release dates of the selected issues.
                  </DialogDescription>
              </DialogHeader>
              <div className="max-h-[60vh] overflow-y-auto border border-border rounded-md mt-4">
                  <table className="w-full text-sm text-left">
                      <thead className="bg-muted text-xs text-muted-foreground uppercase sticky top-0 z-10">
                          <tr>
                              <th className="px-4 py-3 w-[15%]">Number</th>
                              <th className="px-4 py-3 w-[55%]">Title / Name</th>
                              <th className="px-4 py-3 w-[30%]">Date (YYYY-MM-DD)</th>
                          </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                          {bulkEditData.map((row, idx) => (
                              <tr key={row.id} className="bg-background hover:bg-muted/30">
                                  <td className="p-2">
                                      <Input 
                                          value={row.number} 
                                          className="h-8 bg-transparent border-transparent hover:border-border focus:border-primary"
                                          onChange={(e) => {
                                              const nd = [...bulkEditData];
                                              nd[idx].number = e.target.value;
                                              setBulkEditData(nd);
                                          }} 
                                      />
                                  </td>
                                  <td className="p-2">
                                      <Input 
                                          value={row.name} 
                                          className="h-8 bg-transparent border-transparent hover:border-border focus:border-primary"
                                          onChange={(e) => {
                                              const nd = [...bulkEditData];
                                              nd[idx].name = e.target.value;
                                              setBulkEditData(nd);
                                          }} 
                                      />
                                  </td>
                                  <td className="p-2">
                                      <Input 
                                          value={row.releaseDate || ""} 
                                          placeholder="e.g. 2025-10-14"
                                          className="h-8 bg-transparent border-transparent hover:border-border focus:border-primary"
                                          onChange={(e) => {
                                              const nd = [...bulkEditData];
                                              nd[idx].releaseDate = e.target.value;
                                              setBulkEditData(nd);
                                          }} 
                                      />
                                  </td>
                              </tr>
                          ))}
                      </tbody>
                  </table>
              </div>
              <DialogFooter className="flex flex-col sm:flex-row justify-between w-full sm:items-center mt-4 border-t border-border pt-4 gap-2">
                  <Button 
                      variant="outline" 
                      onClick={handleRestoreDefaults} 
                      disabled={isBulkProcessing || selectedIssues.size === 0} // <-- Added size check
                      className="text-orange-600 border-orange-200 hover:bg-orange-50 dark:border-orange-900/50 dark:hover:bg-orange-900/20 sm:mr-auto"
                  >
                      <RefreshCw className="w-4 h-4 mr-2" /> Restore Default Data
                </Button>
                  <div className="flex gap-2">
                      <Button variant="outline" onClick={() => setBulkEditModalOpen(false)} disabled={isBulkProcessing} className="border-border hover:bg-muted">Cancel</Button>
                      <Button onClick={handleSpreadsheetSave} disabled={isBulkProcessing} className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold">
                          {isBulkProcessing ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Check className="w-4 h-4 mr-2" />}
                          Save All Changes
                      </Button>
                  </div>
              </DialogFooter>
            </DialogContent>
      </Dialog>

      <Dialog open={deleteModalOpen} onOpenChange={setDeleteModalOpen}>
          <DialogContent className="sm:max-w-[425px] bg-background border-border">
              <DialogHeader>
                  <DialogTitle className="text-red-600 flex items-center gap-2"><Trash2 className="w-5 h-5"/> Delete Series</DialogTitle>
                  <DialogDescription className="pt-2">
                      Are you sure you want to remove <strong>{seriesInfo.name}</strong> from your library?
                  </DialogDescription>
              </DialogHeader>
              <div className="py-4">
                  <div className="flex items-center space-x-2 bg-red-50 dark:bg-red-950/30 p-3 rounded-lg border border-red-200 dark:border-red-900/50">
                      <Switch id="delete-files" checked={deleteFiles} onCheckedChange={setDeleteFiles} />
                      <Label htmlFor="delete-files" className="text-sm font-semibold text-red-800 dark:text-red-400 cursor-pointer">
                          Also delete all physical files from disk
                      </Label>
                  </div>
              </div>
              <DialogFooter className="flex gap-2 sm:gap-0">
                  <Button variant="outline" onClick={() => setDeleteModalOpen(false)} disabled={isDeleting} className="border-border hover:bg-muted">Cancel</Button>
                  <Button variant="destructive" onClick={handleDeleteSeries} disabled={isDeleting}>
                      {isDeleting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Trash2 className="w-4 h-4 mr-2" />} Delete
                  </Button>
              </DialogFooter>
          </DialogContent>
      </Dialog>

      <Dialog open={deleteIssueModalOpen} onOpenChange={setDeleteIssueModalOpen}>
          <DialogContent className="sm:max-w-[425px] bg-background border-border">
              <DialogHeader>
                  <DialogTitle className="text-red-600 flex items-center gap-2"><Trash2 className="w-5 h-5"/> Delete Issue</DialogTitle>
                  <DialogDescription className="pt-2">
                      Are you sure you want to remove <strong>{issueToDelete?.name}</strong>?
                  </DialogDescription>
              </DialogHeader>
              <div className="py-4">
                  <div className="flex items-center space-x-2 bg-red-50 dark:bg-red-950/30 p-3 rounded-lg border border-red-200 dark:border-red-900/50">
                      <Switch id="delete-issue-file" checked={deleteIssueFile} onCheckedChange={setDeleteIssueFile} />
                      <Label htmlFor="delete-issue-file" className="text-sm font-semibold text-red-800 dark:text-red-400 cursor-pointer">
                          Also delete the physical file from disk
                      </Label>
                  </div>
              </div>
              <DialogFooter className="flex gap-2 sm:gap-0">
                  <Button variant="outline" onClick={() => setDeleteIssueModalOpen(false)} disabled={isDeletingIssue} className="border-border hover:bg-muted">Cancel</Button>
                  <Button variant="destructive" onClick={handleDeleteIssue} disabled={isDeletingIssue}>
                      {isDeletingIssue ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Trash2 className="w-4 h-4 mr-2" />} Delete
                  </Button>
              </DialogFooter>
          </DialogContent>
      </Dialog>

      <Dialog open={reportModalOpen} onOpenChange={setReportModalOpen}>
          <DialogContent className="sm:max-w-[425px] bg-background border-border">
              <DialogHeader>
                  <DialogTitle className="flex items-center gap-2 text-red-600">
                      <AlertTriangle className="w-5 h-5" /> Report an Issue
                  </DialogTitle>
                  <DialogDescription>
                      Let the admins know if something is wrong with this series (e.g. broken pages, wrong metadata, incorrect files).
                  </DialogDescription>
              </DialogHeader>
              <div className="py-4">
                  <Textarea 
                      placeholder="Describe the issue here..." 
                      value={reportDescription} 
                      onChange={(e) => setReportDescription(e.target.value)}
                      className="h-32 bg-background border-border"
                  />
              </div>
              <DialogFooter>
                  <Button variant="outline" onClick={() => setReportModalOpen(false)} disabled={isSubmittingReport} className="border-border hover:bg-muted">Cancel</Button>
                  <Button onClick={handleSubmitReport} disabled={isSubmittingReport} className="bg-red-600 hover:bg-red-700 text-white font-bold">
                      {isSubmittingReport ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : "Submit Report"}
                  </Button>
              </DialogFooter>
          </DialogContent>
      </Dialog>
    </div>
  )
}

export default function SeriesPage() {
  return (
    <Suspense fallback={<div className="p-10 text-center text-muted-foreground">Loading series data...</div>}>
      <SeriesContent />
    </Suspense>
  )
}
