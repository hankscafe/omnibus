export interface MoveOrphanReply {
    originalRetained?: boolean;
    scanAccepted?: boolean;
}

export interface MoveOrphanOutcome {
    keepRow: boolean;
    toast: { title: string; description: string; variant: 'default' | 'destructive' };
}

export const ORPHAN_DESTINATION_NOTE = "A file with this name is already in the series folder. Verify that it is a copy of this file. If the copy still needs indexing, run a library scan. Once indexed, use Delete to remove the original.";

export function describeMoveOrphanReply(data: MoveOrphanReply): MoveOrphanOutcome {
    const scan = data.scanAccepted
        ? "The series folder was queued for scanning."
        : "The scan request failed. Run a library scan to index the copy.";
    if (data.originalRetained) {
        return {
            keepRow: true,
            toast: {
                title: "File copied, original still in place",
                description: `The file was copied into the series, but the original could not be removed. ${scan} Once the scan has indexed the copy, remove the original with Delete.`,
                variant: 'destructive',
            },
        };
    }
    return {
        keepRow: false,
        toast: {
            title: "File moved",
            description: data.scanAccepted ? scan : "The scan request failed. Run a library scan to index the moved file.",
            variant: data.scanAccepted ? 'default' : 'destructive',
        },
    };
}
