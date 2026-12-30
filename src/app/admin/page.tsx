// src/app/admin/page.tsx
"use client"

import { useState, useEffect } from "react"
import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Button } from "@/components/ui/button"
import { JUNK_WORDS as junkWords } from "@/lib/utils/search-terms"
import { 
  TrendingUp, Download, HardDrive, Loader2, RefreshCw, 
  AlertTriangle, Users, CheckCircle2, Activity, XCircle, 
  Settings, Trophy, Calendar, FileText, ExternalLink, Clock, Trash2,
  ThumbsUp, ThumbsDown, ImageIcon, EyeOff, Sparkles, ShieldAlert, BarChart3,
  Check, Search, Rocket, Library, UploadCloud, Mail
} from "lucide-react"
import { useToast } from "@/components/ui/use-toast"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { AdminRequestManagement } from "@/components/admin-request-management"
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog"
import { getErrorMessage } from "@/lib/utils/error"
import { runBulk } from "@/lib/utils/bulk"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { InteractiveSearchModal } from "@/components/interactive-search-modal"
import { ManualUploadDialog } from "@/components/manual-upload-dialog"
import { MetronLimitsRow } from "@/components/metron-limits-row"
import type { ActiveDownloadRow, AdminRequest, HealthReport, UpdateCheckReply } from "@/types/api/admin"
import { WAITING_STATUSES, requestStatusLabel } from "@/lib/request-status"

// 15C: the requests "Link to request..." offers besides the active ones - parked waiting for their issue.
const LINKABLE_WAITING: readonly string[] = ['UNRELEASED', ...WAITING_STATUSES];
// The ones the dropdown says the state of: those, and (Needs Review slice) a request that needs review -
// a finished download is often what either was waiting for.
const LINKABLE_LABELLED: readonly string[] = ['NEEDS_REVIEW', ...LINKABLE_WAITING];

// Skeleton for individual Stat Cards
function StatSkeleton() {
  return (
    <Card className="shadow-sm border-border bg-background">
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <div className="h-4 w-24 bg-muted animate-pulse rounded" />
        <div className="h-4 w-4 bg-muted animate-pulse rounded" />
      </CardHeader>
      <CardContent>
        <div className="h-8 w-16 bg-muted animate-pulse rounded mb-2" />
        <div className="h-3 w-32 bg-muted animate-pulse rounded" />
      </CardContent>
    </Card>
  );
}

