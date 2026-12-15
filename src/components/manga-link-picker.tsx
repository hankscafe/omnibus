"use client"

// Edit Info → "MangaUpdates link" for a manga series (v1.4.12-beta.049): what the series is linked to, and
// the admin's choice - Automatic (the background lookup decides), a pick from a MangaUpdates search, or None.
// Saved at once (only the link changes; the dialog's Save isn't needed).
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useToast } from "@/components/ui/use-toast"
import { Loader2, Search } from "lucide-react"

interface Hit { id: string; title: string; type: string; year: number | null }

export function MangaLinkPicker({ seriesId, seriesName, linkedTitle, linkBy, onChanged }: {
    seriesId: string
    seriesName: string
    linkedTitle: string | null
    linkBy: string | null
    onChanged?: () => void
}) {
    const { toast } = useToast()
    const [query, setQuery] = useState(seriesName)
    const [hits, setHits] = useState<Hit[] | null>(null)
    const [busy, setBusy] = useState(false)
    const [by, setBy] = useState(linkBy)
    const [title, setTitle] = useState(linkedTitle)

    const save = async (next: 'ADMIN' | 'NONE' | 'AUTO', hit?: Hit) => {
        setBusy(true)
        try {
            const res = await fetch('/api/library/series/manga-link', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seriesId, by: next, ...(hit ? { id: hit.id } : {}) }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error(data.error || 'Not saved.')
            setBy(next === 'AUTO' ? null : next)
            setTitle(hit ? hit.title : null)
            setHits(null)
            toast({ title: next === 'ADMIN' ? `Linked to ${hit?.title}` : next === 'NONE' ? 'No MangaUpdates link' : 'MangaUpdates link set to automatic' })
            onChanged?.()
        } catch (e) {
            toast({ title: 'Not saved', description: e instanceof Error ? e.message : String(e), variant: 'destructive' })
        } finally {
            setBusy(false)
        }
    }

    const search = async () => {
        if (query.trim().length < 2) return
        setBusy(true)
        try {
            const res = await fetch(`/api/library/series/manga-link?q=${encodeURIComponent(query.trim())}`)
            const data = await res.json()
            if (!res.ok) throw new Error(data.error || 'Search failed.')
            setHits(data.results)
        } catch (e) {
            toast({ title: 'MangaUpdates search failed', description: e instanceof Error ? e.message : String(e), variant: 'destructive' })
        } finally {
            setBusy(false)
        }
    }

    const current = by === 'NONE' ? 'None (never looked up)'
        : title ? `${title}${by === 'ADMIN' ? ' (your pick)' : ' (found automatically)'}`
        : by === 'NOT_FOUND' ? 'Not found automatically' : 'Automatic (not looked up yet)'

    return (
        <div className="grid gap-2" data-testid="manga-link-picker">
            <Label>MangaUpdates link</Label>
            <p className="text-sm text-foreground">{current}</p>
            <div className="flex gap-2">
                <Input value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()} aria-label="Search MangaUpdates" className="bg-background border-border" />
                <Button type="button" variant="outline" onClick={search} disabled={busy || query.trim().length < 2} aria-label="Search">
                    {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                </Button>
            </div>
            {hits && (hits.length === 0
                ? <p className="text-xs text-muted-foreground">No manga by that name on MangaUpdates.</p>
                : <ul className="max-h-40 overflow-y-auto rounded-md border border-border divide-y divide-border">
                    {hits.map(h => (
                        <li key={h.id}>
                            <button type="button" className="w-full text-left px-3 py-2 text-sm hover:bg-muted" disabled={busy} onClick={() => save('ADMIN', h)}>
                                {h.title} <span className="text-muted-foreground">({h.type}{h.year ? `, ${h.year}` : ''})</span>
                            </button>
                        </li>
                    ))}
                </ul>)}
            <div className="flex gap-2">
                <Button type="button" size="sm" variant="ghost" disabled={busy || by === null} onClick={() => save('AUTO')}>Automatic</Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy || by === 'NONE'} onClick={() => save('NONE')}>None</Button>
            </div>
            <p className="text-[11px] text-muted-foreground leading-snug">Data from MangaUpdates. Changing the link moves nothing and rewrites no file.</p>
        </div>
    )
}
