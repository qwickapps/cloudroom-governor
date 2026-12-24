// Paid keys: per-key daily, weekly and monthly USD controls for a pay-per-use API key.
//
// What this is, and is not:
//  - ADMISSION. Optimus decides when a message starts whether the key may still be spent from. It
//    cannot stop a turn that is running or change what the provider charges inside it. Only the
//    provider enforces a hard limit (OpenRouter answers 402 or 403 once a key's own limit or an
//    org budget is spent). Each key shows which cap is Optimus's and which is the provider's.
//  - Every cap is the owner's. Nothing here has a built-in amount.
//  - Concurrent work: each turn already running on the key reserves `turn_reserve_usd` against
//    every cap, so threads that start together share the same cap instead of each seeing it whole.
//  - Honesty: a reading says where it came from (the provider, or Optimus's own estimate from
//    tokens), when, and how old it is. A missing, failed, stale or incomplete reading never counts
//    as budget that permits.
//
// The secret for a key lives in a Cloudroom plugin setting marked secret: only this plugin's
// server code can read it. Pi's own keys are never read.

import { createHash } from 'node:crypto';
import type { DB } from './schema.js';

/** The secret settings a key may name (the secret itself is never typed into a key). */
export const KEY_SECRET_SLOTS = ['paid_key_secret_1', 'paid_key_secret_2', 'paid_key_secret_3', 'paid_key_secret_4'] as const;

export type CapWindow = 'daily' | 'weekly' | 'monthly';
export const CAP_WINDOWS: CapWindow[] = ['daily', 'weekly', 'monthly'];

export interface PaidKey {
  id: string;
  label: string;
  /** The model source this key pays for (openrouter, anthropic…): a thread's lane maps to a key through it. */
  source: string;
  /** Optional scope: only threads on this machine / in this project use this key. */
  machine: string | null;
  project: string | null;
  daily_usd: number | null;
  weekly_usd: number | null;
  monthly_usd: number | null;
  /** Held against every cap for each turn already running on the key. Null: no reserve is known. */
  turn_reserve_usd: number | null;
  /** Where its spend is read from: the provider's key endpoint, or Optimus's estimate from tokens. */
  reader: 'openrouter' | 'estimate' | 'none';
  /** For an estimate: USD per million tokens, set by the owner. */
  price_per_mtok_usd: number | null;
  /** Which secret setting holds the key (for the provider reader). Never the key itself. */
  secret_slot: string | null;
  enabled: boolean;
  updated_at: number;
}

export interface KeyReading {
  key_id: string;
  at: number;
  origin: 'provider' | 'estimate';
  usage_daily: number | null;
  usage_weekly: number | null;
  usage_monthly: number | null;
  /** The provider's own per-key limit (OpenRouter `limit`) and what is left of it for its window. */
  limit: number | null;
  limit_remaining: number | null;
  limit_reset: CapWindow | null;
  /** What is left of the budget that blocks first (OpenRouter `effective_budget`), when it reports one. */
  effective_remaining: number | null;
  /** Which budget that is (key_limit, api_key, member, workspace…) and when its window rolls over. */
  effective_scope: string | null;
  effective_resets_at: number | null;
  is_free_tier: boolean | null;
  free_requests_used: number | null;
  free_requests_limit: number | null;
  error: string | null;
  /** A one-way fingerprint of the secret this reading was taken with, so a changed secret never reuses it. */
  secret_fp?: string | null;
}

export class KeyError extends Error {}

const DAY = 86_400_000;

