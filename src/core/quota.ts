import { paceLine, windowLength, windowLengthMs, type PaceLine } from './pace.js';
import { utcWhen } from './admission.js';
import { globMatch } from './policies.js';
import type { DB } from './schema.js';
import type { GovernorSettings } from './settings.js';
import type { ModelPolicy, Priority } from './types.js';
import { openReset, type UsageReset } from './resets.js';

/** One read of a provider account's usage windows (`bb.sdk.system.usageLimits`). */
export type QuotaReading =
  | { status: 'ok'; windows: { label: string; usedPercent: number; resetsAt: number | null; model?: string | null }[]; account?: string | null }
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
  /** Window length from its label; null when unknown (then no pace line). */
  lengthMs: number | null;
  /** The stepped pace line (allowance, slack, reopening time); null when the length is unknown. */
  pace: PaceLine | null;
  /**
   * The reset moves with each read (it is always the same time after the read) and nothing is
   * used: the provider records no use in this window, so its 0% is not a measurement.
   */
  noUseRecorded: boolean;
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
  /**
   * The highest use among windows with no pace line (length unknown), 0..1: the fixed tier
   * thresholds apply to these. Windows with a pace line are held to it instead. Null unless ok.
   */
  unpacedUtilization: number | null;
  paceMaxPriority: Priority;
  paceReason: string | null;
  /** The tightest applying window's pace line (least slack). */
  tightest: (PaceLine & { label: string }) | null;
  /** The last check was throttled by the provider: the last good reading is kept for longer. */
  throttled: boolean;
  /** Its use is known now: an ok reading with a window that records use. False: a 0% says nothing. */
  measured: boolean;
  /** The email the account is signed in with, when the provider says. */
  email: string | null;
  /** The machines it is read on ('' is the Cloudroom server). */
  machines: string[];
  /**
   * An available usage reset for this account: while there is one, its windows get no pace line
   * and no pace holds, so work can use up quota the reset would otherwise throw away.
   */
  reset: UsageReset | null;
}

/** A failed usage check that only means "not now": the provider throttled it, nothing is wrong with the account. */
export const THROTTLED = /throttl|rate.?limit|too many requests|\b429\b|try again later|temporar/i;
/** How long a good reading is kept while the provider throttles checks (a week's pace barely moves in this time). */
export const THROTTLE_KEEP_MS = 4 * 3_600_000;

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
 * Latches as they would settle under changed thresholds, from the stored projections. Only for
 * simulate, inside its rolled-back transaction: live latches step on new readings alone.
 */
export function settleLatches(db: DB, s: GovernorSettings): void {
  const rows = db.prepare(`SELECT provider, label, accepted_pct, projected_pct, latch_p2, latch_p3 FROM quota_window_state WHERE accepted_pct IS NOT NULL`).all() as WindowState[];
  const set = db.prepare(`UPDATE quota_window_state SET latch_p2 = ?, latch_p2_count = 0, latch_p3 = ?, latch_p3_count = 0 WHERE provider = ? AND label = ?`);
  const on = (latched: number, r: WindowState, at: number) => stepLatch(latched, 0, r.projected_pct, r.accepted_pct!, at, 1, s.pace_floor * 100).on;
  for (const r of rows) set.run(on(r.latch_p2, r, s.pace_p2_at_pct), on(r.latch_p3, r, s.pace_p3_at_pct), r.provider, r.label);
}

/**
 * Store a reading. Per window: a reading that falls by more than drop_confirm_points within the
 * same window is held back until it repeats (within a point) on three reads in a row; a new
 * window (later reset time) is accepted at once. Then the pace projection and its latches are
 * updated from the accepted samples.
 */
/** A window whose use fell by more than the confirm points between two accepted readings (a window that reset, or a reset that was used). */
export interface FellWindow {
  label: string;
  from: number;
  to: number;
  /** The reset time of the window before, and of the reading now. */
  prevResetsAt: number | null;
  resetsAt: number | null;
  /** The model the window is for (a model-only window), or null for an account-wide one. */
  model: string | null;
}

/**
 * `declared`: the person has said this account's usage reset was used a moment ago, so a fall inside a window is accepted at once instead of
 * waiting for three matching reads.
 */
