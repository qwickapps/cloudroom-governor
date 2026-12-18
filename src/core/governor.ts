import { admit, allows, type Admission, type ModelLoad } from './admission.js';
import { classify, type ClassifyInput } from './classify.js';
import { listPolicies, matchPolicy } from './policies.js';
import type { DB } from './schema.js';
import { getSettings, type GovernorSettings } from './settings.js';
import type { EventKind, LeaseRow, ModelPolicy, Priority, Role, ThreadClassRow, WaiterRow } from './types.js';

export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

/** What the governor needs from Cloudroom. The plugin server implements it with `bb.sdk`. */
export interface CloudroomPort {
  /** Stop a thread's running turn (it keeps its history and can resume). */
  stopThread(threadId: string): Promise<void>;
  /** Send a thread a message; it goes through the dispatch checkpoint like any other. */
  sendMessage(threadId: string, text: string): Promise<void>;
  /** The thread's status (`active`, `idle`, `error`, ...), or null when it no longer exists. */
  threadStatus(threadId: string): Promise<string | null>;
  /** Cumulative tokens the thread has used, or null when the provider hasn't reported any. */
  totalTokens(threadId: string): Promise<number | null>;
  /** Ask Cloudroom to re-ask the dispatch checkpoint about every held message. */
  recheck(): Promise<void>;
}

export interface DispatchInput extends ClassifyInput {
  threadId: string;
  attempt: 'start-turn' | 'join-turn';
  providerId: string;
  model: string | null;
  fromComposer: boolean;
  title: string | null;
  projectId: string | null;
}

export type Decision = { action: 'proceed' } | { action: 'wait'; reason: string; sendAt?: number | null };

/** Prefix on every reason the queued-message card shows. */
export const REASON_PREFIX = 'Usage governor';

const TERMINAL = new Set(['idle', 'error']);

export class GovernorCore {
  private lastPrune = 0;

  constructor(
    readonly db: DB,
    readonly port: CloudroomPort,
    readonly clock: Clock = systemClock,
    private readonly log: (level: 'info' | 'warn', msg: string) => void = () => undefined,
  ) {}

  settings(): GovernorSettings {
    return getSettings(this.db);
  }

  // ---------------------------------------------------------------- dispatch checkpoint

  /**
   * Answer Cloudroom's `message.dispatch` checkpoint for one attempt.
   * Messages joining a running turn always proceed. Threads no policy governs proceed.
   */
  async decide(input: DispatchInput): Promise<Decision> {
    if (input.attempt === 'join-turn') return { action: 'proceed' };
    const now = this.clock.now();
    const settings = this.settings();
    const policy = matchPolicy(listPolicies(this.db, { enabledOnly: true }), input.providerId, input.model);
    const cls = this.classifyThread(input, policy?.id ?? null, settings, now);
    if (!policy) {
      this.removeWaiter(input.threadId);
      return { action: 'proceed' };
    }

    let priority = cls.priority;
    if (input.fromComposer && settings.composer_priority < priority) priority = settings.composer_priority as Priority;

    const existing = this.lease(input.threadId);
    if (existing) {
      // The thread already holds a slot (its last turn hasn't been seen to end yet).
      if (existing.status === 'running') {
        this.db.prepare(`UPDATE leases SET missing_since = NULL WHERE thread_id = ?`).run(input.threadId);
        return { action: 'proceed' };
      }
    }

    const load = this.load(policy, now);
    const adm = admit(policy, load);
    const waiter = this.touchWaiter(input.threadId, policy.id, priority, cls.role, now);

    if (allows(adm, priority)) {
      const better = this.betterWaiter(policy, waiter, adm, settings, now);
      if (better) {
        return this.hold(waiter, `waiting behind ${better.priority < priority ? `P${better.priority}` : 'earlier'} work on ${policy.display_name}`, null, now);
      }
      this.acquire(input.threadId, policy, priority, cls.role, now);
      return { action: 'proceed' };
    }

    if (priority === 0 && !adm.p0 && load.utilization < policy.hard_stop_pct && load.providerHoldMs === 0 && settings.preemption_enabled) {
      const inFlight = this.db
        .prepare(`SELECT thread_id FROM leases WHERE policy_id = ? AND status = 'preempting' AND preempted_for = ?`)
        .get(policy.id, input.threadId) as { thread_id: string } | undefined;
      if (inFlight) {
        return this.hold(waiter, `stopping a lower-priority thread to free a slot on ${policy.display_name}`, now + settings.preempt_timeout_ms, now);
      }
      const victim = await this.preempt(policy, input.threadId, settings, now);
      if (victim) {
        return this.hold(waiter, `stopping a P${victim.priority} thread to free a slot on ${policy.display_name}`, now + settings.preempt_timeout_ms, now);
      }
    }

    const reason = priority === 0 ? adm.holdReason ?? `${policy.display_name} is full` : adm.holdReason ?? 'held';
    const sendAt = adm.retryInMs !== null ? now + adm.retryInMs : null;
    return this.hold(waiter, `${policy.display_name}: ${reason}`, sendAt, now);
  }

