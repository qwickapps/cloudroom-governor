import { validResets, type UsageReset } from './resets.js';
import type { DB } from './schema.js';

/** Global knobs, editable from the settings page and `room-cli usage-governor settings set`. */
export interface GovernorSettings {
  /** How often the background loop reconciles leases, reads token usage and re-asks held threads. */
  tick_interval_ms: number;
  /** How long a leased thread may be missing before its slot is freed. */
  missing_grace_ms: number;
  /** Let a waiting P0 stop a lower-tier thread on a full model. */
  preemption_enabled: boolean;
  /** Lowest tier P0 may stop: 2 = P2 and P3, 3 = P3 only. */
  preemptible_min_priority: number;
  /**
   * How long to wait for a preempted thread to stop before asking it to stop again. Its slot stays
   * counted until it has actually stopped, so a stop that fails never lets an extra thread run.
   */
  preempt_timeout_ms: number;
  /** Send a preempted thread a message to carry on; it then waits for a slot like any P2/P3 work. */
  resume_after_preemption: boolean;
  /** The message sent to a preempted thread. */
  resume_message: string;
  /** Threads started by these plugins are P0 (role director). */
  p0_origin_plugins: string[];
  /** Threads started by these plugins are P3 (role loop). */
  p3_origin_plugins: string[];
  /**
   * Plugins whose metadata sets the tier, preset and role of the threads they start (priority 1 or 2
   * only), read once on a thread's first dispatch. Uses the origin stamped on the thread, not the
   * message's. A thread's origin can be claimed by whoever starts it, so this list routes work; it
   * is not a security boundary, and is why it can't give priority 0.
   */
  tier_metadata_plugins: string[];
  /** Tier for a thread with a parent thread (a subagent). */
  subagent_priority: number;
  /** Tier for everything else, such as a thread a person starts. */
  default_priority: number;
  /** A message a person sends from the app is at least this tier, whatever the thread's tier. */
  composer_priority: number;
  /** Honour priority 0 set in a thread's metadata (any agent can write metadata). */
  trust_metadata_p0: boolean;
  /** Hold a model this long after a rate-limit failure when the provider gives no reset time. */
  rate_limit_hold_ms: number;
  /** Ignore a held thread that core hasn't asked about for this long (it was sent, cancelled or moved). */
  waiter_stale_ms: number;
  /** Days of history (ledger beyond the longest window, events) to keep. */
  retention_days: number;
  /** How often to read account usage windows for policies with a quota provider. */
  quota_poll_ms: number;
  /** Account usage older than this counts as unavailable; the policy then falls back to its token budget. */
  quota_stale_ms: number;
  /** How far back to look when working out the usage pace for the forecast. */
  pace_lookback_ms: number;
  /** Weight of cached (cache-read) input tokens in the token budget: 0 excludes them, 1 counts them fully. */
  cache_read_weight: number;
  /** At a policy's hard stop, stop its running P2/P3 threads (they are asked to carry on later). */
  stop_at_hard_stop: boolean;
  /** EWMA weight of the newest step in the usage-rate estimate (0..1). */
  pace_alpha: number;
  /** Projected use at reset (in %) at which P3 is held. */
  pace_p3_at_pct: number;
  /** Projected use at reset (in %) at which P2 is held too. */
  pace_p2_at_pct: number;
  /** A pace hold lifts after this many readings in a row below 90% of its threshold. */
  pace_release_reads: number;
  /** Ignore the pace until the window is at least this used (0..1), so early noise can't hold work. */
  pace_floor: number;
  /** A budget level drops only after this many readings in a row below its threshold minus level_resume_gap. */
  level_resume_reads: number;
  /** How far (0..1) usage must fall below a level's threshold to count towards dropping it. */
  level_resume_gap: number;
  /** A reading that drops by more than this many points within the same window needs 3 matching readings to be believed. */
  drop_confirm_points: number;
  /**
   * Account usage (0..1) reserved for each thread started since the last reading, which the
   * reading can't show yet. Stops a burst of starts between two readings overshooting a threshold.
   */
  inflight_reserve: number;
  /** A turn's length until the governor has seen some on a policy (for the forecast of running work). */
  turn_estimate_ms: number;
  /** Hold P2/P3 to each account window's stepped pace line, and slow starts as slack shrinks. */
  pace_line_enabled: boolean;
  /** Per-account overrides. Missing accounts keep the global pace settings. */
  account_pace: Record<string, { ahead: boolean; keep_pct: number }>;
  /** Points of each window kept back from the pace line until the window's end (route_lead RESERVE). */
  pace_reserve_pct: number;
  /** While an account has a usage reset available (usage_resets), don't pace it: let work use it up. */
  use_resets: boolean;
  room_guard: boolean;
  /** Usage resets you have, by account and expiry (see resets.ts). */
  usage_resets: UsageReset[];
  /** Ask for the reset when an account's fullest window reaches this share (0..1). */
  reset_use_at_pct: number;
  /** ...or when the reset expires within this long. */
  reset_use_within_ms: number;
  /** P2/P3 work needs at least this many points of slack below the pace line (route_lead MIN_SLACK). */
  min_slack_pct: number;
  /** Most of an account's longest window P2/P3 work may use per day, in points (route_lead HARNESS_DAY_CAP). */
  account_day_cap_pct: number;
  /** Most of an account's longest window one P2/P3 thread may use per day, in points (route_lead LEAD_DAY_CAP). */
  thread_day_cap_pct: number;
  /** Move held work to a policy's fallback lanes when one can take it now. */
  reroute_enabled: boolean;
  /**
   * More lanes (provider:model, comma separated) that held agent work may move to after its
   * policy's fallbacks, each checked on the thread's own machine. A local lane goes first. Empty: none.
   */
  spread_lanes: string;
  /** A rerouted thread goes home after this many checks in a row with its home lane eligible... */
  return_ticks: number;
  /** ...counted at most once per this many ms... */
  return_tick_gap_ms: number;
  /** ...and not before it has spent this long on the alternative. */
  min_dwell_ms: number;
  /** Operator switch: hold every new non-P0 start (the fleet's dispatch hold). */
  hold_new_work: boolean;
  /** Add a policy by itself for each ready provider that no policy covers. */
  auto_policies: boolean;
  /** Slots of an automatically added policy. */
  auto_max_concurrent: number;
  /**
   * Account usage (0..1) at which even P0 (the Director) is held: the provider would refuse it
   * anyway. Between a policy's hard stop and this, P0 draws on the reserve, but only when no
   * fallback lane can take it.
   */
  p0_stop_pct: number;
  /** Preset for a thread the governor sees for the first time (empty: none, models stay as picked). */
  default_preset: string;
  /** The model Ask uses, as `<provider>/<model>` (e.g. claude-code/claude-haiku-5-5); empty: Cloudroom's inference model. */
  ask_model: string;
  /** Try failed turns again by themselves (network, provider and restart failures). */
  recovery_enabled: boolean;
  /** Most retries of one turn; some failure kinds allow fewer (context full, unknown: 1). */
  recovery_max_attempts: number;
  /** Wait before the first retry; it doubles for each further one. */
  recovery_backoff_ms: number;
  /** Longest wait between retries. */
  recovery_backoff_max_ms: number;
  /** Most retries and stall restarts per policy in an hour; past it, failures and stalls go to a person (stops retry storms). */
  recovery_storm_limit: number;
  /** Also retry P1 threads (a person's own); off, the person sees the failure and decides. */
  recovery_retry_interactive: boolean;
  /** This many network or provider failures in a row on one provider mark it down. */
  outage_failures: number;
  /** ...counted within this long of the first of them; also how long after a pause one failure sends it back down. */
  outage_window_ms: number;
  /** A provider marked down is avoided this long; it doubles each time it fails again right after. */
  outage_cooldown_ms: number;
  /** Longest a provider is avoided in one go; at least `outage_cooldown_ms`. */
  outage_cooldown_max_ms: number;
  /** Stop and restart a running turn that makes no progress (P1 only with recovery_retry_interactive; the Director always). */
  stall_enabled: boolean;
  /** A running turn with no new items, output or token use for this long is stalled. */
  stall_after_ms: number;
  /** Ordinary stall restarts in 24 hours before one final move and restart. Zero means detection only. */
  stall_max_restarts: number;
  /** While a step (a tool call, a command) is still running, the turn is stalled only after this long with no progress. */
  stall_open_item_ms: number;
}

