import type { DB } from './schema.js';
import type { ModelPolicy, PolicyInput } from './types.js';

export class PolicyError extends Error {}

const NUMERIC_FIELDS = [
  'max_concurrent',
  'reserved_slots',
  'window_seconds',
  'window_token_budget',
  'reserved_budget_pct',
  'min_launch_interval_ms',
  'p2_pause_pct',
  'p3_pause_pct',
  'hard_stop_pct',
  'enabled',
] as const;

const DEFAULTS: Omit<ModelPolicy, 'id' | 'updated_at'> = {
  display_name: '',
  provider: '*',
  model_pattern: '*',
  max_concurrent: 4,
  reserved_slots: 1,
  window_seconds: 18000,
  window_token_budget: 1_000_000,
  reserved_budget_pct: 0.2,
  min_launch_interval_ms: 3000,
  p2_pause_pct: 0.7,
  p3_pause_pct: 0.55,
  hard_stop_pct: 0.98,
  enabled: 1,
};

export function listPolicies(db: DB, opts: { enabledOnly?: boolean } = {}): ModelPolicy[] {
  const sql = opts.enabledOnly
    ? 'SELECT * FROM policies WHERE enabled = 1 ORDER BY id'
    : 'SELECT * FROM policies ORDER BY id';
  return db.prepare(sql).all() as ModelPolicy[];
}

export function getPolicy(db: DB, id: string): ModelPolicy | undefined {
  return db.prepare('SELECT * FROM policies WHERE id = ?').get(id) as ModelPolicy | undefined;
}

/** Glob match where `*` is any run of characters; case-insensitive. */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  return re.test(value);
}

/**
 * The enabled policy that governs a dispatch, or undefined when none does.
 * The most specific match wins: an exact provider beats `*`, and an exact model
 * beats a pattern, which beats `*`. Ties go to the policy id, alphabetically.
 */
export function matchPolicy(policies: ModelPolicy[], providerId: string, model: string | null): ModelPolicy | undefined {
  let best: { p: ModelPolicy; score: number } | undefined;
  for (const p of policies) {
    if (!p.enabled) continue;
    if (!globMatch(p.provider, providerId)) continue;
    const modelScore = p.model_pattern === '*' ? 0 : model === null ? -1 : globMatch(p.model_pattern, model) ? (p.model_pattern.includes('*') ? 1 : 2) : -1;
    if (modelScore < 0) continue;
    const score = (p.provider === '*' ? 0 : 10) + modelScore;
    if (!best || score > best.score || (score === best.score && p.id < best.p.id)) best = { p, score };
  }
  return best?.p;
}

/** Returns a list of problems; empty when the policy is valid. */
export function validatePolicy(p: Omit<ModelPolicy, 'updated_at'>): string[] {
  const errs: string[] = [];
  type K = keyof Omit<ModelPolicy, 'updated_at'>;
  const int = (k: K, min: number) => {
    const v = p[k] as unknown;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) errs.push(`${k} must be a whole number of at least ${min}`);
  };
  const pct = (k: K, maxExclusive = false) => {
    const v = p[k] as unknown;
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0 || (maxExclusive ? v >= 1 : v > 1))
      errs.push(`${k} must be a fraction between 0 and ${maxExclusive ? '1 (not 1 itself)' : '1'}`);
  };
  if (!p.id || !/^[a-z0-9][a-z0-9._-]*$/.test(p.id)) errs.push('id must be lowercase letters, digits, . _ or -');
  if (!p.display_name?.trim()) errs.push('display_name must not be empty');
  if (!p.provider?.trim() || /\s/.test(p.provider)) errs.push('provider must be a provider id or *');
  if (!p.model_pattern?.trim()) errs.push('model_pattern must not be empty (use * for every model)');
  int('max_concurrent', 1);
  int('reserved_slots', 0);
  int('window_seconds', 1);
  int('window_token_budget', 1);
  int('min_launch_interval_ms', 0);
  pct('reserved_budget_pct', true);
  pct('p2_pause_pct');
  pct('p3_pause_pct');
  pct('hard_stop_pct');
  if (p.enabled !== 0 && p.enabled !== 1) errs.push('enabled must be 0 or 1');
  if (errs.length === 0) {
    if (p.reserved_slots > p.max_concurrent) errs.push('reserved_slots cannot exceed max_concurrent');
    if (p.p3_pause_pct > p.p2_pause_pct) errs.push('p3_pause_pct must be at most p2_pause_pct (P3 pauses first)');
    if (p.p2_pause_pct > 1 - p.reserved_budget_pct)
      errs.push('p2_pause_pct must be at most 1 - reserved_budget_pct (where the shared budget ends)');
    if (1 - p.reserved_budget_pct > p.hard_stop_pct)
      errs.push('hard_stop_pct must be at least 1 - reserved_budget_pct, or P0 can never use its reserve');
  }
  return errs;
}

