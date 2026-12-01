"use client"

import { useState, useEffect } from "react"
import { useToast } from "@/components/ui/use-toast"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Loader2, ShieldAlert, Ghost, FileQuestion, FileWarning, Trash2, CheckCircle2, Search, ArrowLeft, EyeOff, Files, Star, AlertTriangle, RefreshCw } from "lucide-react"
import Link from "next/link"
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog"
import { ORPHAN_DESTINATION_NOTE, describeMoveOrphanReply } from "@/lib/diagnostics-move-result"
import type { CorruptedFile, DiagnosticsScanReply, DuplicateGroup, GhostRow, OrphanFile } from "@/types/api/diagnostics"

// Stable key per duplicate group. seriesId + attached lane + issue number identifies the group (#203:
// two annual volumes on one series each own a "#1"); the index keeps it unique even in the
// impossible event of a collision.
const groupKey = (g: DuplicateGroup, idx: number) => `${g.seriesId}_${g.attachedVolumeId || ''}_${g.issueNumber}_${idx}`;
// What a group is called: "Annual #1", "Vol. 2" for a collected book, "Special #1" (#255), prefixed with the attached
// volume's own name when the group lives in one — "The Amazing Spider-Man '96 · Annual #1".
const groupLabel = (g: DuplicateGroup) => {
    const domain = g.laneKind === 'COLLECTED' ? 'Vol.' : g.laneKind === 'SPECIAL' ? 'Special' : g.isAnnual ? 'Annual' : 'Issue';
    return `${g.laneName ? `${g.laneName} · ` : ''}${domain} #${g.issueNumber}`;
};
const DELETE_ALL = '__DELETE_ALL__';
// "Keep every copy" selection state — nothing in the group is deleted. The default for groups the
// detector flags as suspected metadata mispairs (issue #196: files 001 and 004 sharing one DB
// number are different comics, not duplicates — deleting either would remove a real issue).
const KEEP_ALL = '__KEEP_ALL__';

