import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db.js';
import { coercePolicyInput, deletePolicy, getPolicy, listPolicies, PolicyError, upsertPolicy } from '../../src/policies.js';
import { DEFAULT_SETTINGS, getSettings, parseSettingValue, SettingsError, updateSettings } from '../../src/settings.js';
import { harness, QWEN } from '../helpers.js';

describe('database', () => {
  it('seeds the four spec policies once, and a deleted seed stays deleted', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-'));
    const file = path.join(dir, 'g.db');
    let db = openDb(file);
    expect(listPolicies(db).map((p) => p.model_id)).toEqual(['anthropic/claude-opus-4-6', 'hermes/default', 'local/qwen4-35b-a3b', 'openai/codex']);
    expect(getPolicy(db, QWEN)).toMatchObject({ max_concurrent: 4, reserved_slots: 1, window_seconds: 3600, window_token_budget: 2_000_000, reserved_budget_pct: 0.25, min_launch_interval_ms: 2000 });
    deletePolicy(db, 'openai/codex');
    db.close();
    db = openDb(file);
    expect(listPolicies(db)).toHaveLength(3);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    db.close();
    fs.rmSync(dir, { recursive: true });
  });

  it('enforces constraints at the SQL level too', () => {
    const db = openDb(':memory:');
    expect(() => db.prepare(`UPDATE model_policies SET reserved_slots = 9 WHERE model_id = ?`).run(QWEN)).toThrow(/CHECK/);
  });
});

describe('policies', () => {
  it('creates with defaults and updates only given fields', () => {
    const db = openDb(':memory:', { seed: false });
    const p = upsertPolicy(db, { model_id: 'x/y', max_concurrent: 3 }, 5);
    expect(p).toMatchObject({ model_id: 'x/y', display_name: 'x/y', max_concurrent: 3, reserved_slots: 1, enabled: 1, updated_at: 5 });
    const q = upsertPolicy(db, { model_id: 'x/y', min_launch_interval_ms: 100 }, 6);
    expect(q).toMatchObject({ max_concurrent: 3, min_launch_interval_ms: 100, updated_at: 6 });
  });

  it.each([
    [{ max_concurrent: 0 }, /max_concurrent must be an integer >= 1/],
    [{ reserved_slots: 5 }, /reserved_slots cannot exceed/],
    [{ reserved_budget_pct: 1 }, /reserved_budget_pct must be a fraction/],
    [{ window_token_budget: 0 }, /window_token_budget/],
    [{ p3_pause_pct: 0.8 }, /p3_pause_pct should be <= p2_pause_pct/],
    [{ p2_pause_pct: 0.9, p3_pause_pct: 0.5 }, /p2_pause_pct should be <= 1 - reserved_budget_pct/],
    [{ hard_stop_pct: 0.5 }, /hard_stop_pct should be >= 1 - reserved_budget_pct/],
    [{ display_name: ' ' }, /display_name/],
    [{ enabled: 2 }, /enabled must be 0 or 1/],
  ])('rejects %o', (bad, msg) => {
    const db = openDb(':memory:');
    expect(() => upsertPolicy(db, { model_id: QWEN, ...bad }, 1)).toThrow(msg);
    expect(() => upsertPolicy(db, { model_id: QWEN, ...bad }, 1)).toThrow(PolicyError);
  });

  it('rejects odd model ids', () => {
    const db = openDb(':memory:');
    expect(() => upsertPolicy(db, { model_id: 'bad id;' }, 1)).toThrow(/model_id/);
  });

  it('coerces CLI and form strings', () => {
    expect(coercePolicyInput({ model_id: 'a', max_concurrent: '3', reserved_budget_pct: '0.2', enabled: 'false', cli_model: '' })).toEqual({
      model_id: 'a',
      max_concurrent: 3,
      reserved_budget_pct: 0.2,
      enabled: 0,
      cli_model: null,
    });
    expect(coercePolicyInput({ model_id: 'a', enabled: true }).enabled).toBe(1);
    expect(() => coercePolicyInput({})).toThrow(/model_id/);
  });

  it('refuses to delete a policy with queued work', () => {
    const h = harness();
    h.gov.enqueue(h.req({ priority: 2 }));
    expect(() => deletePolicy(h.db, QWEN)).toThrow(/queued or running/);
    expect(() => deletePolicy(h.db, 'nope')).toThrow(/no policy/);
  });
});

describe('settings', () => {
  it('returns defaults, then stored overrides', () => {
    const db = openDb(':memory:');
    expect(getSettings(db)).toEqual(DEFAULT_SETTINGS);
    updateSettings(db, { tick_interval_ms: 1000, terminal_statuses: ['done'] });
    expect(getSettings(db)).toMatchObject({ tick_interval_ms: 1000, terminal_statuses: ['done'] });
  });

  it('validates every field and lists all problems', () => {
    const db = openDb(':memory:');
    expect(() => updateSettings(db, { tick_interval_ms: 10, nope: 1, preemption_enabled: 'yes' })).toThrow(SettingsError);
    try {
      updateSettings(db, { tick_interval_ms: 10, nope: 1, preemption_enabled: 'yes' });
    } catch (e) {
      expect((e as Error).message).toMatch(/tick_interval_ms.*nope: unknown setting.*preemption_enabled/);
    }
    expect(getSettings(db).tick_interval_ms).toBe(5000);
  });

  it('ignores corrupt stored values', () => {
    const db = openDb(':memory:');
    db.prepare(`INSERT INTO settings (key, value) VALUES ('tick_interval_ms', 'not json')`).run();
    expect(getSettings(db).tick_interval_ms).toBe(5000);
  });

  it('parses CLI values by the type of the default', () => {
    expect(parseSettingValue('tick_interval_ms', '250')).toBe(250);
    expect(parseSettingValue('preemption_enabled', 'off')).toBe(false);
    expect(parseSettingValue('terminal_statuses', 'idle, done')).toEqual(['idle', 'done']);
    expect(parseSettingValue('stop_args', '["thread","stop","{id}"]')).toEqual(['thread', 'stop', '{id}']);
    expect(parseSettingValue('parent_flag', '')).toBe('');
    expect(() => parseSettingValue('nope', '1')).toThrow(/unknown/);
  });
});
