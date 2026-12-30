"use client"

// Settings → Discovery → "Manga check" (v1.4.12-beta.047): the library's series whose manga flag disagrees
// with what Omnibus knows now, each with its reason. "Apply" saves the series like its dialog does (moved to a
// library of the other kind, its files' ComicInfo rewritten); "Keep" leaves it as it is for good. Nothing is
// changed until one is clicked.
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { useToast } from "@/components/ui/use-toast"
import { Loader2 } from "lucide-react"

interface Row {
    id: string
    name: string
    year: number
    publisher: string | null
    isManga: boolean
    suggestManga: boolean
    reason: string
}

export function MangaCheckCard() {
    const { toast } = useToast()
    const [rows, setRows] = useState<Row[] | null>(null)
    const [loading, setLoading] = useState(false)
    const [busy, setBusy] = useState<string | null>(null)

    const load = async () => {
        setLoading(true)
        try {
            const res = await fetch('/api/admin/manga-check')
            const data = await res.json()
            if (!res.ok) throw new Error(data.error || 'The check failed.')
            setRows(data.rows)
        } catch (e) {
            toast({ title: 'Manga check failed', description: e instanceof Error ? e.message : String(e), variant: 'destructive' })
        } finally {
            setLoading(false)
        }
    }

    const act = async (row: Row, action: 'apply' | 'keep') => {
        setBusy(row.id)
        try {
            const res = await fetch('/api/admin/manga-check', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seriesId: row.id, action }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error(data.error || 'Not saved.')
            setRows(r => (r ?? []).filter(x => x.id !== row.id))
            toast({
                title: action === 'apply' ? `${row.name} is now ${row.suggestManga ? 'manga' : 'a comic'}` : `${row.name} stays ${row.isManga ? 'manga' : 'a comic'}`,
                ...(data.folderKept ? { description: data.folderKept } : {}),
            })
        } catch (e) {
            toast({ title: 'Not saved', description: e instanceof Error ? e.message : String(e), variant: 'destructive' })
        } finally {
            setBusy(null)
        }
    }

    return (
        <div className="space-y-3 pt-3 border-t border-border" data-testid="manga-check">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5 pr-4">
                    <Label className="text-foreground font-semibold">Manga check</Label>
                    <p className="text-[10px] text-muted-foreground">Lists the series in your library whose Manga setting disagrees with their publisher, genres, AniList or MangaUpdates. Nothing changes until you choose: Apply moves the series like its dialog does; Keep leaves it as it is and stops listing it.</p>
                </div>
                <Button variant="outline" size="sm" onClick={load} disabled={loading} className="shrink-0">
                    {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : rows ? 'Check again' : 'Check my library'}
                </Button>
            </div>
            {rows && rows.length === 0 && <p className="text-xs text-muted-foreground">Nothing disagrees.</p>}
            {rows && rows.length > 0 && (
                <ul className="divide-y divide-border rounded-md border border-border">
                    {rows.map(row => (
                        <li key={row.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 text-sm">
                            <div className="min-w-0">
                                <p className="font-medium text-foreground truncate">{row.name} {row.year ? `(${row.year})` : ''}</p>
                                <p className="text-xs text-muted-foreground">
                                    {row.isManga ? 'Manga' : 'Comic'} in your library; looks like {row.suggestManga ? 'manga' : 'a comic'}: {row.reason}.
                                </p>
                            </div>
                            <div className="flex gap-2 shrink-0">
                                <Button size="sm" disabled={busy === row.id} onClick={() => act(row, 'apply')}>Make it {row.suggestManga ? 'manga' : 'a comic'}</Button>
                                <Button size="sm" variant="ghost" disabled={busy === row.id} onClick={() => act(row, 'keep')}>Keep</Button>
                            </div>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}