/** Coerce loose input (CLI strings, form values) into typed fields. */
export function coercePolicyInput(input: Record<string, unknown>): PolicyInput {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    if ((NUMERIC_FIELDS as readonly string[]).includes(k)) {
      if (k === 'enabled' && typeof v === 'boolean') out[k] = v ? 1 : 0;
      else if (k === 'enabled' && typeof v === 'string' && /^(true|false|on|off|yes|no)$/i.test(v))
        out[k] = /^(true|on|yes)$/i.test(v) ? 1 : 0;
      else out[k] = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    } else {
      out[k] = v;
    }
  }
  if (typeof out.id !== 'string') throw new PolicyError('id is required');
  return out as PolicyInput;
}

/** Create or update a policy. Fields not given keep their current value (or defaults on create). */
export function upsertPolicy(db: DB, input: PolicyInput, now: number): ModelPolicy {
  const existing = getPolicy(db, input.id);
  const merged = {
    ...DEFAULTS,
    display_name: input.id,
    ...(existing ?? {}),
    ...stripUndefined(input),
  } as Omit<ModelPolicy, 'updated_at'>;
  const errs = validatePolicy(merged);
  if (errs.length) throw new PolicyError(errs.join('; '));
  db.prepare(`
    INSERT INTO policies
      (id, display_name, provider, model_pattern, max_concurrent, reserved_slots, window_seconds,
       window_token_budget, reserved_budget_pct, min_launch_interval_ms, p2_pause_pct, p3_pause_pct,
       hard_stop_pct, enabled, updated_at)
    VALUES (@id, @display_name, @provider, @model_pattern, @max_concurrent, @reserved_slots, @window_seconds,
       @window_token_budget, @reserved_budget_pct, @min_launch_interval_ms, @p2_pause_pct, @p3_pause_pct,
       @hard_stop_pct, @enabled, @updated_at)
    ON CONFLICT(id) DO UPDATE SET
      display_name = excluded.display_name, provider = excluded.provider, model_pattern = excluded.model_pattern,
      max_concurrent = excluded.max_concurrent, reserved_slots = excluded.reserved_slots,
      window_seconds = excluded.window_seconds, window_token_budget = excluded.window_token_budget,
      reserved_budget_pct = excluded.reserved_budget_pct, min_launch_interval_ms = excluded.min_launch_interval_ms,
      p2_pause_pct = excluded.p2_pause_pct, p3_pause_pct = excluded.p3_pause_pct,
      hard_stop_pct = excluded.hard_stop_pct, enabled = excluded.enabled, updated_at = excluded.updated_at
  `).run({
    id: merged.id,
    display_name: merged.display_name,
    provider: merged.provider,
    model_pattern: merged.model_pattern,
    max_concurrent: merged.max_concurrent,
    reserved_slots: merged.reserved_slots,
    window_seconds: merged.window_seconds,
    window_token_budget: merged.window_token_budget,
    reserved_budget_pct: merged.reserved_budget_pct,
    min_launch_interval_ms: merged.min_launch_interval_ms,
    p2_pause_pct: merged.p2_pause_pct,
    p3_pause_pct: merged.p3_pause_pct,
    hard_stop_pct: merged.hard_stop_pct,
    enabled: merged.enabled,
    updated_at: now,
  });
  return getPolicy(db, input.id)!;
}

/** Delete a policy. Refuses while threads hold or wait for its slots. */
export function deletePolicy(db: DB, id: string): void {
  const busy = db
    .prepare(`SELECT (SELECT COUNT(*) FROM leases WHERE policy_id = ?) + (SELECT COUNT(*) FROM waiters WHERE policy_id = ?) AS n`)
    .get(id, id) as { n: number };
  if (busy.n > 0) throw new PolicyError(`${id} has ${busy.n} running or waiting threads; disable it instead`);
  db.transaction(() => {
    db.prepare('DELETE FROM model_state WHERE policy_id = ?').run(id);
    const r = db.prepare('DELETE FROM policies WHERE id = ?').run(id);
    if (r.changes === 0) throw new PolicyError(`no policy named ${id}`);
  })();
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
