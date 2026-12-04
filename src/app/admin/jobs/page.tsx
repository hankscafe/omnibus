// src/app/admin/jobs/page.tsx
"use client"

import { useState, useEffect, useRef } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useToast } from "@/components/ui/use-toast"
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog"
import { 
    ArrowLeft, Calendar, Loader2, Play, Save, Database, ShieldAlert, 
    Activity, RefreshCw, FileText, ExternalLink, Download, 
    UploadCloud, TrendingUp, FileArchive, FileJson, Mail, Layers, Globe, Settings, Trash2,
    FolderInput, HeartPulse, // <-- ADDED new icons
    Sparkles
} from "lucide-react"
import { getErrorMessage } from "@/lib/utils/error"
import { SCHEDULE_DEFAULTS } from "@/lib/schedule-defaults"
import { restoreCompleteToast, rememberRestoreWarnings, takeRestoreWarnings } from "@/lib/restore-warnings"
import type { AdminConfigResponse } from '@/types/api/config';

const INTERVALS = [
    { label: "Disabled (Manual Only)", value: "0" },
    { label: "Every 15 Minutes", value: "0.25" },
    { label: "Every 30 Minutes", value: "0.5" },
    { label: "Every Hour", value: "1" },
    { label: "Every 2 Hours", value: "2" },
    { label: "Every 4 Hours", value: "4" },
    { label: "Every 6 Hours", value: "6" },
    { label: "Every 12 Hours", value: "12" },
    { label: "Every 24 Hours", value: "24" },
    { label: "Every 48 Hours", value: "48" },
    { label: "Weekly", value: "168" }
];

