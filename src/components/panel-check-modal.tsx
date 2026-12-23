"use client"

// Panel check (beta.064, guided view's first step): every page of an issue with the panels Omnibus finds on
// it drawn over it, numbered in reading order, so an admin can judge them before the reader uses them. Looks
// only: nothing about the file or the library changes. Pages are looked at two at a time, in order; marking
// one wrong only puts it in the copied report.
import { useState, useEffect, useMemo } from "react"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { useToast } from "@/components/ui/use-toast"
import { AlertTriangle, ChevronLeft, ChevronRight, Copy, Flag, Grid2x2, Loader2 } from "lucide-react"
import { copyText } from "@/lib/utils/clipboard"
import { errorMessageOr } from "@/lib/utils/error"
import type { PagePanelsPayload } from "@/types/api/reader-panels"

export interface PanelCheckSource { filePath: string; label: string }

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  source: PanelCheckSource | null
}

type Direction = 'ltr' | 'rtl'
const AT_ONCE = 2
const COLOURS = ['#ef4444', '#22c55e', '#3b82f6', '#d946ef', '#06b6d4', '#f97316']

/** What the finder made of an issue, in numbers. Times are only of pages looked at now, not kept answers. */
export function summarizePanels(results: PagePanelsPayload[]) {
  const times = results.filter(r => !r.cached && !r.failed && typeof r.ms === 'number').map(r => r.ms as number).sort((a, b) => a - b)
  const count = (test: (r: PagePanelsPayload) => boolean) => results.filter(test).length
  return {
    withPanels: count(r => r.kind === 'panels'),
    whole: count(r => !r.failed && (r.kind === 'single' || r.kind === 'none')),
    skipped: count(r => r.kind === 'skipped'),
    failed: count(r => !!r.failed),
    typicalMs: times.length ? times[Math.floor(times.length / 2)] : null,
    longestMs: times.length ? times[times.length - 1] : null,
  }
}

const percent = (share: number) => `${+(share * 100).toFixed(2)}%`

function PanelOverlay({ result, direction }: { result?: PagePanelsPayload; direction: Direction }) {
  if (!result || result.kind !== 'panels') return null
  return (
    <>
      {result.order[direction].map((panel, step) => {
        const box = result.panels[panel]
        if (!box) return null
        const colour = COLOURS[step % COLOURS.length]
        return (
          <span
            key={panel}
            data-testid="panel-box"
            className="absolute border-2 pointer-events-none"
            style={{ left: percent(box.x), top: percent(box.y), width: percent(box.w), height: percent(box.h), borderColor: colour }}
          >
            <span className="absolute top-0 left-0 text-[11px] leading-none font-bold text-white px-1.5 py-1" style={{ backgroundColor: colour }}>{step + 1}</span>
          </span>
        )
      })}
    </>
  )
}

function describe(result?: PagePanelsPayload): string {
  if (!result) return 'Waiting…'
  const time = result.failed || result.ms == null ? '' : result.cached ? ' · kept' : ` · ${result.ms} ms`
  if (result.kind === 'panels') return `${result.panels.length} panels${time}`
  return `Shown whole: ${result.why || 'no panels found'}${time}`
}