export default function DiagnosticsPage() {
    // PROPER REACT WAY TO SET DOCUMENT TITLE
    useEffect(() => {
        document.title = "Omnibus - Diagnostics";
    }, []);

    const [activeTab, setActiveTab] = useState<'ghosts' | 'orphans' | 'integrity' | 'duplicates'>('ghosts');
    const [isScanning, setIsScanning] = useState(false);
    const [isResolving, setIsResolving] = useState(false);
    
    const [ghosts, setGhosts] = useState<GhostRow[] | null>(null);
    const [orphans, setOrphans] = useState<OrphanFile[] | null>(null);
    const [corrupted, setCorrupted] = useState<CorruptedFile[] | null>(null);

    // Multi-select state for orphans
    const [selectedOrphans, setSelectedOrphans] = useState<Set<string>>(new Set());
    // #284: Delete asks first - a file no issue points to can still be the only copy of an issue.
    const [confirmOrphanDelete, setConfirmOrphanDelete] = useState(false);
    const onlyCopies = orphans?.filter(orphan => selectedOrphans.has(orphan.path) && !orphan.hasOtherCopy) ?? [];

    const [duplicates, setDuplicates] = useState<DuplicateGroup[] | null>(null);
    // Per-group keeper selection: groupKey -> the file id to KEEP (or DELETE_ALL to remove every copy).
    const [keepMap, setKeepMap] = useState<Record<string, string>>({});
    // Files queued for a confirmed deletion.
    const [pendingDelete, setPendingDelete] = useState<{ ids: string[]; label: string } | null>(null);

    const { toast } = useToast();

    const runScan = async (type: 'scan-ghosts' | 'scan-orphans' | 'scan-integrity' | 'scan-duplicates') => {
        setIsScanning(true);
        try {
            const res = await fetch('/api/admin/diagnostics', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: type })
            });
            const data: DiagnosticsScanReply = await res.json();

            // A failed scan answers { error } without its list: the tab stays "not scanned" (every read
            // below checks the list for truth, so null and the old undefined render the same).
            if (type === 'scan-ghosts') setGhosts(data.ghosts ?? null);
            if (type === 'scan-orphans') {
                if (!res.ok) throw new Error(data.error || "Orphan scan failed.");
                setOrphans(data.orphans ?? null);
                setSelectedOrphans(new Set()); // Reset selection on new scan
            }
            if (type === 'scan-integrity') setCorrupted(data.corrupted ?? null);
            if (type === 'scan-duplicates') {
                const groups = data.duplicates || [];
                setDuplicates(groups);
                // Default keeper for each group is the largest file (usually the most complete copy).
                // Suspected mispairs default to keeping EVERY copy — the files are probably different
                // issues, so no copy may be pre-marked for deletion (issue #196).
                const km: Record<string, string> = {};
                groups.forEach((g, idx) => {
                    if (g.suspectedMispair) {
                        km[groupKey(g, idx)] = KEEP_ALL;
                        return;
                    }
                    const largest = [...g.files].sort((a, b) => (b.size || 0) - (a.size || 0))[0];
                    km[groupKey(g, idx)] = largest?.id ?? DELETE_ALL;
                });
                setKeepMap(km);
            }

            toast({ title: "Scan Complete" });
        } catch (e) {
            toast({ title: "Scan Failed", variant: "destructive" });
        } finally {
            setIsScanning(false);
        }
    };

    // Deep-link support: /admin/diagnostics?tab=duplicates (from the dashboard health alert) lands on
    // the right tab and kicks off the scan immediately. Read from the URL directly to avoid pulling in
    // useSearchParams (which would force a Suspense boundary on this client page).
    useEffect(() => {
        const tab = new URLSearchParams(window.location.search).get('tab');
        if (tab === 'duplicates' || tab === 'orphans' || tab === 'integrity' || tab === 'ghosts') {
            setActiveTab(tab);
            if (tab === 'duplicates') runScan('scan-duplicates');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Delete every copy the admin didn't mark "keep" for this group. DELETE_ALL removes them all;
    // KEEP_ALL deletes none (so "Resolve All" naturally skips suspected-mispair groups).
    const idsToDeleteFor = (group: DuplicateGroup, key: string): string[] => {
        const keepId = keepMap[key];
        if (keepId === KEEP_ALL) return [];
        return group.files
            .filter((f) => keepId === DELETE_ALL || f.id !== keepId)
            .map((f) => f.id);
    };

    // One-click steer for suspected mispairs: queue a metadata re-sync for the series — the
    // number-anchored pairing re-links crossed records in place, which is the actual fix (the
    // resolver's delete would remove a real comic). Only offered when the series is provider-matched.
    const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
    const queueMetadataRefresh = async (group: DuplicateGroup, key: string) => {
        setRefreshingKey(key);
        try {
            const res = await fetch('/api/library/refresh-metadata', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ metadataId: group.seriesMetadataId, metadataSource: group.seriesMetadataSource })
            });
            if (!res.ok) throw new Error();
            toast({ title: "Metadata refresh queued", description: `${group.seriesName} will re-pair in the background — run Find Duplicates again in a minute.` });
        } catch (e) {
            toast({ title: "Refresh failed to queue", variant: "destructive" });
        } finally {
            setRefreshingKey(null);
        }
    };

    const runDelete = async (ids: string[]) => {
        setIsResolving(true);
        try {
            await fetch('/api/admin/diagnostics', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'delete-duplicates', payload: { idsToDelete: ids, deletePhysical: true } })
            });
            toast({ title: "Duplicates Removed", description: `${ids.length} file${ids.length > 1 ? 's' : ''} deleted from disk.` });
            await runScan('scan-duplicates');
        } catch (e) {
            toast({ title: "Deletion Failed", variant: "destructive" });
        } finally {
            setIsResolving(false);
            setPendingDelete(null);
        }
    };

    const resolveGhosts = async () => {
        if (!ghosts || ghosts.length === 0) return;
        setIsResolving(true);
        try {
            const seriesIds = ghosts.filter(g => g.type === 'SERIES').map(g => g.id);
            const issueIds = ghosts.filter(g => g.type === 'ISSUE').map(g => g.id);

            if (seriesIds.length > 0) await fetch('/api/admin/diagnostics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'delete-ghosts', payload: { ids: seriesIds, type: 'SERIES' } }) });
            if (issueIds.length > 0) await fetch('/api/admin/diagnostics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'delete-ghosts', payload: { ids: issueIds, type: 'ISSUE' } }) });
            
            toast({ title: "Ghosts Cleared", description: "Database has been scrubbed." });
            setGhosts([]);
        } finally { setIsResolving(false); }
    };

    const removeOrphans = (paths: string[]) => {
        const removed = new Set(paths);
        setOrphans(prev => prev?.filter(orphan => !removed.has(orphan.path)) ?? null);
        setSelectedOrphans(prev => new Set([...prev].filter(file => !removed.has(file))));
    };

    const moveIntoSeries = async (orphan: OrphanFile) => {
        setIsResolving(true);
        try {
            const res = await fetch('/api/admin/diagnostics', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'move-orphan', payload: { path: orphan.path, seriesId: orphan.owner?.id } }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || "The file could not be moved.");
            const outcome = describeMoveOrphanReply(data);
            if (outcome.keepRow) {
                setOrphans(prev => prev?.map(row => row.path === orphan.path
                    ? { ...row, destinationExists: true }
                    : row) ?? null);
            } else {
                removeOrphans([orphan.path]);
            }
            toast(outcome.toast);
        } catch (error) {
            toast({ title: "Move failed", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
        } finally { setIsResolving(false); }
    };

    // Runs only from the confirmation dialog (#284).
    const deleteOrphans = async () => {
        if (selectedOrphans.size === 0) return;
        setIsResolving(true);
        try {
            const paths = Array.from(selectedOrphans);
            const res = await fetch('/api/admin/diagnostics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'delete-orphans', payload: { paths, confirmedOnlyCopies: onlyCopies.map(orphan => orphan.path) } }) });
            const data: { deleted?: string[]; error?: string; onlyCopies?: OrphanFile[]; success?: boolean } = await res.json().catch(() => ({}));
            if (!res.ok) {
                const description = data.onlyCopies?.length
                    ? "Some selected files may now be the only copy. Scan disks again before deleting."
                    : data.error || "The server couldn't delete the files.";
                toast({ title: "Nothing Deleted", description, variant: "destructive" });
                return;
            }
            // Only what the server really deleted leaves the list (a blocked path or a file already gone stays).
            const gone = new Set(data.deleted ?? []);
            toast(data.success === false
                ? { title: "Deletion incomplete", description: `${gone.size} of ${paths.length} files removed from disk.`, variant: "destructive" }
                : { title: "Files Deleted", description: `${gone.size} file${gone.size === 1 ? '' : 's'} removed from disk.` });
            removeOrphans([...gone]);
        } catch (error) {
            toast({ title: "Nothing Deleted", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
        } finally {
            setIsResolving(false);
            setConfirmOrphanDelete(false);
        }
    };

    const ignoreOrphans = async () => {
        if (selectedOrphans.size === 0) return;
        setIsResolving(true);
        try {
            const paths = Array.from(selectedOrphans);
            await fetch('/api/admin/diagnostics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'ignore-orphans', payload: { paths } }) });
            toast({ title: "Files Ignored", description: "These files will no longer appear in scans." });
            setOrphans(prev => prev ? prev.filter(o => !selectedOrphans.has(o.path)) : null);
            setSelectedOrphans(new Set());
        } finally { setIsResolving(false); }
    };

    return (
        <div className="container mx-auto max-w-5xl py-10 px-6 transition-colors duration-300">
            <div className="flex items-start gap-4 mb-8">
                <Button variant="ghost" size="icon" className="shrink-0 mt-1 text-muted-foreground hover:bg-muted hover:text-foreground" asChild>
                    <Link href="/admin"><ArrowLeft className="w-5 h-5" /></Link>
                </Button>
                <div>
                    <h1 className="text-3xl font-extrabold flex items-center gap-3 text-foreground">
                        <ShieldAlert className="w-8 h-8 text-primary" />
                        Library Diagnostics
                    </h1>
                    <p className="text-muted-foreground mt-1">
                        Detect broken links, wasted disk space, and corrupted archives.
                    </p>
                </div>
            </div>

            {/* TABS */}
            <div className="flex flex-wrap gap-2 mb-6 border-b border-border pb-4">
                <Button 
                    variant={activeTab === 'ghosts' ? 'default' : 'ghost'} 
                    onClick={() => setActiveTab('ghosts')} 
                    className={activeTab === 'ghosts' ? 'bg-primary hover:bg-primary/90 text-primary-foreground' : 'text-muted-foreground hover:bg-muted'}
                >
                    <Ghost className="w-4 h-4 mr-2" /> Ghost Records
                </Button>
                <Button 
                    variant={activeTab === 'orphans' ? 'default' : 'ghost'} 
                    onClick={() => setActiveTab('orphans')} 
                    className={activeTab === 'orphans' ? 'bg-primary hover:bg-primary/90 text-primary-foreground' : 'text-muted-foreground hover:bg-muted'}
                >
                    <FileQuestion className="w-4 h-4 mr-2" /> Orphaned Files
                </Button>
                <Button
                    variant={activeTab === 'integrity' ? 'default' : 'ghost'}
                    onClick={() => setActiveTab('integrity')}
                    className={activeTab === 'integrity' ? 'bg-primary hover:bg-primary/90 text-primary-foreground' : 'text-muted-foreground hover:bg-muted'}
                >
                    <FileWarning className="w-4 h-4 mr-2" /> Archive Integrity
                </Button>
                <Button
                    variant={activeTab === 'duplicates' ? 'default' : 'ghost'}
                    onClick={() => setActiveTab('duplicates')}
                    className={activeTab === 'duplicates' ? 'bg-primary hover:bg-primary/90 text-primary-foreground' : 'text-muted-foreground hover:bg-muted'}
                >
                    <Files className="w-4 h-4 mr-2" /> Duplicates
                </Button>
            </div>

            {/* CONTENT: GHOSTS */}
            {activeTab === 'ghosts' && (
                <div className="space-y-4 animate-in fade-in slide-in-from-bottom-2">
                    <div className="flex justify-between items-center bg-primary/10 border border-primary/20 p-4 rounded-xl">
                        <div>
                            <h3 className="font-bold text-primary">Ghost Records</h3>
                            <p className="text-sm text-primary/80">Database entries that point to physical folders or files that no longer exist on your hard drive.</p>
                        </div>
                        <Button onClick={() => runScan('scan-ghosts')} disabled={isScanning} className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold">
                            {isScanning ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Search className="w-4 h-4 mr-2" />} Scan Database
                        </Button>
                    </div>

                    {ghosts && ghosts.length === 0 && (
                        <div className="text-center py-12 border-2 border-dashed rounded-xl border-border bg-muted/30">
                            <CheckCircle2 className="w-12 h-12 text-green-500 mx-auto mb-3" />
                            <p className="font-bold text-foreground">No ghosts found! Database is perfectly aligned.</p>
                        </div>
                    )}

                    {ghosts && ghosts.length > 0 && (
                        <Card className="border-primary/20 bg-background overflow-hidden">
                            <div className="flex justify-between items-center p-4 border-b border-border bg-muted/50">
                                <span className="font-bold text-primary">Found {ghosts.length} Ghost Records</span>
                                <Button size="sm" variant="destructive" onClick={resolveGhosts} disabled={isResolving}>
                                    {isResolving ? <Loader2 className="w-4 h-4 animate-spin mr-2"/> : <Trash2 className="w-4 h-4 mr-2"/>} 
                                    Purge from Database
                                </Button>
                            </div>
                            <div className="divide-y border-border max-h-[500px] overflow-y-auto">
                                {ghosts.map((g, i) => (
                                    <div key={i} className="p-3 text-sm flex flex-col hover:bg-muted transition-colors">
                                        <div className="flex items-center gap-2 font-bold text-foreground">
                                            <Badge variant="outline" className="text-[10px] border-primary/30 text-primary">{g.type}</Badge> 
                                            {g.name}
                                        </div>
                                        <div className="text-xs text-muted-foreground font-mono truncate mt-1">{g.path}</div>
                                    </div>
                                ))}
                            </div>
                        </Card>
                    )}
                </div>
            )}

            {/* CONTENT: ORPHANS */}
            {activeTab === 'orphans' && (
                <div className="space-y-4 animate-in fade-in slide-in-from-bottom-2">
                    <div className="flex justify-between items-center bg-primary/10 border border-primary/20 p-4 rounded-xl">
                        <div>
                            <h3 className="font-bold text-primary">Orphaned Files</h3>
                            <p className="text-sm text-primary/80">Comic files on disk that no issue in Omnibus points to. A file a scan skipped can be the only copy of an issue, so check before deleting, or use Ignore to keep it off this list.</p>
                        </div>
                        <Button onClick={() => runScan('scan-orphans')} disabled={isScanning || isResolving} className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold">
                            {isScanning ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Search className="w-4 h-4 mr-2" />} Scan Disks
                        </Button>
                    </div>

                    {orphans && orphans.length === 0 && (
                        <div className="text-center py-12 border-2 border-dashed rounded-xl border-border bg-muted/30">
                            <CheckCircle2 className="w-12 h-12 text-green-500 mx-auto mb-3" />
                            <p className="font-bold text-foreground">No orphaned files! Disk is perfectly clean.</p>
                        </div>
                    )}

                    {orphans && orphans.length > 0 && (
                        <Card className="border-primary/20 bg-background overflow-hidden">
                            <div className="flex flex-col sm:flex-row justify-between sm:items-center p-4 border-b border-border bg-muted/50 gap-4">
                                <span className="font-bold text-primary">Found {orphans.length} file{orphans.length === 1 ? '' : 's'} no issue in Omnibus points to</span>
                                <div className="flex flex-wrap items-center gap-2">
                                    <Button size="sm" variant="outline" className="border-border hover:bg-muted text-foreground" onClick={() => {
                                        if (selectedOrphans.size === orphans.length) setSelectedOrphans(new Set());
                                        else setSelectedOrphans(new Set(orphans.map(o => o.path)));
                                    }}>
                                        {selectedOrphans.size === orphans.length ? "Deselect All" : "Select All"}
                                    </Button>
                                    <Button size="sm" variant="outline" onClick={ignoreOrphans} disabled={selectedOrphans.size === 0 || isResolving} className="border-border hover:bg-muted text-foreground">
                                        {isResolving ? <Loader2 className="w-4 h-4 animate-spin mr-2"/> : <EyeOff className="w-4 h-4 mr-2"/>} 
                                        Ignore ({selectedOrphans.size})
                                    </Button>
                                    <Button size="sm" variant="destructive" onClick={() => setConfirmOrphanDelete(true)} disabled={selectedOrphans.size === 0 || isResolving}>
                                        {isResolving ? <Loader2 className="w-4 h-4 animate-spin mr-2"/> : <Trash2 className="w-4 h-4 mr-2"/>} 
                                        Delete ({selectedOrphans.size})
                                    </Button>
                                </div>
                            </div>
                            <div className="divide-y border-border max-h-[500px] overflow-y-auto">
                                {orphans.map(o => (
                                    <div key={o.path} className="p-3 text-sm flex items-start gap-3 hover:bg-muted transition-colors">
                                        <div className="pt-0.5">
                                            <Checkbox 
                                                checked={selectedOrphans.has(o.path)}
                                                onCheckedChange={(checked) => {
                                                    const next = new Set(selectedOrphans);
                                                    if (checked) next.add(o.path);
                                                    else next.delete(o.path);
                                                    setSelectedOrphans(next);
                                                }}
                                                className="border-border data-[state=checked]:bg-primary"
                                            />
                                        </div>
                                        <div className="flex flex-col min-w-0 cursor-pointer" onClick={() => {
                                            const next = new Set(selectedOrphans);
                                            if (next.has(o.path)) next.delete(o.path); else next.add(o.path);
                                            setSelectedOrphans(next);
                                        }}>
                                            <div className="font-bold truncate text-foreground">{o.name}</div>
                                            <div className="text-xs text-muted-foreground font-mono truncate mt-1">{o.path}</div>
                                            {o.owner && <div className="mt-1 text-muted-foreground">Series: {o.owner.name}</div>}
                                        </div>
                                        {o.hasOtherCopy && (
                                            <div className="ml-auto max-w-xs shrink-0 text-xs text-muted-foreground">The series already has this issue.</div>
                                        )}
                                        {!o.hasOtherCopy && o.owner && o.destinationExists && (
                                            <div className="ml-auto max-w-xs shrink-0 text-xs text-muted-foreground">{ORPHAN_DESTINATION_NOTE}</div>
                                        )}
                                        {o.owner && !o.hasOtherCopy && !o.destinationExists && (
                                            <Button size="sm" variant="outline" className="ml-auto shrink-0"
                                                disabled={isResolving || isScanning} onClick={() => moveIntoSeries(o)}>
                                                Move into series
                                            </Button>
                                        )}
                                    </div>
                                ))}
                            </div>
                        </Card>
                    )}
                </div>
            )}

            {/* CONTENT: INTEGRITY */}
            {activeTab === 'integrity' && (
                <div className="space-y-4 animate-in fade-in slide-in-from-bottom-2">
                    <div className="flex justify-between items-center bg-primary/10 border border-primary/20 p-4 rounded-xl">
                        <div>
                            <h3 className="font-bold text-primary">Archive Integrity Checker</h3>
                            <p className="text-sm text-primary/80">Tests the internal headers of your files to find corrupted/incomplete downloads. <strong className="font-black">Warning: May take several minutes for massive libraries.</strong></p>
                        </div>
                        <Button onClick={() => runScan('scan-integrity')} disabled={isScanning} className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold">
                            {isScanning ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <ShieldAlert className="w-4 h-4 mr-2" />} Test Archives
                        </Button>
                    </div>

                    {corrupted && corrupted.length === 0 && (
                        <div className="text-center py-12 border-2 border-dashed rounded-xl border-border bg-muted/30">
                            <CheckCircle2 className="w-12 h-12 text-green-500 mx-auto mb-3" />
                            <p className="font-bold text-foreground">100% Integrity. No corrupted files detected!</p>
                        </div>
                    )}

                    {corrupted && corrupted.length > 0 && (
                        <Card className="border-primary/20 bg-background overflow-hidden">
                            <div className="p-4 border-b border-border bg-muted/50">
                                <span className="font-bold text-primary">Found {corrupted.length} Corrupted Archives</span>
                            </div>
                            <div className="divide-y border-border max-h-[500px] overflow-y-auto">
                                {corrupted.map((c, i) => (
                                    <div key={i} className="p-3 text-sm flex flex-col hover:bg-muted transition-colors">
                                        <div className="font-bold text-red-500">{c.name}</div>
                                        <div className="text-xs text-muted-foreground font-mono truncate mt-1">{c.path}</div>
                                        <div className="text-xs text-red-400 mt-1">{c.error}</div>
                                    </div>
                                ))}
                            </div>
                        </Card>
                    )}
                </div>
            )}

            {/* CONTENT: DUPLICATES */}
            {activeTab === 'duplicates' && (
                <div className="space-y-4 animate-in fade-in slide-in-from-bottom-2">
                    <div className="flex justify-between items-center bg-primary/10 border border-primary/20 p-4 rounded-xl">
                        <div>
                            <h3 className="font-bold text-primary">Duplicate Resolver</h3>
                            <p className="text-sm text-primary/80">Finds issues in the same series that share the exact same issue number (e.g. multiple versions of Issue #1). Pick the copy to <strong>keep</strong> in each group — the rest are deleted from disk. Groups whose filenames disagree about the issue number are flagged as likely metadata mispairs — those want a metadata refresh, not a deletion.</p>
                        </div>
                        <Button onClick={() => runScan('scan-duplicates')} disabled={isScanning} className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold shrink-0">
                            {isScanning ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Search className="w-4 h-4 mr-2" />} Find Duplicates
                        </Button>
                    </div>

                    {duplicates && duplicates.length === 0 && (
                        <div className="text-center py-12 border-2 border-dashed rounded-xl border-border bg-muted/30">
                            <CheckCircle2 className="w-12 h-12 text-green-500 mx-auto mb-3" />
                            <p className="font-bold text-foreground">No duplicate issues found in your library!</p>
                        </div>
                    )}

                    {duplicates && duplicates.length > 0 && (
                        <Card className="border-primary/20 bg-background overflow-hidden p-4 space-y-4">
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border pb-4">
                                <span className="font-bold text-primary">Found {duplicates.length} duplicate group{duplicates.length > 1 ? 's' : ''}</span>
                                <Button size="sm" variant="destructive" disabled={isResolving} onClick={() => {
                                    const ids = duplicates.flatMap((g, idx) => idsToDeleteFor(g, groupKey(g, idx)));
                                    if (ids.length === 0) { toast({ title: "Nothing to delete", description: "Every group is set to keep all copies." }); return; }
                                    setPendingDelete({ ids, label: `Delete ${ids.length} duplicate file${ids.length > 1 ? 's' : ''} across ${duplicates.length} group${duplicates.length > 1 ? 's' : ''}, keeping your selected copy in each?` });
                                }}>
                                    {isResolving ? <Loader2 className="w-4 h-4 animate-spin mr-2"/> : <Trash2 className="w-4 h-4 mr-2"/>} Resolve All (keep selected)
                                </Button>
                            </div>

                            {duplicates.map((group, idx) => {
                                const key = groupKey(group, idx);
                                const keepId = keepMap[key];
                                const deleteCount = idsToDeleteFor(group, key).length;
                                const mispair = !!group.suspectedMispair;
                                return (
                                    <div key={key} className={`bg-muted/30 border rounded-lg p-4 ${mispair ? 'border-amber-500/40' : 'border-border'}`}>
                                        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                                            <h4 className="font-bold text-foreground">{group.seriesName} <Badge variant="secondary">{groupLabel(group)}</Badge>
                                                {mispair && <Badge variant="outline" className="ml-1 border-amber-500/60 text-amber-500"><AlertTriangle className="w-3 h-3 mr-1" /> Suspected mispair</Badge>}
                                            </h4>
                                            <div className="flex items-center gap-3">
                                                <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
                                                    <input
                                                        type="radio"
                                                        name={`keep-${key}`}
                                                        checked={keepId === KEEP_ALL}
                                                        onChange={() => setKeepMap(m => ({ ...m, [key]: KEEP_ALL }))}
                                                        className="accent-green-600"
                                                    />
                                                    Keep all copies
                                                </label>
                                                <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
                                                    <input
                                                        type="radio"
                                                        name={`keep-${key}`}
                                                        checked={keepId === DELETE_ALL}
                                                        onChange={() => setKeepMap(m => ({ ...m, [key]: DELETE_ALL }))}
                                                        className="accent-red-600"
                                                    />
                                                    Delete all copies
                                                </label>
                                            </div>
                                        </div>
                                        {mispair && (
                                            <div className="flex flex-wrap items-center justify-between gap-2 mb-3 p-3 rounded border border-amber-500/40 bg-amber-500/10">
                                                <p className="text-xs text-amber-600 dark:text-amber-400 flex-1 min-w-[16rem]">
                                                    <AlertTriangle className="w-3.5 h-3.5 inline mr-1 -mt-0.5" />
                                                    These files disagree about which issue they are ({group.files.map((f) => `#${f.parsedNumber}`).join(' vs ')}), so they are probably <strong>different comics</strong> mislabeled with the same number by an earlier metadata mix-up — not real duplicates. Deleting a copy would remove a real issue. Refresh Metadata re-pairs the records instead; nothing here is pre-selected for deletion.
                                                </p>
                                                {group.seriesMetadataId && (
                                                    <Button size="sm" variant="outline" className="border-amber-500/60 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10 shrink-0"
                                                        disabled={refreshingKey === key}
                                                        onClick={() => queueMetadataRefresh(group, key)}>
                                                        {refreshingKey === key ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <RefreshCw className="w-4 h-4 mr-2" />} Refresh Metadata
                                                    </Button>
                                                )}
                                            </div>
                                        )}
                                        <div className="space-y-2">
                                            {group.files.map((file) => {
                                                const isKeep = keepId === file.id;
                                                const willDelete = keepId === DELETE_ALL || (keepId !== KEEP_ALL && !isKeep);
                                                return (
                                                    <label
                                                        key={file.id}
                                                        className={`flex items-center gap-3 p-3 rounded border cursor-pointer transition-colors ${isKeep ? 'border-green-500/60 bg-green-500/5' : willDelete ? 'border-red-500/30 bg-red-500/5' : 'border-border bg-background'}`}
                                                    >
                                                        <input
                                                            type="radio"
                                                            name={`keep-${key}`}
                                                            checked={isKeep}
                                                            onChange={() => setKeepMap(m => ({ ...m, [key]: file.id }))}
                                                            className="accent-green-600 shrink-0"
                                                        />
                                                        <div className="min-w-0 flex-1">
                                                            <p className="text-sm font-medium text-foreground truncate">{file.name}</p>
                                                            <p className="text-xs text-muted-foreground font-mono truncate" title={file.path}>{file.path}</p>
                                                            <p className="text-xs text-muted-foreground">{(file.size / 1024 / 1024).toFixed(2)} MB{mispair && <span className="text-amber-600 dark:text-amber-400"> · filename says #{file.parsedNumber}</span>}</p>
                                                        </div>
                                                        {isKeep
                                                            ? <Badge className="shrink-0 bg-green-600 text-white hover:bg-green-600"><Star className="w-3 h-3 mr-1" /> Keep</Badge>
                                                            : willDelete
                                                                ? <Badge variant="outline" className="shrink-0 border-red-500/40 text-red-500"><Trash2 className="w-3 h-3 mr-1" /> Delete</Badge>
                                                                : null}
                                                    </label>
                                                );
                                            })}
                                        </div>
                                        <div className="flex justify-end mt-3">
                                            <Button size="sm" variant="destructive" disabled={isResolving || deleteCount === 0} onClick={() => {
                                                const ids = idsToDeleteFor(group, key);
                                                setPendingDelete({ ids, label: `Delete ${ids.length} copy/copies of ${group.seriesName} ${groupLabel(group)}${keepId === DELETE_ALL ? ' (keeping none)' : ', keeping the selected copy'}?` });
                                            }}>
                                                <Trash2 className="w-4 h-4 mr-2" /> Delete {deleteCount} in this group
                                            </Button>
                                        </div>
                                    </div>
                                );
                            })}
                        </Card>
                    )}
                </div>
            )}

            <ConfirmationDialog
                isOpen={!!pendingDelete}
                onClose={() => setPendingDelete(null)}
                onConfirm={() => { if (pendingDelete) runDelete(pendingDelete.ids); }}
                title="Delete duplicate files?"
                description={`${pendingDelete?.label ?? ''} This permanently removes the file(s) from disk and cannot be undone.`}
                confirmText="Delete"
                variant="destructive"
                isLoading={isResolving}
            />

            {/* #284: an orphan isn't necessarily a spare copy - say so before anything is deleted. */}
            <ConfirmationDialog
                isOpen={confirmOrphanDelete}
                onClose={() => setConfirmOrphanDelete(false)}
                onConfirm={deleteOrphans}
                title={`Delete ${selectedOrphans.size} file${selectedOrphans.size === 1 ? '' : 's'} from disk?`}
                description={selectedOrphans.size === 1
                    ? "This permanently deletes the file and can't be undone. No issue in Omnibus points to it, but that doesn't make it a spare copy: a file a scan skipped can be the only copy of an issue you own. To keep a file off this list without deleting it, use Ignore."
                    : "This permanently deletes these files and can't be undone. No issue in Omnibus points to them, but that doesn't make them spare copies: a file a scan skipped can be the only copy of an issue you own. To keep a file off this list without deleting it, use Ignore."}
                confirmText={`Delete ${selectedOrphans.size} file${selectedOrphans.size === 1 ? '' : 's'}`}
                variant="destructive"
                isLoading={isResolving}
            >
                {onlyCopies.length > 0 && (
                    <div className="space-y-2 text-sm">
                        <p>No other copy was verified for these files.</p>
                        <ul className="max-h-48 space-y-2 overflow-y-auto">
                            {onlyCopies.map(orphan => (
                                <li key={orphan.path} className="break-all">
                                    <div className="font-medium">{orphan.name}</div>
                                    <div className="text-xs text-muted-foreground">{orphan.path}</div>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}
            </ConfirmationDialog>
        </div>
    )
}