export default function ScheduledJobsPage() {
  const router = useRouter()
  // A schedule nobody saved shows its shared default - the same value the scheduler runs on.
  const D = SCHEDULE_DEFAULTS
  const [metadataSyncSchedule, setMetadataSyncSchedule] = useState<string>(D.metadata_sync_schedule)
  const [embedMetadataSchedule, setEmbedMetadataSchedule] = useState<string>(D.embed_metadata_schedule)
  const [seriesJsonSchedule, setSeriesJsonSchedule] = useState<string>(D.series_json_schedule)
  // Feature toggles are READ-ONLY here (Phase 3, one owner per setting): the series.json export and
  // ComicInfo.xml writing live in Settings → Metadata, CBR auto-conversion in Settings → Library & Files. This page
  // only reflects their state so a scheduled job that would skip is explained, never flips them.
  const [seriesJsonEnabled, setSeriesJsonEnabled] = useState(true) // default ON (discussion #182)
  const [cbrConversionEnabled, setCbrConversionEnabled] = useState(true) // default ON
  const [comicInfoWritesEnabled, setComicInfoWritesEnabled] = useState(true) // default ON (#251)
  const [librarySyncSchedule, setLibrarySyncSchedule] = useState<string>(D.library_sync_schedule)
  const [monitorSyncSchedule, setMonitorSyncSchedule] = useState<string>(D.monitor_sync_schedule)
  const [diagnosticsSyncSchedule, setDiagnosticsSyncSchedule] = useState<string>(D.diagnostics_sync_schedule)
  const [backupSyncSchedule, setBackupSyncSchedule] = useState<string>(D.backup_sync_schedule)
  const [backupSyncDay, setBackupSyncDay] = useState<string>(D.backup_sync_day)
  const [cacheCleanupSchedule, setCacheCleanupSchedule] = useState<string>(D.cache_cleanup_schedule)
  const [popularSyncSchedule, setPopularSyncSchedule] = useState<string>(D.popular_sync_schedule)
  const [converterSyncSchedule, setConverterSyncSchedule] = useState<string>(D.cbr_conversion_schedule)
  const [weeklyDigestSchedule, setWeeklyDigestSchedule] = useState<string>(D.weekly_digest_schedule)
  const [weeklyDigestDay, setWeeklyDigestDay] = useState<string>(D.weekly_digest_day)

  // --- ADDED: State for new jobs ---
  const [watchedSyncSchedule, setWatchedSyncSchedule] = useState<string>(D.watched_sync_schedule)
  const [healthCheckSchedule, setHealthCheckSchedule] = useState<string>(D.health_check_schedule)
  
  const [savingJobs, setSavingJobs] = useState(false)
  const [runningJob, setRunningJob] = useState<string | null>(null) 
  const [loading, setLoading] = useState(true)
  
  const [isRestoring, setIsRestoring] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const { toast } = useToast()

  const [isDataLoaded, setIsDataLoaded] = useState(false)
  // The unsaved-changes baseline is taken half a second after the settings load (fetchConfig). That
  // timer is cancelled when the page goes away, and never started once it has: the load can settle
  // after an unmount. Until beta.043 it was neither - under vitest it fired after a test file's jsdom
  // was torn down and failed a whole run ("window is not defined"). The mount flag is set again on
  // every mount, so StrictMode's development double mount doesn't leave it false.
  const mountedRef = useRef(true)
  const dataLoadedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
      mountedRef.current = true
      return () => {
          mountedRef.current = false
          if (dataLoadedTimerRef.current) clearTimeout(dataLoadedTimerRef.current)
      }
  }, [])
  const [initialStateHash, setInitialStateHash] = useState("")
  const [unsavedModalOpen, setUnsavedModalOpen] = useState(false)
  const [pendingNavigation, setPendingNavigation] = useState<string | null>(null)

  const currentStateString = JSON.stringify({
      metadataSyncSchedule, embedMetadataSchedule, seriesJsonSchedule, librarySyncSchedule,
      monitorSyncSchedule, diagnosticsSyncSchedule, backupSyncSchedule, backupSyncDay,
      cacheCleanupSchedule, popularSyncSchedule, converterSyncSchedule,
      weeklyDigestSchedule, weeklyDigestDay, watchedSyncSchedule, healthCheckSchedule
  });

  const hasUnsavedChanges = isDataLoaded && initialStateHash !== "" && currentStateString !== initialStateHash;

  // A restore's folder warnings, carried across the reload that follows it (restore-warnings.ts).
  useEffect(() => {
      const pending = takeRestoreWarnings();
      if (pending.length > 0) toast(restoreCompleteToast(pending, ''));
  }, [toast]);

  useEffect(() => {
      if (isDataLoaded && initialStateHash === "") {
          setInitialStateHash(currentStateString);
      }
  }, [isDataLoaded, currentStateString, initialStateHash]);

  useEffect(() => {
      const handleBeforeUnload = (e: BeforeUnloadEvent) => {
          if (hasUnsavedChanges) {
              e.preventDefault();
              e.returnValue = '';
          }
      };
      window.addEventListener('beforeunload', handleBeforeUnload);
      return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedChanges]);

  useEffect(() => {
      const handleClick = (e: MouseEvent) => {
          if (!hasUnsavedChanges) return;
          const target = e.target as HTMLElement;
          const anchor = target.closest('a');
          if (anchor && anchor.href) {
              const url = new URL(anchor.href);
              if (url.origin === window.location.origin && url.pathname !== window.location.pathname) {
                  if (anchor.hasAttribute('download') || anchor.target === '_blank') return;
                  e.preventDefault();
                  e.stopPropagation();
                  setPendingNavigation(url.pathname + url.search);
                  setUnsavedModalOpen(true);
              }
          }
      };
      document.addEventListener('click', handleClick, { capture: true });
      return () => document.removeEventListener('click', handleClick, { capture: true });
  }, [hasUnsavedChanges]);

  useEffect(() => {
    document.title = "Omnibus - Scheduled Jobs"
    fetchConfig()
    // Once, on mount. fetchConfig only calls state setters and toast (both never change).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const fetchConfig = async () => {
    try {
      const res = await fetch('/api/admin/config');
      if (res.ok) {
        const data: AdminConfigResponse = await res.json();
        const metaItem = data.settings.find((c) => c.key === 'metadata_sync_schedule');
        const embedItem = data.settings.find((c) => c.key === 'embed_metadata_schedule');
        const seriesJsonItem = data.settings.find((c) => c.key === 'series_json_schedule');
        const seriesJsonEnabledItem = data.settings.find((c) => c.key === 'export_series_json');
        const libItem = data.settings.find((c) => c.key === 'library_sync_schedule');
        const monitorItem = data.settings.find((c) => c.key === 'monitor_sync_schedule'); 
        const diagItem = data.settings.find((c) => c.key === 'diagnostics_sync_schedule'); 
        const backupItem = data.settings.find((c) => c.key === 'backup_sync_schedule');
        const backupDayItem = data.settings.find((c) => c.key === 'backup_sync_day');
        const cacheItem = data.settings.find((c) => c.key === 'cache_cleanup_schedule'); 
        const popularItem = data.settings.find((c) => c.key === 'popular_sync_schedule'); 
        const converterItem = data.settings.find((c) => c.key === 'cbr_conversion_schedule');
        const digestItem = data.settings.find((c) => c.key === 'weekly_digest_schedule');
        const digestDayItem = data.settings.find((c) => c.key === 'weekly_digest_day'); 
        
        // --- ADDED: Load saved values ---
        const watchedItem = data.settings.find((c) => c.key === 'watched_sync_schedule'); 
        const healthItem = data.settings.find((c) => c.key === 'health_check_schedule'); 
        
        if (metaItem) setMetadataSyncSchedule(metaItem.value);
        if (embedItem) setEmbedMetadataSchedule(embedItem.value);
        if (seriesJsonItem) setSeriesJsonSchedule(seriesJsonItem.value);
        // Default ON since discussion #182 — an absent row means enabled (parity with the
        // engine's write_series_json gate); only an explicit "false" reads as off.
        setSeriesJsonEnabled(seriesJsonEnabledItem?.value !== 'false');
        const cbrEnabledItem = data.settings.find((c) => c.key === 'cbr_conversion_enabled');
        setCbrConversionEnabled(cbrEnabledItem?.value !== 'false');
        const comicInfoItem = data.settings.find((c: { key: string }) => c.key === 'metadata_write_comicinfo');
        setComicInfoWritesEnabled(comicInfoItem?.value !== 'false');
        if (libItem) setLibrarySyncSchedule(libItem.value);
        if (monitorItem) setMonitorSyncSchedule(monitorItem.value);
        if (diagItem) setDiagnosticsSyncSchedule(diagItem.value);
        if (backupItem) setBackupSyncSchedule(backupItem.value);
        if (backupDayItem) setBackupSyncDay(backupDayItem.value);
        if (cacheItem) setCacheCleanupSchedule(cacheItem.value);
        if (popularItem) setPopularSyncSchedule(popularItem.value); 
        if (converterItem) setConverterSyncSchedule(converterItem.value);
        if (digestItem) setWeeklyDigestSchedule(digestItem.value);
        if (digestDayItem) setWeeklyDigestDay(digestDayItem.value);
        if (watchedItem) setWatchedSyncSchedule(watchedItem.value);
        if (healthItem) setHealthCheckSchedule(healthItem.value);
      }
    } catch (e) {
      toast({ title: "Error", description: "Failed to load schedules.", variant: "destructive" });
    } finally {
      if (mountedRef.current) {
        setLoading(false)
        dataLoadedTimerRef.current = setTimeout(() => setIsDataLoaded(true), 500);
      }
    }
  };

  // --- ADDED: Updated signature payload to accept the two new job triggers ---
  const handleRunJob = async (job: 'metadata' | 'library' | 'monitor' | 'diagnostics' | 'backup' | 'popular' | 'for_you' | 'converter' | 'embed_metadata' | 'export_series_json' | 'weekly_digest' | 'watched_sync' | 'health_check' | 'cache_cleanup') => {
      setRunningJob(job);
      toast({ title: "Job Started", description: `The ${job} process has been triggered in the background.` });
      try {
          const res = await fetch('/api/admin/jobs/trigger', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ job })
          });
          const data = await res.json();
          if (res.ok) {
              toast({ title: "Update Sent", description: data.message });
          } else {
              throw new Error(data.error || "Job failed to start.");
          }
      } catch (e) {
          toast({ title: "Error", description: getErrorMessage(e), variant: "destructive" });
      } finally {
          setRunningJob(null);
      }
  }

  const saveScheduledJobs = async () => {
      setSavingJobs(true)
      try {
          const res = await fetch('/api/admin/config', { 
              method: 'POST', 
              headers: { 'Content-Type': 'application/json' }, 
              body: JSON.stringify({ 
                  settings: {
                      metadata_sync_schedule: metadataSyncSchedule,
                      embed_metadata_schedule: embedMetadataSchedule,
                      series_json_schedule: seriesJsonSchedule,
                      library_sync_schedule: librarySyncSchedule,
                      monitor_sync_schedule: monitorSyncSchedule,
                      diagnostics_sync_schedule: diagnosticsSyncSchedule,
                      backup_sync_schedule: backupSyncSchedule,
                      backup_sync_day: backupSyncDay,
                      cache_cleanup_schedule: cacheCleanupSchedule,
                      popular_sync_schedule: popularSyncSchedule,
                      cbr_conversion_schedule: converterSyncSchedule,
                      weekly_digest_schedule: weeklyDigestSchedule,
                      weekly_digest_day: weeklyDigestDay,
                      watched_sync_schedule: watchedSyncSchedule,
                      health_check_schedule: healthCheckSchedule
                  }
              }) 
          })
          if (res.ok) {
              setInitialStateHash(currentStateString);
              toast({ title: "Jobs Updated", description: "The background schedules have been successfully saved." })
          } else {
              throw new Error("Failed to save config")
          }
      } catch (e) {
          toast({ title: "Error", description: "Could not save jobs schedule.", variant: "destructive" })
      } finally {
          setSavingJobs(false)
      }
  }

  const handleRestoreUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;

      setIsRestoring(true);
      toast({ title: "Restoring Database", description: "Merging backup file. Do not close this window..." });

      const formData = new FormData();
      formData.append('file', file);

      try {
          const res = await fetch('/api/admin/restore', {
              method: 'POST',
              body: formData
          });

          const data = await res.json();

          if (res.ok) {
              // Folders the server can't use don't stop a restore - it says which ones to fix, and
              // the warnings are shown again after the reload (restore-warnings.ts).
              toast(restoreCompleteToast(data.warnings, "Your library and progress data has been successfully merged!"));
              rememberRestoreWarnings(data.warnings);
              setTimeout(() => window.location.reload(), 1500);
          } else {
              throw new Error(data.error || "Failed to restore");
          }
      } catch (error: unknown) {
          toast({ title: "Restore Failed", description: getErrorMessage(error), variant: "destructive" });
      } finally {
          setIsRestoring(false);
          if (fileInputRef.current) fileInputRef.current.value = ''; 
      }
  }

  if (loading) return <div className="flex justify-center p-20"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>

  return (
    <div className="container mx-auto py-10 px-6 max-w-6xl space-y-8 transition-colors duration-300">
      <div className="flex flex-col md:flex-row md:justify-between md:items-center gap-4">
        <div className="flex items-center gap-4">
            <Link href="/admin">
              <Button variant="ghost" size="icon" className="hover:bg-muted text-foreground">
                <ArrowLeft className="w-5 h-5" />
              </Button>
            </Link>
            <h1 className="text-3xl font-bold flex items-center gap-2 text-foreground">
              <Calendar className="w-7 h-7 text-primary" /> Scheduled Jobs
            </h1>
        </div>
        <div className="flex items-center gap-3">
            <Button variant="outline" asChild className="border-border hover:bg-muted text-foreground">
                <Link href="/admin/logs" className="flex items-center gap-2">
                    <FileText className="w-4 h-4" /> View Logs
                </Link>
            </Button>
            <Button 
                onClick={saveScheduledJobs} 
                disabled={savingJobs || loading} 
                className={`shadow-md font-bold transition-all duration-300 ${hasUnsavedChanges ? 'bg-amber-500 hover:bg-amber-600 text-white shadow-[0_0_15px_rgba(245,158,11,0.5)]' : 'bg-primary hover:bg-primary/90 text-primary-foreground'}`}
            >
                {savingJobs ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Save className="w-4 h-4 mr-2" />}
                {hasUnsavedChanges ? "Save Unsaved Changes" : "Save Schedule"}
            </Button>
        </div>
      </div>

      <div className="space-y-10">
        
        {/* GROUP 1: LIBRARY & FILE MANAGEMENT */}
        <div className="space-y-4">
            <h2 className="text-xl font-bold flex items-center gap-2 text-foreground border-b border-border pb-2">
                <Layers className="w-5 h-5 text-primary" /> Library & File Management
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                
                {/* --- ADDED: Watched Folder Auto-Import --- */}
                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><FolderInput className="w-5 h-5 text-primary" /> Watched Folder Import</CardTitle>
                        <CardDescription className="text-muted-foreground">Automatically imports files dropped into your Watched directory.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={watchedSyncSchedule} onValueChange={setWatchedSyncSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('watched_sync')} disabled={runningJob === 'watched_sync'}>
                            {runningJob === 'watched_sync' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><Database className="w-5 h-5 text-primary" /> Library Auto-Scan</CardTitle>
                        <CardDescription className="text-muted-foreground">Scans disk for newly dropped files and indexes them.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={librarySyncSchedule} onValueChange={setLibrarySyncSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('library')} disabled={runningJob === 'library'}>
                            {runningJob === 'library' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><RefreshCw className="w-5 h-5 text-primary" /> Deep Metadata Sync</CardTitle>
                        <CardDescription className="text-muted-foreground">Re-syncs series with metadata providers to update covers and info.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={metadataSyncSchedule} onValueChange={setMetadataSyncSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('metadata')} disabled={runningJob === 'metadata'}>
                            {runningJob === 'metadata' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className={`shadow-sm border-border bg-background transition-all hover:shadow-md ${!comicInfoWritesEnabled ? 'opacity-80' : ''}`}>
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><FileJson className="w-5 h-5 text-primary" /> Embed XML Metadata</CardTitle>
                        <CardDescription className="text-muted-foreground">Writes ComicInfo.xml data directly into your downloaded .cbz archives. CBR/RAR files are read-only (RAR can&apos;t be rewritten) — keep the CBR Auto-Converter on if you want those tagged too.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={embedMetadataSchedule} onValueChange={setEmbedMetadataSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        {!comicInfoWritesEnabled && (
                            <p className="text-[11px] text-amber-600 dark:text-amber-500 font-medium leading-snug">
                                ComicInfo.xml writing is turned off, so this schedule won&apos;t run. Enable it in{' '}
                                <Link href="/admin/settings" className="underline font-bold hover:text-amber-700 dark:hover:text-amber-400">Settings &rarr; Metadata</Link>.
                            </p>
                        )}
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('embed_metadata')} disabled={runningJob === 'embed_metadata' || !comicInfoWritesEnabled}>
                            {runningJob === 'embed_metadata' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className={`shadow-sm border-border bg-background transition-all hover:shadow-md ${!seriesJsonEnabled ? 'opacity-80' : ''}`}>
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><FileJson className="w-5 h-5 text-primary" /> Export series.json</CardTitle>
                        <CardDescription className="text-muted-foreground">Writes Mylar-format series.json files to series folders for Komga / Kavita.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={seriesJsonSchedule} onValueChange={setSeriesJsonSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        {!seriesJsonEnabled && (
                            <p className="text-[11px] text-amber-600 dark:text-amber-500 font-medium leading-snug">
                                The series.json export feature is turned off, so this schedule won&apos;t run. Enable it in{' '}
                                <Link href="/admin/settings" className="underline font-bold hover:text-amber-700 dark:hover:text-amber-400">Settings &rarr; Metadata</Link>.
                            </p>
                        )}
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('export_series_json')} disabled={runningJob === 'export_series_json' || !seriesJsonEnabled}>
                            {runningJob === 'export_series_json' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><FileArchive className="w-5 h-5 text-primary" /> CBR Auto-Converter</CardTitle>
                        <CardDescription className="text-muted-foreground">Finds .cbr/.rar/.cb7 archives in your library (and any .cbz that is really a RAR or 7z inside) and converts them to .cbz for instant loading.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={converterSyncSchedule} onValueChange={setConverterSyncSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        {!cbrConversionEnabled && (
                            <p className="text-[11px] text-amber-600 dark:text-amber-500 font-medium leading-snug">
                                Auto-conversion is turned off, so the scheduled sweep will skip CBRs. Re-enable it in{' '}
                                <Link href="/admin/settings" className="underline font-bold hover:text-amber-700 dark:hover:text-amber-400">Settings &rarr; Library &amp; Files</Link>. Run Now still converts manually.
                            </p>
                        )}
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('converter')} disabled={runningJob === 'converter'}>
                            {runningJob === 'converter' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

            </div>
        </div>

        {/* GROUP 2: DISCOVERY & NOTIFICATIONS */}
        <div className="space-y-4">
            <h2 className="text-xl font-bold flex items-center gap-2 text-foreground border-b border-border pb-2">
                <Globe className="w-5 h-5 text-primary" /> Discovery & Engagement
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                
                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><TrendingUp className="w-5 h-5 text-primary" /> Discover Sync</CardTitle>
                        <CardDescription className="text-muted-foreground">Refreshes homepage new releases and popular issues cache.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={popularSyncSchedule} onValueChange={setPopularSyncSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('popular')} disabled={runningJob === 'popular'}>
                            {runningJob === 'popular' ? <Loader2 className="w-4 h-4 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><Sparkles className="w-5 h-5 text-primary" /> For Your Library</CardTitle>
                        <CardDescription className="text-muted-foreground">Ranks series you don&apos;t have from your library&apos;s creators and characters. Runs on the Discover Sync schedule above.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('for_you')} disabled={runningJob === 'for_you'} aria-label="Build the For Your Library recommendations now">
                            {runningJob === 'for_you' ? <Loader2 className="w-4 h-4 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><Activity className="w-5 h-5 text-primary" /> New Issue Monitor</CardTitle>
                        <CardDescription className="text-muted-foreground">Checks monitored series for new weekly releases.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={monitorSyncSchedule} onValueChange={setMonitorSyncSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('monitor')} disabled={runningJob === 'monitor'}>
                            {runningJob === 'monitor' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><Mail className="w-5 h-5 text-primary" /> Weekly Email Digest</CardTitle>
                        <CardDescription className="text-muted-foreground">Sends users an email of newly added library items (SMTP required).</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <div className="flex gap-2">
                            <Select value={weeklyDigestSchedule} onValueChange={setWeeklyDigestSchedule}>
                                <SelectTrigger className="bg-background border-border text-foreground flex-1"><SelectValue /></SelectTrigger>
                                <SelectContent className="bg-popover border-border">
                                    {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                                </SelectContent>
                            </Select>
                            
                            {weeklyDigestSchedule === "168" && (
                                <Select value={weeklyDigestDay} onValueChange={setWeeklyDigestDay}>
                                    <SelectTrigger className="bg-background border-border text-foreground w-[140px] shrink-0">
                                        <SelectValue placeholder="Day" />
                                    </SelectTrigger>
                                    <SelectContent className="bg-popover border-border">
                                        <SelectItem value="0">Sunday</SelectItem>
                                        <SelectItem value="1">Monday</SelectItem>
                                        <SelectItem value="2">Tuesday</SelectItem>
                                        <SelectItem value="3">Wednesday</SelectItem>
                                        <SelectItem value="4">Thursday</SelectItem>
                                        <SelectItem value="5">Friday</SelectItem>
                                        <SelectItem value="6">Saturday</SelectItem>
                                    </SelectContent>
                                </Select>
                            )}
                        </div>
                        
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('weekly_digest')} disabled={runningJob === 'weekly_digest'}>
                            {runningJob === 'weekly_digest' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

            </div>
        </div>

        {/* GROUP 3: SYSTEM & MAINTENANCE */}
        <div className="space-y-4">
            <h2 className="text-xl font-bold flex items-center gap-2 text-foreground border-b border-border pb-2">
                <Settings className="w-5 h-5 text-primary" /> System & Maintenance
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                
                {/* --- ADDED: System Health Check --- */}
                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><HeartPulse className="w-5 h-5 text-primary" /> System Health Check</CardTitle>
                        <CardDescription className="text-muted-foreground">Runs diagnostics on disk space, API limits, and system configurations.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={healthCheckSchedule} onValueChange={setHealthCheckSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('health_check')} disabled={runningJob === 'health_check'}>
                            {runningJob === 'health_check' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><Save className="w-5 h-5 text-primary" /> Database Backup</CardTitle>
                        <CardDescription className="text-muted-foreground">Exports or restores library and user data to a JSON file.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <div className="flex gap-2">
                            <Select value={backupSyncSchedule} onValueChange={setBackupSyncSchedule}>
                                <SelectTrigger className="bg-background border-border text-foreground flex-1"><SelectValue /></SelectTrigger>
                                <SelectContent className="bg-popover border-border">
                                    {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                                </SelectContent>
                            </Select>
                            
                            {backupSyncSchedule === "168" && (
                                <Select value={backupSyncDay} onValueChange={setBackupSyncDay}>
                                    <SelectTrigger className="bg-background border-border text-foreground w-[140px] shrink-0">
                                        <SelectValue placeholder="Day" />
                                    </SelectTrigger>
                                    <SelectContent className="bg-popover border-border">
                                        <SelectItem value="0">Sunday</SelectItem>
                                        <SelectItem value="1">Monday</SelectItem>
                                        <SelectItem value="2">Tuesday</SelectItem>
                                        <SelectItem value="3">Wednesday</SelectItem>
                                        <SelectItem value="4">Thursday</SelectItem>
                                        <SelectItem value="5">Friday</SelectItem>
                                        <SelectItem value="6">Saturday</SelectItem>
                                    </SelectContent>
                                </Select>
                            )}
                        </div>
                        
                        <div className="grid grid-cols-2 gap-2">
                            <Button className="w-full font-bold shadow-sm text-[11px] border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('backup')} disabled={runningJob === 'backup'}>
                                {runningJob === 'backup' ? <Loader2 className="w-3 h-3 mr-2 animate-spin"/> : <Play className="w-3 h-3 mr-2"/>} Auto-Save
                            </Button>
                            <Button className="w-full font-bold bg-primary hover:bg-primary/90 text-primary-foreground shadow-sm text-[11px] border-0" asChild>
                                <a href="/api/admin/backup" download><Download className="w-3 h-3 mr-2"/> Download</a>
                            </Button>
                        </div>
                        
                        <div className="pt-2 border-t border-border">
                            <input type="file" accept=".json" ref={fileInputRef} className="hidden" onChange={handleRestoreUpload} />
                            <Button variant="outline" className="w-full font-bold border-primary/30 text-primary hover:bg-primary/10" disabled={isRestoring} onClick={() => fileInputRef.current?.click()}>
                                {isRestoring ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <UploadCloud className="w-4 h-4 mr-2"/>} 
                                {isRestoring ? "Restoring..." : "Restore from JSON"}
                            </Button>
                        </div>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><Trash2 className="w-5 h-5 text-primary" /> Cache Cleanup</CardTitle>
                        <CardDescription className="text-muted-foreground">Purges expired temporary metadata caches from the database to save space.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={cacheCleanupSchedule} onValueChange={setCacheCleanupSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('cache_cleanup')} disabled={runningJob === 'cache_cleanup'}>
                            {runningJob === 'cache_cleanup' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

                <Card className="shadow-sm border-border bg-background transition-all hover:shadow-md">
                    <CardHeader className="pb-3">
                        <CardTitle className="flex items-center gap-2 text-lg text-foreground"><ShieldAlert className="w-5 h-5 text-primary" /> System Diagnostics</CardTitle>
                        <CardDescription className="text-muted-foreground">Tests library integrity and checks for corrupted archives.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        <Select value={diagnosticsSyncSchedule} onValueChange={setDiagnosticsSyncSchedule}>
                            <SelectTrigger className="bg-background border-border text-foreground"><SelectValue /></SelectTrigger>
                            <SelectContent className="bg-popover border-border">
                                {INTERVALS.map(i => <SelectItem key={i.value} value={i.value} className="focus:bg-primary/10 focus:text-primary">{i.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Button className="w-full font-bold border-border hover:bg-muted" variant="outline" onClick={() => handleRunJob('diagnostics')} disabled={runningJob === 'diagnostics'}>
                            {runningJob === 'diagnostics' ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Play className="w-4 h-4 mr-2"/>} Run Now
                        </Button>
                    </CardContent>
                </Card>

            </div>
        </div>

      </div>

      <div className="pt-8">
        <Card className="border-dashed border-2 bg-muted/20 border-border">
            <CardContent className="p-8 flex flex-col items-center text-center space-y-3">
                <div className="p-3 bg-background rounded-full shadow-sm border border-border">
                    <FileText className="w-6 h-6 text-muted-foreground" />
                </div>
                <h3 className="font-bold text-lg text-foreground">Job History & Debugging</h3>
                <p className="text-sm text-muted-foreground max-w-md leading-relaxed">
                    Automated job results and detailed background logs are centralized on the System Logs page. 
                    Visit the logs to view success rates or debug failed tasks.
                </p>
                <Button variant="outline" asChild className="mt-2 border-border hover:bg-muted text-foreground bg-background">
                    <Link href="/admin/logs" className="flex items-center gap-2">
                        View System Logs <ExternalLink className="w-3 h-3" />
                    </Link>
                </Button>
            </CardContent>
        </Card>
      </div>
      {/* --- NEW UNSAVED CHANGES MODAL --- */}
      <ConfirmationDialog 
        isOpen={unsavedModalOpen}
        onClose={() => {
            setUnsavedModalOpen(false);
            setPendingNavigation(null);
        }}
        onConfirm={() => {
            setUnsavedModalOpen(false);
            setInitialStateHash(currentStateString); // Trick the dirty state tracker
            if (pendingNavigation) {
                router.push(pendingNavigation);
            }
        }}
        title="Unsaved Changes"
        description="You have unsaved changes on this page. If you leave now, all your recent modifications will be lost. Are you sure you want to leave?"
        confirmText="Discard Changes & Leave"
        cancelText="Stay on Page"
        variant="destructive"
      />
    </div>
  )
}