// Skeleton for the Download Queue items
function QueueSkeleton() {
  return (
    <div className="space-y-4">
      {[...Array(3)].map((_, i) => (
        <div key={i} className="flex flex-col md:flex-row items-start md:items-center justify-between p-4 bg-background border border-border rounded-lg shadow-sm gap-4">
          <div className="w-10 h-14 bg-muted animate-pulse rounded shrink-0 border border-border" />
          <div className="flex-1 space-y-2 w-full">
            <div className="h-4 w-3/4 bg-muted animate-pulse rounded" />
            <div className="h-3 w-1/2 bg-muted animate-pulse rounded" />
          </div>
          <div className="w-full md:w-48 space-y-2">
            <div className="h-2 w-full bg-muted animate-pulse rounded" />
            <div className="h-3 w-8 ml-auto bg-muted animate-pulse rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function AdminPage() {
  if (typeof document !== 'undefined') {
    document.title = "Omnibus - Admin";
  }

  const [torrents, setTorrents] = useState<ActiveDownloadRow[]>([])
  const [requests, setRequests] = useState<AdminRequest[]>([])
  
  const [stats, setStats] = useState({ 
    totalRequests: 0, 
    completed30d: 0, 
    failed30d: 0, 
    totalUsers: 0,
    healthStatus: "HEALTHY",
    failureRate: 0 
  })
  
  const [statsLoading, setStatsLoading] = useState(true)
  const [reqsLoading, setReqsLoading] = useState(true)
  const [downloadsLoading, setDownloadsLoading] = useState(true)

  const [updateData, setUpdateData] = useState<UpdateCheckReply | null>(null)

  const [importing, setImporting] = useState<string | null>(null)
  const [ignoringId, setIgnoringId] = useState<string | null>(null) 
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const [healthData, setHealthData] = useState<HealthReport | null>(null);
  const [healthModalOpen, setHealthModalOpen] = useState(false);
  const [isCheckingHealth, setIsCheckingHealth] = useState(false);
  const [snoozingHealth, setSnoozingHealth] = useState(false);

  // Snooze (or un-snooze) one/many requests' System Health warnings, then recompute health so the
  // dismissed items drop off the panel immediately (issue #175).
  const handleSnoozeHealth = async (ids: string[], opts?: { days?: number; clear?: boolean }) => {
    if (ids.length === 0) return;
    setSnoozingHealth(true);
    try {
      const res = await fetch('/api/request/snooze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, days: opts?.days ?? 30, clear: opts?.clear ?? false }),
      });
      if (!res.ok) throw new Error(`Snooze failed (${res.status})`);
      const health = await fetch('/api/admin/health?force=true');
      if (health.ok) setHealthData(await health.json());
      toast({
        title: opts?.clear ? 'Reminder restored' : 'Dismissed',
        description: opts?.clear
          ? `${ids.length} item(s) will be flagged again.`
          : `${ids.length} item(s) snoozed for ${opts?.days ?? 30} days.`,
      });
    } catch (e) {
      toast({ title: 'Error', description: getErrorMessage(e), variant: 'destructive' });
    } finally {
      setSnoozingHealth(false);
    }
  };

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [requestToDelete, setRequestToDelete] = useState<{id: string, name: string} | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)

  const [selectedRequests, setSelectedRequests] = useState<Set<string>>(new Set())
  const [isBulkProcessing, setIsBulkProcessing] = useState(false)
  
  const [interactiveSearchReq, setInteractiveSearchReq] = useState<AdminRequest | null>(null)
  const [uploadReq, setUploadReq] = useState<AdminRequest | null>(null)

  const [selectedQueueItems, setSelectedQueueItems] = useState<Set<string>>(new Set());
  const [isBulkQueueProcessing, setIsBulkQueueProcessing] = useState(false);

  const toggleQueueSelection = (id: string) => {
    setSelectedQueueItems(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  
  const { toast } = useToast()

  useEffect(() => {
    document.title = "Omnibus - Admin"
  }, [statsLoading, reqsLoading, downloadsLoading]);

  const handleBulkQueueRetry = async () => {
    if (selectedQueueItems.size === 0) return;
    setIsBulkQueueProcessing(true);
    toast({ title: "Bulk Retry Started", description: `Retrying ${selectedQueueItems.size} requests…` });

    try {
      const ids = Array.from(selectedQueueItems);
      const { succeeded, failed, firstError } = await runBulk(ids, id =>
        fetch('/api/request/retry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id })
        })
      );
      if (failed.length === 0) toast({ title: "Bulk Retry Complete", description: `Retried ${succeeded.length} request${succeeded.length === 1 ? '' : 's'}.` });
      else toast({ title: `${failed.length} of ${ids.length} retries failed`, description: firstError ?? undefined, variant: "destructive" });
      // The failed ones stay selected, ready for another try.
      setSelectedQueueItems(new Set(failed));
      fetchRequests();
    } catch (e) {
      toast({ title: "Error", variant: "destructive" });
    } finally {
      setIsBulkQueueProcessing(false);
    }
  };

  const handleBulkQueueDelete = async () => {
    if (selectedQueueItems.size === 0) return;
    setIsBulkQueueProcessing(true);
    try {
      const res = await fetch('/api/admin/requests', { 
        method: 'DELETE', 
        headers: { 'Content-Type': 'application/json' }, 
        body: JSON.stringify({ ids: Array.from(selectedQueueItems) }) 
      });
      if (res.ok) {
        toast({ title: "Requests Removed" });
        setSelectedQueueItems(new Set());
        fetchRequests();
      } else {
        const body = await res.json().catch(() => null);
        toast({ title: "Delete Failed", description: body?.error || `HTTP ${res.status}`, variant: "destructive" });
      }
    } catch (e) {
      toast({ title: "Error", variant: "destructive" });
    } finally {
      setIsBulkQueueProcessing(false);
    }
  };
  
  const fetchStats = async () => {
    try {
      const res = await fetch('/api/admin/stats');
      const data = await res.json();
      
      // Fetch the detailed health data
      const healthRes = await fetch('/api/admin/health');
      if (healthRes.ok) {
          setHealthData(await healthRes.json());
      }

      if (res.ok && data.success) {
        setStats({ 
          totalRequests: data.totalRequests, 
          completed30d: data.completed30d, 
          failed30d: data.failed30d, 
          totalUsers: data.totalUsers,
          healthStatus: data.healthStatus || "HEALTHY",
          failureRate: data.failureRate || 0
        });
      }
    } finally { setStatsLoading(false); }
  };

  const fetchRequests = async () => {
    try {
      // 15C: the waiting requests too, for "Link to request..."; the queues below filter by status.
      const res = await fetch('/api/admin/requests?activeOnly=true&includeWaiting=true');
      if (res.ok) setRequests(await res.json());
    } finally { setReqsLoading(false); }
  };

  const fetchDownloads = async () => {
    try {
      const res = await fetch('/api/admin/active-downloads');
      const data = await res.json();
      if (res.ok && data.success) {
        setTorrents(data.activeDownloads || []);
        setErrorMessage(null);
      } else {
        setErrorMessage(data.error);
      }
    } catch (e) {
      setErrorMessage("System communication error.");
    } finally { setDownloadsLoading(false); }
  };

  const fetchUpdates = () => {
      fetch(`/api/admin/update-check?_t=${Date.now()}`, { cache: 'no-store' })
        .then(res => res.json())
        .then(setUpdateData)
        .catch(() => {});
  };

  const fetchAll = () => {
      fetchStats();
      fetchRequests();
      fetchDownloads();
      fetchUpdates();
  };

  const ADMIN_DASHBOARD_POLL_INTERVAL_MS = 15 * 1000; // 15 seconds
  const ADMIN_ALERT_POLL_INTERVAL_MS = 300 * 1000; // 5 minutes

  useEffect(() => {
    fetchAll();
    
    const dashboardInterval = setInterval(() => {
        fetchStats();
        fetchRequests();
        fetchDownloads();
    }, ADMIN_DASHBOARD_POLL_INTERVAL_MS);

    const alertInterval = setInterval(() => {
        fetchUpdates();
    }, ADMIN_ALERT_POLL_INTERVAL_MS);

    return () => {
        clearInterval(dashboardInterval);
        clearInterval(alertInterval);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleApprovalAction = async (id: string, status: 'PENDING' | 'CANCELLED') => {
    try {
      const res = await fetch('/api/request', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status }) });
      if (res.ok) {
        toast({ title: status === 'PENDING' ? "Request Approved" : "Request Denied" });
        fetchRequests();
        setSelectedRequests(prev => { const n = new Set(prev); n.delete(id); return n; });
      } else {
        const body = await res.json().catch(() => null);
        toast({ title: status === 'PENDING' ? "Approval Failed" : "Denial Failed", description: body?.error || `HTTP ${res.status}`, variant: "destructive" });
      }
    } catch (e) { toast({ title: "Error", variant: "destructive" }); }
  };

  const toggleSelection = (id: string) => {
    setSelectedRequests(prev => {
        const newSet = new Set(prev);
        if (newSet.has(id)) newSet.delete(id);
        else newSet.add(id);
        return newSet;
    });
  };

  const handleBulkApprovalAction = async (status: 'PENDING' | 'CANCELLED') => {
      if (selectedRequests.size === 0) return;
      setIsBulkProcessing(true);
      try {
          const ids = Array.from(selectedRequests);
          const { succeeded, failed, firstError } = await runBulk(ids, id =>
              fetch('/api/request', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status }) })
          );
          const approving = status === 'PENDING';
          if (failed.length === 0) {
              toast({
                  title: approving ? "Bulk Approval Complete" : "Bulk Denial Complete",
                  description: `${approving ? 'Approved' : 'Denied'} ${succeeded.length} request${succeeded.length === 1 ? '' : 's'}.`
              });
          } else {
              toast({ title: `${failed.length} of ${ids.length} ${approving ? 'approvals' : 'denials'} failed`, description: firstError ?? undefined, variant: "destructive" });
          }
          // The failed ones stay selected, ready for another try.
          setSelectedRequests(new Set(failed));
          fetchRequests();
      } catch(e) {
          toast({ title: "Error", description: "Failed to process some requests", variant: "destructive" });
      } finally {
          setIsBulkProcessing(false);
      }
  };

  const handleRetryRequest = async (id: string) => {
    toast({ title: "Retrying...", description: "Attempting to restart download." });
    try {
        const res = await fetch('/api/request/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
        if (res.ok) {
            // beta.070: what Retry did when it isn't a download starting now (a search put off, an import run again).
            const data: { message?: string } = await res.json().catch(() => ({}));
            if (data.message) toast({ title: "Retry", description: data.message });
            fetchRequests();
        }
        else toast({ title: "Retry Failed", variant: "destructive" });
    } catch (e) { toast({ title: "Error", variant: "destructive" }); }
  }

  const handleManualImport = async (requestId: string, torrentName: string, torrentId: string) => {
    setImporting(torrentName)
    try {
      const res = await fetch('/api/admin/manual-import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId, torrentName, torrentId }) })
      const data: { filed?: boolean; message?: string; error?: string } = await res.json().catch(() => ({}))
      if (res.ok) {
        // Needs Review slice: a download of an issue the library already has closes its request
        // without filing a second copy - the note says where the download is.
        toast(data.filed === false ? { title: "Already in the library", description: data.message } : { title: "Import Successful" });
        fetchAll();
      } else toast({ title: "Import Failed", description: data.error, variant: "destructive" });
    } catch (e) { toast({ title: "Error", variant: "destructive" }); } finally { setImporting(null); }
  }

  const handleAutoImport = async (torrentName: string, torrentId: string) => {
      setImporting(torrentName);
      try {
          const res = await fetch('/api/admin/download/auto-import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ torrentName, torrentId })
          });
          if (res.ok) {
              toast({ title: "Auto-Import Successful", description: "Comic imported into the 'Other' library folder." });
              fetchAll();
          } else {
              toast({ title: "Import Failed", variant: "destructive" });
          }
      } catch (e) {
          toast({ title: "Error", variant: "destructive" });
      } finally {
          setImporting(null);
      }
  }

  const handleIgnoreDownload = async (torrentId: string) => {
      setIgnoringId(torrentId);
      try {
          const res = await fetch('/api/admin/download/ignore', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ downloadId: torrentId })
          });
          if (res.ok) {
              toast({ title: "Download Ignored", description: "This item has been hidden from Omnibus." });
              setTorrents(prev => prev.filter(t => t.id !== torrentId));
          }
      } catch (e) {
          toast({ title: "Error", variant: "destructive" });
      } finally {
          setIgnoringId(null);
      }
  }

  const initiateDeleteRequest = (id: string, name: string) => {
    setRequestToDelete({ id, name });
    setDeleteConfirmOpen(true);
  }

  const handleConfirmedDelete = async () => {
    if (!requestToDelete) return;
    setIsDeleting(true);
    try {
        const res = await fetch(`/api/admin/requests?id=${requestToDelete.id}`, { method: 'DELETE' });
        if (res.ok) {
            toast({ title: "Request Deleted" });
            setRequests(prev => prev.filter(r => r.id !== requestToDelete.id));
            setDeleteConfirmOpen(false);
        } else throw new Error("Failed to delete");
    } catch (error: unknown) { toast({ title: "Error", description: getErrorMessage(error), variant: "destructive" }); }
    finally { setIsDeleting(false); setRequestToDelete(null); }
  }

  // After a successful upload from a MANUAL_DDL row, auto-dismiss that request: its file is now on the
  // server (headed for import via watched-sync), so the "Needs Admin" entry is done. Mirrors the trash
  // button's DELETE, minus the confirmation prompt.
  const handleManualUploadComplete = async (requestId?: string) => {
    if (requestId) {
      try {
        const res = await fetch(`/api/admin/requests?id=${requestId}`, { method: 'DELETE' });
        if (res.ok) setRequests(prev => prev.filter(r => r.id !== requestId));
        else toast({ title: "Uploaded — but couldn't clear the request", description: "Remove it manually with the trash button.", variant: "destructive" });
      } catch (error: unknown) {
        toast({ title: "Uploaded — but couldn't clear the request", description: getErrorMessage(error), variant: "destructive" });
      }
    }
    setUploadReq(null);
    fetchAll();
  }

