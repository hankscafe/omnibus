"use client"
// A series' Refill Blank Fields button (beta.031, item 30; see src/lib/refill-blanks.ts). It asks first,
// with what it will cost - the files it reads and the Metron requests it makes - and says plainly that it
// fills blanks only, keeps every lock, and that a field someone emptied on purpose fills again if the
// file or Metron has it. The result is the engine's own count of what it filled.
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useToast } from "@/components/ui/use-toast"
import { Loader2, PaintBucket } from "lucide-react"

type Props = { seriesId: string; className?: string };
type Counts = { files: number; metronRequests: number };

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function RefillBlanksButton({ seriesId, className }: Props) {
    const { toast } = useToast();
    const [busy, setBusy] = useState(false);
    const [counts, setCounts] = useState<Counts | null>(null);

    const ask = async () => {
        setBusy(true);
        try {
            const res = await fetch(`/api/library/refill-blanks?seriesId=${encodeURIComponent(seriesId)}`);
            const body = await res.json().catch(() => ({}));
            if (!res.ok) {
                toast({ title: "Refill Blank Fields", description: body.error || `Couldn't count the issues (${res.status}).`, variant: "destructive" });
                return;
            }
            setCounts({ files: Number(body.files) || 0, metronRequests: Number(body.metronRequests) || 0 });
        } catch (e) {
            toast({ title: "Error", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
        } finally {
            setBusy(false);
        }
    };

    const refill = async () => {
        setCounts(null);
        setBusy(true);
        try {
            const res = await fetch('/api/library/refill-blanks', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seriesId }),
            });
            const body = await res.json().catch(() => ({}));
            if (res.ok) toast({ title: "Blank Fields Refilled", description: body.message });
            else toast({ title: "Refill Failed", description: body.error, variant: "destructive" });
        } catch (e) {
            toast({ title: "Error", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
        } finally {
            setBusy(false);
        }
    };

    const nothing = counts !== null && counts.files === 0 && counts.metronRequests === 0;
    return (
        <>
            <Button
                variant="outline"
                className={className ?? "w-full border-border hover:bg-muted text-foreground font-bold"}
                disabled={busy}
                onClick={ask}
            >
                {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <PaintBucket className="w-4 h-4 mr-2" />}
                Refill Blank Fields
            </Button>

            <Dialog open={counts !== null} onOpenChange={(open) => { if (!open) setCounts(null); }}>
                <DialogContent className="sm:max-w-[480px] bg-background border-border rounded-xl">
                    <DialogHeader>
                        <DialogTitle className="text-foreground">Refill blank fields?</DialogTitle>
                        <DialogDescription className="pt-2 text-muted-foreground">
                            {"Fills only the fields that are blank on this series' issues, and keeps every manual-edits lock. Nothing that holds a value changes."}
                        </DialogDescription>
                    </DialogHeader>
                    {counts && (
                        <ul className="list-disc pl-5 space-y-1 text-sm text-foreground">
                            <li>{`First from each issue's own ComicInfo.xml: ${plural(counts.files, 'file', 'files')} to read.`}</li>
                            <li>{counts.metronRequests > 0
                                ? `Then Inker, Editor and Translator from Metron for the locked Metron issues missing one: ${plural(counts.metronRequests, 'Metron request', 'Metron requests')}, counted against your daily limit.`
                                : "No locked Metron issue is missing Inker, Editor or Translator, so Metron isn't asked."}</li>
                        </ul>
                    )}
                    <p className="text-xs text-muted-foreground">
                        {"For values a save cleared by mistake (before v1.4.11-beta.039, saving a Metron issue straight after its first view blanked these fields and locked it). A field someone emptied on purpose fills again too, if the file or Metron has it."}
                    </p>
                    <DialogFooter className="mt-2 gap-2 sm:gap-0">
                        <Button variant="outline" onClick={() => setCounts(null)} className="border-border hover:bg-muted text-foreground">Cancel</Button>
                        <Button onClick={refill} disabled={nothing} className="font-bold bg-primary hover:bg-primary/90 text-primary-foreground">Refill</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}
