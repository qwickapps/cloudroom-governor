import type { DB } from './db.js';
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

const DEFAULTS: Omit<ModelPolicy, 'model_id' | 'updated_at'> = {
  display_name: '',
  provider: 'claude',
  cli_model: null,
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
    ? 'SELECT * FROM model_policies WHERE enabled = 1 ORDER BY model_id'
    : 'SELECT * FROM model_policies ORDER BY model_id';
  return db.prepare(sql).all() as ModelPolicy[];
}

export function getPolicy(db: DB, modelId: string): ModelPolicy | undefined {
  return db.prepare('SELECT * FROM model_policies WHERE model_id = ?').get(modelId) as ModelPolicy | undefined;
}

/** Returns a list of problems; empty when the policy is valid. */
export function validatePolicy(p: Omit<ModelPolicy, 'updated_at'>): string[] {
  const errs: string[] = [];
  const int = (k: keyof Omit<ModelPolicy, 'updated_at'>, min: number) => {
    const v = p[k] as unknown;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) errs.push(`${k} must be an integer >= ${min}`);
  };
  const pct = (k: keyof Omit<ModelPolicy, 'updated_at'>, maxExclusive = false) => {
    const v = p[k] as unknown;
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0 || (maxExclusive ? v >= 1 : v > 1))
      errs.push(`${k} must be a fraction between 0 and ${maxExclusive ? '1 (exclusive)' : '1'}`);
  };
  if (!p.model_id || !/^[\w./:@-]+$/.test(p.model_id)) errs.push('model_id must be non-empty (letters, digits, . / : @ - _)');
  if (!p.display_name?.trim()) errs.push('display_name must be non-empty');
  if (!p.provider?.trim()) errs.push('provider must be non-empty');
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
    if (p.p3_pause_pct > p.p2_pause_pct) errs.push('p3_pause_pct should be <= p2_pause_pct (P3 pauses first)');
    if (p.p2_pause_pct > 1 - p.reserved_budget_pct)
      errs.push('p2_pause_pct should be <= 1 - reserved_budget_pct (the shared pool ceiling)');
    if (1 - p.reserved_budget_pct > p.hard_stop_pct)
      errs.push('hard_stop_pct should be >= 1 - reserved_budget_pct, or P0 can never use its reserve');
  }
  return errs;
}

/** Coerce loose input (CLI strings, HTML form values) into typed fields. */
export function coercePolicyInput(input: Record<string, unknown>): PolicyInput {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    if ((NUMERIC_FIELDS as readonly string[]).includes(k)) {
      if (k === 'enabled' && typeof v === 'boolean') out[k] = v ? 1 : 0;
      else if (k === 'enabled' && typeof v === 'string' && /^(true|false|on|off|yes|no)$/i.test(v))
        out[k] = /^(true|on|yes)$/i.test(v) ? 1 : 0;
      else out[k] = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    } else if (k === 'cli_model') {
      out[k] = v === '' || v === null ? null : String(v);
    } else {
      out[k] = v;
    }
  }
  if (typeof out.model_id !== 'string') throw new PolicyError('model_id is required');
  return out as PolicyInput;
}

/** Create or update a policy. Unspecified fields keep their current value (or defaults on create). */
export function upsertPolicy(db: DB, input: PolicyInput, now: number): ModelPolicy {
  const existing = getPolicy(db, input.model_id);
  const merged: Omit<ModelPolicy, 'updated_at'> = {
    ...DEFAULTS,
    display_name: input.model_id,
    ...(existing ?? {}),
    ...stripUndefined(input),
  } as Omit<ModelPolicy, 'updated_at'>;
  const errs = validatePolicy(merged);
  if (errs.length) throw new PolicyError(errs.join('; '));
  db.prepare(`
    INSERT INTO model_policies
      (model_id, display_name, provider, cli_model, max_concurrent, reserved_slots, window_seconds,
       window_token_budget, reserved_budget_pct, min_launch_interval_ms, p2_pause_pct, p3_pause_pct,
       hard_stop_pct, enabled, updated_at)
    VALUES (@model_id, @display_name, @provider, @cli_model, @max_concurrent, @reserved_slots, @window_seconds,
       @window_token_budget, @reserved_budget_pct, @min_launch_interval_ms, @p2_pause_pct, @p3_pause_pct,
       @hard_stop_pct, @enabled, @updated_at)
    ON CONFLICT(model_id) DO UPDATE SET
      display_name = excluded.display_name, provider = excluded.provider, cli_model = excluded.cli_model,
      max_concurrent = excluded.max_concurrent, reserved_slots = excluded.reserved_slots,
      window_seconds = excluded.window_seconds, window_token_budget = excluded.window_token_budget,
      reserved_budget_pct = excluded.reserved_budget_pct, min_launch_interval_ms = excluded.min_launch_interval_ms,
      p2_pause_pct = excluded.p2_pause_pct, p3_pause_pct = excluded.p3_pause_pct,
      hard_stop_pct = excluded.hard_stop_pct, enabled = excluded.enabled, updated_at = excluded.updated_at
  `).run({ ...merged, updated_at: now });
  return getPolicy(db, input.model_id)!;
}

/** Delete a policy. Refuses while it has queued work or live leases. */
export function deletePolicy(db: DB, modelId: string): void {
  const busy = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM dispatch_queue WHERE model_id = ? AND status IN ('queued','dispatching')) +
         (SELECT COUNT(*) FROM active_leases WHERE model_id = ? AND status IN ('starting','running')) AS n`,
    )
    .get(modelId, modelId) as { n: number };
  if (busy.n > 0) throw new PolicyError(`${modelId} has ${busy.n} queued or running tasks; disable it instead`);
  const tx = db.transaction(() => {
    // History rows reference the policy; drop them with it.
    db.prepare('DELETE FROM dispatch_queue WHERE model_id = ?').run(modelId);
    db.prepare('DELETE FROM active_leases WHERE model_id = ?').run(modelId);
    db.prepare('DELETE FROM model_state WHERE model_id = ?').run(modelId);
    const r = db.prepare('DELETE FROM model_policies WHERE model_id = ?').run(modelId);
    if (r.changes === 0) throw new PolicyError(`no policy named ${modelId}`);
  });
  tx();
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