export const DEFAULT_SETTINGS: GovernorSettings = {
  tick_interval_ms: 5000,
  missing_grace_ms: 30_000,
  preemption_enabled: true,
  preemptible_min_priority: 2,
  preempt_timeout_ms: 30_000,
  resume_after_preemption: true,
  resume_message:
    'You were paused so higher-priority work could run. Carry on with your task from where you stopped; check your last steps before redoing anything.',
  p0_origin_plugins: ['director'],
  p3_origin_plugins: ['automations'],
  tier_metadata_plugins: [],
  subagent_priority: 2,
  default_priority: 1,
  composer_priority: 1,
  trust_metadata_p0: false,
  rate_limit_hold_ms: 1_800_000,
  waiter_stale_ms: 10 * 60_000,
  retention_days: 14,
  // Anthropic pauses its usage check when it is asked often; 5 minutes is plenty for 5-hour and weekly windows.
  quota_poll_ms: 300_000,
  quota_stale_ms: 15 * 60_000,
  pace_lookback_ms: 30 * 60_000,
  cache_read_weight: 0.1,
  stop_at_hard_stop: true,
  pace_alpha: 0.5,
  pace_p3_at_pct: 100,
  pace_p2_at_pct: 125,
  pace_release_reads: 3,
  pace_floor: 0.1,
  level_resume_reads: 2,
  level_resume_gap: 0.05,
  drop_confirm_points: 5,
  inflight_reserve: 0.02,
  turn_estimate_ms: 600_000,
  pace_line_enabled: true,
  account_pace: {},
  pace_reserve_pct: 10,
  use_resets: true,
  room_guard: true,
  usage_resets: [],
  reset_use_at_pct: 0.9,
  reset_use_within_ms: 30 * 60_000,
  min_slack_pct: 3,
  account_day_cap_pct: 14,
  thread_day_cap_pct: 6,
  reroute_enabled: true,
  spread_lanes: '',
  return_ticks: 2,
  return_tick_gap_ms: 240_000,
  min_dwell_ms: 1_800_000,
  hold_new_work: false,
  auto_policies: true,
  auto_max_concurrent: 4,
  p0_stop_pct: 0.99,
  default_preset: '',
  ask_model: '',
  recovery_enabled: true,
  recovery_max_attempts: 3,
  recovery_backoff_ms: 30_000,
  recovery_backoff_max_ms: 900_000,
  recovery_storm_limit: 12,
  recovery_retry_interactive: false,
  outage_failures: 3,
  outage_window_ms: 600_000,
  outage_cooldown_ms: 300_000,
  outage_cooldown_max_ms: 3_600_000,
  stall_enabled: true,
  stall_after_ms: 600_000,
  stall_max_restarts: 2,
  stall_open_item_ms: 3_600_000,
};