export function recordQuota(db: DB, provider: string, reading: QuotaReading, now: number, s: GovernorSettings, declared = false, held = false): { burn: number; day: AccountDay | null; dropped: string[]; fell: FellWindow[] } {
  // Windows whose use fell within the same window, confirmed: a usage reset was used.
  const dropped: string[] = [];
  const fell: FellWindow[] = [];
  // One definition of a usable window (pacing.py `_reading`): a finite percentage in 0..100 and a
  // reset time in the future, but not further than the window can reach (MAX_RESET_*). A window
  // that fails is dropped, never coerced, so a bad number can't look like an unspent budget. A
  // reading with no usable window counts as unavailable.
  if (reading.status === 'ok') {
    const good = reading.windows.filter((w) => usableWindow(w, now));
    if (good.length === 0) {
      const w = reading.windows[0];
      reading = { status: 'unavailable', error: w ? `refused reading for ${w.label}: ${String(w.usedPercent)}% resetting ${w.resetsAt === null ? 'never' : new Date(w.resetsAt).toISOString()}` : 'no usage windows' };
    } else if (good.length !== reading.windows.length) {
      reading = { status: 'ok', windows: good };
    }
  }
  let burn = 0;
  const dayBefore = reading.status === 'ok' ? dayWindowState(db, provider) : null;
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
      // Only a known later deadline proves a rollover. Losing the deadline proves nothing.
      const rollover = st.accepted_resets_at !== null && w.resetsAt !== null && w.resetsAt > st.accepted_resets_at;
      let accept = true;
      if (st.accepted_pct !== null && !rollover && w.usedPercent < st.accepted_pct - s.drop_confirm_points) {
        const matches = st.pending_pct !== null && Math.abs(st.pending_pct - w.usedPercent) <= 1;
        // While rate limited, polls of the same cached percentage are one observation.
        if (held && w.resetsAt === null) {
          st.pending_count = 0;
          st.pending_pct = null;
          accept = false;
        } else {
          if (!matches) st.pending_count = 1;
          else if (!held || st.pending_pct !== w.usedPercent) st.pending_count++;
          st.pending_pct = w.usedPercent;
          accept = declared || st.pending_count >= 3;
        }
        if (accept) dropped.push(w.label);
      }
      if (accept) {
        if (st.accepted_pct !== null && w.usedPercent < st.accepted_pct - s.drop_confirm_points) {
          fell.push({ label: w.label, from: st.accepted_pct, to: w.usedPercent, prevResetsAt: st.accepted_resets_at, resetsAt: w.resetsAt, model: w.model ?? null });
        }
        // A new window (later reset) starts with no pace hold.
        if (rollover) {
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
    // What the account's longest window rose by since the last reading counts toward today's burn.
    const after = dayWindowState(db, provider);
    if (after && after.accepted_pct !== null) {
      if (dayBefore && dayBefore.label === after.label && dayBefore.accepted_pct !== null && dayBefore.accepted_resets_at === after.accepted_resets_at) {
        burn = Math.max(0, after.accepted_pct - dayBefore.accepted_pct);
      } else if (dayBefore && dayBefore.label === after.label && dayBefore.accepted_resets_at !== null && after.accepted_resets_at !== null && after.accepted_resets_at > dayBefore.accepted_resets_at) {
        burn = after.accepted_pct; // a new window: everything in it is new
      }
      if (burn > 0) {
        const day = accountDay(db, provider, now);
        db.prepare(
          `INSERT INTO quota_day_burn (provider, day, pct) VALUES (?, ?, ?) ON CONFLICT(provider, day) DO UPDATE SET pct = pct + excluded.pct`,
        ).run(provider, day.key, burn);
      }
    }
  })();
  return { burn, day: reading.status === 'ok' ? accountDay(db, provider, now) : null, dropped, fell };
}

/** A window of known length may reset at most its length and a day away, and never less than this. */
const MAX_RESET_KNOWN_MIN = 8 * DAY;
/** No window, whatever its label, may reset further away than this. */
const MAX_RESET = 35 * DAY;
/**
 * A window whose length neither its label nor its reset gives may reset at most this far out (a
 * monthly window that resets on the 1st, like GitHub Copilot's "Chat messages", gets its month from
 * that reset: windowLength): the longest calendar month is 31 days, and a reset on the 1st is
 * never further away, with 4 days for time zones and billing days. It gets no pace line and no
 * daily cap (windowLengthMs is null); its policy's fixed budget thresholds apply.
 */
const MAX_RESET_UNKNOWN = 35 * DAY;

function usableWindow(w: { label: string; usedPercent: unknown; resetsAt: number | null; model?: string | null }, now: number): boolean {
  if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) return false;
  if (w.resetsAt === null) return true;
  const len = windowLength(w.label, w.resetsAt, w.model ?? null);
  const max = Math.min(MAX_RESET, len === null ? MAX_RESET_UNKNOWN : Math.max(MAX_RESET_KNOWN_MIN, len + DAY));
  return Number.isFinite(w.resetsAt) && w.resetsAt > now && w.resetsAt <= now + max;
}

