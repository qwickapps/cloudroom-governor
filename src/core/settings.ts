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
  /** Free a preempted thread's slot after this long even if it hasn't stopped. */
  preempt_timeout_ms: number;
  /** Send a preempted thread a message to carry on; it then waits for a slot like any P2/P3 work. */
  resume_after_preemption: boolean;
  /** The message sent to a preempted thread. */
  resume_message: string;
  /** Threads started by these plugins are P0 (role director). */
  p0_origin_plugins: string[];
  /** Threads started by these plugins are P3 (role loop). */
  p3_origin_plugins: string[];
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
  subagent_priority: 2,
  default_priority: 1,
  composer_priority: 1,
  trust_metadata_p0: false,
  rate_limit_hold_ms: 60_000,
  waiter_stale_ms: 10 * 60_000,
  retention_days: 14,
};

type Validator = (v: unknown) => string | null;

const isInt = (min: number, max = Number.MAX_SAFE_INTEGER): Validator => (v) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? null : `must be a whole number from ${min} to ${max}`;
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
  subagent_priority: isInt(1, 3),
  default_priority: isInt(1, 3),
  composer_priority: isInt(0, 3),
  trust_metadata_p0: isBool,
  rate_limit_hold_ms: isInt(0),
  waiter_stale_ms: isInt(10_000),
  retention_days: isInt(1, 3650),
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
  if (Array.isArray(def)) {
    const t = raw.trim();
    if (t.startsWith('[')) return JSON.parse(t) as unknown;
    return t === '' ? [] : t.split(',').map((s) => s.trim());
  }
  return raw;
}