type Validator = (v: unknown) => string | null;

const isInt = (min: number, max = Number.MAX_SAFE_INTEGER): Validator => (v) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? null : `must be a whole number from ${min} to ${max}`;
const isFrac: Validator = (v) => (typeof v === 'number' && v >= 0 && v <= 1 ? null : 'must be a number from 0 to 1');
const isBool: Validator = (v) => (typeof v === 'boolean' ? null : 'must be true or false');
const isText = (max: number): Validator => (v) => (typeof v === 'string' && v.trim() !== '' && v.length <= max ? null : `must be text of 1 to ${max} characters`);
const isIdList: Validator = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(x)) ? null : 'must be a list of plugin ids';

const VALIDATORS: Record<keyof GovernorSettings, Validator> = {
  tick_interval_ms: isInt(1000, 600_000),
  missing_grace_ms: isInt(0),
  preemption_enabled: isBool,
  preemptible_min_priority: isInt(1, 3),
  preempt_timeout_ms: isInt(1000),
  resume_after_preemption: isBool,
  resume_message: isText(2000),
  p0_origin_plugins: isIdList,
  p3_origin_plugins: isIdList,
  tier_metadata_plugins: isIdList,
  subagent_priority: isInt(1, 3),
  default_priority: isInt(1, 3),
  composer_priority: isInt(0, 3),
  trust_metadata_p0: isBool,
  rate_limit_hold_ms: isInt(0),
  waiter_stale_ms: isInt(10_000),
  retention_days: isInt(1, 3650),
  quota_poll_ms: isInt(10_000, 3_600_000),
  quota_stale_ms: isInt(60_000),
  pace_lookback_ms: isInt(5 * 60_000, 24 * 3_600_000),
  cache_read_weight: isFrac,
  stop_at_hard_stop: isBool,
  pace_alpha: isFrac,
  pace_p3_at_pct: isInt(50, 1000),
  pace_p2_at_pct: isInt(50, 1000),
  pace_release_reads: isInt(1, 20),
  pace_floor: isFrac,
  level_resume_reads: isInt(1, 20),
  level_resume_gap: isFrac,
  drop_confirm_points: isInt(1, 100),
  inflight_reserve: isFrac,
  turn_estimate_ms: isInt(10_000),
  pace_line_enabled: isBool,
  account_pace: (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return 'must be an object of account pace settings';
    for (const [account, entry] of Object.entries(v)) {
      if (!/^[a-z0-9][a-z0-9._@:-]*$/i.test(account) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return 'must map account ids to { ahead, keep_pct }';
      const e = entry as Record<string, unknown>;
      if (Object.keys(e).some((k) => k !== 'ahead' && k !== 'keep_pct') || isBool(e.ahead) || isInt(0, 50)(e.keep_pct)) return `${account}: ahead must be true or false and keep_pct a whole number from 0 to 50`;
    }
    return null;
  },
  pace_reserve_pct: isInt(0, 50),
  use_resets: isBool,
  room_guard: isBool,
  usage_resets: validResets,
  reset_use_at_pct: isFrac,
  reset_use_within_ms: isInt(0, 24 * 3_600_000),
  min_slack_pct: isInt(0, 50),
  account_day_cap_pct: isInt(1, 100),
  thread_day_cap_pct: isInt(1, 100),
  reroute_enabled: isBool,
  spread_lanes: (v) =>
    typeof v === 'string' && v.length <= 2000 && v.split(',').every((x) => x.trim() === '' || /^[a-z0-9][a-z0-9._-]*(:\S+)?$/i.test(x.trim()))
      ? null
      : 'must be comma-separated provider or provider:model entries, or empty',
  return_ticks: isInt(1, 20),
  return_tick_gap_ms: isInt(0),
  min_dwell_ms: isInt(0),
  hold_new_work: isBool,
  auto_policies: isBool,
  auto_max_concurrent: isInt(1, 100),
  p0_stop_pct: isFrac,
  ask_model: (v) => (typeof v === 'string' && (v === '' || /^[a-z0-9][a-z0-9._-]*\/\S+$/i.test(v)) ? null : 'must be provider/model, or empty for the default'),
  default_preset: (v) => (typeof v === 'string' && (v === '' || /^[a-z0-9][a-z0-9._-]*$/.test(v)) ? null : 'must be a preset id, or empty for none'),
  recovery_enabled: isBool,
  recovery_max_attempts: isInt(0, 10),
  recovery_backoff_ms: isInt(1000, 3_600_000),
  recovery_backoff_max_ms: isInt(1000, 86_400_000),
  recovery_storm_limit: isInt(1, 1000),
  recovery_retry_interactive: isBool,
  outage_failures: isInt(1, 100),
  outage_window_ms: isInt(10_000, 86_400_000),
  outage_cooldown_ms: isInt(10_000, 86_400_000),
  outage_cooldown_max_ms: isInt(10_000, 86_400_000),
  stall_enabled: isBool,
  stall_after_ms: isInt(60_000, 86_400_000),
  stall_max_restarts: isInt(0, 10),
  stall_open_item_ms: isInt(60_000, 86_400_000),
};

export const SETTING_KEYS = Object.keys(VALIDATORS) as (keyof GovernorSettings)[];

export class SettingsError extends Error {}

export function getSettings(db: DB): GovernorSettings {
  const rows = db.prepare('SELECT key, value FROM governor_settings').all() as { key: string; value: string }[];
  const out: GovernorSettings = { ...DEFAULT_SETTINGS };
  for (const { key, value } of rows) {
    if (!(key in VALIDATORS)) continue;
    try {
      const parsed = JSON.parse(value) as unknown;
      if (VALIDATORS[key as keyof GovernorSettings](parsed) === null) (out as unknown as Record<string, unknown>)[key] = parsed;
    } catch {
      // corrupt value: keep the default
    }
  }
  return out;
}

/** Validate and store a partial update. Throws SettingsError listing every bad field. */
export function updateSettings(db: DB, patch: Record<string, unknown>): GovernorSettings {
  const errors: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const validate = VALIDATORS[k as keyof GovernorSettings];
    if (!validate) errors.push(`${k}: unknown setting`);
    else {
      const e = validate(v);
      if (e) errors.push(`${k} ${e}`);
    }
  }
  if (!errors.length) {
    // Settings that only make sense together, checked against what they would be after the update.
    const next = { ...getSettings(db), ...patch } as GovernorSettings;
    if (next.outage_cooldown_max_ms < next.outage_cooldown_ms) {
      errors.push(`outage_cooldown_max_ms (${next.outage_cooldown_max_ms}) must be at least outage_cooldown_ms (${next.outage_cooldown_ms})`);
    }
  }
  if (errors.length) throw new SettingsError(errors.join('; '));
  const put = db.prepare('INSERT OR REPLACE INTO governor_settings (key, value) VALUES (?, ?)');
  db.transaction(() => {
    for (const [k, v] of Object.entries(patch)) put.run(k, JSON.stringify(v));
  })();
  return getSettings(db);
}

