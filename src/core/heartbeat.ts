import type { Clock } from './governor.js';
import type { DB } from './schema.js';
import { getSettings, type GovernorSettings } from './settings.js';
import type { EventKind } from './types.js';

/**
 * Liveness heartbeat: a GET to an Uptime Kuma push URL from the control loop, at most once per
 * `heartbeat_interval_ms`. Kuma marks the monitor down when the pings stop (the governor or the
 * loop is dead) or when a ping says `status=down` (the loop runs, but something the governor
 * already knows about is wrong; see `heartbeatHealth`).
 *
 * The URL holds the monitor's token: it is never logged, put in an event or sent to the pages.
 */

/** The subset of `fetch` the heartbeat uses, so tests can pass their own. */
export type HeartbeatFetch = (
  url: string,
  init: { method: 'GET'; signal: AbortSignal; redirect: 'error' },
) => Promise<{ ok: boolean; status: number; text?: () => Promise<string> }>;

/** Longest a ping may take. */
export const HEARTBEAT_TIMEOUT_MS = 5000;
/** The loop counts as far behind when a pass starts this much later than planned (or 3 ticks, if longer). */
export const LOOP_LAG_DOWN_MS = 60_000;
/** Passes in a row that threw before the loop counts as failing. */
export const FAILED_PASSES_DOWN = 3;
/** A P0 (Director or emergency) turn with no new token use for this long counts as stuck. */
export const P0_SILENT_DOWN_MS = 3_600_000;

/** Why `heartbeat_url` can't be used, or null when it can ('' turns the heartbeat off). */
export function heartbeatUrlError(raw: string): string | null {
  if (raw === '') return null;
  if (raw.length > 2000) return 'heartbeat_url must be at most 2000 characters';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'heartbeat_url must be an https:// URL (your Uptime Kuma push URL), or empty to turn the heartbeat off';
  }
  if (u.protocol !== 'https:') return 'heartbeat_url must start with https:// (plain http would send its token in the clear)';
  return null;
}

/** Remove the URL and its token from a text (an error message) before it is shown or stored. */
export function redact(text: string, url: string): string {
  const parts = new Set<string>([url]);
  try {
    const u = new URL(url);
    parts.add(u.href);
    parts.add(u.pathname);
    parts.add(u.search);
    for (const seg of u.pathname.split('/')) parts.add(seg);
    for (const v of u.searchParams.values()) parts.add(v);
    if (u.username) parts.add(u.username);
    if (u.password) parts.add(u.password);
  } catch {
    // not a URL: only the raw text is removed
  }
  let out = text;
  for (const p of [...parts].filter((p) => p.length >= 6).sort((a, b) => b.length - a.length)) out = out.split(p).join('[redacted]');
  return out.replace(/\s+/g, ' ').trim().slice(0, 200);
}

export interface LoopHealth {
  /** Largest lag of a pass start since the last ping (ms later than planned). */
  lagMs: number;
  /** Passes in a row that threw, up to now. */
  failedPasses: number;
}

export interface HealthVerdict {
  status: 'up' | 'down';
  /** Short plain text for Kuma's `msg`. */
  msg: string;
  reasons: string[];
}

/**
 * What the governor already knows is wrong, from its own tables and the loop. Down when any of:
 * - the control loop is far behind: a pass started more than max(60 s, 3 ticks) late since the last ping;
 * - the last 3 passes of the control loop failed;
 * - a P0 (Director or emergency) lease has run for an hour with no new token use;
 * - at least `recovery_storm_limit` failed turns were left for a person (`recovery_escalated`) in the last hour.
 * Otherwise up. The rules use data the core keeps anyway; they detect nothing new.
 */