/** One day of an account, for the daily caps. */
export interface AccountDay {
  key: string;
  start: number;
  endsAt: number;
}

/** The account's longest window of two days or more that limits the whole account (not one model). */
function dayWindowState(db: DB, provider: string): WindowState | null {
  const rows = db.prepare(`SELECT * FROM quota_window_state WHERE provider = ? AND model IS NULL`).all(provider) as WindowState[];
  let best: WindowState | null = null;
  let bestLen = -1;
  for (const r of rows) {
    // Only a window of two days or more (the week) has days to cap; a 5-hour window or one of
    // unknown length has none.
    const len = windowLength(r.label, r.accepted_resets_at) ?? 0;
    if (len < 2 * DAY) continue;
    // A window whose label gives its length (the week) outranks one whose month is only read from
    // its reset (Copilot's), so an account that reports both is still capped by the week.
    const rank = (windowLengthMs(r.label) !== null ? 1e15 : 0) + len;
    if (rank > bestLen) {
      best = r;
      bestLen = rank;
    }
  }
  return best;
}

/**
 * The account's current day: a day step of its weekly window (so a day ends when the pace line
 * steps up), else the UTC day.
 */
export function accountDay(db: DB, provider: string, now: number): AccountDay {
  const w = dayWindowState(db, provider);
  const len = w ? windowLength(w.label, w.accepted_resets_at) : null;
  if (w && len !== null && len >= 2 * DAY && w.accepted_resets_at !== null && w.accepted_resets_at > now) {
    const start = w.accepted_resets_at - len;
    const dayStart = start + Math.max(0, Math.floor((now - start) / DAY)) * DAY;
    return { key: `${w.label}@${dayStart}`, start: dayStart, endsAt: Math.min(dayStart + DAY, w.accepted_resets_at) };
  }
  const dayStart = Math.floor(now / DAY) * DAY;
  return { key: `utc@${dayStart}`, start: dayStart, endsAt: dayStart + DAY };
}

/** Points of the account's longest window used today. */
export function accountDayBurn(db: DB, provider: string, now: number): { pct: number; day: AccountDay } {
  const day = accountDay(db, provider, now);
  const r = db.prepare(`SELECT pct FROM quota_day_burn WHERE provider = ? AND day = ?`).get(provider, day.key) as { pct: number } | undefined;
  return { pct: r?.pct ?? 0, day };
}

