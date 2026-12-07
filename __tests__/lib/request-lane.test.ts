// __tests__/lib/request-lane.test.ts
//
// 15D: a series page lists the run, its annuals, its collected editions and its Specials, and one
// number can be in all of them. A request now says which lane it is for; one with no lane (made
// before 15D, or from a door that doesn't know one) is read by its number alone, as before.
import { describe, it, expect } from 'vitest';
import { rowInRequestLane, laneLabel, RUN_LANE } from '@/lib/request-lane';

const run = { isAnnual: false, attachedVolumeId: null };
const looseAnnual = { isAnnual: true, attachedVolumeId: null };
const annual96 = { isAnnual: true, attachedVolumeId: 'av_96' };
const annual08 = { isAnnual: true, attachedVolumeId: 'av_08' };
const trade = { isAnnual: false, attachedVolumeId: 'av_owls' };
const special = { isAnnual: false, attachedVolumeId: 'av_arkm' };
const rows = { run, looseAnnual, annual96, annual08, trade, special };

const inLane = (req: Record<string, unknown>) =>
    Object.entries(rows).filter(([, row]) => rowInRequestLane(row, req)).map(([name]) => name);

describe('rowInRequestLane', () => {
    it("takes a request for the run's issue only for the run's own rows", () => {
        expect(inLane({ isAnnual: false, attachedVolumeId: null })).toEqual(['run']);
    });

    it("takes a request for an annual volume's issue only for that volume's rows", () => {
        expect(inLane({ isAnnual: true, attachedVolumeId: 'av_96' })).toEqual(['annual96']);
    });

    it('takes a request for an annual that had no volume yet for any of the series\' annuals', () => {
        expect(inLane({ isAnnual: true, attachedVolumeId: null })).toEqual(['looseAnnual', 'annual96', 'annual08']);
    });

    it("takes a request for a collected edition's or a Special's book only for that volume's rows", () => {
        expect(inLane({ isAnnual: false, attachedVolumeId: 'av_owls' })).toEqual(['trade']);
        expect(inLane({ isAnnual: false, attachedVolumeId: 'av_arkm' })).toEqual(['special']);
    });

    it('reads a request with no lane by its number alone, in every lane', () => {
        expect(inLane({})).toEqual(Object.keys(rows));
        expect(inLane({ isAnnual: null, attachedVolumeId: null })).toEqual(Object.keys(rows));
        // A volume id without the flag is not a lane: the route never stores one alone.
        expect(inLane({ isAnnual: null, attachedVolumeId: 'av_96' })).toEqual(Object.keys(rows));
    });

    it('reads a row that predates its fields as the run', () => {
        expect(rowInRequestLane({}, { isAnnual: false, attachedVolumeId: null })).toBe(true);
        expect(rowInRequestLane({ isAnnual: null, attachedVolumeId: undefined }, { isAnnual: true, attachedVolumeId: null })).toBe(false);
    });

    it('names the run as a lane of its own', () => {
        expect(rowInRequestLane(RUN_LANE, { isAnnual: false, attachedVolumeId: null })).toBe(true);
        expect(rowInRequestLane(RUN_LANE, { isAnnual: true, attachedVolumeId: null })).toBe(false);
        expect(rowInRequestLane(RUN_LANE, {})).toBe(true);
    });
});

describe('laneLabel', () => {
    it("names the run's issue by its number", () => {
        expect(laneLabel(run, '1')).toBe('#1');
    });

    it('names an annual as one, by its volume when it has a name', () => {
        expect(laneLabel(looseAnnual, '1')).toBe('Annual #1');
        expect(laneLabel(annual96, '1', "The Amazing Spider-Man '96")).toBe("The Amazing Spider-Man '96 Annual #1");
        // A volume that already says Annual isn't told twice.
        expect(laneLabel(annual96, '1', 'Batman Annual')).toBe('Batman Annual #1');
        expect(laneLabel(annual96, '1', '  ')).toBe('Annual #1');
    });

    it("names a collected edition's or a Special's book by its volume", () => {
        expect(laneLabel(special, '1', 'Absolute Batman: Ark-M')).toBe('Absolute Batman: Ark-M #1');
        expect(laneLabel(trade, '1')).toBe('#1 of another volume');
    });
});