/** The start of the UTC day, Monday-based UTC week and UTC month containing `now`. */
export function windowStart(window: CapWindow, now: number): number {
  const d = new Date(now);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (window === 'daily') return day;
  if (window === 'weekly') return day - ((d.getUTCDay() + 6) % 7) * DAY;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** When the window next resets (UTC): midnight, the next Monday, the 1st. */
export function nextReset(window: CapWindow, now: number): number {
  const start = windowStart(window, now);
  if (window === 'daily') return start + DAY;
  if (window === 'weekly') return start + 7 * DAY;
  const d = new Date(start);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

// ---------------------------------------------------------------- storage

interface KeyRow extends Omit<PaidKey, 'enabled'> {
  enabled: number;
}
const asKey = (r: KeyRow): PaidKey => ({ ...r, enabled: r.enabled === 1 });

export function listKeys(db: DB): PaidKey[] {
  return (db.prepare(`SELECT * FROM paid_keys ORDER BY id`).all() as KeyRow[]).map(asKey);
}

export function getKey(db: DB, id: string): PaidKey | undefined {
  const r = db.prepare(`SELECT * FROM paid_keys WHERE id = ?`).get(id) as KeyRow | undefined;
  return r ? asKey(r) : undefined;
}

const usd = (name: string, v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new KeyError(`${name} must be an amount of USD, zero or more`);
  return v;
};

/** Checks a key's settings and returns the row to save. Throws a KeyError that says what is wrong. */
export function normalizeKey(input: Partial<PaidKey> & { id: string; source: string }, now: number) {
  const id = input.id.trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new KeyError('a key id is lowercase letters, digits, dots, dashes and underscores');
  const source = input.source.trim();
  if (!source) throw new KeyError('a key needs the model source it pays for');
  const reader = input.reader ?? 'none';
  if (!['openrouter', 'estimate', 'none'].includes(reader)) throw new KeyError('reader must be openrouter, estimate or none');
  const price = usd('price_per_mtok_usd', input.price_per_mtok_usd);
  if (reader === 'estimate' && price === null) throw new KeyError('an estimated key needs a price per million tokens');
  if (reader === 'estimate' && !((usd('turn_reserve_usd', input.turn_reserve_usd) ?? 0) > 0)) throw new KeyError('an estimated key needs a turn reserve: Optimus cannot see what a turn spends before it ends');
  if (input.secret_slot && !(KEY_SECRET_SLOTS as readonly string[]).includes(input.secret_slot)) throw new KeyError(`a secret slot is one of ${KEY_SECRET_SLOTS.join(', ')}: name the setting, never paste the key here`);
  const row = {
    id,
    label: (input.label ?? id).trim() || id,
    source,
    machine: input.machine?.trim() || null,
    project: input.project?.trim() || null,
    daily_usd: usd('daily_usd', input.daily_usd),
    weekly_usd: usd('weekly_usd', input.weekly_usd),
    monthly_usd: usd('monthly_usd', input.monthly_usd),
    turn_reserve_usd: usd('turn_reserve_usd', input.turn_reserve_usd),
    reader,
    price_per_mtok_usd: price,
    secret_slot: reader === 'openrouter' ? (input.secret_slot ?? null) : null,
    enabled: input.enabled === false ? 0 : 1,
    now,
  };
  return row;
}

export function setKey(db: DB, input: Partial<PaidKey> & { id: string; source: string }, now: number): PaidKey {
  // A field the edit leaves out keeps its value (an explicit null clears it), as the change preview shows.
  const prev = getKey(db, input.id.trim());
  const given = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  const row = normalizeKey({ ...(prev ?? {}), ...given } as Partial<PaidKey> & { id: string; source: string }, now);
  const id = row.id;
  // One inference key has one budget. The provider reports spend for the whole key, so declaring the same
  // secret again for another project or machine would hand it a fresh budget in that scope.
  if (row.secret_slot) {
    const other = listKeys(db).find((k) => k.id !== id && k.secret_slot === row.secret_slot);
    if (other) throw new KeyError(`${other.label} already uses that secret: one key has one budget, so it cannot be declared again for another scope`);
  }
  db.prepare(
    `INSERT INTO paid_keys (id, label, source, machine, project, daily_usd, weekly_usd, monthly_usd, turn_reserve_usd, reader, price_per_mtok_usd, secret_slot, enabled, updated_at)
     VALUES (@id, @label, @source, @machine, @project, @daily_usd, @weekly_usd, @monthly_usd, @turn_reserve_usd, @reader, @price_per_mtok_usd, @secret_slot, @enabled, @now)
     ON CONFLICT(id) DO UPDATE SET label=excluded.label, source=excluded.source, machine=excluded.machine, project=excluded.project, daily_usd=excluded.daily_usd,
       weekly_usd=excluded.weekly_usd, monthly_usd=excluded.monthly_usd, turn_reserve_usd=excluded.turn_reserve_usd, reader=excluded.reader,
       price_per_mtok_usd=excluded.price_per_mtok_usd, secret_slot=excluded.secret_slot, enabled=excluded.enabled, updated_at=excluded.updated_at`,
  ).run(row);
  return getKey(db, id)!;
}

export function deleteKey(db: DB, id: string): void {
  // The key's recorded spend and last reading stay: removing a key (or undoing it) never wipes what was spent.
  db.prepare(`DELETE FROM paid_keys WHERE id = ?`).run(id);
}

export function saveReading(db: DB, r: KeyReading): void {
  db.prepare(
    `INSERT OR REPLACE INTO key_readings (key_id, at, origin, usage_daily, usage_weekly, usage_monthly, limit_usd, limit_remaining, limit_reset, effective_remaining, effective_scope, effective_resets_at,
       is_free_tier, free_requests_used, free_requests_limit, error, secret_fp)
     VALUES (@key_id, @at, @origin, @usage_daily, @usage_weekly, @usage_monthly, @limit, @limit_remaining, @limit_reset, @effective_remaining, @effective_scope, @effective_resets_at,
       @is_free_tier, @free_requests_used, @free_requests_limit, @error, @secret_fp)`,
  ).run({ ...r, secret_fp: r.secret_fp ?? null, is_free_tier: r.is_free_tier === null ? null : r.is_free_tier ? 1 : 0 });
}

export function getReading(db: DB, keyId: string): KeyReading | undefined {
  const r = db.prepare(`SELECT *, limit_usd AS "limit" FROM key_readings WHERE key_id = ?`).get(keyId) as (Omit<KeyReading, 'is_free_tier'> & { is_free_tier: number | null }) | undefined;
  return r ? { ...r, is_free_tier: r.is_free_tier === null ? null : r.is_free_tier === 1 } : undefined;
}

/** Estimated spend: tokens x the owner's price, recorded as turns finish (for a key whose provider reports nothing). */
export function recordEstimatedSpend(db: DB, keyId: string, tokens: number, now: number): number {
  const key = getKey(db, keyId);
  if (!key || key.reader !== 'estimate' || key.price_per_mtok_usd === null || !(tokens > 0)) return 0;
  const cost = (tokens / 1_000_000) * key.price_per_mtok_usd;
  db.prepare(`INSERT INTO key_spend (key_id, at, usd, tokens) VALUES (?, ?, ?, ?)`).run(keyId, now, cost, tokens);
  return cost;
}

/** An estimate reading from the recorded spend. Marked as Optimus's estimate, never the provider's. */
export function estimateReading(db: DB, keyId: string, now: number): KeyReading {
  const sum = (since: number) => (db.prepare(`SELECT COALESCE(SUM(usd), 0) AS s FROM key_spend WHERE key_id = ? AND at >= ?`).get(keyId, since) as { s: number }).s;
  return {
    key_id: keyId,
    at: now,
    origin: 'estimate',
    usage_daily: sum(windowStart('daily', now)),
    usage_weekly: sum(windowStart('weekly', now)),
    usage_monthly: sum(windowStart('monthly', now)),
    limit: null,
    limit_remaining: null,
    limit_reset: null,
    effective_remaining: null,
    effective_scope: null,
    effective_resets_at: null,
    is_free_tier: null,
    free_requests_used: null,
    free_requests_limit: null,
    error: null,
  };
}

// ---------------------------------------------------------------- admission

export interface CapState {
  window: CapWindow;
  /** The owner's cap for this window (USD). */
  cap: number;
  used: number | null;
  remaining: number | null;
  resetsAt: number;
}

export interface KeyStatus {
  keyId: string;
  /** Whether a message may start on this key now. Unknown never counts as permitting. */
  admits: boolean;
  reason: string | null;
  /** Where the numbers come from, how old they are, and whether they are fresh enough to trust. */
  origin: 'provider' | 'estimate' | 'none';
  readAt: number | null;
  ageMs: number | null;
  fresh: boolean;
  caps: CapState[];
  /** The provider's own limit, which the provider (not Optimus) enforces. */
  provider: { limit: number | null; remaining: number | null; reset: CapWindow | null; effectiveRemaining: number | null; resetsAt: number | null } | null;
  /** The cap with the least left after the reserve: Optimus's windows and the provider's limit together. */
  tightest: { by: CapWindow | 'provider'; remaining: number; enforcedBy: 'optimus' | 'provider' } | null;
  inflight: number;
  reserveUsd: number;
}

const money = (n: number) => `$${n.toFixed(2)}`;

/**
 * Whether a message may start on a key now. `inflight` is the number of turns already running on it.
 * Every cap that is set, and the provider's own limit, must have money left after the reserve for
 * the turns already running and this one; the tightest decides.
 */
export function keyStatus(key: PaidKey, reading: KeyReading | undefined, now: number, opts: { inflight: number; staleMs: number }): KeyStatus {
  const reserveEach = key.turn_reserve_usd ?? 0;
  // The turn being admitted reserves too: a cap with less left than one turn is not open.
  const reserve = (opts.inflight + 1) * reserveEach;
  const age = reading ? Math.max(0, now - reading.at) : null;
  const base = {
    keyId: key.id,
    readAt: reading?.at ?? null,
    ageMs: age,
    inflight: opts.inflight,
    reserveUsd: reserve,
    origin: (reading?.origin ?? 'none') as KeyStatus['origin'],
  };
  const unknown = (reason: string, fresh = false): KeyStatus => ({ ...base, admits: false, reason, fresh, caps: capsOf(key, undefined, now, reserve), provider: null, tightest: null });
  if (!key.enabled) return unknown(`${key.label} is switched off`);
  if (!reading) return unknown(`no spend reading for ${key.label} yet`);
  if (reading.error) return unknown(`${key.label}: its spend couldn't be read (${reading.error})`);
  const fresh = age !== null && age <= opts.staleMs;
  const caps = capsOf(key, reading, now, reserve);
  const provider =
    reading.origin === 'provider' && (reading.limit_remaining !== null || reading.effective_remaining !== null)
      ? {
          limit: reading.limit,
          remaining: reading.limit_remaining,
          reset: reading.limit_reset,
          effectiveRemaining: reading.effective_remaining,
          resetsAt: reading.limit_reset ? nextReset(reading.limit_reset, reading.at) : null,
        }
      : null;
  const candidates: { by: CapWindow | 'provider'; remaining: number; enforcedBy: 'optimus' | 'provider' }[] = [];
  for (const c of caps) if (c.remaining !== null) candidates.push({ by: c.window, remaining: c.remaining, enforcedBy: 'optimus' });
  if (provider) {
    for (const r of [provider.remaining, provider.effectiveRemaining]) if (r !== null) candidates.push({ by: 'provider', remaining: r - reserve, enforcedBy: 'provider' });
  }
  const tightest = candidates.length ? candidates.reduce((a, b) => (b.remaining < a.remaining ? b : a)) : null;
  const unseen = caps.filter((c) => c.used === null);
  // With no turn reserve, a running turn's spend is unknown until it ends, so turns on the key run one at a time.
  if (opts.inflight > 0 && !(reserveEach > 0)) return { ...base, admits: false, reason: `${key.label}: another turn is running and no turn reserve is set, so turns on this key run one at a time`, fresh, caps, provider, tightest: null };
  if (!fresh) return { ...base, admits: false, reason: `${key.label}: its spend reading is ${Math.round((age ?? 0) / 60_000)} min old; not trusted for paid work`, fresh, caps, provider, tightest };
  if (unseen.length) return { ...base, admits: false, reason: `${key.label}: its ${unseen[0]!.window} spend isn't reported, so the ${unseen[0]!.window} cap can't be checked`, fresh, caps, provider, tightest };
  if (!candidates.length) return { ...base, admits: false, reason: `${key.label} has no cap set, so there is no budget to permit`, fresh, caps, provider, tightest };
  if (tightest!.remaining <= 0) {
    const who = tightest!.by === 'provider' ? "the provider's own limit" : `its ${tightest!.by} cap`;
    return { ...base, admits: false, reason: `${key.label}: ${who} has ${money(Math.max(0, tightest!.remaining + reserve))} left, less than the ${money(reserve)} held for running work`, fresh, caps, provider, tightest };
  }
  return { ...base, admits: true, reason: null, fresh, caps, provider, tightest };
}

function capsOf(key: PaidKey, reading: KeyReading | undefined, now: number, reserve: number): CapState[] {
  const out: CapState[] = [];
  for (const window of CAP_WINDOWS) {
    const cap = key[`${window}_usd` as const];
    if (cap === null) continue;
    const used = reading ? (reading[`usage_${window}` as const] ?? null) : null;
    out.push({ window, cap, used, remaining: used === null ? null : cap - used - reserve, resetsAt: nextReset(window, now) });
  }
  return out;
}

// ---------------------------------------------------------------- OpenRouter reader

/** A one-way fingerprint of a secret (never the secret): enough to tell two secrets apart and notice a change. */
export const fingerprint = (secret: string): string => createHash('sha256').update(`optimus-key:${secret}`).digest('hex').slice(0, 16);

/** What OpenRouter's GET /api/v1/key returns that we read (fields the owner's key can see). */
export function parseOpenRouterKey(json: unknown, keyId: string, now: number): KeyReading {
  const d = (json as { data?: Record<string, unknown> } | null)?.data;
  if (!d || typeof d !== 'object') throw new KeyError('the key endpoint answered with no data');
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const reset = d.limit_reset;
  const eff = d.effective_budget as { remaining_usd?: unknown; scope?: unknown; resets_at?: unknown } | null | undefined;
  const free = d.free_model_daily_requests as { used?: unknown; limit?: unknown } | null | undefined;
  return {
    key_id: keyId,
    at: now,
    origin: 'provider',
    usage_daily: num(d.usage_daily),
    usage_weekly: num(d.usage_weekly),
    usage_monthly: num(d.usage_monthly),
    limit: num(d.limit),
    limit_remaining: num(d.limit_remaining),
    limit_reset: reset === 'daily' || reset === 'weekly' || reset === 'monthly' ? reset : null,
    effective_remaining: eff ? num(eff.remaining_usd) : null,
    effective_scope: eff && typeof eff.scope === 'string' ? eff.scope : null,
    effective_resets_at: eff && typeof eff.resets_at === 'string' && Number.isFinite(Date.parse(eff.resets_at)) ? Date.parse(eff.resets_at) : null,
    is_free_tier: typeof d.is_free_tier === 'boolean' ? d.is_free_tier : null,
    free_requests_used: free ? num(free.used) : null,
    free_requests_limit: free ? num(free.limit) : null,
    error: null,
  };
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Reads one key's metadata. The secret goes only into the Authorization header and never into a message. */
export async function readOpenRouterKey(fetchImpl: FetchLike, secret: string, keyId: string, now: number, signal?: AbortSignal): Promise<KeyReading> {
  try {
    const res = await fetchImpl('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' }, signal });
    if (!res.ok) return failed(keyId, now, res.status === 401 || res.status === 403 ? `the provider refused the key (HTTP ${res.status})` : `the provider answered HTTP ${res.status}`);
    return parseOpenRouterKey(await res.json(), keyId, now);
  } catch (err) {
    return failed(keyId, now, err instanceof KeyError ? err.message : 'the provider could not be reached');
  }
}

function failed(keyId: string, now: number, error: string): KeyReading {
  return { key_id: keyId, at: now, origin: 'provider', usage_daily: null, usage_weekly: null, usage_monthly: null, limit: null, limit_remaining: null, limit_reset: null, effective_remaining: null, effective_scope: null, effective_resets_at: null, is_free_tier: null, free_requests_used: null, free_requests_limit: null, error };
}


// ---------------------------------------------------------------- turns in flight and spend not yet read

/** Turns running now on a key, other than `except` (a thread being admitted again holds one reserve, not two). */
export function keyTurns(db: DB, keyId: string, except?: string | null): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM key_turns WHERE key_id = ? AND thread_id IS NOT ?`).get(keyId, except ?? null) as { n: number }).n;
}

export function startKeyTurn(db: DB, threadId: string, keyId: string, measured: boolean, now: number): void {
  // The turn keeps the price it started under, so its spend is counted on its own key even if that key is switched off or removed meanwhile.
  const k = getKey(db, keyId);
  const price = k && k.reader === 'estimate' ? k.price_per_mtok_usd : null;
  db.prepare(`INSERT OR REPLACE INTO key_turns (thread_id, key_id, started_at, measured, price, reserve) VALUES (?, ?, ?, ?, ?, ?)`).run(threadId, keyId, now, measured ? 1 : 0, price, k?.turn_reserve_usd ?? null);
}

/**
 * A turn on a key ended: it stops holding a reserve and its spend is counted at once, not at the next poll.
 * Tokens that were measured already recorded an estimate; every other turn counts the key's turn reserve.
 */
export function endKeyTurn(db: DB, threadId: string, now: number): void {
  db.prepare(`DELETE FROM turn_lanes WHERE thread_id = ?`).run(threadId);
  const t = db.prepare(`SELECT key_id, measured, tokens, price, reserve FROM key_turns WHERE thread_id = ?`).get(threadId) as { key_id: string; measured: number; tokens: number; price: number | null; reserve: number | null } | undefined;
  if (!t) return;
  db.prepare(`DELETE FROM key_turns WHERE thread_id = ?`).run(threadId);
  const reserve = t.reserve ?? 0;
  // Tokens priced at the turn's start were already recorded as spend. Any other turn (none reported, or a lane that is not
  // counted) costs the reserve it held, even if its key was removed meanwhile; with no reserve its spend is unknown (tokens = -1).
  const counted = t.price !== null && t.measured === 1 && t.tokens > 0;
  if (counted) return;
  db.prepare(`INSERT INTO key_spend (key_id, at, usd, tokens) VALUES (?, ?, ?, ?)`).run(t.key_id, now, reserve > 0 ? reserve : 0, reserve > 0 ? 0 : -1);
}

/** Turns that never reported an end (a crash) stop holding a reserve and count their reserve after this long. */
export function expireKeyTurns(db: DB, now: number, maxAgeMs: number): void {
  for (const r of db.prepare(`SELECT thread_id FROM key_turns WHERE started_at < ?`).all(now - maxAgeMs) as { thread_id: string }[]) endKeyTurn(db, r.thread_id, now);
}

/**
 * The reading admission uses: an estimate key is read from its recorded spend as of now, and a provider's
 * reading counts what Optimus has spent since it was taken (the provider has not seen that yet).
 */
export function effectiveReading(db: DB, key: PaidKey, now: number, fps: ReadonlyMap<string, string | null> | null = null): KeyReading | undefined {
  if (key.reader === 'estimate') return estimateReading(db, key.id, now);
  const r = getReading(db, key.id);
  if (key.reader === 'openrouter' && r && !r.error) {
    const bad = (error: string): KeyReading => ({ ...r, origin: 'provider', usage_daily: null, usage_weekly: null, usage_monthly: null, limit_remaining: null, effective_remaining: null, error });
    const cur = key.secret_slot ? (fps?.get(key.secret_slot) ?? null) : null;
    if (!cur) return bad(`its secret in ${key.secret_slot ?? 'no slot'} can't be verified, so no reading is trusted`);
    // Two slots holding the same actual key are one key with one budget: neither may spend as if it had its own.
    const twin = listKeys(db).find((k) => k.id !== key.id && k.enabled && k.reader === 'openrouter' && k.secret_slot && fps?.get(k.secret_slot) === cur);
    if (twin) return bad(`it holds the same inference key as ${twin.label}: one key has one budget, so neither is used until that is fixed`);
    if (r.secret_fp !== cur) return bad('its secret changed since the last reading, so the old reading is not used; read it again');
  }
  if (!r || r.error) return r;
  // With no turn reserve, a turn that ended since this reading spent an unknown amount: hold the key until it is read again.
  const unknown = (db.prepare(`SELECT COUNT(*) AS n FROM key_spend WHERE key_id = ? AND at > ? AND tokens < 0`).get(key.id, r.at) as { n: number }).n;
  if (unknown > 0) return { ...r, usage_daily: null, usage_weekly: null, usage_monthly: null, limit_remaining: null, effective_remaining: null, error: 'a turn ended since the last reading and no turn reserve is set, so what it spent is unknown until the key is read again' };
  const unknownSpend = (db.prepare(`SELECT COUNT(*) AS n FROM key_spend WHERE key_id = ? AND tokens < 0 AND at > ?`).get(key.id, r.at) as { n: number }).n;
  if (unknownSpend > 0) return { ...r, usage_daily: null, usage_weekly: null, usage_monthly: null, limit_remaining: null, effective_remaining: null, error: 'a turn finished since the last reading and no turn reserve is set, so its spend is unknown until the key is read again' };
  const since = (from: number) => (db.prepare(`SELECT COALESCE(SUM(usd), 0) AS s FROM key_spend WHERE key_id = ? AND at > ? AND at >= ?`).get(key.id, r.at, from) as { s: number }).s;
  const all = since(0);
  if (!(all > 0)) return r;
  const add = (v: number | null, w: CapWindow) => (v === null ? null : v + since(windowStart(w, now)));
  const less = (v: number | null) => (v === null ? null : v - all);
  return {
    ...r,
    usage_daily: add(r.usage_daily, 'daily'),
    usage_weekly: add(r.usage_weekly, 'weekly'),
    usage_monthly: add(r.usage_monthly, 'monthly'),
    limit_remaining: less(r.limit_remaining),
    effective_remaining: less(r.effective_remaining),
  };
}
