import { globMatch } from './policies.js';
import type { DB } from './schema.js';
import type { GovernorSettings } from './settings.js';
import type { ModelPolicy, Priority } from './types.js';

/** One read of a provider account's usage windows (`bb.sdk.system.usageLimits`). */
export type QuotaReading =
  | { status: 'ok'; windows: { label: string; usedPercent: number; resetsAt: number | null; model?: string | null }[] }
  | { status: 'unavailable'; error: string };

export interface QuotaWindowView {
  label: string;
  /** Last accepted reading, 0..1. */
  used: number;
  resetsAt: number | null;
  /** Usage pace in fraction per hour (EWMA over thinned samples); null when not known yet. */
  ratePerHour: number | null;
  /** Projected use at the reset at that pace, 0..1+ (1 = 100%); null when not known. */
  projected: number | null;
  /** When this window would reach 100% at the current pace; null when not rising or unknown. */
  limitAt: number | null;
  /** A lower reading in the same window waiting for confirmation, 0..1. */
  unconfirmedDrop: number | null;
  /** Pace holds in force for this window. */
  holdsP3: boolean;
  holdsP2: boolean;
  /** Set for a window that limits one model only (e.g. "7d fable"). */
  model: string | null;
  /** Whether this window counts for the policy viewed: model-only windows count only for a policy aimed at that model. */
  applies: boolean;
}

export interface QuotaView {
  provider: string;
  /**
   * ok: a good reading no older than quota_stale_ms (a later failed read is shown in `error`);
   * stale: the last good reading is older; unavailable: never read successfully.
   */
  state: 'ok' | 'stale' | 'unavailable';
  observedAt: number | null;
  error: string | null;
  windows: QuotaWindowView[];
  /** The stricter (highest) window's use, 0..1. Null unless state is ok. */
  utilization: number | null;
  paceMaxPriority: Priority;
  paceReason: string | null;
}

interface WindowState {
  provider: string;
  label: string;
  accepted_pct: number | null;
  accepted_resets_at: number | null;
  pending_pct: number | null;
  pending_count: number;
  projected_pct: number | null;
  rate_per_min: number | null;
  latch_p3: number;
  latch_p3_count: number;
  latch_p2: number;
  latch_p2_count: number;
  model: string | null;
}

const SAMPLE_KEEP_MS = 8 * 86_400_000;
const DAY = 86_400_000;

/**
 * Projected use at the reset: an EWMA of the per-minute rate over consecutive samples, after
 * thinning samples closer than `minGapMs` to the previously kept one, so a one-point step
 * inside a minute can't read as a huge burn rate. Steps that go down are skipped.
 * Used and the result are in percent.
 */
export function projection(
  samples: { at: number; used: number }[],
  used: number,
  resetsAt: number,
  now: number,
  alpha: number,
  minGapMs: number,
): { projected: number; ratePerMin: number | null } {
  const thin: { at: number; used: number }[] = [];
  for (const s of samples) if (!thin.length || s.at - thin[thin.length - 1]!.at >= minGapMs) thin.push(s);
  let rate: number | null = null;
  for (let i = 1; i < thin.length; i++) {
    const a = thin[i - 1]!;
    const b = thin[i]!;
    if (b.at > a.at && b.used >= a.used) {
      const r = (b.used - a.used) / ((b.at - a.at) / 60_000);
      rate = rate === null ? r : alpha * r + (1 - alpha) * rate;
    }
  }
  return { projected: used + (rate ?? 0) * Math.max(0, (resetsAt - now) / 60_000), ratePerMin: rate };
}

/** Lookback for a window: the setting for short windows; 12x for ones resetting more than a day out (weekly). */
function lookbackFor(resetsAt: number | null, now: number, s: GovernorSettings): number {
  return resetsAt !== null && resetsAt - now > DAY ? s.pace_lookback_ms * 12 : s.pace_lookback_ms;
}

