import { describe, expect, it } from 'vitest';
import { classify } from '../../src/core/classify.js';
import { coercePolicyInput, deletePolicy, getPolicy, globMatch, listPolicies, matchPolicy, PolicyError, upsertPolicy, validatePolicy } from '../../src/core/policies.js';
import { seedPolicies } from '../../src/core/schema.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';
import { DEFAULT_SETTINGS, getSettings, parseSettingValue, SettingsError, updateSettings } from '../../src/core/settings.js';
import { memoryDb, policy, setup, input, T0 } from '../helpers.js';

const base = { parentThreadId: null, originPluginId: null, metadata: null };

describe('classify', () => {
  it('defaults to P1 interactive', () => {
    expect(classify(base, DEFAULT_SETTINGS)).toMatchObject({ priority: 1, role: 'interactive', source: 'default' });
  });
  it('makes Director threads P0 and Automations threads P3', () => {
    expect(classify({ ...base, originPluginId: 'director' }, DEFAULT_SETTINGS)).toMatchObject({ priority: 0, role: 'director' });
    expect(classify({ ...base, originPluginId: 'automations' }, DEFAULT_SETTINGS)).toMatchObject({ priority: 3, role: 'loop' });
  });
  it('makes subagents P2 workers', () => {
    expect(classify({ ...base, parentThreadId: 't0' }, DEFAULT_SETTINGS)).toMatchObject({ priority: 2, role: 'worker' });
  });
  it('honours metadata tiers but not a self-declared P0 unless trusted', () => {
    expect(classify({ ...base, metadata: { priority: 3 } }, DEFAULT_SETTINGS)).toMatchObject({ priority: 3, role: 'loop' });
    expect(classify({ ...base, metadata: { priority: 0 } }, DEFAULT_SETTINGS).priority).toBe(1);
    const trusted = classify({ ...base, metadata: { priority: 0, role: 'worker' } }, { ...DEFAULT_SETTINGS, trust_metadata_p0: true });
    expect(trusted).toMatchObject({ priority: 0, role: 'emergency' });
  });
  it('does not let a non-P0 tier claim a P0 role', () => {
    expect(classify({ ...base, metadata: { priority: 2, role: 'director' } }, DEFAULT_SETTINGS).role).toBe('worker');
  });
});

describe('policies', () => {
  it('seeds the four spec policies once', () => {
    const db = memoryDb();
    expect(listPolicies(db).map((p) => p.id)).toEqual(['claude-code', 'codex', 'hermes', 'local-qwen']);
    deletePolicy(db, 'hermes');
    // Seeding again must not bring a deleted policy back.
    seedPolicies(db, T0, TEST_POLICIES);
    expect(getPolicy(db, 'hermes')).toBeUndefined();
  });

  it('matches globs case-insensitively', () => {
    expect(globMatch('*qwen*', 'Qwen3-Coder')).toBe(true);
    expect(globMatch('gpt-5*', 'gpt-4o')).toBe(false);
    expect(globMatch('*', '')).toBe(true);
  });

  it('picks the most specific policy', () => {
    const ps = [
      policy({ id: 'any-qwen', provider: '*', model_pattern: '*qwen*' }),
      policy({ id: 'opencode', provider: 'opencode', model_pattern: '*' }),
      policy({ id: 'oc-qwen', provider: 'opencode', model_pattern: '*qwen*' }),
      policy({ id: 'off', provider: 'opencode', model_pattern: 'qwen3', enabled: 0 }),
    ];
    expect(matchPolicy(ps, 'opencode', 'qwen3')?.id).toBe('oc-qwen');
    expect(matchPolicy(ps, 'opencode', 'gpt-5')?.id).toBe('opencode');
    expect(matchPolicy(ps, 'pi', 'qwen3')?.id).toBe('any-qwen');
    expect(matchPolicy(ps, 'pi', 'gpt-5')).toBeUndefined();
  });

  it('a model-specific policy does not catch a thread with no model', () => {
    expect(matchPolicy([policy({ model_pattern: '*qwen*' })], 'opencode', null)).toBeUndefined();
    expect(matchPolicy([policy({ model_pattern: '*' })], 'opencode', null)?.id).toBe('p');
  });

  it('rejects inconsistent limits', () => {
    expect(validatePolicy(policy({ reserved_slots: 5, max_concurrent: 4 }))).not.toEqual([]);
    expect(validatePolicy(policy({ p3_pause_pct: 0.8, p2_pause_pct: 0.7 }))).not.toEqual([]);
    expect(validatePolicy(policy({ id: 'Bad Id' }))).not.toEqual([]);
    expect(validatePolicy(policy())).toEqual([]);
  });

  it('creates and updates from string input (CLI flags)', () => {
    const db = memoryDb(false);
    const p = upsertPolicy(db, coercePolicyInput({ id: 'gpt', provider: 'codex', model_pattern: 'gpt-5*', max_concurrent: '3', reserved_slots: '1' }), T0);
    expect(p).toMatchObject({ id: 'gpt', max_concurrent: 3, display_name: 'gpt' });
    const q = upsertPolicy(db, coercePolicyInput({ id: 'gpt', max_concurrent: '5' }), T0 + 1);
    expect(q).toMatchObject({ max_concurrent: 5, model_pattern: 'gpt-5*', updated_at: T0 + 1 });
    expect(() => upsertPolicy(db, coercePolicyInput({ id: 'gpt', max_concurrent: 'lots' }), T0)).toThrow(PolicyError);
  });

  it('refuses to delete a policy with running threads', async () => {
    const { db, core } = setup();
    await core.decide(input('t1'));
    expect(() => deletePolicy(db, 'local-qwen')).toThrow(/in use|running|waiting/);
    expect(() => deletePolicy(db, 'nope')).toThrow(/no policy named/);
  });
});

describe('settings', () => {
  it('returns defaults and stores validated changes', () => {
    const db = memoryDb(false);
    expect(getSettings(db)).toEqual(DEFAULT_SETTINGS);
    const s = updateSettings(db, { tick_interval_ms: 2000, p0_origin_plugins: ['director', 'my-boss'] });
    expect(s.tick_interval_ms).toBe(2000);
    expect(getSettings(db).p0_origin_plugins).toEqual(['director', 'my-boss']);
    expect(() => updateSettings(db, { tick_interval_ms: 10 })).toThrow(SettingsError);
    expect(() => updateSettings(db, { nope: 1 })).toThrow(SettingsError);
  });

  it('parses CLI values', () => {
    expect(parseSettingValue('preemption_enabled', 'false')).toBe(false);
    expect(parseSettingValue('tick_interval_ms', '3000')).toBe(3000);
    expect(parseSettingValue('p3_origin_plugins', 'automations, cron')).toEqual(['automations', 'cron']);
  });
});