/** Points of an account's longest window one thread used today. */
export function threadDayBurn(db: DB, threadId: string, provider: string, now: number): { pct: number; day: AccountDay } {
  const day = accountDay(db, provider, now);
  const r = db.prepare(`SELECT pct FROM thread_day_burn WHERE thread_id = ? AND provider = ? AND day = ?`).get(threadId, provider, day.key) as { pct: number } | undefined;
  return { pct: r?.pct ?? 0, day };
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
    unpacedUtilization: null,
    paceMaxPriority: 3,
    paceReason: null,
    tightest: null,
    throttled: !!state && state.status === 'unavailable' && THROTTLED.test(state.error ?? ''),
    measured: false,
    email: null,
    machines: [],
    reset: openReset(s, provider, now),
  };
  const on = db.prepare(`SELECT host, email FROM host_accounts WHERE account = ? ORDER BY host`).all(provider) as { host: string; email: string | null }[];
  view.email = on.find((h) => h.email)?.email ?? null;
  view.machines = on.map((h) => h.host);
  if (!state || state.observed_at <= 0) return view;
  const rows = db.prepare(`SELECT * FROM quota_window_state WHERE provider = ? ORDER BY label`).all(provider) as WindowState[];
  view.windows = rows
    .filter((r) => r.accepted_pct !== null)
    .map((r) => {
      const used = clamp01(r.accepted_pct! / 100);
      const perMs = r.rate_per_min !== null ? r.rate_per_min / 100 / 60_000 : null;
      const lengthMs = windowLength(r.label, r.accepted_resets_at, r.model);
      const pace = r.accepted_resets_at !== null && !view.reset ? paceLine(r.accepted_pct!, r.accepted_resets_at, lengthMs, now, s.pace_reserve_pct) : null;
      // A window of days is guarded by its pace line: stretching a few hours' burn over days held work
      // at half the allowed use. Short windows keep the projection hold, which stops a burst there.
      const projectionHolds = !view.reset && !(s.pace_line_enabled && pace && lengthMs !== null && lengthMs >= 2 * DAY);
      return {
        lengthMs,
        pace,
        label: r.label,
        used,
        resetsAt: r.accepted_resets_at,
        ratePerHour: perMs !== null ? perMs * 3_600_000 : null,
        projected: r.projected_pct !== null ? r.projected_pct / 100 : null,
        limitAt: perMs !== null && perMs > 0 ? state.observed_at + (1 - used) / perMs : null,
        unconfirmedDrop: r.pending_pct !== null ? r.pending_pct / 100 : null,
        holdsP3: projectionHolds && r.latch_p3 === 1,
        holdsP2: projectionHolds && r.latch_p2 === 1,
        model: r.model,
        applies: !r.model || !policy || (policy.model_pattern !== '*' && globMatch(policy.model_pattern, r.model)),
        noUseRecorded: r.accepted_pct === 0 && resetMovesWithReads(db, provider, r.label),
      };
    });
  // A failed read after a good one keeps using the good one until it is quota_stale_ms old, or
  // for hours when the provider only throttled the check.
  view.state = now - state.observed_at <= (view.throttled ? Math.max(s.quota_stale_ms, THROTTLE_KEEP_MS) : s.quota_stale_ms) ? 'ok' : 'stale';
  if (view.state !== 'ok') return view;
  view.measured = view.windows.some((w) => w.applies && !w.noUseRecorded);
  view.utilization = view.windows.filter((w) => w.applies).reduce((m, w) => Math.max(m, w.used), 0);
  // With a reset available nothing is paced, and the fixed tier thresholds don't hold either:
  // only the hard stop and a used-up window (p0_stop_pct) stop work.
  view.unpacedUtilization = view.reset ? 0 : view.windows.filter((w) => w.applies && !w.pace).reduce((m, w) => Math.max(m, w.used), 0);
  for (const w of view.windows) {
    if (!w.applies || !w.pace) continue;
    if (!view.tightest || w.pace.slack < view.tightest.slack) view.tightest = { ...w.pace, label: w.label };
  }
  // Pace is advisory pressure: it only holds P3 and P2. Hard limits stay with admission.
  for (const w of view.windows.filter((x) => x.applies)) {
    const tier: Priority | null = w.holdsP2 ? 1 : w.holdsP3 ? 2 : null;
    if (tier !== null && tier < view.paceMaxPriority) {
      view.paceMaxPriority = tier;
      view.paceReason = `at this pace the ${w.label} window reaches ${Math.round((w.projected ?? 0) * 100)}% before it resets${w.resetsAt !== null ? ` at ${utcWhen(w.resetsAt)}` : ''}`;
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
  const account = typeof (e as { accountEmail?: unknown }).accountEmail === 'string' && (e as { accountEmail: string }).accountEmail ? (e as { accountEmail: string }).accountEmail : null;
  return windows.length ? { status: 'ok', windows, account } : { status: 'unavailable', error: 'usage windows could not be read' };
}

/** Use 0..1 in percent, never rounding small use down to 0%. */
export function usePct(x: number): string {
  return x > 0 && Math.round(x * 100) === 0 ? '<1%' : `${Math.round(x * 100)}%`;
}

/** An account window's use in words, for the CLI and Ask: never an unmeasured or old number as use now. */
export function windowWords(q: QuotaView, w: QuotaWindowView, now: number): string {
  if (q.state !== 'ok') {
    const min = q.observedAt === null ? null : Math.max(1, Math.round((now - q.observedAt) / 60_000));
    const ago = min === null ? '' : `, last read ${min < 90 ? `${min} min` : `${Math.round(min / 60)} h`} ago`;
    return `${w.label} use unknown now (reading out of date${ago}${w.used > 0 ? ` at ${usePct(w.used)}` : ''})`;
  }
  if (w.noUseRecorded) return `${w.label} no use recorded (its reset moves with each read, so this is not a measurement)`;
  return `${w.label} ${usePct(w.used)} used`;
}

/**
 * The latest reads of a window name two or more resets, each the same time (within two minutes)
 * after the first read that gave it, and none of them recorded use.
 */
function resetMovesWithReads(db: DB, provider: string, label: string): boolean {
  const rows = db.prepare(`SELECT at, used_pct, resets_at FROM quota_samples WHERE provider = ? AND label = ? ORDER BY at DESC LIMIT 12`).all(provider, label) as {
    at: number;
    used_pct: number;
    resets_at: number | null;
  }[];
  if (rows.some((r) => r.resets_at === null || r.used_pct !== 0)) return false;
  const firstRead = new Map<number, number>();
  for (const r of rows) firstRead.set(r.resets_at!, r.at); // newest first: the last set is the earliest read
  if (firstRead.size < 2) return false;
  const offsets = [...firstRead].map(([reset, at]) => reset - at);
  return Math.max(...offsets) - Math.min(...offsets) <= 120_000;
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}