/** A latch: on at once at `at`, off only after `reads` readings in a row below 90% of `at`. */
function stepLatch(on: number, count: number, projected: number | null, usedPct: number, at: number, reads: number, floorPct: number) {
  if (!on) {
    if (projected !== null && projected >= at && usedPct >= floorPct) return { on: 1, count: 0 };
    return { on: 0, count: 0 };
  }
  if (projected !== null && projected < at * 0.9) {
    const c = count + 1;
    return c >= reads ? { on: 0, count: 0 } : { on: 1, count: c };
  }
  return { on: 1, count: 0 };
}

/**
 * Store a reading. Per window: a reading that falls by more than drop_confirm_points within the
 * same window is held back until it repeats (within a point) on three reads in a row; a new
 * window (later reset time) is accepted at once. Then the pace projection and its latches are
 * updated from the accepted samples.
 */
export function recordQuota(db: DB, provider: string, reading: QuotaReading, now: number, s: GovernorSettings): void {
  db.transaction(() => {
    if (reading.status !== 'ok') {
      // Keep the time of the last good reading, so staleness is measured from it.
      db.prepare(
        `INSERT INTO quota_state (provider, status, observed_at, error) VALUES (?, 'unavailable', 0, ?)
         ON CONFLICT(provider) DO UPDATE SET status = 'unavailable', error = excluded.error`,
      ).run(provider, reading.error);
      return;
    }
    db.prepare(
      `INSERT INTO quota_state (provider, status, observed_at, error) VALUES (?, 'ok', ?, NULL)
       ON CONFLICT(provider) DO UPDATE SET status = 'ok', observed_at = excluded.observed_at, error = NULL`,
    ).run(provider, now);
    const seen = new Set<string>();
    for (const w of reading.windows) {
      seen.add(w.label);
      const st = (db.prepare(`SELECT * FROM quota_window_state WHERE provider = ? AND label = ?`).get(provider, w.label) as WindowState | undefined) ?? {
        provider,
        label: w.label,
        accepted_pct: null,
        accepted_resets_at: null,
        pending_pct: null,
        pending_count: 0,
        projected_pct: null,
        rate_per_min: null,
        latch_p3: 0,
        latch_p3_count: 0,
        latch_p2: 0,
        latch_p2_count: 0,
        model: null,
      };
      const sameWindow = st.accepted_resets_at === w.resetsAt || (st.accepted_resets_at !== null && w.resetsAt !== null && w.resetsAt <= st.accepted_resets_at);
      let accept = true;
      if (st.accepted_pct !== null && sameWindow && w.usedPercent < st.accepted_pct - s.drop_confirm_points) {
        const matches = st.pending_pct !== null && Math.abs(st.pending_pct - w.usedPercent) <= 1;
        st.pending_count = matches ? st.pending_count + 1 : 1;
        st.pending_pct = w.usedPercent;
        accept = st.pending_count >= 3;
      }
      if (accept) {
        // A new window (later reset) starts with no pace hold.
        if (st.accepted_resets_at !== null && w.resetsAt !== null && w.resetsAt > st.accepted_resets_at) {
          st.latch_p3 = st.latch_p3_count = st.latch_p2 = st.latch_p2_count = 0;
        }
        st.accepted_pct = w.usedPercent;
        st.accepted_resets_at = w.resetsAt;
        st.pending_pct = null;
        st.pending_count = 0;
        db.prepare(`INSERT OR REPLACE INTO quota_samples (provider, label, at, used_pct, resets_at) VALUES (?, ?, ?, ?, ?)`).run(
          provider,
          w.label,
          now,
          w.usedPercent,
          w.resetsAt,
        );
      }
      // Pace from accepted samples of this window.
      const used = st.accepted_pct ?? w.usedPercent;
      const resetsAt = st.accepted_resets_at;
      if (resetsAt !== null) {
        const lookback = lookbackFor(resetsAt, now, s);
        const samples = (
          db
            .prepare(`SELECT at, used_pct FROM quota_samples WHERE provider = ? AND label = ? AND resets_at = ? AND at >= ? ORDER BY at`)
            .all(provider, w.label, resetsAt, now - lookback) as { at: number; used_pct: number }[]
        ).map((r) => ({ at: r.at, used: r.used_pct }));
        const p = projection(samples, used, resetsAt, now, s.pace_alpha, lookback / 6);
        // Without a rising pair of samples the rate is 0 and the projection is today's use.
        st.projected_pct = p.projected;
        st.rate_per_min = p.ratePerMin;
      } else {
        st.projected_pct = null;
        st.rate_per_min = null;
      }
      const floor = s.pace_floor * 100;
      const l3 = stepLatch(st.latch_p3, st.latch_p3_count, st.projected_pct, used, s.pace_p3_at_pct, s.pace_release_reads, floor);
      const l2 = stepLatch(st.latch_p2, st.latch_p2_count, st.projected_pct, used, s.pace_p2_at_pct, s.pace_release_reads, floor);
      db.prepare(
        `INSERT OR REPLACE INTO quota_window_state
           (provider, label, accepted_pct, accepted_resets_at, pending_pct, pending_count, projected_pct, rate_per_min,
            latch_p3, latch_p3_count, latch_p2, latch_p2_count, model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(provider, w.label, st.accepted_pct, st.accepted_resets_at, st.pending_pct, st.pending_count, st.projected_pct, st.rate_per_min, l3.on, l3.count, l2.on, l2.count, w.model ?? null);
    }
    // Windows the provider no longer reports are dropped.
    for (const r of db.prepare(`SELECT label FROM quota_window_state WHERE provider = ?`).all(provider) as { label: string }[]) {
      if (!seen.has(r.label)) db.prepare(`DELETE FROM quota_window_state WHERE provider = ? AND label = ?`).run(provider, r.label);
    }
    db.prepare(`DELETE FROM quota_samples WHERE provider = ? AND at < ?`).run(provider, now - SAMPLE_KEEP_MS);
  })();
}

/**
 * The account usage as it bears on a policy. A window that limits one model only (such as a
 * "7d fable" window) counts only for a policy whose model pattern is aimed at that model, so a
 * full model-only window can't hold every thread of the provider. Without a policy, every
 * window counts.
 */
export function quotaView(db: DB, provider: string, now: number, s: GovernorSettings, policy?: ModelPolicy): QuotaView {
  const state = db.prepare(`SELECT * FROM quota_state WHERE provider = ?`).get(provider) as
    | { status: string; observed_at: number; error: string | null }
    | undefined;
  const view: QuotaView = {
    provider,
    state: 'unavailable',
    observedAt: state && state.observed_at > 0 ? state.observed_at : null,
    error: state?.error ?? (state ? null : 'not read yet'),
    windows: [],
    utilization: null,
    paceMaxPriority: 3,
    paceReason: null,
  };
  if (!state || state.observed_at <= 0) return view;
  const rows = db.prepare(`SELECT * FROM quota_window_state WHERE provider = ? ORDER BY label`).all(provider) as WindowState[];
  view.windows = rows
    .filter((r) => r.accepted_pct !== null)
    .map((r) => {
      const used = clamp01(r.accepted_pct! / 100);
      const perMs = r.rate_per_min !== null ? r.rate_per_min / 100 / 60_000 : null;
      return {
        label: r.label,
        used,
        resetsAt: r.accepted_resets_at,
        ratePerHour: perMs !== null ? perMs * 3_600_000 : null,
        projected: r.projected_pct !== null ? r.projected_pct / 100 : null,
        limitAt: perMs !== null && perMs > 0 ? state.observed_at + (1 - used) / perMs : null,
        unconfirmedDrop: r.pending_pct !== null ? r.pending_pct / 100 : null,
        holdsP3: r.latch_p3 === 1,
        holdsP2: r.latch_p2 === 1,
        model: r.model,
        applies: !r.model || !policy || (policy.model_pattern !== '*' && globMatch(policy.model_pattern, r.model)),
      };
    });
  // A failed read after a good one keeps using the good one until it is quota_stale_ms old.
  view.state = now - state.observed_at <= s.quota_stale_ms ? 'ok' : 'stale';
  if (view.state !== 'ok') return view;
  view.utilization = view.windows.filter((w) => w.applies).reduce((m, w) => Math.max(m, w.used), 0);
  // Pace is advisory pressure: it only holds P3 and P2. Hard limits stay with admission.
  for (const w of view.windows.filter((x) => x.applies)) {
    const tier: Priority | null = w.holdsP2 ? 1 : w.holdsP3 ? 2 : null;
    if (tier !== null && tier < view.paceMaxPriority) {
      view.paceMaxPriority = tier;
      view.paceReason = `at this pace the ${w.label} window reaches ${Math.round((w.projected ?? 0) * 100)}% before it resets${w.resetsAt !== null ? ` at ${hhmm(w.resetsAt)}` : ''}`;
    }
  }
  return view;
}

/** Thresholds of a policy's budget levels: 1 P3 held, 2 P2 held, 3 P0 only, 4 hard stop. */
export function levelThresholds(p: ModelPolicy): number[] {
  return [0, p.p3_pause_pct, p.p2_pause_pct, 1 - p.reserved_budget_pct, p.hard_stop_pct];
}

/**
 * Step a policy's budget level with hysteresis: up at once, down only after level_resume_reads
 * readings in a row below the current level's threshold minus level_resume_gap.
 */
export function stepBudgetLevel(db: DB, policy: ModelPolicy, utilization: number, s: GovernorSettings): number {
  const th = levelThresholds(policy);
  let raw = 0;
  for (let i = 1; i < th.length; i++) if (utilization >= th[i]!) raw = i;
  const st = (db.prepare(`SELECT level, below FROM budget_levels WHERE policy_id = ?`).get(policy.id) as { level: number; below: number } | undefined) ?? { level: 0, below: 0 };
  let next = st;
  if (raw >= st.level) next = { level: raw, below: 0 };
  else if (utilization < th[st.level]! - s.level_resume_gap) {
    const below = st.below + 1;
    next = below >= s.level_resume_reads ? { level: raw, below: 0 } : { level: st.level, below };
  } else next = { level: st.level, below: 0 };
  db.prepare(`INSERT OR REPLACE INTO budget_levels (policy_id, level, below) VALUES (?, ?, ?)`).run(policy.id, next.level, next.below);
  return next.level;
}

/** The utilization floor a latched level implies (0 when none). */
export function levelFloor(db: DB, policy: ModelPolicy): number {
  const r = db.prepare(`SELECT level FROM budget_levels WHERE policy_id = ?`).get(policy.id) as { level: number } | undefined;
  return r && r.level > 0 ? levelThresholds(policy)[r.level] ?? 0 : 0;
}

/** Normalise `usageLimits()` output for one provider. Unknown shapes count as unavailable. */
export function readingFromUsageLimits(entry: unknown): QuotaReading {
  const e = entry as { status?: unknown; message?: unknown; windows?: unknown } | undefined;
  if (!e || typeof e !== 'object') return { status: 'unavailable', error: 'the provider reports no usage' };
  if (e.status !== 'ok') {
    return { status: 'unavailable', error: typeof e.message === 'string' ? e.message : `usage ${String(e.status ?? 'unknown')}` };
  }
  if (!Array.isArray(e.windows) || e.windows.length === 0) return { status: 'unavailable', error: 'the plan reports no usage limits' };
  const windows = [];
  for (const w of e.windows as { label?: unknown; usedPercent?: unknown; resetsAt?: unknown; model?: unknown }[]) {
    if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
    const reset = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : typeof w.resetsAt === 'number' ? w.resetsAt : NaN;
    windows.push({
      label: typeof w.label === 'string' && w.label ? w.label : 'window',
      usedPercent: w.usedPercent,
      resetsAt: Number.isFinite(reset) ? reset : null,
      model: typeof w.model === 'string' && w.model ? w.model : null,
    });
  }
  return windows.length ? { status: 'ok', windows } : { status: 'unavailable', error: 'usage windows could not be read' };
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

function hhmm(t: number): string {
  return new Date(t).toISOString().slice(11, 16) + ' UTC';
}
