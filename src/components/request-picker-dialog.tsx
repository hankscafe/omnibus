// src/components/request-picker-dialog.tsx
//
// 15C: a loose file's Accept in the Smart Matcher asks which open requests the file fulfils. The match
// closes on its own the requests of the matched series whose issue is then in the library; this is
// for the rest - a request parked under the other provider's volume, a trade's, a MyAnimeList import
// with no series at all. The matched volume's requests are listed, the ones for the file's number
// ticked; requests with no series are listed too; any other open request is found by a search. What
// is ticked goes to match-series as `requestIds`, and closes with the match.
"use client"

import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { requestStatusLabel } from "@/lib/request-status";
import type { PickableRequestRow } from "@/types/api/admin";

/** Worth asking? The matched volume has an open request, or a request tied to no series is open. Any
 *  other open request the search would find is the exception, and the Accept doesn't stop for it. */
export function pickerHasCandidates(requests: PickableRequestRow[]): boolean {
    return requests.some(r => r.forSeries || r.titleLevel);
}

/** The most search results listed at once; a ticked one is always listed. */
const SEARCH_LIMIT = 20;

interface RequestPickerDialogProps {
    /** The matched volume's name. */
    seriesName: string;
    /** The loose file's name. */
    fileName: string;
    requests: PickableRequestRow[];
    onCancel: () => void;
    onAccept: (requestIds: string[]) => void;
}

/** Mounted while it asks (one per Accept), so each opens with the file's own ticks and no search. */
export function RequestPickerDialog({ seriesName, fileName, requests, onCancel, onAccept }: RequestPickerDialogProps) {
    const [ticked, setTicked] = useState<Set<string>>(() => new Set(requests.filter(r => r.numberMatches).map(r => r.id)));
    const [query, setQuery] = useState('');

    const toggle = (id: string) => setTicked(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });

    const own = requests.filter(r => r.forSeries);
    const noSeries = requests.filter(r => r.titleLevel);
    const q = query.trim().toLowerCase();
    const found = new Set(requests
        .filter(r => !r.forSeries && !r.titleLevel && !!q && (r.name.toLowerCase().includes(q) || r.userName.toLowerCase().includes(q)))
        .slice(0, SEARCH_LIMIT)
        .map(r => r.id));
    const others = requests.filter(r => !r.forSeries && !r.titleLevel && (ticked.has(r.id) || found.has(r.id)));
    const count = ticked.size;

    const row = (r: PickableRequestRow) => (
        <div key={r.id} className="flex items-start gap-3 rounded-md px-2 py-1.5 hover:bg-muted/50">
            <Checkbox id={`pick-${r.id}`} aria-label={`Close ${r.name}`} checked={ticked.has(r.id)} onCheckedChange={() => toggle(r.id)} className="mt-0.5" />
            <label htmlFor={`pick-${r.id}`} className="min-w-0 flex-1 cursor-pointer">
                <span className="block text-sm font-medium text-foreground break-words">{r.name}</span>
                <span className="block text-xs text-muted-foreground">{requestStatusLabel(r.status)} · {r.userName}</span>
            </label>
        </div>
    );
    const heading = (text: string) => <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground px-2 mb-1">{text}</p>;

    return (
        <Dialog open onOpenChange={(o) => { if (!o) onCancel(); }}>
            <DialogContent className="sm:max-w-lg max-h-[90vh] flex flex-col bg-background border-border w-[95%]">
                <DialogHeader className="shrink-0">
                    <DialogTitle>Close requests with this match</DialogTitle>
                    <DialogDescription>
                        &ldquo;{fileName}&rdquo; is being matched to <strong className="text-foreground">{seriesName}</strong>. Tick the requests it fulfils: they close with the match, and each requester is told once. A request whose issue is then in the library closes on its own.
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 overflow-y-auto space-y-4 py-2">
                    <section>
                        {heading(`Requests for ${seriesName}`)}
                        {own.length > 0 ? own.map(row) : <p className="text-sm text-muted-foreground px-2">None open for this volume.</p>}
                    </section>
                    {noSeries.length > 0 && (
                        <section>
                            {heading('Requests with no series')}
                            {noSeries.map(row)}
                        </section>
                    )}
                    <section className="space-y-1">
                        <Input
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            placeholder="Find another request by name or requester"
                            className="bg-background border-border"
                        />
                        {others.map(row)}
                        {q && found.size === 0 && <p className="text-sm text-muted-foreground px-2">No other open request matches.</p>}
                    </section>
                </div>

                <DialogFooter className="shrink-0 gap-2">
                    <Button variant="ghost" onClick={onCancel}>Cancel</Button>
                    <Button onClick={() => onAccept(requests.filter(r => ticked.has(r.id)).map(r => r.id))} className="font-bold bg-green-600 hover:bg-green-700 text-white border-0">
                        {count > 0 ? `Accept and close ${count} request${count === 1 ? '' : 's'}` : 'Accept'}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
