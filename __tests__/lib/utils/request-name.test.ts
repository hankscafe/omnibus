// The one composite both request doors file under. These pin the series page's historical
// behaviour (extracted verbatim) so the Missing Issues view can never file a different string.
import { describe, it, expect } from 'vitest';
import { requestNameFor, requestLaneFor } from '@/lib/utils/request-name';

describe('requestNameFor', () => {
    it('files a plain issue as "Series #N"', () => {
        expect(requestNameFor({ seriesName: 'Batman', number: '12', parsedNum: 12 }))
            .toEqual({ composite: 'Batman #12', reqNum: '12' });
    });

    it('never says "#null" — the raw number is the fallback when parseFloat gave up (#200)', () => {
        expect(requestNameFor({ seriesName: 'Batman', number: '½', parsedNum: null }).composite).toBe('Batman #½');
        expect(requestNameFor({ seriesName: 'Batman', number: '0.5', parsedNum: 0.5 }).composite).toBe('Batman #0.5');
    });

    it('carries the annual domain in the composite (#203 Phase 0)', () => {
        expect(requestNameFor({ seriesName: 'Batman', number: '1', parsedNum: 1, isAnnual: true }).composite)
            .toBe('Batman Annual #1');
    });

    // #255: a Special is searched for by its OWN volume's name — "Absolute Batman #1" would hunt for
    // the run's #1, which the parent may already own.
    it("files a Special under its own volume's name, with its story title", () => {
        expect(requestNameFor({ seriesName: 'Absolute Batman', number: '1', parsedNum: 1, isSpecial: true, specialName: 'Absolute Batman: Ark-M' }))
            .toEqual({ composite: 'Absolute Batman: Ark-M #1', reqNum: '1' });
        expect(requestNameFor({ seriesName: 'Absolute Batman', number: '1', parsedNum: 1, isSpecial: true, specialName: 'Absolute Batman: Ark-M', name: 'A History of Arkham' }).composite)
            .toBe('Absolute Batman: Ark-M #1: A History of Arkham');
        // A provider list composite that already carries the number is the composite.
        expect(requestNameFor({ seriesName: 'Absolute Batman', number: '1', parsedNum: 1, isSpecial: true, specialName: 'Absolute Batman: Ark-M', name: 'Absolute Batman: Ark-M #1' }).composite)
            .toBe('Absolute Batman: Ark-M #1');
        // No cached name yet: never the run's composite.
        expect(requestNameFor({ seriesName: 'Absolute Batman', number: '1', parsedNum: 1, isSpecial: true, specialName: null }).composite)
            .toBe('Absolute Batman Special #1');
    });

    it('appends a real story title, adopts a title that already carries the number, drops a title equal to the series', () => {
        expect(requestNameFor({ seriesName: 'Batman', number: '1', parsedNum: 1, name: 'The Court of Owls' }).composite)
            .toBe('Batman #1: The Court of Owls');
        expect(requestNameFor({ seriesName: 'Batman', number: '1', parsedNum: 1, name: 'Batman #1: Knightfall' }).composite)
            .toBe('Batman #1: Knightfall');
        expect(requestNameFor({ seriesName: 'Batman', number: '1', parsedNum: 1, name: 'Batman' }).composite)
            .toBe('Batman #1');
    });

    it('files a collected edition by its own title, never as "{Series} #N" (#203 COLLECTED)', () => {
        expect(requestNameFor({ seriesName: 'X-Men', number: '1', parsedNum: 1, isCollected: true, name: 'X-Men: From the Ashes Vol. 1' }).composite)
            .toBe('X-Men: From the Ashes Vol. 1');
        // A title equal to the series name is no title: fall back to the collection, then to Vol. N.
        expect(requestNameFor({ seriesName: 'X-Men', number: '1', parsedNum: 1, isCollected: true, name: 'X-Men', collectionName: 'From the Ashes' }).composite)
            .toBe('From the Ashes');
        expect(requestNameFor({ seriesName: 'X-Men', number: '2', parsedNum: 2, isCollected: true }).composite)
            .toBe('X-Men Vol. 2');
        // Collected outranks annual: the attachment's kind is the explicit decision about the file.
        expect(requestNameFor({ seriesName: 'X-Men', number: '1', parsedNum: 1, isCollected: true, isAnnual: true, name: 'The Book' }).composite)
            .toBe('The Book');
    });
});

// 15D: the lane a request is for rides along with its name, from the same helper, so both doors
// file it the same way. A row that can't say which volume it belongs to files no lane at all -
// never the run's, which would be a wrong answer instead of no answer.
describe('requestLaneFor', () => {
    it("files a run issue in the run", () => {
        expect(requestLaneFor({ isAnnual: false, attachedVolumeId: null })).toEqual({ isAnnual: false, attachedVolumeId: null });
        expect(requestLaneFor({})).toEqual({ isAnnual: false, attachedVolumeId: null });
    });

    it("files an annual under its annual volume, or as an annual with none", () => {
        expect(requestLaneFor({ isAnnual: true, attachedVolumeId: 'av_96' })).toEqual({ isAnnual: true, attachedVolumeId: 'av_96' });
        expect(requestLaneFor({ isAnnual: true, attachedVolumeId: null })).toEqual({ isAnnual: true, attachedVolumeId: null });
    });

    it("files a collected edition's book under its edition, kept as its own series or not", () => {
        expect(requestLaneFor({ isCollected: true, attachedVolumeId: 'av_owls', collectionId: 'av_owls' })).toEqual({ isAnnual: false, attachedVolumeId: 'av_owls' });
        // #239: a book of an edition kept as its own series has no lane row in the parent; its edition is its shelf's id.
        expect(requestLaneFor({ isCollected: true, attachedVolumeId: null, collectionId: 'av_owls' })).toEqual({ isAnnual: false, attachedVolumeId: 'av_owls' });
    });

    it("files a Special's book under its Special", () => {
        expect(requestLaneFor({ isSpecial: true, attachedVolumeId: 'av_arkm' })).toEqual({ isAnnual: false, attachedVolumeId: 'av_arkm' });
    });

    it("files no lane for a collected book or a Special that can't name its volume", () => {
        expect(requestLaneFor({ isCollected: true, attachedVolumeId: null, collectionId: null })).toBeNull();
        expect(requestLaneFor({ isSpecial: true, attachedVolumeId: null })).toBeNull();
    });
});