  private classifyThread(input: DispatchInput, policyId: string | null, settings: GovernorSettings, now: number) {
    const row = this.db.prepare(`SELECT * FROM thread_class WHERE thread_id = ?`).get(input.threadId) as ThreadClassRow | undefined;
    if (row) {
      if (row.policy_id !== policyId || row.model !== input.model || row.provider !== input.providerId) {
        this.db.prepare(`UPDATE thread_class SET policy_id = ?, provider = ?, model = ?, title = COALESCE(?, title) WHERE thread_id = ?`)
          .run(policyId, input.providerId, input.model, input.title, input.threadId);
      }
      return { priority: row.priority, role: row.role };
    }
    const c = classify(input, settings);
    this.db
      .prepare(
        `INSERT INTO thread_class (thread_id, policy_id, priority, role, source, title, project_id, provider, model, first_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.threadId, policyId, c.priority, c.role, c.source, input.title, input.projectId, input.providerId, input.model, now);
    return c;
  }

  /** Change a thread's tier (from the CLI, the dashboard, or metadata). Takes effect on its next start. */
  setThreadPriority(threadId: string, priority: Priority, role?: Role): void {
    const r: Role = role ?? (priority === 0 ? 'emergency' : priority === 3 ? 'loop' : 'worker');
    const now = this.clock.now();
    this.db
      .prepare(
        `INSERT INTO thread_class (thread_id, policy_id, priority, role, source, first_seen_at) VALUES (?, NULL, ?, ?, 'set by hand', ?)
         ON CONFLICT(thread_id) DO UPDATE SET priority = excluded.priority, role = excluded.role, source = 'set by hand'`,
      )
      .run(threadId, priority, r, now);
    this.db.prepare(`UPDATE waiters SET priority = ?, role = ? WHERE thread_id = ?`).run(priority, r, threadId);
    this.event('priority_set', { thread_id: threadId, priority });
  }

  private touchWaiter(threadId: string, policyId: string, priority: Priority, role: Role, now: number): WaiterRow {
    this.db
      .prepare(
        `INSERT INTO waiters (thread_id, policy_id, priority, role, first_seen_at, last_asked_at, reason) VALUES (?, ?, ?, ?, ?, ?, '')
         ON CONFLICT(thread_id) DO UPDATE SET policy_id = excluded.policy_id, priority = excluded.priority, role = excluded.role, last_asked_at = excluded.last_asked_at`,
      )
      .run(threadId, policyId, priority, role, now, now);
    return this.db.prepare(`SELECT * FROM waiters WHERE thread_id = ?`).get(threadId) as WaiterRow;
  }

  private hold(waiter: WaiterRow, reason: string, sendAt: number | null, now: number): Decision {
    if (waiter.reason !== reason) {
      this.db.prepare(`UPDATE waiters SET reason = ? WHERE thread_id = ?`).run(reason, waiter.thread_id);
      this.event('held', { policy_id: waiter.policy_id, thread_id: waiter.thread_id, priority: waiter.priority, detail: reason });
    }
    void now;
    return { action: 'wait', reason: `${REASON_PREFIX}: ${reason}`, ...(sendAt !== null ? { sendAt } : {}) };
  }

  /**
   * A held thread that should go first: more important, or same tier and held longer. Only one
   * that this admission would also let start, and that Cloudroom has asked about recently.
   */
  private betterWaiter(policy: ModelPolicy, me: WaiterRow, adm: Admission, settings: GovernorSettings, now: number): WaiterRow | undefined {
    const candidates = this.db
      .prepare(
        `SELECT * FROM waiters WHERE policy_id = ? AND thread_id != ? AND last_asked_at >= ?
           AND (priority < ? OR (priority = ? AND first_seen_at < ?))
         ORDER BY priority, first_seen_at`,
      )
      .all(policy.id, me.thread_id, now - settings.waiter_stale_ms, me.priority, me.priority, me.first_seen_at) as WaiterRow[];
    return candidates.find((w) => allows(adm, w.priority) && !this.lease(w.thread_id));
  }

  private removeWaiter(threadId: string): void {
    this.db.prepare(`DELETE FROM waiters WHERE thread_id = ?`).run(threadId);
  }

  private acquire(threadId: string, policy: ModelPolicy, priority: Priority, role: Role, now: number): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO leases (thread_id, policy_id, priority, role, acquired_at, status) VALUES (?, ?, ?, ?, ?, 'running')
           ON CONFLICT(thread_id) DO UPDATE SET policy_id = excluded.policy_id, priority = excluded.priority, role = excluded.role,
             acquired_at = excluded.acquired_at, status = 'running', preempt_requested_at = NULL, preempted_for = NULL, missing_since = NULL`,
        )
        .run(threadId, policy.id, priority, role, now);
      this.db
        .prepare(`INSERT INTO model_state (policy_id, last_launch_at) VALUES (?, ?) ON CONFLICT(policy_id) DO UPDATE SET last_launch_at = excluded.last_launch_at`)
        .run(policy.id, now);
      this.db
        .prepare(`INSERT OR IGNORE INTO thread_tokens (thread_id, policy_id, role, tokens_seen, updated_at) VALUES (?, ?, ?, 0, ?)`)
        .run(threadId, policy.id, role, now);
      this.removeWaiter(threadId);
    })();
    this.event('admitted', { policy_id: policy.id, thread_id: threadId, priority });
  }

  /** Stop the newest thread of the least important preemptible tier, so a P0 can start. */
  private async preempt(policy: ModelPolicy, forThreadId: string, settings: GovernorSettings, now: number): Promise<LeaseRow | null> {
    const victim = this.db
      .prepare(
        `SELECT * FROM leases WHERE policy_id = ? AND status = 'running' AND priority >= ?
         ORDER BY priority DESC, acquired_at DESC LIMIT 1`,
      )
      .get(policy.id, settings.preemptible_min_priority) as LeaseRow | undefined;
    if (!victim) return null;
    this.db
      .prepare(`UPDATE leases SET status = 'preempting', preempt_requested_at = ?, preempted_for = ? WHERE thread_id = ?`)
      .run(now, forThreadId, victim.thread_id);
    if (settings.resume_after_preemption) {
      this.db.prepare(`INSERT OR REPLACE INTO resume_pending (thread_id, requested_at) VALUES (?, ?)`).run(victim.thread_id, now);
    }
    let detail: string | null = null;
    try {
      await this.port.stopThread(victim.thread_id);
    } catch (err) {
      detail = `stop failed: ${msg(err)}`;
      this.log('warn', `stopping ${victim.thread_id} for preemption failed: ${msg(err)}`);
    }
    this.event('preempted', { policy_id: policy.id, thread_id: victim.thread_id, priority: victim.priority, detail: detail ?? `for ${forThreadId}` });
    return victim;
  }

  // ---------------------------------------------------------------- lifecycle events

  /** A thread's turn ended (idle/failed), or it was archived or deleted. Frees its slot. */
  async threadEnded(threadId: string, why: string, opts: { gone?: boolean } = {}): Promise<void> {
    const lease = this.lease(threadId);
    if (lease) {
      await this.readTokens(threadId);
      this.release(lease, why);
    }
    if (opts.gone) {
      this.db.transaction(() => {
        this.removeWaiter(threadId);
        this.db.prepare(`DELETE FROM resume_pending WHERE thread_id = ?`).run(threadId);
        this.db.prepare(`DELETE FROM thread_class WHERE thread_id = ?`).run(threadId);
      })();
    } else {
      await this.maybeResume(threadId);
    }
    if (lease) await this.recheck();
  }

  /** A preempted thread has stopped: ask it to carry on. Its message waits for a slot. */
  private async maybeResume(threadId: string): Promise<void> {
    const pending = this.db.prepare(`SELECT thread_id FROM resume_pending WHERE thread_id = ?`).get(threadId);
    if (!pending) return;
    this.db.prepare(`DELETE FROM resume_pending WHERE thread_id = ?`).run(threadId);
    try {
      await this.port.sendMessage(threadId, this.settings().resume_message);
      this.event('resumed', { thread_id: threadId, detail: 'asked to carry on; waits for a slot' });
    } catch (err) {
      this.log('warn', `resuming ${threadId} failed: ${msg(err)}`);
    }
  }

  /** A message the governor held was cancelled by the user before it ran. */
  messageCancelled(threadId: string): void {
    this.removeWaiter(threadId);
  }

  /** A turn failed on a provider rate limit: hold the policy until the provider's reset time. */
  rateLimited(threadId: string, resetsAtMs: number | null): void {
    const policyId =
      this.lease(threadId)?.policy_id ??
      (this.db.prepare(`SELECT policy_id FROM thread_class WHERE thread_id = ?`).get(threadId) as { policy_id: string | null } | undefined)?.policy_id;
    if (!policyId) return;
    const now = this.clock.now();
    const until = resetsAtMs && resetsAtMs > now ? resetsAtMs : now + this.settings().rate_limit_hold_ms;
    this.db
      .prepare(
        `INSERT INTO model_state (policy_id, provider_hold_until, provider_hold_reason) VALUES (?, ?, 'rate limited')
         ON CONFLICT(policy_id) DO UPDATE SET provider_hold_until = MAX(provider_hold_until, excluded.provider_hold_until), provider_hold_reason = 'rate limited'`,
      )
      .run(policyId, until);
    this.event('rate_limited', { policy_id: policyId, thread_id: threadId, detail: `held until ${new Date(until).toISOString()}` });
  }

  private release(lease: LeaseRow, why: string): void {
    this.db.prepare(`DELETE FROM leases WHERE thread_id = ?`).run(lease.thread_id);
    this.event('released', { policy_id: lease.policy_id, thread_id: lease.thread_id, priority: lease.priority, detail: why });
  }

  // ---------------------------------------------------------------- background loop

  /**
   * One pass of the background loop: free slots of threads that ended without an event,
   * record token use, drop stale holds, and re-ask Cloudroom about held messages.
   */
  async tick(): Promise<{ released: number; tokens: number; waiting: number }> {
    const now = this.clock.now();
    const s = this.settings();
    let released = 0;
    let tokens = 0;
    for (const lease of this.db.prepare(`SELECT * FROM leases`).all() as LeaseRow[]) {
      if (lease.status === 'preempting' && lease.preempt_requested_at !== null && now - lease.preempt_requested_at >= s.preempt_timeout_ms) {
        this.release(lease, 'preempted thread did not stop in time');
        await this.maybeResume(lease.thread_id);
        released++;
        continue;
      }
      let status: string | null;
      try {
        status = await this.port.threadStatus(lease.thread_id);
      } catch (err) {
        this.log('warn', `reading ${lease.thread_id} failed: ${msg(err)}`);
        continue;
      }
      if (status === null) {
        if (lease.missing_since === null) {
          this.db.prepare(`UPDATE leases SET missing_since = ? WHERE thread_id = ?`).run(now, lease.thread_id);
          if (s.missing_grace_ms === 0) {
            this.release(lease, 'thread no longer exists');
            released++;
          }
        } else if (now - lease.missing_since >= s.missing_grace_ms) {
          this.release(lease, 'thread no longer exists');
          released++;
        }
        continue;
      }
      tokens += await this.readTokens(lease.thread_id);
      // A just-admitted thread can still read idle for a moment, so only trust idle on an older lease.
      if (TERMINAL.has(status) && now - lease.acquired_at >= s.missing_grace_ms) {
        this.release(lease, `thread ${status}`);
        if (lease.status === 'preempting') await this.maybeResume(lease.thread_id);
        released++;
      }
    }
    this.db.prepare(`DELETE FROM waiters WHERE last_asked_at < ?`).run(now - s.waiter_stale_ms);
    const waiting = (this.db.prepare(`SELECT COUNT(*) AS n FROM waiters`).get() as { n: number }).n;
    if (waiting > 0 || released > 0) await this.recheck();
    if (now - this.lastPrune > 3_600_000) {
      this.prune(now, s);
      this.lastPrune = now;
    }
    return { released, tokens, waiting };
  }

  /** Read a thread's cumulative tokens and record what's new. Returns the delta. */
  async readTokens(threadId: string): Promise<number> {
    const row = this.db.prepare(`SELECT * FROM thread_tokens WHERE thread_id = ?`).get(threadId) as
      | { thread_id: string; policy_id: string; role: string; tokens_seen: number }
      | undefined;
    if (!row) return 0;
    let total: number | null;
    try {
      total = await this.port.totalTokens(threadId);
    } catch (err) {
      this.log('warn', `reading tokens for ${threadId} failed: ${msg(err)}`);
      return 0;
    }
    if (total === null) return 0;
    const now = this.clock.now();
    const delta = total > row.tokens_seen ? total - row.tokens_seen : 0;
    this.db.transaction(() => {
      if (delta > 0) this.recordUsage(row.policy_id, threadId, row.role, delta, now);
      if (total !== row.tokens_seen) this.db.prepare(`UPDATE thread_tokens SET tokens_seen = ?, updated_at = ? WHERE thread_id = ?`).run(total, now, threadId);
    })();
    return delta;
  }

  recordUsage(policyId: string, threadId: string, role: string, tokens: number, at = this.clock.now()): void {
    if (!(tokens > 0)) return;
    this.db.prepare(`INSERT INTO usage_ledger (policy_id, thread_id, role, tokens_used, recorded_at) VALUES (?, ?, ?, ?, ?)`).run(policyId, threadId, role, Math.round(tokens), at);
  }

  async recheck(): Promise<void> {
    try {
      await this.port.recheck();
    } catch (err) {
      this.log('warn', `recheck failed: ${msg(err)}`);
    }
  }

  // ---------------------------------------------------------------- reads

  lease(threadId: string): LeaseRow | undefined {
    return this.db.prepare(`SELECT * FROM leases WHERE thread_id = ?`).get(threadId) as LeaseRow | undefined;
  }

  windowTokens(policy: ModelPolicy, now = this.clock.now()): number {
    return (
      this.db
        .prepare(`SELECT COALESCE(SUM(tokens_used), 0) AS total FROM usage_ledger WHERE policy_id = ? AND recorded_at >= ?`)
        .get(policy.id, now - policy.window_seconds * 1000) as { total: number }
    ).total;
  }

  load(policy: ModelPolicy, now = this.clock.now()): ModelLoad {
    const c = this.db
      .prepare(`SELECT COUNT(*) AS active, COALESCE(SUM(CASE WHEN priority = 0 THEN 1 ELSE 0 END), 0) AS p0 FROM leases WHERE policy_id = ?`)
      .get(policy.id) as { active: number; p0: number };
    const st = this.db.prepare(`SELECT last_launch_at, provider_hold_until FROM model_state WHERE policy_id = ?`).get(policy.id) as
      | { last_launch_at: number; provider_hold_until: number }
      | undefined;
    return {
      active: c.active,
      activeP0: c.p0,
      utilization: this.windowTokens(policy, now) / policy.window_token_budget,
      msSinceLastLaunch: now - (st?.last_launch_at ?? 0),
      providerHoldMs: Math.max(0, (st?.provider_hold_until ?? 0) - now),
    };
  }

  event(kind: EventKind, f: Partial<{ policy_id: string | null; thread_id: string | null; priority: number | null; detail: string | null }>): void {
    this.db
      .prepare(`INSERT INTO governor_events (at, kind, policy_id, thread_id, priority, detail) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(this.clock.now(), kind, f.policy_id ?? null, f.thread_id ?? null, f.priority ?? null, f.detail ?? null);
  }

  private prune(now: number, s: GovernorSettings): void {
    const cutoff = now - s.retention_days * 86_400_000;
    const maxWindow = (this.db.prepare(`SELECT COALESCE(MAX(window_seconds), 0) AS w FROM policies`).get() as { w: number }).w * 1000;
    this.db.prepare(`DELETE FROM usage_ledger WHERE recorded_at < ?`).run(Math.min(cutoff, now - maxWindow));
    this.db.prepare(`DELETE FROM governor_events WHERE at < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM thread_tokens WHERE updated_at < ? AND thread_id NOT IN (SELECT thread_id FROM leases)`).run(cutoff);
    this.db
      .prepare(`DELETE FROM thread_class WHERE first_seen_at < ? AND thread_id NOT IN (SELECT thread_id FROM leases UNION SELECT thread_id FROM waiters)`)
      .run(cutoff);
  }
}

export function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