export default function PanelCheckModal({ open, onOpenChange, source }: Props) {
  const { toast } = useToast()
  const [pages, setPages] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [results, setResults] = useState<Record<string, PagePanelsPayload>>({})
  const [direction, setDirection] = useState<Direction>('ltr')
  const [wrong, setWrong] = useState<Set<string>>(new Set())
  const [large, setLarge] = useState<number | null>(null)
  const filePath = source?.filePath

  useEffect(() => {
    if (!open || !filePath) return
    const stop = new AbortController()
    setPages(null); setError(null); setResults({}); setWrong(new Set()); setLarge(null)
    const ask = async (url: string) => {
      const res = await fetch(url, { signal: stop.signal })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || `The request failed (${res.status}).`)
      return data
    }
    const run = async () => {
      const listed = await ask(`/api/reader/pages?path=${encodeURIComponent(filePath)}`)
      const names: string[] = Array.isArray(listed.pages) ? listed.pages : []
      if (names.length === 0) throw new Error('No readable pages found in this archive.')
      if (stop.signal.aborted) return
      setPages(names)
      let next = 0
      const look = async () => {
        while (next < names.length && !stop.signal.aborted) {
          const name = names[next++]
          let result: PagePanelsPayload
          try {
            result = await ask(`/api/reader/panels?path=${encodeURIComponent(filePath)}&page=${encodeURIComponent(name)}`)
          } catch (e) {
            result = { kind: 'none', panels: [], order: { ltr: [], rtl: [] }, width: 0, height: 0, why: errorMessageOr(e, 'the request failed'), failed: true }
          }
          if (stop.signal.aborted) return
          setResults(prev => ({ ...prev, [name]: result }))
        }
      }
      await Promise.all(Array.from({ length: AT_ONCE }, look))
    }
    run().catch(e => { if (!stop.signal.aborted) setError(errorMessageOr(e, "Couldn't list this archive's pages.")) })
    return () => stop.abort()
  }, [open, filePath])

  const looked = useMemo(() => Object.values(results), [results])
  const total = pages?.length ?? 0
  const sum = useMemo(() => summarizePanels(looked), [looked])
  const imageUrl = (name: string) => `/api/reader/image?path=${encodeURIComponent(filePath || '')}&page=${encodeURIComponent(name)}`

  const toggleWrong = (name: string) => setWrong(prev => {
    const next = new Set(prev)
    if (!next.delete(name)) next.add(name)
    return next
  })

  // No title, path or file name: a report is made to be pasted somewhere else.
  const copyReport = async () => {
    const report = {
      check: 'panels', finder: looked.find(r => r.v)?.v ?? null, direction, pages: total, looked: looked.length, wrong: wrong.size, ...sum,
      list: (pages || []).map((name, i) => ({ name, page: i + 1 })).filter(p => results[p.name]).map(({ name, page }) => {
        const r = results[name]
        const line = { page, kind: r.kind, panels: r.panels.length, ms: r.ms, cached: r.cached, why: r.why, failed: r.failed }
        return wrong.has(name) ? { ...line, wrong: true, size: [r.width, r.height], boxes: r.panels, order: r.order } : line
      }),
    }
    const ok = await copyText(JSON.stringify(report, null, 1))
    toast(ok ? { title: 'Report copied', description: 'It holds page numbers and boxes, not titles or file names.' }
      : { title: "Couldn't copy the report", variant: 'destructive' })
  }

  const wrongButton = (name: string) => (
    <Button
      type="button" size="sm" variant={wrong.has(name) ? 'destructive' : 'outline'} aria-pressed={wrong.has(name)}
      onClick={() => toggleWrong(name)} className="h-7 px-2 text-xs shrink-0"
    >
      <Flag className="w-3 h-3 mr-1" /> Wrong
    </Button>
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[1100px] w-[95%] max-h-[92vh] flex flex-col bg-background border-border rounded-xl">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2"><Grid2x2 className="w-5 h-5" /> Check Panels{source ? ` — ${source.label}` : ''}</DialogTitle>
          <DialogDescription>
            The panels Omnibus finds on each page, numbered in reading order. This is what a guided panel view would step through. Pages it isn&apos;t sure of are shown whole. Nothing is changed by looking.
          </DialogDescription>
        </DialogHeader>

        <div className="shrink-0 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <div className="flex rounded-md border border-border overflow-hidden" role="group" aria-label="Reading order">
            {(['ltr', 'rtl'] as const).map(d => (
              <button key={d} type="button" aria-pressed={direction === d} onClick={() => setDirection(d)}
                className={`px-3 py-1.5 font-semibold ${direction === d ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'}`}>
                {d === 'ltr' ? 'Left to right' : 'Right to left'}
              </button>
            ))}
          </div>
          {pages && (
            <span data-testid="panel-summary">
              {looked.length < total ? `${looked.length} of ${total} pages looked at` : `${total} page${total !== 1 ? 's' : ''}`}
              {` · ${sum.withPanels} with panels · ${sum.whole} shown whole`}
              {sum.skipped > 0 && ` · ${sum.skipped} not searched`}
              {sum.failed > 0 && ` · ${sum.failed} failed`}
              {wrong.size > 0 && ` · ${wrong.size} marked wrong`}
              {sum.typicalMs != null && ` · ${sum.typicalMs} ms a page, ${sum.longestMs} ms at most`}
            </span>
          )}
        </div>

        {error ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 py-10 px-4 text-center">
            <AlertTriangle className="w-8 h-8 text-amber-500" />
            <p className="font-semibold text-foreground">Couldn&apos;t check this issue&apos;s panels</p>
            <p className="text-sm text-muted-foreground max-w-md">{error}</p>
          </div>
        ) : !pages ? (
          <div className="flex-1 flex items-center justify-center py-12 text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin mr-2" /> Loading pages…</div>
        ) : large !== null && pages[large] ? (
          <div className="flex-1 min-h-0 flex flex-col items-center gap-2 overflow-y-auto">
            <div className="relative">
              <img src={imageUrl(pages[large])} alt={`Page ${large + 1}`} className="block max-h-[62vh] w-auto max-w-full" />
              <PanelOverlay result={results[pages[large]]} direction={direction} />
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
              <Button type="button" size="sm" variant="outline" aria-label="Previous page" disabled={large === 0} onClick={() => setLarge(large - 1)}><ChevronLeft className="w-4 h-4" /></Button>
              <span>Page {large + 1} of {total} · {describe(results[pages[large]])}</span>
              <Button type="button" size="sm" variant="outline" aria-label="Next page" disabled={large + 1 >= total} onClick={() => setLarge(large + 1)}><ChevronRight className="w-4 h-4" /></Button>
              {wrongButton(pages[large])}
              <Button type="button" size="sm" variant="outline" onClick={() => setLarge(null)}>All pages</Button>
            </div>
          </div>
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto pr-1">
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3 items-start">
              {pages.map((name, i) => (
                <div key={name} className={`rounded-lg border-2 overflow-hidden ${wrong.has(name) ? 'border-red-500' : 'border-border'}`}>
                  <button type="button" onClick={() => setLarge(i)} aria-label={`Show page ${i + 1} larger`} className="relative block w-full focus:outline-none focus:ring-2 focus:ring-primary">
                    <img src={imageUrl(name)} alt={`Page ${i + 1}`} loading="lazy" className="block w-full h-auto min-h-[120px] bg-muted" />
                    <PanelOverlay result={results[name]} direction={direction} />
                  </button>
                  <div className="flex items-start justify-between gap-2 p-2 text-xs text-muted-foreground">
                    <span><strong className="text-foreground">{i + 1}</strong> · {describe(results[name])}</span>
                    {wrongButton(name)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <DialogFooter className="shrink-0 flex-col sm:flex-row gap-2">
          <Button variant="outline" onClick={copyReport} disabled={looked.length === 0} className="border-border hover:bg-muted"><Copy className="w-4 h-4 mr-2" /> Copy report</Button>
          <Button variant="outline" onClick={() => onOpenChange(false)} className="border-border hover:bg-muted">Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