/** Parse a CLI string into the type the setting expects. */
export function parseSettingValue(key: string, raw: string): unknown {
  const def = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[key];
  if (def === undefined) throw new SettingsError(`${key}: unknown setting`);
  if (typeof def === 'number') return Number(raw);
  if (typeof def === 'boolean') {
    if (/^(true|1|yes|on)$/i.test(raw)) return true;
    if (/^(false|0|no|off)$/i.test(raw)) return false;
    return raw;
  }
  if (key === 'account_pace') {
    try { return JSON.parse(raw) as unknown; } catch { throw new SettingsError('account_pace must be valid JSON'); }
  }
  if (Array.isArray(def)) {
    const t = raw.trim();
    if (t.startsWith('[')) return JSON.parse(t) as unknown;
    return t === '' ? [] : t.split(',').map((s) => s.trim());
  }
  return raw;
}

/** Resolve an account's pace without changing the behavior of accounts with no override. */
export function accountPace(s: GovernorSettings, account: string | null): { enabled: boolean; keepPct: number; ahead: boolean } {
  const entry = account && Object.hasOwn(s.account_pace, account) ? s.account_pace[account] : undefined;
  return entry ? { enabled: !entry.ahead, keepPct: entry.keep_pct, ahead: entry.ahead } : { enabled: s.pace_line_enabled, keepPct: s.pace_reserve_pct, ahead: false };
}

export function accountPaceWords(value: GovernorSettings['account_pace']): string {
  return Object.entries(value).map(([account, pace]) => `${account}: ${pace.ahead ? 'may run ahead of the pace' : 'follows the pace line'}; keep ${pace.keep_pct}% for emergencies`).join('; ') || 'all accounts use the global pace settings';
}
