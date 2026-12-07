// src/lib/request-lane.ts
//
// 15D: which lane of a series a request is for. A series page lists the run, its annuals (each
// annual volume its own lane, #203), its collected editions and its Specials (#255), and one number
// is in several of them: the run's #1, Annual #1, a trade's Vol. 1, a Special's #1. A request is
// filed under the series' volume and a number, so every reader took a request for Annual #1 for the
// run's #1 - the monitor saw the run's #1 as asked for, the importer closed the annual's request on
// the run's issue, and a consumed link or a finished import counted the run's file as the annual.
//
// A request now keeps the lane it was asked from: the two fields an Issue row has, isAnnual and
// attachedVolumeId. One with no lane (isAnnual null: made before 15D, or from a door that doesn't
// know one - Discover, a reading list, the calendar) is read by its number alone, as before.
//
// Pure, and the client's too: no database here.

/** The lane a request is for; isAnnual null is no lane. */
export interface RequestLane { isAnnual: boolean | null; attachedVolumeId: string | null }

/** A request's or an Issue row's lane fields, as a query gives them (older rows: absent). */
type LaneFields = { isAnnual?: boolean | null; attachedVolumeId?: string | null };

/** The run itself: not an annual, no attached volume. The monitor's candidates and the issues a
 *  collected edition reprints are the run's. */
export const RUN_LANE: RequestLane = { isAnnual: false, attachedVolumeId: null };

/**
 * Is a row of the series in the lane a request is for? A request for an attached volume's issue (an
 * annual volume's, a trade's book, a Special's): that volume's rows. One for an annual that had no
 * volume when it was asked for: any of the series' annuals. One for the run: the run's rows. One
 * with no lane: every row - its number alone decides, as before 15D.
 */
export function rowInRequestLane(row: LaneFields, req: LaneFields): boolean {
    if (typeof req.isAnnual !== 'boolean') return true;
    const volume = row.attachedVolumeId ?? null;
    if (req.attachedVolumeId) return volume === req.attachedVolumeId;
    if (req.isAnnual) return !!row.isAnnual;
    return !row.isAnnual && !volume;
}

/** How a lane's issue reads to a person: "#3", "Annual #3", "Batman '96 Annual #3", "Ark-M #3". */
export function laneLabel(lane: LaneFields, number: string, volumeName?: string | null): string {
    const name = (volumeName ?? '').trim();
    if (lane.isAnnual) {
        if (!name) return `Annual #${number}`;
        return /\bannual\b/i.test(name) ? `${name} #${number}` : `${name} Annual #${number}`;
    }
    if (lane.attachedVolumeId) return name ? `${name} #${number}` : `#${number} of another volume`;
    return `#${number}`;
}