export function heartbeatHealth(db: DB, now: number, s: GovernorSettings, loop: LoopHealth): HealthVerdict {
  const reasons: string[] = [];
  const lagLimit = Math.max(LOOP_LAG_DOWN_MS, 3 * s.tick_interval_ms);
  if (loop.lagMs > lagLimit) reasons.push(`control loop ${Math.round(loop.lagMs / 1000)} s behind`);
  if (loop.failedPasses >= FAILED_PASSES_DOWN) reasons.push(`control loop failed ${loop.failedPasses} passes in a row`);

  const silentP0 = db
    .prepare(
      `SELECT COUNT(*) AS n FROM leases l LEFT JOIN thread_tokens t ON t.thread_id = l.thread_id
       WHERE l.priority = 0 AND l.status = 'running' AND MAX(l.acquired_at, COALESCE(t.updated_at, 0)) <= ?`,
    )
    .get(now - P0_SILENT_DOWN_MS) as { n: number };
  if (silentP0.n > 0) reasons.push(`${silentP0.n} P0 thread${silentP0.n === 1 ? '' : 's'} with no token use for ${Math.round(P0_SILENT_DOWN_MS / 60_000)} min`);

  const escalated = (db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'recovery_escalated' AND at > ?`).get(now - 3_600_000) as { n: number }).n;
  if (escalated >= s.recovery_storm_limit) reasons.push(`${escalated} failed turns left for a person in the last hour`);

  if (reasons.length) return { status: 'down', msg: reasons.join('; ').slice(0, 200), reasons };
  const running = (db.prepare(`SELECT COUNT(*) AS n FROM leases`).get() as { n: number }).n;
  const held = (db.prepare(`SELECT COUNT(*) AS n FROM waiters WHERE last_asked_at >= ?`).get(now - s.waiter_stale_ms) as { n: number }).n;
  return { status: 'up', msg: `ok: ${running} running, ${held} held`, reasons };
}

/** The last ping, for the dashboard. Never holds the URL. */
export interface HeartbeatView {
  /** A URL is set (it may still be refused, see `error`). */
  configured: boolean;
  intervalMs: number;
  /** When the last ping went out (success or not). */
  lastAttemptAt: number | null;
  /** The last ping Kuma took. */
  lastSent: { at: number; status: 'up' | 'down'; msg: string; httpStatus: number } | null;
  /** The last ping that failed. */
  lastError: { at: number; error: string; httpStatus: number | null } | null;
  /** The last attempt failed (or the URL was refused). */
  failing: boolean;
}

export interface HeartbeatOptions {
  db: DB;
  clock: Clock;
  /** The configured URL ('' or undefined: off). Read on every check, so a change applies at once. */
  url: () => string | undefined;
  fetch?: HeartbeatFetch;
  timeoutMs?: number;
  log?: (level: 'info' | 'warn', msg: string) => void;
  event?: (kind: EventKind, f: { detail: string }) => void;
}

/**
 * Sends the pings. The control loop calls `passStarted` / `passEnded` around each pass and then
 * `beat()` without waiting for it: a ping never holds up or throws into the loop, at most one is
 * in flight, and a failed one is not retried before the next interval.
 */
export class Heartbeat {
  private lastAttemptAt: number | null = null;
  private lastPassStart: number | null = null;
  private maxLag = 0;
  private failedPasses = 0;
  private inFlight = false;
  private lastSent: HeartbeatView['lastSent'] = null;
  private lastError: HeartbeatView['lastError'] = null;
  private failing = false;
  /** The URL last refused, so the refusal is recorded once per value. */
  private refused: string | null = null;
  private readonly fetch: HeartbeatFetch;
  private readonly timeoutMs: number;

  constructor(private readonly o: HeartbeatOptions) {
    this.fetch = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.timeoutMs = o.timeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  }

  /** A pass of the control loop starts; returns how late it is against the tick interval. */
  passStarted(now = this.o.clock.now(), tickMs = getSettings(this.o.db).tick_interval_ms): number {
    const lag = this.lastPassStart === null ? 0 : Math.max(0, now - this.lastPassStart - tickMs);
    this.lastPassStart = now;
    this.maxLag = Math.max(this.maxLag, lag);
    return lag;
  }

  passEnded(ok: boolean): void {
    this.failedPasses = ok ? 0 : this.failedPasses + 1;
  }

  /** The URL changed: ping on the next pass. */
  reset(): void {
    this.lastAttemptAt = null;
    this.refused = null;
    this.failing = false;
    this.lastError = null;
  }

  view(): HeartbeatView {
    return {
      configured: !!this.o.url(),
      intervalMs: getSettings(this.o.db).heartbeat_interval_ms,
      lastAttemptAt: this.lastAttemptAt,
      lastSent: this.lastSent,
      lastError: this.lastError,
      failing: this.failing,
    };
  }

  /**
   * Ping if a URL is set and the interval has passed. Resolves with what was sent, or null when
   * nothing was due. Never rejects.
   */
  async beat(): Promise<{ status: 'up' | 'down'; ok: boolean } | null> {
    try {
      return await this.beatNow();
    } catch (err) {
      // Nothing below should throw; if it does, keep the loop clear of it.
      this.o.log?.('warn', `heartbeat check failed: ${redact(err instanceof Error ? err.message : String(err), this.o.url() ?? '')}`);
      return null;
    }
  }

  private async beatNow(): Promise<{ status: 'up' | 'down'; ok: boolean } | null> {
    const raw = (this.o.url() ?? '').trim();
    if (!raw || this.inFlight) return null;
    const now = this.o.clock.now();
    const s = getSettings(this.o.db);
    if (this.lastAttemptAt !== null && now - this.lastAttemptAt < s.heartbeat_interval_ms) return null;

    const refusal = heartbeatUrlError(raw);
    if (refusal) {
      if (this.refused !== raw) {
        this.refused = raw;
        this.lastError = { at: now, error: refusal, httpStatus: null };
        this.failing = true;
        this.o.event?.('heartbeat_rejected', { detail: `${refusal}; no ping is sent` });
        this.o.log?.('warn', `heartbeat not sent: ${refusal}`);
      }
      return null;
    }

    const verdict = heartbeatHealth(this.o.db, now, s, { lagMs: this.maxLag, failedPasses: this.failedPasses });
    const ping = Math.round(this.maxLag);
    const url = new URL(raw);
    url.searchParams.set('status', verdict.status);
    url.searchParams.set('msg', verdict.msg);
    url.searchParams.set('ping', String(ping));

    this.lastAttemptAt = now;
    this.maxLag = 0;
    this.inFlight = true;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let error: string | null = null;
    let httpStatus: number | null = null;
    try {
      const res = await this.fetch(url.href, { method: 'GET', signal: ctl.signal, redirect: 'error' });
      httpStatus = res.status;
      // Kuma answers {"ok":false,"msg":"..."} for an unknown or paused monitor.
      let body = '';
      try {
        body = (await res.text?.()) ?? '';
      } catch {
        body = '';
      }
      let kuma: { ok?: unknown; msg?: unknown } | null = null;
      try {
        kuma = body ? (JSON.parse(body) as { ok?: unknown; msg?: unknown }) : null;
      } catch {
        kuma = null;
      }
      if (!res.ok) error = `HTTP ${res.status}${kuma && typeof kuma.msg === 'string' ? `: ${kuma.msg}` : ''}`;
      else if (kuma && kuma.ok === false) error = `refused${typeof kuma.msg === 'string' ? `: ${kuma.msg}` : ''}`;
    } catch (err) {
      if (ctl.signal.aborted) error = `timed out after ${this.timeoutMs >= 1000 ? `${this.timeoutMs / 1000} s` : `${this.timeoutMs} ms`}`;
      else {
        const e = err as Error & { cause?: unknown };
        const cause = e?.cause instanceof Error ? ` (${e.cause.message})` : '';
        error = `${e instanceof Error ? e.message : String(err)}${cause}`;
      }
    } finally {
      clearTimeout(timer);
      this.inFlight = false;
    }

    if (error === null) {
      this.lastSent = { at: now, status: verdict.status, msg: verdict.msg, httpStatus: httpStatus ?? 0 };
      if (this.failing) this.o.log?.('info', 'heartbeat is getting through again');
      this.failing = false;
      return { status: verdict.status, ok: true };
    }
    const clean = redact(error, raw);
    this.lastError = { at: now, error: clean, httpStatus };
    if (!this.failing) {
      // Recorded when it starts failing, not on every ping.
      this.o.event?.('heartbeat_failed', { detail: clean });
      this.o.log?.('warn', `heartbeat failed: ${clean}`);
    }
    this.failing = true;
    return { status: verdict.status, ok: false };
  }
}
