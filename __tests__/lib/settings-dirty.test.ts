// __tests__/lib/settings-dirty.test.ts
//
// Settings reorganization Phase 2: per-tab dirty tracking. computeDirtyTabs compares the current
// and initial state snapshots (the same object shape the page's unsaved-changes hash uses) and
// returns which of the 8 tabs own the changed keys/collections — driving the amber dot on each
// tab trigger. Keys the settings page doesn't own (e.g. the Jobs page's *_schedule keys, which
// ride along in the config bag) must never light a dot.
import { describe, it, expect } from 'vitest';
import { computeDirtyTabs, requestedSettingsTab } from '@/app/admin/settings/tabs/dirty';

const emptySnapshot = () => ({
    config: {} as Record<string, any>,
    configuredLibraries: [] as any[],
    configuredIndexers: [] as any[],
    configuredClients: [] as any[],
    configuredHosters: [] as any[],
    configuredWebhooks: [] as any[],
    customHeaders: [] as any[],
    customAcronyms: [] as any[],
    hosterPriority: [] as any[],
    searchSourcePriority: [] as any[],
    scoringRules: [] as any[],
});

const withConfig = (kv: Record<string, any>) => ({ ...emptySnapshot(), config: { ...kv } });

describe('lib: settings per-tab dirty tracking', () => {
    it('returns nothing when the snapshots match', () => {
        expect(computeDirtyTabs(emptySnapshot(), emptySnapshot())).toEqual([]);
        const same = withConfig({ cv_api_key: 'k' });
        expect(computeDirtyTabs(same, withConfig({ cv_api_key: 'k' }))).toEqual([]);
    });

    it('marks Search & Indexers when the manga category list changes (beta.034)', () => {
        expect(computeDirtyTabs(withConfig({ prowlarr_manga_categories: '7000' }), withConfig({}))).toEqual(['search']);
        expect(computeDirtyTabs(withConfig({ prowlarr_manga_categories: '' }), withConfig({ prowlarr_manga_categories: '7000' }))).toEqual(['search']);
    });

    it('maps config keys to their owning tab', () => {
        expect(computeDirtyTabs(withConfig({ cv_api_key: 'new' }), withConfig({ cv_api_key: 'old' }))).toEqual(['metadata']);
        expect(computeDirtyTabs(withConfig({ metron_api_token: 'tok' }), withConfig({}))).toEqual(['metadata']);
        expect(computeDirtyTabs(withConfig({ manga_publishers: 'viz' }), withConfig({}))).toEqual(['discovery']);
        expect(computeDirtyTabs(withConfig({ engine_cpu_cap: '4' }), withConfig({}))).toEqual(['system']);
        expect(computeDirtyTabs(withConfig({ flaresolverr_url: 'http://x' }), withConfig({}))).toEqual(['downloads']);
        expect(computeDirtyTabs(withConfig({ oidc_enabled: 'true' }), withConfig({}))).toEqual(['access']);
        expect(computeDirtyTabs(withConfig({ smtp_host: 'smtp.x' }), withConfig({}))).toEqual(['notifications']);
        expect(computeDirtyTabs(withConfig({ folder_naming_pattern: '{Series}' }), withConfig({}))).toEqual(['library']);
        expect(computeDirtyTabs(withConfig({ collected_file_naming_pattern: '{Series} v{Issue}' }), withConfig({}))).toEqual(['library']);
        expect(computeDirtyTabs(withConfig({ issue_number_padding: 'none' }), withConfig({}))).toEqual(['library']);
        expect(computeDirtyTabs(withConfig({ prowlarr_url: 'http://p' }), withConfig({}))).toEqual(['search']);
    });

    it('maps collection changes to their owning tab', () => {
        const cur = emptySnapshot(); const init = emptySnapshot();
        cur.configuredLibraries = [{ id: '1' }];
        expect(computeDirtyTabs(cur, init)).toEqual(['library']);

        const cur2 = emptySnapshot();
        cur2.scoringRules = [{ id: 's1', term: 'empire', score: 100 }];
        expect(computeDirtyTabs(cur2, init)).toEqual(['search']);

        const cur3 = emptySnapshot();
        cur3.hosterPriority = [{ hoster: 'mega', enabled: true }];
        expect(computeDirtyTabs(cur3, init)).toEqual(['downloads']);

        const cur4 = emptySnapshot();
        cur4.customHeaders = [{ key: 'Authorization', value: 'x' }];
        expect(computeDirtyTabs(cur4, init)).toEqual(['access']);

        const cur5 = emptySnapshot();
        cur5.configuredWebhooks = [{ id: 'w1' }];
        expect(computeDirtyTabs(cur5, init)).toEqual(['notifications']);
    });

    it('ignores config keys the settings page does not own (Jobs page schedules etc.)', () => {
        expect(computeDirtyTabs(withConfig({ metadata_sync_schedule: '6' }), withConfig({ metadata_sync_schedule: '12' }))).toEqual([]);
        expect(computeDirtyTabs(withConfig({ some_future_key: 'x' }), withConfig({}))).toEqual([]);
    });

    it('reports multiple dirty tabs in stable tab order', () => {
        const cur = withConfig({ engine_cpu_cap: '4', cv_api_key: 'new' });
        cur.configuredWebhooks = [{ id: 'w1' }];
        const init = withConfig({ cv_api_key: 'old' });
        expect(computeDirtyTabs(cur, init)).toEqual(['metadata', 'notifications', 'system']);
    });
});

// `?tab=<value>` opens a settings tab directly - the first-run checklist links to Library & Files,
// Metadata and Search & Indexers. Anything that isn't a tab is ignored (the page keeps Metadata).
describe('requestedSettingsTab', () => {
    it('returns the tab a link asks for', () => {
        expect(requestedSettingsTab('?tab=library')).toBe('library');
        expect(requestedSettingsTab('?foo=1&tab=search')).toBe('search');
    });

    it('ignores a missing or unknown tab', () => {
        expect(requestedSettingsTab('')).toBeNull();
        expect(requestedSettingsTab('?tab=')).toBeNull();
        expect(requestedSettingsTab('?tab=nope')).toBeNull();
    });
});