const mappedRequests = requests.map(req => {
      let liveStatus = req.status;
      let liveProgress = req.progress;

      if (req.status === 'DOWNLOADING') {
          let match = null;
          
          if (req.downloadLink && !req.downloadLink.startsWith('http')) {
              match = torrents.find((d) => d.id?.toLowerCase() === req.downloadLink?.toLowerCase());
          }
          if (!match && req.activeDownloadName) {
              match = torrents.find((d) => d.name === req.activeDownloadName);
          }
          
          if (!match && req.activeDownloadName) {
              // Checked just above; and a client always names a download (Transmission's type leaves it optional).
              match = torrents.find((d) => {
                  const reqNameLower = req.activeDownloadName!.toLowerCase();
                  const torNameLower = d.name!.toLowerCase();

                  const extractNum = (str: string) => {
                      const clean = str.replace(/\.\w+$/, '').replace(/\[\d{4}(?:-\d{4})?\]/g, '').replace(/\(\d{4}(?:-\d{4})?\)/g, '');
                      const chMatch = clean.match(/(?:ch(?:apter)?\s*\.?)\s*0*(\d+(?:\.\d+)?)/i);
                      if (chMatch) return parseFloat(chMatch[1]);
                      const issueMatch = clean.match(/(?:#|issue\s*#?)\s*0*(\d+(?:\.\d+)?)/i);
                      if (issueMatch) return parseFloat(issueMatch[1]);
                      const volMatch = clean.match(/(?:vol(?:ume)?\s*\.?|v\s*\.?)\s*0*(\d{1,3}(?:\.\d+)?)(?!\d)/i);
                      if (volMatch) return parseFloat(volMatch[1]);
                      const fallbacks = [...clean.matchAll(/(?<=^|[^a-zA-Z0-9])0*(\d+(?:\.\d+)?)(?=[^a-zA-Z0-9]|$)/g)];
                      if (fallbacks.length > 0) {
                          for (let i = fallbacks.length - 1; i >= 0; i--) {
                              const numVal = parseFloat(fallbacks[i][1]);
                              // Ignore titles disguised as issue numbers
                              if (numVal >= 1900 && numVal <= 2099) continue;
                              return numVal;
                          }
                      }
                      return null;
                  };

                  const reqNum = extractNum(reqNameLower);
                  const torNum = extractNum(torNameLower);

                  const reqYearMatch = reqNameLower.match(/[\(\[]?(19|20)\d{2}[\)\]]?/);
                  const reqYear = reqYearMatch ? reqYearMatch[1] : null;

                  const torYearMatch = torNameLower.match(/[\(\[]?(19|20)\d{2}[\)\]]?/);
                  const torYear = torYearMatch ? torYearMatch[1] : null;

                  if (reqYear && torYear && reqYear !== torYear) {
                      return false; 
                  }

                  if (reqNum !== null && torNum !== null) {
                      if (reqNum !== torNum) return false; 
                  } else if (reqNum !== null && torNum === null) {
                      if (reqNum !== 1) return false; 
                  }

                  const cleanReqName = reqNameLower.replace(/[0-9]/g, '');
                  const cleanTorName = torNameLower.replace(/[0-9]/g, '');
                  
                  const reqWords = cleanReqName.replace(/[^a-z]/g, ' ').split(/\s+/).filter((w: string) => w.length > 2 && !junkWords.includes(w));
                  const torWords = cleanTorName.replace(/[^a-z]/g, ' ').split(/\s+/).filter((w: string) => w.length > 2 && !junkWords.includes(w));
                  
                  if (reqWords.length === 0 || torWords.length === 0) return false;

                  let matches = 0;
                  reqWords.forEach((w: string) => { if (torWords.includes(w)) matches++; });
                  
                  const maxLength = Math.max(reqWords.length, torWords.length);
                  return (matches / maxLength) >= 0.7; 
              });
          }

          if (match) {
              liveProgress = parseFloat(match.progress);
              if (['pausedDL', 'stalledDL', 'error'].includes(match.status)) liveStatus = 'STALLED';
              else if (match.status === 'uploading' || match.status === 'stalledUP' || liveProgress >= 100) {
                  liveStatus = 'IMPORTING'; 
                  liveProgress = 100;
              }
          }
      }
      return { ...req, status: liveStatus, progress: liveProgress };
  });

  const pendingRequests = mappedRequests.filter(r => ['PENDING', 'MANUAL_DDL', 'DOWNLOADING', 'STALLED', 'FAILED', 'ERROR', 'IMPORTING'].includes(r.status));
  const pendingApprovals = mappedRequests.filter(r => r.status === 'PENDING_APPROVAL');

  const activeList = torrents.filter(t => {
      if (parseFloat(t.progress) >= 100) return false;
      const isMatched = mappedRequests.some(r => 
          (r.status === 'DOWNLOADING' || r.status === 'IMPORTED' || r.status === 'STALLED' || r.status === 'IMPORTING') &&
          (r.downloadLink?.toLowerCase() === t.id.toLowerCase() || r.activeDownloadName === t.name)
      );
      return !isMatched;
  });

  const completedUnmatched = torrents.filter(t => {
      if (parseFloat(t.progress) < 100) return false;
      const isMatched = mappedRequests.some(r => 
          (r.status === 'DOWNLOADING' || r.status === 'IMPORTED' || r.status === 'COMPLETED' || r.status === 'IMPORTING') &&
          (r.downloadLink?.toLowerCase() === t.id.toLowerCase() || r.activeDownloadName === t.name)
      );
      return !isMatched;
  });

  return (
    <div className="container mx-auto py-6 sm:py-10 px-4 sm:px-6 space-y-8 sm:space-y-10 transition-colors duration-300">
      
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground">Admin Dashboard</h1>
        <Button variant="outline" size="sm" onClick={fetchAll} disabled={statsLoading || reqsLoading || downloadsLoading} className="h-10 sm:h-9 w-full sm:w-auto border-border hover:bg-muted text-foreground transition-colors">
            {(statsLoading || reqsLoading || downloadsLoading) ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <RefreshCw className="w-4 h-4 mr-2" />}
            Refresh Status
        </Button>
      </div>

      {errorMessage && !downloadsLoading && (
        <Alert variant="destructive" className="animate-in fade-in slide-in-from-top-2">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Connection Issue</AlertTitle>
          <AlertDescription>{errorMessage}. Please verify your settings in the Download Clients tab.</AlertDescription>
        </Alert>
      )}
      
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-6">
          {statsLoading ? (
            <><StatSkeleton /><StatSkeleton /><StatSkeleton /><StatSkeleton /><StatSkeleton /><StatSkeleton /></>
          ) : (
            <>
              <Card className="shadow-sm border-border bg-background">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs sm:text-sm font-medium text-foreground">Total Requests</CardTitle>
                  <TrendingUp className="h-4 w-4 text-muted-foreground hidden sm:block" />
                </CardHeader>
                <CardContent>
                  <div className="text-xl sm:text-2xl font-bold text-foreground">{stats.totalRequests}</div>
                  <p className="text-[10px] sm:text-xs text-muted-foreground pt-1">All time requests</p>
                </CardContent>
              </Card>

              <Card className="shadow-sm border-border bg-background">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs sm:text-sm font-medium text-foreground">Active Downloads</CardTitle>
                  <Download className="h-4 w-4 text-muted-foreground hidden sm:block" />
                </CardHeader>
                <CardContent>
                  <div className="text-xl sm:text-2xl font-bold text-primary">{activeList.length + pendingRequests.length}</div>
                  <p className="text-[10px] sm:text-xs text-muted-foreground pt-1">Queue & searches</p>
                </CardContent>
              </Card>

              <Card className="shadow-sm border-green-200 bg-green-50/30 dark:border-green-900/50 dark:bg-green-900/10">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs sm:text-sm font-medium">Completed (30d)</CardTitle>
                  <CheckCircle2 className="h-4 w-4 text-green-600 hidden sm:block" />
                </CardHeader>
                <CardContent>
                  <div className="text-xl sm:text-2xl font-bold text-green-600 dark:text-green-400">{stats.completed30d}</div>
                  <p className="text-[10px] sm:text-xs text-muted-foreground pt-1">Finished in last 30 days</p>
                </CardContent>
              </Card>

              <Card className="shadow-sm border-red-200 bg-red-50/30 dark:border-red-900/50 dark:bg-red-900/10">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs sm:text-sm font-medium">Failed (30d)</CardTitle>
                  <XCircle className="h-4 w-4 text-red-600 hidden sm:block" />
                </CardHeader>
                <CardContent>
                  <div className="text-xl sm:text-2xl font-bold text-red-600 dark:text-red-400">{stats.failed30d}</div>
                  <p className="text-[10px] sm:text-xs text-muted-foreground pt-1">Errors in last 30 days</p>
                </CardContent>
              </Card>

              <Card className="shadow-sm border-border bg-background">
                <CardHeader className="flex flex-row items-center justify-between pb-2">
                  <CardTitle className="text-xs sm:text-sm font-medium text-foreground">Total Users</CardTitle>
                  <Users className="h-4 w-4 text-muted-foreground hidden sm:block" />
                </CardHeader>
                <CardContent>
                  <div className="text-xl sm:text-2xl font-bold text-foreground">{stats.totalUsers}</div>
                  <p className="text-[10px] sm:text-xs text-muted-foreground pt-1">Registered accounts</p>
                </CardContent>
              </Card>

              {/* System Health / Updates Card */}
              <div className="block transition-transform hover:scale-[1.02] h-full" onClick={() => setHealthModalOpen(true)}>
              {updateData?.updateAvailable ? (
                  <Card className="shadow-sm border-primary bg-primary/10 hover:bg-primary/20 transition-colors cursor-pointer h-full">
                    <CardHeader className="flex flex-row items-center justify-between pb-2">
                      <CardTitle className="text-xs sm:text-sm font-medium text-foreground">System Health</CardTitle>
                      <span className="flex h-2.5 w-2.5 relative">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75"></span>
                        <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-primary"></span>
                      </span>
                    </CardHeader>
                    <CardContent>
                      <div className="text-xl sm:text-2xl font-bold text-primary">Update Available!</div>
                      <p className="text-[10px] sm:text-xs text-muted-foreground pt-1 font-medium">
                        v{updateData.currentVersion} &rarr; <span className="text-foreground font-bold">v{updateData.latestVersion}</span>
                      </p>
                    </CardContent>
                  </Card>
              ) : (
                  <Card 
                  className={`shadow-sm transition-colors duration-500 h-full cursor-pointer hover:shadow-md ${
                      !healthData ? "border-border bg-background" :
                      healthData.status === "HEALTHY" ? "border-green-200 bg-green-50/30 dark:border-green-900/50 dark:bg-green-900/10" : 
                      healthData.status === "WARNING" ? "border-amber-200 bg-amber-50/30 dark:border-amber-900/50 dark:bg-amber-900/10" :
                      "border-red-200 bg-red-50/30 dark:border-red-900/50 dark:bg-red-900/10"
                  }`}
              >
                  <CardHeader className="flex flex-row items-center justify-between pb-2">
                    <CardTitle className="text-xs sm:text-sm font-medium">System Health</CardTitle>
                    {healthData?.status === 'DEGRADED' ? <XCircle className="h-4 w-4 text-red-600" /> : 
                     healthData?.status === 'WARNING' ? <AlertTriangle className="h-4 w-4 text-amber-600" /> : 
                     <Activity className="h-4 w-4 text-green-600" />}
                  </CardHeader>
                  <CardContent>
                    <div className={`text-xl sm:text-2xl font-bold ${
                        !healthData ? "text-foreground" :
                        healthData.status === "HEALTHY" ? "text-green-600" : 
                        healthData.status === "WARNING" ? "text-amber-600" : "text-red-600"
                    }`}>
                      {healthData?.status === 'HEALTHY' ? "Healthy" : 
                       healthData?.status === 'WARNING' ? "Warning" : 
                       healthData?.status === 'DEGRADED' ? "Degraded" : "Loading..."}
                    </div>
                    <p className="text-[10px] sm:text-xs text-muted-foreground pt-1">
                      v{updateData?.currentVersion || "1.0.0"} • {healthData?.status === 'HEALTHY' ? "All systems operational. Click for details." : 
                       "Issues detected. Click to view diagnostics."}
                    </p>
                  </CardContent>
              </Card>
              )}
              </div>
            </>
          )}
      </div>

      <div className="space-y-4">
        <div className="flex items-center gap-2 px-1">
          <Settings className="w-5 h-5 text-foreground" />
          <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">Control Panel</h2>
        </div>
        <Card className="shadow-sm border-border overflow-hidden bg-background">
          <CardContent className="p-0">
            <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-border">
              
              <div className="p-2 sm:p-4 space-y-1 sm:space-y-2">
                <h4 className="text-[10px] sm:text-xs font-black text-muted-foreground uppercase tracking-wider mb-1 sm:mb-2 px-2 pt-2">Library Management</h4>
                <Link href="/admin/smart-match" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-primary/10 p-2 rounded-md group-hover:bg-primary/20 transition-colors"><Sparkles className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Smart Matcher</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Auto-scan and bulk match metadata.</p>
                  </div>
                </Link>
                <Link href="/admin/diagnostics" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-primary/10 p-2 rounded-md group-hover:bg-primary/20 transition-colors"><ShieldAlert className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Diagnostics</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Detect orphaned files & ghost records.</p>
                  </div>
                </Link>
                <Link href="/admin/reports" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-primary/10 p-2 rounded-md group-hover:bg-primary/20 transition-colors"><AlertTriangle className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Reported Issues</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Review user reports for broken files.</p>
                  </div>
                </Link>
                <Link href="/admin/upload" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-primary/10 p-2 rounded-md group-hover:bg-primary/20 transition-colors"><UploadCloud className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Manual Upload</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Upload files to Watched or Unmatched.</p>
                  </div>
                </Link>
              </div>

              <div className="p-2 sm:p-4 space-y-1 sm:space-y-2">
                <h4 className="text-[10px] sm:text-xs font-black text-muted-foreground uppercase tracking-wider mb-1 sm:mb-2 px-2 pt-2">System & Monitoring</h4>
                <Link href="/admin/analytics" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-primary/10 p-2 rounded-md group-hover:bg-primary/20 transition-colors"><BarChart3 className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Analytics & Insights</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Storage, usage, and system health.</p>
                  </div>
                </Link>
                <Link href="/admin/jobs" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-primary/10 p-2 rounded-md group-hover:bg-primary/20 transition-colors"><Calendar className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Scheduled Jobs</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Manage background automation.</p>
                  </div>
                </Link>
                <Link href="/admin/logs" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-primary/10 p-2 rounded-md group-hover:bg-primary/20 transition-colors"><FileText className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">System Logs</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">View activity and debug issues.</p>
                  </div>
                </Link>
                <Link href="/admin/updates" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-primary/10 p-2 rounded-md group-hover:bg-primary/20 transition-colors"><Rocket className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">System Updates</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Check version and release history.</p>
                  </div>
                </Link>
              </div>

              <div className="p-2 sm:p-4 space-y-1 sm:space-y-2">
                <h4 className="text-[10px] sm:text-xs font-black text-muted-foreground uppercase tracking-wider mb-1 sm:mb-2 px-2 pt-2">Configuration & Access</h4>
                <Link href="/admin/settings" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-muted p-2 rounded-md group-hover:bg-muted/80 transition-colors"><Settings className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Settings</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Configure clients, API keys, paths.</p>
                  </div>
                </Link>
                <Link href="/admin/users" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-muted p-2 rounded-md group-hover:bg-muted/80 transition-colors"><Users className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Users</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Manage accounts and roles.</p>
                  </div>
                </Link>
                <Link href="/admin/trophies" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-muted p-2 rounded-md group-hover:bg-muted/80 transition-colors"><Trophy className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Trophies</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Manage platform achievements.</p>
                  </div>
                </Link>
                <Link href="/admin/email-templates" className="flex items-start gap-3 group hover:bg-muted/50 p-3 rounded-md transition-colors">
                  <div className="bg-muted p-2 rounded-md group-hover:bg-muted/80 transition-colors"><Mail className="w-5 h-5 text-primary" /></div>
                  <div className="pt-0.5">
                    <h5 className="text-sm sm:text-base font-bold leading-none group-hover:text-primary transition-colors text-foreground">Email Templates</h5>
                    <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug mt-1.5">Customize outbound email content.</p>
                  </div>
                </Link>
              </div>

            </div>
          </CardContent>
        </Card>
      </div>

      {pendingApprovals.length > 0 && (
        <div className="space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-500">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 px-1">
            <div className="flex items-center gap-2">
              <Clock className="w-5 h-5 text-orange-500" />
              <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">Requests Awaiting Approval</h2>
              <Badge className="bg-orange-500 text-white ml-2">{pendingApprovals.length}</Badge>
            </div>

            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
              <Button 
                variant="outline" 
                size="sm" 
                className="h-10 sm:h-9 flex-1 sm:flex-none border-border hover:bg-muted text-foreground"
                onClick={() => {
                  if (selectedRequests.size === pendingApprovals.length) setSelectedRequests(new Set());
                  else setSelectedRequests(new Set(pendingApprovals.map(r => r.id)));
                }}
              >
                {selectedRequests.size === pendingApprovals.length ? "Deselect All" : "Select All"}
              </Button>
              
              {selectedRequests.size > 0 && (
                <>
                  <Button size="sm" className="h-10 sm:h-9 flex-1 sm:flex-none bg-green-600 hover:bg-green-700 text-white font-bold" disabled={isBulkProcessing} onClick={() => handleBulkApprovalAction('PENDING')}>
                    {isBulkProcessing ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : <ThumbsUp className="w-4 h-4 mr-1" />}
                    Approve ({selectedRequests.size})
                  </Button>
                  <Button size="sm" variant="destructive" className="h-10 sm:h-9 flex-1 sm:flex-none font-bold border-red-200 dark:border-red-900/50" disabled={isBulkProcessing} onClick={() => handleBulkApprovalAction('CANCELLED')}>
                    {isBulkProcessing ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : <ThumbsDown className="w-4 h-4 mr-1" />}
                    Deny ({selectedRequests.size})
                  </Button>
                </>
              )}
            </div>
          </div>
          
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
            {pendingApprovals.map((req) => (
              <Card 
                key={req.id} 
                className={`relative overflow-hidden shadow-md transition-all hover:shadow-lg cursor-pointer ${
                  selectedRequests.has(req.id) 
                  ? 'ring-2 ring-primary border-primary bg-primary/10' 
                  : 'border-orange-200 bg-orange-50/20 dark:border-orange-900/40 dark:bg-orange-900/10'
                }`}
                onClick={() => toggleSelection(req.id)}
              >
                <div className="absolute top-2 right-2 z-10">
                  <div className={`w-5 h-5 rounded border flex items-center justify-center transition-colors ${selectedRequests.has(req.id) ? 'bg-primary border-primary text-primary-foreground' : 'bg-background/80 border-border text-transparent'}`}>
                    <Check className="w-3.5 h-3.5" />
                  </div>
                </div>

                <CardContent className="p-3 sm:p-4 flex h-36 sm:h-44 gap-3 sm:gap-4">
                  <div className="w-20 sm:w-24 h-full bg-muted shrink-0 rounded-lg overflow-hidden border border-border flex items-center justify-center">
                    {req.imageUrl ? <img src={req.imageUrl} className="w-full h-full object-cover" alt="" /> : <ImageIcon className="w-8 h-8 text-muted-foreground/50" />}
                  </div>

                  <div className="flex-1 flex flex-col justify-between min-w-0">
                    <div className="space-y-1.5 pr-6">
                      <h3 className="font-bold text-sm truncate text-foreground" title={req.seriesName}>{req.seriesName}</h3>
                      <div className="space-y-1">
                        <p className="text-[10px] text-muted-foreground flex items-center gap-1.5"><Users className="w-3 h-3 text-primary shrink-0" /> <span className="truncate">Requested by: <span className="font-bold text-foreground">{req.userName}</span></span></p>
                        <p className="text-[10px] text-muted-foreground flex items-center gap-1.5"><Calendar className="w-3 h-3 text-muted-foreground shrink-0" /> <span className="truncate">{new Date(req.createdAt).toLocaleString()}</span></p>
                      </div>
                    </div>

                    <div className="flex gap-2 pt-2">
                      <Button 
                        size="sm" 
                        className="flex-1 h-10 sm:h-8 bg-green-600 hover:bg-green-700 text-white font-bold text-xs sm:text-[10px] shadow-sm" 
                        onClick={(e) => { e.stopPropagation(); handleApprovalAction(req.id, 'PENDING'); }}
                      >
                        <ThumbsUp className="w-3.5 h-3.5 sm:w-3 sm:h-3 mr-1" /> Approve
                      </Button>
                      <Button 
                        variant="outline" 
                        size="sm" 
                        className="flex-1 h-10 sm:h-8 border-red-200 text-red-600 hover:bg-red-50 dark:border-red-900/50 dark:text-red-400 dark:hover:bg-red-900/20 font-bold text-xs sm:text-[10px] shadow-sm" 
                        onClick={(e) => { e.stopPropagation(); handleApprovalAction(req.id, 'CANCELLED'); }}
                      >
                        <ThumbsDown className="w-3.5 h-3.5 sm:w-3 sm:h-3 mr-1" /> Deny
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-4">
  <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 px-1">
    <div className="flex items-center gap-2">
        <Activity className="w-5 h-5 text-primary" />
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">Active Download Queue</h2>
        {pendingRequests.length > 0 && <Badge variant="secondary" className="ml-2">{pendingRequests.length}</Badge>}
    </div>

    {/* --- NEW BULK ACTIONS BAR --- */}
    {pendingRequests.length > 0 && (
      <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
        <div className="flex items-center gap-2 mr-2 bg-muted/50 px-3 py-1.5 rounded-md border border-border">
          <Checkbox 
            id="select-all-queue"
            checked={selectedQueueItems.size === pendingRequests.length && pendingRequests.length > 0}
            onCheckedChange={(checked) => {
              if (checked) setSelectedQueueItems(new Set(pendingRequests.map(r => r.id)));
              else setSelectedQueueItems(new Set());
            }}
          />
          <Label htmlFor="select-all-queue" className="text-xs font-bold cursor-pointer">Select All</Label>
        </div>

        {selectedQueueItems.size > 0 && (
          <div className="flex gap-2 animate-in fade-in zoom-in-95">
            <Button 
              size="sm" 
              variant="outline" 
              className="h-9 border-primary/30 text-primary bg-primary/10 hover:bg-primary/20 font-bold"
              onClick={handleBulkQueueRetry}
              disabled={isBulkQueueProcessing}
            >
              {isBulkQueueProcessing ? <Loader2 className="w-4 h-4 animate-spin mr-2"/> : <RefreshCw className="w-4 h-4 mr-2"/>}
              Retry ({selectedQueueItems.size})
            </Button>
            <Button 
              size="sm" 
              variant="destructive" 
              className="h-9 font-bold"
              onClick={handleBulkQueueDelete}
              disabled={isBulkQueueProcessing}
            >
              <Trash2 className="w-4 h-4 mr-2"/>
              Delete
            </Button>
          </div>
        )}
      </div>
    )}
  </div>

        <Card className={`shadow-sm bg-primary/5 transition-all ${pendingRequests.length === 0 && activeList.length === 0 ? 'border border-dashed border-primary/30' : 'border border-primary/20'}`}>
          <CardContent className="p-2 sm:p-4 space-y-4">
              <div className="flex justify-between items-center hidden sm:flex">
                  <p className="text-sm text-primary/80 px-1">Monitor live transfers from your download clients and pending requests.</p>
              </div>

              {downloadsLoading || reqsLoading ? (
                  <QueueSkeleton />
              ) : (
                  <div className="space-y-3 sm:space-y-4">
                      {pendingRequests.length === 0 && activeList.length === 0 && (
                          <div className="flex flex-col items-center justify-center py-12 text-center space-y-3">
                              <div className="bg-muted p-4 rounded-full"><Download className="h-10 w-10 text-muted-foreground/50" /></div>
                              <p className="text-sm font-bold text-foreground">No active downloads or pending searches.</p>
                          </div>
                      )}

                      {pendingRequests.map((req) => {
                        const isExhausted = ['STALLED', 'FAILED', 'ERROR'].includes(req.status) && (req.retryCount >= 3) && !req.heldFor;
                        const isSelected = selectedQueueItems.has(req.id);
                        // beta.035: held for a paused service - it waits and is tried again on its own.
                        const isPaused = req.status === 'STALLED' && !!req.heldFor;

                        return (
                        <div 
                          key={req.id} 
                          onClick={() => toggleQueueSelection(req.id)}
                          className={`flex flex-col md:flex-row items-start md:items-center justify-between p-3 sm:p-4 bg-background border rounded-lg shadow-sm gap-3 sm:gap-4 transition-all cursor-pointer ${
                            isSelected ? 'border-primary ring-2 ring-primary/10 bg-primary/5' : 'hover:border-primary/50 border-border'
                          } ${isExhausted ? 'border-red-300 dark:border-red-900 bg-red-50/30 dark:bg-red-900/10' : ''}`}
                        >
                            <div className="flex gap-3 w-full md:w-auto md:flex-1 min-w-0">
                              {/* --- NEW CHECKBOX --- */}
                              <div className="flex items-center pt-1" onClick={(e) => e.stopPropagation()}>
                                <Checkbox 
                                    checked={isSelected}
                                    onCheckedChange={() => toggleQueueSelection(req.id)}
                                />
                                </div>
                                <div className="w-10 h-14 sm:w-12 sm:h-16 bg-muted shrink-0 rounded overflow-hidden border border-border flex items-center justify-center">
                                  {req.imageUrl ? (
                                      <img src={req.imageUrl} className="w-full h-full object-cover" alt="" />
                                  ) : (
                                      <ImageIcon className="w-4 h-4 text-muted-foreground/50" />
                                  )}
                                </div>

                                <div className="flex-1 min-w-0 flex flex-col justify-center">
                                    <div className="flex items-center gap-2 mb-1">
                                        <span className="font-bold text-sm sm:text-base truncate text-foreground">{req.seriesName}</span>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] sm:text-xs text-muted-foreground">
                                        <Badge variant={req.status === 'MANUAL_DDL' ? 'destructive' : req.status === 'IMPORTING' ? 'secondary' : 'outline'} className={`text-[9px] uppercase font-black px-1.5 py-0 ${req.status === 'STALLED' && !isPaused ? 'border-orange-500 text-orange-600' : ''} ${isPaused ? 'border-amber-500 text-amber-600' : ''} ${isExhausted ? 'border-red-500 text-red-600' : ''} ${req.status === 'IMPORTING' ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400 border-blue-300' : ''}`}>
                                            {req.status === 'MANUAL_DDL' ? 'GETCOMICS' : req.status === 'IMPORTING' ? 'IMPORTING...' : isPaused ? 'PAUSED' : req.status}
                                        </Badge>
                                        {isPaused && (
                                            <span className="font-medium text-amber-600 truncate" title={req.statusNote || undefined}>Tried again automatically</span>
                                        )}
                                        {req.status === 'STALLED' && !isPaused && (
                                            <Badge variant="outline" className="text-[9px] uppercase font-black px-1.5 py-0 border-blue-500 text-blue-600 bg-blue-50 dark:bg-blue-900/20">
                                                Perform Interactive Search
                                            </Badge>
                                        )}
                                        <span className="flex items-center gap-1 font-medium truncate"><Users className="w-3 h-3" /> {req.userName}</span>
                                        {req.status === 'DOWNLOADING' && (
                                            <span className="font-mono text-primary font-bold bg-primary/10 px-1.5 rounded">{req.progress}%</span>
                                        )}
                                        {(req.retryCount > 0 && req.status !== 'DOWNLOADING') && (
                                            <span className={`font-mono font-bold px-1.5 rounded ${isExhausted ? 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-400' : 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-400'}`}>
                                                Retry {req.retryCount}/3
                                            </span>
                                        )}
                                    </div>
                                </div>
                              </div>
                              
                              {/* #260: wraps, so a narrow card never pushes buttons off its edges */}
                              <div className="flex flex-wrap items-center gap-2 w-full md:w-auto shrink-0 justify-end pt-1 md:pt-0 border-t md:border-t-0 border-border md:border-transparent mt-1 md:mt-0">
                                  {isExhausted && (
                                      <div className="text-[10px] text-red-600 bg-red-50 dark:bg-red-900/20 px-2 py-1.5 rounded border border-red-200 dark:border-red-900 flex items-center gap-1 font-bold animate-pulse">
                                          <AlertTriangle className="w-3 h-3 hidden sm:block" /> Needs Admin
                                      </div>
                                  )}
                                  {req.seriesPath && (
                                      <Button size="sm" variant="outline" asChild className="h-10 sm:h-8 text-xs font-bold border-border hover:bg-muted text-foreground flex-1 md:flex-none" onClick={(e) => e.stopPropagation()}>
                                          <Link href={`/library/series?path=${encodeURIComponent(req.seriesPath)}`}>
                                              <Library className="w-3 h-3 sm:mr-1" /> <span className="hidden sm:inline">Series</span>
                                          </Link>
                                      </Button>
                                  )}
                                  {req.status === 'MANUAL_DDL' && (
                                      // Two per line until lg: below it one row of all four is wider than the card.
                                      // From md, beside the title, the pair takes only the width it needs.
                                      <div className="grid grid-cols-2 gap-1.5 w-full md:w-auto lg:flex">
                                          <Button size="sm" variant="outline" asChild title="Open the GetComics download link in your browser to clear the Cloudflare check and download the file" className="h-10 sm:h-8 text-xs font-bold flex-1 border-border hover:bg-muted text-foreground" onClick={(e) => e.stopPropagation()}>
                                              <a href={req.downloadLink ?? undefined} target="_blank" rel="noopener noreferrer"><ExternalLink className="w-3 h-3 mr-1" /> Download Manually</a>
                                          </Button>
                                          <Button
                                              size="sm"
                                              variant="outline"
                                              title="Upload the file you downloaded manually — it will be imported automatically"
                                              className="h-10 sm:h-8 text-xs font-bold text-green-600 border-green-300 bg-green-50 hover:bg-green-100 dark:bg-green-900/20 dark:border-green-800"
                                              onClick={(e) => { e.stopPropagation(); setUploadReq(req); }}
                                          >
                                              <UploadCloud className="w-3 h-3 mr-1" /> <span className="hidden sm:inline">Upload</span> File
                                          </Button>
                                          <Button
                                              size="sm"
                                              variant="outline"
                                              className="h-10 sm:h-8 text-xs font-bold text-blue-600 border-blue-300 bg-blue-50 hover:bg-blue-100 dark:bg-blue-900/20 dark:border-blue-800"
                                              onClick={(e) => { e.stopPropagation(); setInteractiveSearchReq(req); }}
                                          >
                                              <Search className="w-3 h-3 mr-1" /> <span className="hidden sm:inline">Interactive</span> Search
                                          </Button>
                                          <Button
                                              size="sm"
                                              variant="outline"
                                              className="h-10 sm:h-8 text-xs font-bold text-blue-500 border-blue-200 bg-blue-50 hover:bg-blue-100 dark:bg-blue-900/20 dark:border-blue-800"
                                              onClick={(e) => { e.stopPropagation(); handleRetryRequest(req.id); }}
                                          >
                                              <RefreshCw className="w-3 h-3 mr-1" /> Retry GetComics
                                          </Button>
                                      </div>
                                  )}
                                  {['STALLED', 'FAILED', 'ERROR'].includes(req.status) && (
                                      <Button size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); handleRetryRequest(req.id); }} className="h-10 sm:h-8 text-xs font-bold text-primary border-primary/30 bg-primary/10 hover:bg-primary/20 flex-1 md:flex-none">
                                          <RefreshCw className="w-3 h-3 mr-1" /> Retry
                                      </Button>
                                  )}
                                  {req.status === 'STALLED' && (
                                      <Button size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); setInteractiveSearchReq(req); }} className="h-10 sm:h-8 text-xs font-bold text-blue-600 border-blue-300 bg-blue-50 hover:bg-blue-100 dark:bg-blue-900/20 dark:border-blue-800 flex-1 md:flex-none">
                                          <Search className="w-3 h-3 mr-1" /> <span className="hidden sm:inline">Interactive</span> Search
                                      </Button>
                                  )}
                                  <Button variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8 text-red-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20" onClick={(e) => { e.stopPropagation(); initiateDeleteRequest(req.id, req.seriesName); }}>
                                      <Trash2 className="w-4 h-4 sm:w-4 sm:h-4" />
                                  </Button>
                              </div>
                          </div>
                      )})}

                      {activeList.map((t) => {
                          return (
                          <div key={t.id} className="flex flex-col md:flex-row items-start md:items-center justify-between p-3 sm:p-4 bg-background border border-border rounded-lg shadow-sm gap-3 sm:gap-4 transition-all hover:border-primary/50">
                              
                              <div className="flex gap-3 w-full md:w-auto md:flex-1 min-w-0">
                                <div className="w-10 h-14 sm:w-12 sm:h-16 bg-muted shrink-0 rounded overflow-hidden border border-border flex items-center justify-center">
                                      <ImageIcon className="w-4 h-4 text-muted-foreground/50" />
                                </div>

                                <div className="flex-1 min-w-0 flex flex-col justify-center">
                                    <p className="font-bold text-sm sm:text-base truncate text-foreground mb-1" title={t.name}>{t.name}</p>
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                        <div className="flex items-center gap-2">
                                          <Badge variant="secondary" className="text-[9px] h-4 uppercase tracking-tighter font-black bg-muted border-border">{t.clientName}</Badge>
                                          <span className="text-[10px] text-muted-foreground font-mono font-medium">{t.size}</span>
                                          <Badge variant="outline" className="text-[9px] uppercase tracking-tighter text-primary border-primary/30">{t.status}</Badge>
                                        </div>
                                    </div>
                                </div>
                              </div>
                              
                              <div className="w-full md:w-48 flex flex-col items-end gap-1.5 shrink-0 pt-1 md:pt-0">
                                  <div className="w-full flex justify-between md:justify-end items-center">
                                      <span className="text-[10px] text-muted-foreground font-medium md:hidden"><Calendar className="w-3 h-3 inline mr-1" /> Active</span>
                                      <span className="font-mono font-black text-primary text-xs sm:text-sm">{t.progress}%</span>
                                  </div>
                                  <div className="w-full bg-muted h-1.5 sm:h-2 rounded-full overflow-hidden shadow-inner border border-border/50">
                                      <div className="bg-primary shadow-sm shadow-primary/50 h-full transition-all duration-500 ease-out" style={{ width: `${t.progress}%` }} />
                                  </div>
                              </div>
                          </div>
                      )})}
                  </div>
              )}
          </CardContent>
        </Card>
      </div>

      {completedUnmatched.length > 0 && (
          <div className="space-y-4">
            <div className="flex items-center gap-2 px-1">
                <HardDrive className="w-5 h-5 text-orange-600 dark:text-orange-400" />
                <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground">Unmatched Finished Downloads</h2>
            </div>
            
            <Card className="shadow-sm border-orange-200 bg-orange-50/20 dark:border-orange-900/40 dark:bg-orange-900/5">
                <CardContent className="p-3 sm:p-4 space-y-4">
                    <p className="text-xs sm:text-sm text-orange-700 dark:text-orange-300 px-1">These files are finished but not linked to a request. You can manually link them, auto-import them as new series, or ignore them.</p>
                    {completedUnmatched.map((torrent) => (
                        <div key={torrent.id} className="flex flex-col xl:flex-row items-start xl:items-center justify-between p-3 sm:p-4 bg-background border border-border rounded-lg shadow-sm gap-3 sm:gap-4">
                            <div className="flex-1 min-w-0 w-full">
                                <p className="font-mono text-xs sm:text-sm truncate font-bold text-foreground break-all whitespace-normal" title={torrent.name}>{torrent.name}</p>
                                <Badge variant="outline" className="text-[9px] mt-1.5 uppercase tracking-tighter border-border text-muted-foreground">{torrent.clientName}</Badge>
                            </div>
                            
                            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 sm:gap-3 w-full xl:w-auto mt-2 xl:mt-0">
                                <div className="flex items-center gap-2 w-full sm:w-auto">
                                    <select 
                                        className="flex-1 min-w-0 sm:w-56 h-12 sm:h-9 rounded-md border border-input bg-background px-3 py-1 text-sm sm:text-xs shadow-sm text-foreground focus:ring-2 focus:ring-primary focus:outline-none"
                                        id={`select-${torrent.id}`}
                                    >
                                        <option value="">Link to request...</option>
                                        {requests.map(r => (
                                            <option key={r.id} value={r.id}>
                                                {/* 15C: a request parked waiting for its issue says so; so does one that needs review. */}
                                                {r.seriesName} ({r.userName}){LINKABLE_LABELLED.includes(r.status) ? ` - ${requestStatusLabel(r.status)}` : ''}
                                            </option>
                                        ))}
                                    </select>
                                    <Button 
                                        size="sm" 
                                        className="h-12 sm:h-9 px-4 shrink-0 font-bold bg-primary hover:bg-primary/90 text-primary-foreground"
                                        disabled={importing === torrent.name}
                                        onClick={() => {
                                            const select = document.getElementById(`select-${torrent.id}`) as HTMLSelectElement;
                                            if (select && select.value) handleManualImport(select.value, torrent.name!, torrent.id);
                                            else toast({ title: "Select a request", description: "You must choose which comic this file belongs to." });
                                        }}
                                    >
                                        {importing === torrent.name ? <Loader2 className="w-4 h-4 animate-spin" /> : "Link"}
                                    </Button>
                                </div>
                                
                                <div className="hidden sm:block h-6 w-px bg-border mx-1" />

                                <div className="flex justify-end gap-2 w-full sm:w-auto">
                                    <Button 
                                        size="sm" 
                                        variant="secondary" 
                                        className="h-12 sm:h-9 text-xs font-bold shadow-sm flex-1 sm:flex-none hover:bg-muted text-foreground" 
                                        disabled={importing === torrent.name} 
                                        onClick={() => handleAutoImport(torrent.name!, torrent.id)}
                                        title="Create a new folder and import automatically"
                                    >
                                        Auto-Import
                                    </Button>
                                    <Button 
                                        size="sm" 
                                        variant="outline" 
                                        className="h-12 sm:h-9 w-12 sm:w-auto px-0 sm:px-3 text-xs font-bold border-border text-muted-foreground hover:bg-muted hover:text-foreground shrink-0" 
                                        disabled={ignoringId === torrent.id} 
                                        onClick={() => handleIgnoreDownload(torrent.id)}
                                        title="Hide this file from Omnibus"
                                    >
                                        {ignoringId === torrent.id ? <Loader2 className="w-4 h-4 animate-spin mr-0 sm:mr-1" /> : <EyeOff className="w-4 h-4 mr-0 sm:mr-1" />}
                                        <span className="hidden sm:inline">Ignore</span>
                                    </Button>
                                </div>
                            </div>
                        </div>
                    ))}
                </CardContent>
            </Card>
          </div>
      )}

      <AdminRequestManagement />

      <ConfirmationDialog 
        isOpen={deleteConfirmOpen}
        onClose={() => setDeleteConfirmOpen(false)}
        onConfirm={handleConfirmedDelete}
        isLoading={isDeleting}
        title="Stop Monitoring Request?"
        description={`This will remove "${requestToDelete?.name}" from your active tracking list and stop any pending searches. The file will not be deleted if it has already finished downloading.`}
        confirmText="Remove Request"
      />

      {/* SYSTEM HEALTH DIAGNOSTICS MODAL */}
      <Dialog open={healthModalOpen} onOpenChange={setHealthModalOpen}>
        <DialogContent className="sm:max-w-2xl bg-background border-border rounded-xl">
          <DialogHeader>
            <DialogTitle className="text-2xl font-bold flex items-center gap-2">
              <Activity className="w-6 h-6 text-primary" /> System Diagnostics
            </DialogTitle>
            <DialogDescription>
              Detailed status report of all core services and configurations. 
              Last checked: {healthData?.lastRun ? new Date(healthData.lastRun).toLocaleTimeString() : 'Never'}
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[60vh] overflow-y-auto pr-2 space-y-3 py-4">
            {!healthData ? (
                <div className="flex justify-center p-10"><Loader2 className="w-8 h-8 animate-spin text-muted-foreground" /></div>
            ) : (
                healthData.checks.map((check) => {
                    // Metron's limits get their own row: tier, daily and per-minute windows, live countdowns.
                    if (check.id === 'metron_limit') return <MetronLimitsRow key={check.id} check={check} />;
                    const isUpdateAvailable = check.id === 'system_update' && check.status === 'warning';
                    return (
                    <div key={check.id} className={`flex items-start gap-3 p-3 rounded-lg border ${isUpdateAvailable ? 'border-primary/50 bg-primary/10 shadow-sm' : 'border-border bg-muted/30'}`}>
                        <div className="shrink-0 mt-0.5">
                            {isUpdateAvailable ? <Rocket className="w-5 h-5 text-primary" /> :
                             check.status === 'ok' ? <CheckCircle2 className="w-5 h-5 text-green-500" /> :
                             check.status === 'warning' ? <AlertTriangle className="w-5 h-5 text-amber-500" /> :
                             <XCircle className="w-5 h-5 text-red-500" />}
                        </div>
                        <div className="flex-1 min-w-0">
                            <h4 className={`font-bold text-sm ${isUpdateAvailable ? 'text-primary' : 'text-foreground'}`}>{check.name}</h4>
                            <p className={`text-xs mt-0.5 ${check.status === 'error' ? 'text-red-500 font-medium' : isUpdateAvailable ? 'text-primary/80 font-medium' : check.status === 'warning' ? 'text-amber-600 dark:text-amber-400 font-medium' : 'text-muted-foreground'}`}>
                                {check.message}
                            </p>
                            
                            {/* Actionable rows (stalled imports / awaiting availability) get a per-item
                                Snooze that dismisses the health warning; other checks show a plain list. */}
                            {check.items && check.items.length > 0 ? (
                                <>
                                    <ul className="mt-2 space-y-1 bg-background/50 p-2 rounded border border-border/50 max-h-40 overflow-y-auto">
                                        {check.items.map((it: { id: string; name: string }) => (
                                            <li key={it.id} className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                                                <span className="truncate" title={it.name}>{it.name}</span>
                                                <Button
                                                    variant="ghost" size="sm" disabled={snoozingHealth}
                                                    className="shrink-0 h-6 px-2 text-[10px] uppercase font-bold tracking-wider"
                                                    onClick={() => handleSnoozeHealth([it.id], { days: 30 })}
                                                >
                                                    <Clock className="w-3 h-3 mr-1" /> Snooze
                                                </Button>
                                            </li>
                                        ))}
                                    </ul>
                                    {check.items.length > 1 && (
                                        <Button
                                            variant="link" size="sm" disabled={snoozingHealth}
                                            className="h-6 px-0 mt-1 text-[10px] uppercase font-bold tracking-wider text-muted-foreground hover:text-foreground"
                                            onClick={() => handleSnoozeHealth(check.items!.map((i: { id: string }) => i.id), { days: 30 })}
                                        >
                                            Snooze all {check.items.length} for 30 days
                                        </Button>
                                    )}
                                </>
                            ) : check.details && check.details.length > 0 ? (
                                <ul className="mt-2 text-[11px] text-muted-foreground list-disc pl-4 space-y-0.5 bg-background/50 p-2 rounded border border-border/50 max-h-24 overflow-y-auto">
                                    {check.details.map((detail: string, i: number) => (
                                        <li key={i} className="truncate" title={detail}>{detail}</li>
                                    ))}
                                </ul>
                            ) : null}
                        </div>
                        {(check.actionLink || check.id === 'system_update') && (
                            <Button variant={isUpdateAvailable ? "default" : "outline"} size="sm" asChild className={`shrink-0 h-8 text-[10px] uppercase font-bold tracking-wider ${isUpdateAvailable ? 'bg-primary hover:bg-primary/90 text-primary-foreground border-0 shadow-md' : ''}`}>
                                <Link href={check.actionLink || '/admin/updates'}>
                                    {check.id === 'system_update' ? (check.status === 'ok' ? 'History' : 'Review Update') : 'Resolve'}
                                </Link>
                            </Button>
                        )}
                    </div>
                )})
            )}
          </div>

          <div className="flex justify-between items-center pt-4 border-t border-border mt-2">
              <Button variant="outline" onClick={() => setHealthModalOpen(false)}>Close</Button>
              <Button 
                className="font-bold bg-primary text-primary-foreground hover:bg-primary/90" 
                disabled={isCheckingHealth}
                onClick={async () => {
                    setIsCheckingHealth(true);
                    const res = await fetch('/api/admin/health?force=true');
                    if (res.ok) setHealthData(await res.json());
                    setIsCheckingHealth(false);
                }}
              >
                  {isCheckingHealth ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
                  Run Health Check
              </Button>
          </div>
        </DialogContent>
      </Dialog>
      
      {interactiveSearchReq && (
        <InteractiveSearchModal 
          isOpen={!!interactiveSearchReq} 
          onClose={() => { setInteractiveSearchReq(null); fetchAll(); }} 
          initialQuery={interactiveSearchReq.activeDownloadName || interactiveSearchReq.seriesName || ""}
          comicData={{
            cvId: parseInt(interactiveSearchReq.volumeId) || 0,
            year: "2024",
            publisher: "Unknown",
            image: interactiveSearchReq.imageUrl || "",
            type: "issue",
            metadataSource: interactiveSearchReq.metadataSource || 'COMICVINE',
            isManga: interactiveSearchReq.isManga // beta.040: a manga request is searched as manga
          }}
          requestId={interactiveSearchReq.id}
        />
      )}

      <ManualUploadDialog
        open={!!uploadReq}
        onOpenChange={(o) => { if (!o) setUploadReq(null); }}
        defaultDestination="watched"
        lockDestination
        requestId={uploadReq?.id}
        onComplete={() => { handleManualUploadComplete(uploadReq?.id); }}
      />
    </div>
  )
}