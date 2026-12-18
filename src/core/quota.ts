import type { DB } from './schema.js';
import type { GovernorSettings } from './settings.js';
import type { Priority } from './types.js';

/** One read of a provider account's usage windows (`bb.sdk.system.usageLimits`). */
export type QuotaReading =
  | { status: 'ok'; windows: { label: string; usedPercent: number; resetsAt: number | null }[] }
  | { status: 'unavailable'; error: string };

export interface QuotaWindowView {
  label: string;
  /** 0..1 */
  used: number;
  resetsAt: number | null;
  /** Usage pace in fraction per hour, from samples over pace_lookback_ms; null when not enough samples. */
  ratePerHour: number | null;
  /** When this window would reach 100% at the current pace; null when not rising or unknown. */
  limitAt: number | null;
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

const MIN_PACE_SPAN_MS = 5 * 60_000;
const SAMPLE_KEEP_MS = 24 * 3_600_000;

export function recordQuota(db: DB, provider: string, reading: QuotaReading, now: number): void {
  db.transaction(() => {
    if (reading.status === 'ok') {
      db.prepare(
        `INSERT INTO quota_state (provider, status, observed_at, error) VALUES (?, 'ok', ?, NULL)
         ON CONFLICT(provider) DO UPDATE SET status = 'ok', observed_at = excluded.observed_at, error = NULL`,
      ).run(provider, now);
      const put = db.prepare(`INSERT OR REPLACE INTO quota_samples (provider, label, at, used_pct, resets_at) VALUES (?, ?, ?, ?, ?)`);
      for (const w of reading.windows) put.run(provider, w.label, now, w.usedPercent, w.resetsAt);
    } else {
      // Keep the time of the last good reading, so staleness is measured from it.
      db.prepare(
        `INSERT INTO quota_state (provider, status, observed_at, error) VALUES (?, 'unavailable', 0, ?)
         ON CONFLICT(provider) DO UPDATE SET status = 'unavailable', error = excluded.error`,
      ).run(provider, reading.error);
    }
    db.prepare(`DELETE FROM quota_samples WHERE provider = ? AND at < ?`).run(provider, now - SAMPLE_KEEP_MS);
  })();
}

export function quotaView(db: DB, provider: string, now: number, s: GovernorSettings): QuotaView {
  const state = db.prepare(`SELECT * FROM quota_state WHERE provider = ?`).get(provider) as
    | { status: string; observed_at: number; error: string | null }
    | undefined;
  const base: QuotaView = {
    provider,
    state: 'unavailable',
    observedAt: state && state.observed_at > 0 ? state.observed_at : null,
    error: state?.error ?? (state ? null : 'not read yet'),
    windows: [],
    utilization: null,
    paceMaxPriority: 3,
    paceReason: null,
  };
  if (!state || state.observed_at <= 0) return base;

  const latest = db
    .prepare(`SELECT label, used_pct, resets_at, at FROM quota_samples WHERE provider = ? AND at = ?`)
    .all(provider, state.observed_at) as { label: string; used_pct: number; resets_at: number | null; at: number }[];
  const windows: QuotaWindowView[] = latest.map((w) => {
    const used = clamp01(w.used_pct / 100);
    const history = db
      .prepare(
        `SELECT at, used_pct, resets_at FROM quota_samples WHERE provider = ? AND label = ? AND at >= ? AND at <= ? ORDER BY at`,
      )
      .all(provider, w.label, w.at - s.pace_lookback_ms, w.at) as { at: number; used_pct: number; resets_at: number | null }[];
    // Only samples from the current window (same reset time, and not above the latest value after a reset).
    const same = history.filter((h) => h.resets_at === w.resets_at && h.used_pct <= w.used_pct);
    let ratePerHour: number | null = null;
    let limitAt: number | null = null;
    const first = same[0];
    if (first && w.at - first.at >= MIN_PACE_SPAN_MS) {
      const perMs = (w.used_pct - first.used_pct) / 100 / (w.at - first.at);
      ratePerHour = perMs * 3_600_000;
      if (perMs > 0) limitAt = w.at + (1 - used) / perMs;
    }
    return { label: w.label, used, resetsAt: w.resets_at, ratePerHour, limitAt };
  });

  const fresh = now - state.observed_at <= s.quota_stale_ms;
  const view: QuotaView = {
    ...base,
    // A failed read after a good one keeps using the good one until it is quota_stale_ms old.
    state: fresh ? 'ok' : 'stale',
    windows,
  };
  if (view.state !== 'ok') return view;
  view.utilization = windows.reduce((m, w) => Math.max(m, w.used), 0);

  // Pace: a window that would be used up before it resets holds P3; well before (in under half the
  // time left), P2 too.
  for (const w of windows) {
    if (w.limitAt === null || w.resetsAt === null || w.limitAt >= w.resetsAt) continue;
    const left = w.resetsAt - now;
    const tier: Priority = w.limitAt - now < left / 2 ? 1 : 2;
    if (tier < view.paceMaxPriority) {
      view.paceMaxPriority = tier;
      view.paceReason = `at this pace the ${w.label} window is used up at ${hhmm(w.limitAt)}, before it resets at ${hhmm(w.resetsAt)}`;
    }
  }
  return view;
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
  for (const w of e.windows as { label?: unknown; usedPercent?: unknown; resetsAt?: unknown }[]) {
    if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
    const reset = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : typeof w.resetsAt === 'number' ? w.resetsAt : NaN;
    windows.push({ label: typeof w.label === 'string' && w.label ? w.label : 'window', usedPercent: w.usedPercent, resetsAt: Number.isFinite(reset) ? reset : null });
  }
  return windows.length ? { status: 'ok', windows } : { status: 'unavailable', error: 'usage windows could not be read' };
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

function hhmm(t: number): string {
  return new Date(t).toISOString().slice(11, 16) + ' UTC';
}
