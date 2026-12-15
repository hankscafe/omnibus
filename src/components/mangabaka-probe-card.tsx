"use client"

// Settings → Discovery → "MangaBaka coverage" (v1.4.12-beta.053): asks MangaBaka about up to 25 of the library's
// manga series, one at a time, and shows what it has - an English edition, and whether that edition's volumes
// carry release dates, ISBNs and covers. Read-only; "Copy report" puts the whole result on the clipboard.
import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { useToast } from "@/components/ui/use-toast"
import { Loader2 } from "lucide-react"
import { summarizeProbe, type ProbeFinding } from "@/lib/mangabaka-report"

interface Target { id: string; name: string }

function describe(f: ProbeFinding): string {
    switch (f.status) {
        case 'not_found': return 'not on MangaBaka'
        case 'paused': return `MangaBaka asked us to wait ${f.retryAfterS} s`
        case 'error': return f.detail
        case 'found': {
            if (!f.english) return `on MangaBaka, ${f.editions ? `${f.editions} edition${f.editions === 1 ? '' : 's'}, none in English` : 'no editions recorded'}`
            const e = f.english
            const head = [e.publisher, e.edition, e.medium, e.volumes != null ? `${e.volumes} volumes` : null].filter(Boolean).join(' · ')
            const w = f.works
            const vols = w && w.looked ? ` - of the first ${w.looked}: ${w.withDate} dated, ${w.withIsbn} with an ISBN, ${w.withCover} with a cover` : ' - no volumes recorded'
            return `English: ${head}${vols}`
        }
    }
}

export function MangaBakaProbeCard() {
    const { toast } = useToast()
    const [running, setRunning] = useState(false)
    const [progress, setProgress] = useState<{ done: number; of: number } | null>(null)
    const [findings, setFindings] = useState<ProbeFinding[]>([])
    const [note, setNote] = useState<string | null>(null)
    const stop = useRef(false)

    const run = async () => {
        setRunning(true)
        stop.current = false
        setFindings([])
        setNote(null)
        try {
            const res = await fetch('/api/admin/mangabaka-probe')
            const data = await res.json()
            if (!res.ok) throw new Error(data.error || 'The check failed.')
            const targets: Target[] = data.series ?? []
            if (!targets.length) {
                setNote(data.manga ? `None of your ${data.manga} manga series has a MangaUpdates link yet.` : 'There are no manga series in the library.')
                return
            }
            setNote(`Asking about ${targets.length} of the ${data.linked} manga series with a MangaUpdates link.`)
            const got: ProbeFinding[] = []
            for (let i = 0; i < targets.length; i++) {
                if (stop.current) { setNote(n => `${n ?? ''} Stopped.`); break }
                setProgress({ done: i, of: targets.length })
                const r = await fetch('/api/admin/mangabaka-probe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seriesId: targets[i].id }) })
                const d = await r.json().catch(() => ({}))
                const finding: ProbeFinding = r.ok && d.finding ? d.finding : { seriesId: targets[i].id, name: targets[i].name, status: 'error', detail: d.error || 'The check failed.' }
                got.push(finding)
                setFindings([...got])
                if (finding.status === 'paused') { setNote(`MangaBaka asked us to wait ${finding.retryAfterS} s, so the check stopped. Try again after that.`); break }
            }
            setProgress(null)
        } catch (e) {
            toast({ title: 'MangaBaka check failed', description: e instanceof Error ? e.message : String(e), variant: 'destructive' })
        } finally {
            setRunning(false)
            setProgress(null)
        }
    }

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(JSON.stringify({ summary: summarizeProbe(findings), findings }, null, 2))
            toast({ title: 'Report copied' })
        } catch {
            toast({ title: 'Could not copy the report', variant: 'destructive' })
        }
    }

    const s = findings.length ? summarizeProbe(findings) : null

    return (
        <div className="space-y-2 rounded-md border border-border p-3">
            <div className="flex items-center justify-between gap-3">
                <div>
                    <Label>MangaBaka coverage</Label>
                    <p className="text-[10px] text-muted-foreground">
                        Asks <a href="https://mangabaka.org" target="_blank" rel="noopener noreferrer" className="underline">MangaBaka</a> about up to 25 of your manga series that have a MangaUpdates link: whether it knows them, their English edition, and whether that edition&apos;s volumes have release dates, ISBNs and covers. Read-only - nothing is saved or changed. One request every 2 seconds, about 6 seconds a series.
                    </p>
                </div>
                {running
                    ? <Button size="sm" variant="outline" onClick={() => { stop.current = true }}>Stop</Button>
                    : <Button size="sm" variant="outline" onClick={run}>Check MangaBaka coverage</Button>}
            </div>
            {progress && <p className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /> Checked {progress.done} of {progress.of}…</p>}
            {note && <p className="text-xs text-muted-foreground">{note}</p>}
            {s && (
                <div className="space-y-1 text-xs">
                    <p>{s.checked} checked · {s.found} on MangaBaka · {s.withEnglish} with an English edition ({s.withPrint} in print) · {s.withDates} with volume dates · {s.withIsbns} with ISBNs · {s.withCovers} with covers{s.notFound ? ` · ${s.notFound} not on MangaBaka` : ''}{s.failed ? ` · ${s.failed} failed` : ''}</p>
                    {s.missing.length > 0 && <p className="text-amber-600">MangaBaka&apos;s replies lacked: {s.missing.join(', ')}</p>}
                    <ul className="max-h-64 space-y-0.5 overflow-y-auto">
                        {findings.map(f => (
                            <li key={f.seriesId}>
                                <span className="font-medium">{f.name}</span>: {f.status === 'found' ? <a href={f.baka.url} target="_blank" rel="noopener noreferrer" className="underline">{describe(f)}</a> : describe(f)}
                            </li>
                        ))}
                    </ul>
                    {!running && <Button size="sm" variant="ghost" onClick={copy}>Copy report</Button>}
                    <p className="text-[10px] text-muted-foreground">Data from MangaBaka.</p>
                </div>
            )}
        </div>
    )
}
