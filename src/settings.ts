import type { DB } from './db.js';

/** Global knobs, editable from the settings view and `cloudroom-governor settings set`. */
export interface GovernorSettings {
  /** Control loop period. */
  tick_interval_ms: number;
  /** How long a running lease's thread may be absent from `thread list` before release. */
  missing_grace_ms: number;
  /** Spawn attempts before a queued task is marked failed. */
  max_spawn_attempts: number;
  /** Base backoff after a spawn error; doubles per attempt. */
  spawn_backoff_ms: number;
  /** Base backoff after a 429 / rate-limit error; doubles per attempt. */
  rate_limit_backoff_ms: number;
  /** Upper bound for any backoff. */
  max_backoff_ms: number;
  /** Delay before a preempted task may be dispatched again. */
  resume_delay_ms: number;
  /** Allow P0 to stop P2/P3 threads on a saturated model. */
  preemption_enabled: boolean;
  /** Lowest priority number that may be preempted (2 = P2 and P3). */
  preemptible_min_priority: number;
  /** Thread statuses from `thread list` that mean the thread no longer holds a slot. */
  terminal_statuses: string[];
  /** room-cli binary (overridden by GOVERNOR_ROOM_CLI). */
  room_cli_bin: string;
  /** Extra args appended to every `thread spawn`. */
  spawn_extra_args: string[];
  /** Pass --json to spawn and list (assumed flag; verify with `cloudroom-governor doctor`). */
  use_json_flag: boolean;
  /** Flag used to pass the parent thread to spawn, or '' to not pass it (assumed). */
  parent_flag: string;
  /** Flag used to pass machine (local/cloud) to spawn, or '' to not pass it (assumed). */
  machine_flag: string;
  /** Args to stop a thread; {id} is replaced (assumed command). */
  stop_args: string[];
  /** Days of ledger and event history to keep. */
  retention_days: number;
}

export const DEFAULT_SETTINGS: GovernorSettings = {
  tick_interval_ms: 5000,
  missing_grace_ms: 30_000,
  max_spawn_attempts: 6,
  spawn_backoff_ms: 15_000,
  rate_limit_backoff_ms: 60_000,
  max_backoff_ms: 15 * 60_000,
  resume_delay_ms: 5000,
  preemption_enabled: true,
  preemptible_min_priority: 2,
  terminal_statuses: ['idle', 'stopped', 'completed', 'done', 'archived', 'failed', 'error', 'cancelled'],
  room_cli_bin: 'room-cli',
  spawn_extra_args: [],
  use_json_flag: true,
  parent_flag: '--parent',
  machine_flag: '',
  stop_args: ['thread', 'stop', '{id}'],
  retention_days: 14,
};

type Validator = (v: unknown) => string | null;

const isInt = (min: number, max = Number.MAX_SAFE_INTEGER): Validator => (v) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? null : `must be an integer between ${min} and ${max}`;
const isBool: Validator = (v) => (typeof v === 'boolean' ? null : 'must be true or false');
const isStr: Validator = (v) => (typeof v === 'string' ? null : 'must be a string');
const isNonEmptyStr: Validator = (v) => (typeof v === 'string' && v.trim() !== '' ? null : 'must be a non-empty string');
const isStrArr: Validator = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? null : 'must be a list of strings';

const VALIDATORS: Record<keyof GovernorSettings, Validator> = {
  tick_interval_ms: isInt(250, 3_600_000),
  missing_grace_ms: isInt(0),
  max_spawn_attempts: isInt(1, 100),
  spawn_backoff_ms: isInt(0),
  rate_limit_backoff_ms: isInt(0),
  max_backoff_ms: isInt(0),
  resume_delay_ms: isInt(0),
  preemption_enabled: isBool,
  preemptible_min_priority: isInt(1, 3),
  terminal_statuses: isStrArr,
  room_cli_bin: isNonEmptyStr,
  spawn_extra_args: isStrArr,
  use_json_flag: isBool,
  parent_flag: isStr,
  machine_flag: isStr,
  stop_args: (v) => isStrArr(v) ?? ((v as string[]).length > 0 ? null : 'must not be empty'),
  retention_days: isInt(1, 3650),
};

export class SettingsError extends Error {}

export function getSettings(db: DB): GovernorSettings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  const out: GovernorSettings = { ...DEFAULT_SETTINGS };
  for (const { key, value } of rows) {
    if (key in VALIDATORS) {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (VALIDATORS[key as keyof GovernorSettings](parsed) === null) {
          (out as unknown as Record<string, unknown>)[key] = parsed;
        }
      } catch {
        // ignore corrupt values; default stays
      }
    }
  }
  return out;
}

/** Validate and persist a partial update. Throws SettingsError listing every bad field. */
export function updateSettings(db: DB, patch: Record<string, unknown>): GovernorSettings {
  const errors: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const validate = VALIDATORS[k as keyof GovernorSettings];
    if (!validate) errors.push(`${k}: unknown setting`);
    else {
      const e = validate(v);
      if (e) errors.push(`${k}: ${e}`);
    }
  }
  if (errors.length) throw new SettingsError(errors.join('; '));
  const put = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  db.transaction(() => {
    for (const [k, v] of Object.entries(patch)) put.run(k, JSON.stringify(v));
  })();
  return getSettings(db);
}

/** Parse a CLI string value into the type the setting expects. */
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
