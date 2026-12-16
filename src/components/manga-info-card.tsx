// The "Manga info" card on a manga series' page (v1.4.12-beta.048): what its MangaUpdates link says - the
// alternate titles, the type and status, creators, original and English publishers, genres - beside the
// series' own ComicVine or Metron metadata, never in its place, credited to MangaUpdates as their terms ask.
import { ExternalLink } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import type { MangaInfoView } from "@/lib/manga-info"

// beta.056: the card itself decides whether it shows - only for a manga series with MangaUpdates info - so a
// comic never shows it, whatever link a past manga flag left behind (tested; the page only adds "no issue open").
export function MangaInfoCard({ info, isManga }: { info: MangaInfoView | null | undefined; isManga: boolean | null | undefined }) {
    if (!isManga || !info) return null
    const row = (label: string, value: string | null | undefined) => value ? (
        <div className="grid grid-cols-[7rem_1fr] gap-2"><dt className="text-muted-foreground">{label}</dt><dd className="text-foreground break-words">{value}</dd></div>
    ) : null
    const status = [info.status, info.completed ? 'completed' : null, info.licensed === true ? 'licensed in English' : info.licensed === false ? 'not licensed in English' : null].filter(Boolean).join(' · ')
    const english = info.englishPublishers.map(p => p.notes ? `${p.name} (${p.notes})` : p.name).join(', ')
    return (
        <div className="space-y-3" data-testid="manga-info-card">
            <h4 className="font-black text-[10px] uppercase tracking-[0.2em] text-muted-foreground px-1">Manga info</h4>
            <div className="text-sm bg-muted/30 p-5 rounded-2xl border border-border space-y-2">
                <dl className="space-y-1.5">
                    {row('Type', [info.type, info.year ? String(info.year) : null].filter(Boolean).join(', '))}
                    {row('Status', status)}
                    {row('Story', info.authors.join(', '))}
                    {row('Art', info.artists.join(', '))}
                    {row('Original', info.originalPublishers.join(', '))}
                    {row('English', english)}
                    {info.associated.length > 0 && row('Also known as', info.associated.join(' · '))}
                </dl>
                {info.genres.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                        {info.genres.map(g => <Badge key={g} variant="secondary" className="text-[10px] font-medium">{g}</Badge>)}
                    </div>
                )}
                <p className="text-[11px] text-muted-foreground pt-1">
                    Data from{' '}
                    {info.url
                        ? <a href={info.url} target="_blank" rel="noopener noreferrer" className="underline inline-flex items-center gap-1">MangaUpdates <ExternalLink className="w-3 h-3" /></a>
                        : 'MangaUpdates'}
                </p>
            </div>
        </div>
    )
}
