import { admit, allows, type Admission, type ModelLoad } from './admission.js';
import { classify, type ClassifyInput } from './classify.js';
import { listPolicies, matchPolicies } from './policies.js';
import { levelFloor, quotaView, recordQuota, stepBudgetLevel, type QuotaReading, type QuotaView } from './quota.js';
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
  /**
   * The thread's cumulative token counters from its latest usage report (total, and the cached
   * input part of it), or null when the provider hasn't reported any.
   */
  tokenCounters(threadId: string): Promise<TokenCounters | null>;
  /** The provider account's usage windows (5h, weekly, ...). */
  usageLimits(providerId: string): Promise<QuotaReading>;
  /** Ask Cloudroom to re-ask the dispatch checkpoint about every held message. */
  recheck(): Promise<void>;
}

export interface TokenCounters {
  total: number;
  /** Cached (cache-read) input tokens included in `total`. */
  cached: number;
}

/** One window of a rate-limited turn's report. */
export interface RateLimitWindow {
  status: string | null;
  resetsAtMs: number | null;
}

/** Where a policy's budget comes from right now, and how full it is. */
export interface BudgetState {
  source: 'account' | 'tokens';
  /** Why the token budget is used although the policy names a quota provider. */
  fallbackReason: string | null;
  utilization: number;
  /** Part of `utilization` reserved for threads started since the last account reading. */
  inflight?: number;
  quota: QuotaView | null;
  paceMaxPriority: Priority;
  paceReason: string | null;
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
    const policies = matchPolicies(listPolicies(this.db, { enabledOnly: true }), input.providerId, input.model);
    const primary = policies[0];
    const cls = this.classifyThread(input, primary?.id ?? null, settings, now);
    if (!primary) {
      this.removeWaiter(input.threadId);
      return { action: 'proceed' };
    }

    let priority = cls.priority;
    if (input.fromComposer && settings.composer_priority < priority) priority = settings.composer_priority as Priority;

    const existing = this.lease(input.threadId);
    if (existing?.status === 'running') {
      // The thread already holds a slot (its last turn hasn't been seen to end yet).
      this.db.prepare(`UPDATE leases SET missing_since = NULL WHERE thread_id = ?`).run(input.threadId);
      return { action: 'proceed' };
    }

    const checks = policies.map((policy) => {
      const load = this.load(policy, now, settings);
      return { policy, load, adm: admit(policy, load) };
    });
    const waiter = this.touchWaiter(input.threadId, primary.id, priority, cls.role, now);
    const blocking = checks.filter((c) => !allows(c.adm, priority));

    if (blocking.length === 0) {
      for (const c of checks) {
        const better = this.betterWaiter(c.policy, waiter, c.adm, settings, now);
        if (better) {
          return this.hold(waiter, `waiting behind ${better.priority < priority ? `P${better.priority}` : 'earlier'} work on ${c.policy.display_name}`, null, now);
        }
      }
      this.acquire(input.threadId, policies, priority, cls.role, now);
      await this.setBaseline(input.threadId);
      return { action: 'proceed' };
    }

    // A P0 that is only short of a slot (not rate limited) may stop lower-tier work to get one.
    if (priority === 0 && settings.preemption_enabled && blocking.every((c) => c.load.providerHoldMs === 0 && c.load.active >= c.policy.max_concurrent)) {
      const stopping: string[] = [];
      let stuck = false;
      for (const c of blocking) {
        const inFlight = this.db
          .prepare(
            `SELECT l.thread_id, l.priority FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id
             WHERE lp.policy_id = ? AND l.status = 'preempting' AND l.preempted_for = ?`,
          )
          .get(c.policy.id, input.threadId) as { thread_id: string; priority: number } | undefined;
        if (inFlight) {
          stopping.push(`P${inFlight.priority} thread on ${c.policy.display_name}`);
          continue;
        }
        const victim = await this.preempt(c.policy, input.threadId, settings, now);
        if (victim) stopping.push(`P${victim.priority} thread on ${c.policy.display_name}`);
        else stuck = true;
      }
      if (!stuck && stopping.length) {
        return this.hold(waiter, `stopping a ${stopping.join(' and a ')} to free a slot`, now + settings.preempt_timeout_ms, now);
      }
    }

    const first = blocking[0]!;
    const reason = first.adm.holdReason ?? (priority === 0 ? `${first.policy.display_name} is full` : 'held');
    const timers = blocking.map((c) => c.adm.retryInMs);
    const sendAt = timers.every((t): t is number => t !== null) ? now + Math.max(...timers) : null;
    return this.hold(waiter, `${first.policy.display_name}: ${reason}`, sendAt, now);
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

  /** A thread's recorded tier, or null when the governor hasn't seen it. */
  threadPriority(threadId: string): Priority | null {
    const r = this.db.prepare(`SELECT priority FROM thread_class WHERE thread_id = ?`).get(threadId) as { priority: Priority } | undefined;
    return r?.priority ?? null;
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

  private acquire(threadId: string, policies: ModelPolicy[], priority: Priority, role: Role, now: number): void {
    const primary = policies[0]!;
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO leases (thread_id, policy_id, priority, role, acquired_at, status) VALUES (?, ?, ?, ?, ?, 'running')
           ON CONFLICT(thread_id) DO UPDATE SET policy_id = excluded.policy_id, priority = excluded.priority, role = excluded.role,
             acquired_at = excluded.acquired_at, status = 'running', preempt_requested_at = NULL, preempted_for = NULL, missing_since = NULL`,
        )
        .run(threadId, primary.id, priority, role, now);
      this.db.prepare(`DELETE FROM lease_policies WHERE thread_id = ?`).run(threadId);
      const lp = this.db.prepare(`INSERT INTO lease_policies (thread_id, policy_id) VALUES (?, ?)`);
      const launch = this.db.prepare(
        `INSERT INTO model_state (policy_id, last_launch_at) VALUES (?, ?) ON CONFLICT(policy_id) DO UPDATE SET last_launch_at = excluded.last_launch_at`,
      );
      for (const p of policies) {
        lp.run(threadId, p.id);
        launch.run(p.id, now);
      }
      // -1: no baseline yet. The counter is cumulative over the thread's life, so only growth from
      // here is charged. A thread that moved to another model is charged to its new policies.
      this.db
        .prepare(
          `INSERT INTO thread_tokens (thread_id, policy_id, role, tokens_seen, updated_at) VALUES (?, ?, ?, -1, ?)
           ON CONFLICT(thread_id) DO UPDATE SET policy_id = excluded.policy_id, role = excluded.role`,
        )
        .run(threadId, primary.id, role, now);
      this.removeWaiter(threadId);
    })();
    this.event('admitted', { policy_id: primary.id, thread_id: threadId, priority, detail: policies.length > 1 ? `counts against ${policies.map((p) => p.id).join(', ')}` : null });
  }

  /** Record the thread's current counter as its starting point, so earlier usage is never charged. */
  private async setBaseline(threadId: string): Promise<void> {
    const row = this.db.prepare(`SELECT tokens_seen FROM thread_tokens WHERE thread_id = ?`).get(threadId) as { tokens_seen: number } | undefined;
    if (!row || row.tokens_seen >= 0) return;
    await this.readTokens(threadId);
  }

  /** Stop the newest thread of the least important preemptible tier, so a P0 can start. */
  private async preempt(policy: ModelPolicy, forThreadId: string, settings: GovernorSettings, now: number): Promise<LeaseRow | null> {
    const victim = this.db
      .prepare(
        `SELECT l.* FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id
         WHERE lp.policy_id = ? AND l.status = 'running' AND l.priority >= ?
         ORDER BY l.priority DESC, l.acquired_at DESC LIMIT 1`,
      )
      .get(policy.id, settings.preemptible_min_priority) as LeaseRow | undefined;
    if (!victim) return null;
    await this.stopForPreemption(victim, forThreadId, settings, now, policy.id);
    return victim;
  }

  /**
   * Mark a running thread as being stopped and ask Cloudroom to stop it. Its slot stays counted
   * until it has actually stopped. It is asked to carry on afterwards.
   */
  private async stopForPreemption(victim: LeaseRow, forWhat: string, settings: GovernorSettings, now: number, policyId: string): Promise<void> {
    this.db
      .prepare(`UPDATE leases SET status = 'preempting', preempt_requested_at = ?, preempted_for = ? WHERE thread_id = ?`)
      .run(now, forWhat, victim.thread_id);
    if (settings.resume_after_preemption) {
      this.db.prepare(`INSERT OR REPLACE INTO resume_pending (thread_id, requested_at) VALUES (?, ?)`).run(victim.thread_id, now);
    }
    try {
      await this.port.stopThread(victim.thread_id);
      this.event('preempted', { policy_id: policyId, thread_id: victim.thread_id, priority: victim.priority, detail: `for ${forWhat}` });
    } catch (err) {
      this.log('warn', `stopping ${victim.thread_id} failed: ${msg(err)}`);
      this.event('stop_failed', { policy_id: policyId, thread_id: victim.thread_id, priority: victim.priority, detail: `for ${forWhat}: ${msg(err)}; will ask again` });
    }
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

  /**
   * A stopped thread is asked to carry on; its message then waits for a slot like any other.
   * The pending row is removed only once the message is sent, so a failed send is retried by the
   * control loop and the thread is never left stopped.
   */
  private async maybeResume(threadId: string): Promise<void> {
    const pending = this.db.prepare(`SELECT thread_id FROM resume_pending WHERE thread_id = ?`).get(threadId);
    if (!pending) return;
    try {
      await this.port.sendMessage(threadId, this.settings().resume_message);
    } catch (err) {
      this.log('warn', `resuming ${threadId} failed: ${msg(err)}`);
      this.event('resume_failed', { thread_id: threadId, detail: `${msg(err)}; will try again` });
      return;
    }
    this.db.prepare(`DELETE FROM resume_pending WHERE thread_id = ?`).run(threadId);
    this.event('resumed', { thread_id: threadId, detail: 'asked to carry on; waits for a slot' });
  }

  /** A message the governor held was cancelled by the user before it ran. */
  messageCancelled(threadId: string): void {
    this.removeWaiter(threadId);
  }

  /**
   * A turn failed on a provider rate limit: hold the thread's policies until the provider says the
   * limit lifts. Only windows reported as blocked count, and with several blocked the latest reset
   * wins. Without a blocked window with a reset time, hold for rate_limit_hold_ms.
   */
  rateLimited(threadId: string, windows: RateLimitWindow[]): void {
    const policyIds = this.threadPolicies(threadId);
    if (!policyIds.length) return;
    const now = this.clock.now();
    const blocked = windows.filter((w) => w.status === 'blocked' && typeof w.resetsAtMs === 'number' && w.resetsAtMs > now).map((w) => w.resetsAtMs as number);
    const until = blocked.length ? Math.max(...blocked) : now + this.settings().rate_limit_hold_ms;
    const put = this.db.prepare(
      `INSERT INTO model_state (policy_id, provider_hold_until, provider_hold_reason) VALUES (?, ?, 'rate limited')
       ON CONFLICT(policy_id) DO UPDATE SET provider_hold_until = MAX(provider_hold_until, excluded.provider_hold_until), provider_hold_reason = 'rate limited'`,
    );
    for (const id of policyIds) {
      put.run(id, until);
      this.event('rate_limited', { policy_id: id, thread_id: threadId, detail: `held until ${new Date(until).toISOString()}` });
    }
  }

  /** Policies a thread counts against: its current lease's, else the one it was last classified under. */
  private threadPolicies(threadId: string): string[] {
    const lp = (this.db.prepare(`SELECT policy_id FROM lease_policies WHERE thread_id = ?`).all(threadId) as { policy_id: string }[]).map((r) => r.policy_id);
    if (lp.length) return lp;
    const c = this.db.prepare(`SELECT policy_id FROM thread_class WHERE thread_id = ?`).get(threadId) as { policy_id: string | null } | undefined;
    return c?.policy_id ? [c.policy_id] : [];
  }

  private release(lease: LeaseRow, why: string): void {
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM leases WHERE thread_id = ?`).run(lease.thread_id);
      this.db.prepare(`DELETE FROM lease_policies WHERE thread_id = ?`).run(lease.thread_id);
    })();
    this.event('released', { policy_id: lease.policy_id, thread_id: lease.thread_id, priority: lease.priority, detail: why });
  }

  // ---------------------------------------------------------------- background loop

  /**
   * One pass of the background loop: read account usage, free slots of threads that ended without
   * an event, record token use, follow up on stops and resumes, enforce hard stops, drop stale
   * holds, and re-ask Cloudroom about held messages.
   */
  async tick(): Promise<{ released: number; tokens: number; waiting: number }> {
    const now = this.clock.now();
    const s = this.settings();
    await this.pollQuotas(now, s);
    let released = 0;
    let tokens = 0;
    for (const lease of this.db.prepare(`SELECT * FROM leases`).all() as LeaseRow[]) {
      let status: string | null;
      try {
        status = await this.port.threadStatus(lease.thread_id);
      } catch (err) {
        this.log('warn', `reading ${lease.thread_id} failed: ${msg(err)}`);
        continue;
      }
      if (lease.status === 'preempting') {
        // Free the slot only once the thread has really stopped; never on a timer alone.
        if (status === null || TERMINAL.has(status)) {
          await this.readTokens(lease.thread_id);
          this.release(lease, status === null ? 'stopped thread no longer exists' : `stopped (${status})`);
          if (status !== null) await this.maybeResume(lease.thread_id);
          released++;
        } else {
          tokens += await this.readTokens(lease.thread_id);
          if (lease.preempt_requested_at !== null && now - lease.preempt_requested_at >= s.preempt_timeout_ms) {
            this.db.prepare(`UPDATE leases SET preempt_requested_at = ? WHERE thread_id = ?`).run(now, lease.thread_id);
            try {
              await this.port.stopThread(lease.thread_id);
              this.event('stop_failed', { policy_id: lease.policy_id, thread_id: lease.thread_id, priority: lease.priority, detail: `still ${status} after ${Math.round(s.preempt_timeout_ms / 1000)} s; asked again` });
            } catch (err) {
              this.event('stop_failed', { policy_id: lease.policy_id, thread_id: lease.thread_id, priority: lease.priority, detail: `still ${status}; stop failed again: ${msg(err)}` });
            }
          }
        }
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
        released++;
      }
    }

    // Resumes that could not be sent yet.
    for (const r of this.db.prepare(`SELECT thread_id FROM resume_pending WHERE thread_id NOT IN (SELECT thread_id FROM leases)`).all() as { thread_id: string }[]) {
      let status: string | null = null;
      try {
        status = await this.port.threadStatus(r.thread_id);
      } catch {
        continue;
      }
      if (status === null) this.db.prepare(`DELETE FROM resume_pending WHERE thread_id = ?`).run(r.thread_id);
      else if (TERMINAL.has(status)) await this.maybeResume(r.thread_id);
    }

    if (s.stop_at_hard_stop) await this.enforceHardStops(now, s);

    this.db.prepare(`DELETE FROM waiters WHERE last_asked_at < ?`).run(now - s.waiter_stale_ms);
    const waiting = (this.db.prepare(`SELECT COUNT(*) AS n FROM waiters`).get() as { n: number }).n;
    if (waiting > 0 || released > 0) await this.recheck();
    if (now - this.lastPrune > 3_600_000) {
      this.prune(now, s);
      this.lastPrune = now;
    }
    return { released, tokens, waiting };
  }

  /** At a policy's hard stop, stop its running P2/P3 threads; they carry on once the budget allows. */
  private async enforceHardStops(now: number, s: GovernorSettings): Promise<void> {
    for (const policy of listPolicies(this.db, { enabledOnly: true })) {
      const b = this.budget(policy, now, s);
      if (b.utilization < policy.hard_stop_pct) continue;
      const victims = this.db
        .prepare(
          `SELECT l.* FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id
           WHERE lp.policy_id = ? AND l.status = 'running' AND l.priority >= 2`,
        )
        .all(policy.id) as LeaseRow[];
      for (const v of victims) {
        this.event('hard_stop', { policy_id: policy.id, thread_id: v.thread_id, priority: v.priority, detail: `${Math.round(b.utilization * 1000) / 10}% of the ${b.source === 'account' ? 'account usage' : 'token budget'} used` });
        await this.stopForPreemption(v, 'the hard stop', s, now, policy.id);
      }
    }
  }

  private lastQuotaPoll = 0;

  /** Read account usage for every provider a policy takes its budget from. */
  async pollQuotas(now = this.clock.now(), s = this.settings(), force = false): Promise<void> {
    if (!force && now - this.lastQuotaPoll < s.quota_poll_ms) return;
    this.lastQuotaPoll = now;
    const providers = new Set(listPolicies(this.db, { enabledOnly: true }).map((p) => p.quota_provider).filter((p): p is string => !!p));
    for (const provider of providers) {
      let reading: QuotaReading;
      try {
        reading = await this.port.usageLimits(provider);
      } catch (err) {
        reading = { status: 'unavailable', error: msg(err) };
      }
      const before = this.db.prepare(`SELECT status FROM quota_state WHERE provider = ?`).get(provider) as { status: string } | undefined;
      recordQuota(this.db, provider, reading, now, s);
      if (reading.status !== 'ok' && before?.status !== 'unavailable') {
        this.event('quota_unavailable', { detail: `${provider}: ${reading.error}` });
      }
      // Budget levels move once per reading (with hysteresis), not on every decision.
      if (reading.status === 'ok') {
        for (const policy of listPolicies(this.db, { enabledOnly: true }).filter((p) => p.quota_provider === provider)) {
          const view = quotaView(this.db, provider, now, s, policy);
          if (view.state === 'ok' && view.utilization !== null) stepBudgetLevel(this.db, policy, view.utilization, s);
        }
      }
    }
  }

  /**
   * Read a thread's cumulative counters and record what's new against every policy it counts
   * against. Cached input is weighted by cache_read_weight. The first read only sets the
   * baseline. A counter that restarts lower (a new provider session) counts from zero again.
   * Returns the delta.
   */
  async readTokens(threadId: string): Promise<number> {
    const row = this.db.prepare(`SELECT * FROM thread_tokens WHERE thread_id = ?`).get(threadId) as
      | { thread_id: string; policy_id: string; role: string; tokens_seen: number }
      | undefined;
    if (!row) return 0;
    let counters: TokenCounters | null;
    try {
      counters = await this.port.tokenCounters(threadId);
    } catch (err) {
      this.log('warn', `reading tokens for ${threadId} failed: ${msg(err)}`);
      return 0;
    }
    if (counters === null) {
      if (row.tokens_seen < 0) this.db.prepare(`UPDATE thread_tokens SET tokens_seen = 0, updated_at = ? WHERE thread_id = ?`).run(this.clock.now(), threadId);
      return 0;
    }
    const w = this.settings().cache_read_weight;
    const counted = Math.max(0, Math.round(counters.total - (1 - w) * Math.min(counters.cached, counters.total)));
    const now = this.clock.now();
    const delta = row.tokens_seen < 0 ? 0 : counted >= row.tokens_seen ? counted - row.tokens_seen : counted;
    const policies = this.threadPolicies(threadId);
    this.db.transaction(() => {
      if (delta > 0) for (const p of policies.length ? policies : [row.policy_id]) this.recordUsage(p, threadId, row.role, delta, now);
      if (counted !== row.tokens_seen) this.db.prepare(`UPDATE thread_tokens SET tokens_seen = ?, updated_at = ? WHERE thread_id = ?`).run(counted, now, threadId);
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

  /** How full a policy's budget is: from the account's usage windows when available, else its token budget. */
  budget(policy: ModelPolicy, now = this.clock.now(), s = this.settings()): BudgetState {
    const tokens = this.windowTokens(policy, now) / policy.window_token_budget;
    if (!policy.quota_provider) return { source: 'tokens', fallbackReason: null, utilization: tokens, quota: null, paceMaxPriority: 3, paceReason: null };
    const q = quotaView(this.db, policy.quota_provider, now, s, policy);
    if (q.state === 'ok' && q.utilization !== null) {
      // A level reached stays until usage has been clearly below it for several readings.
      // Threads started since the reading reserve inflight_reserve each, as the reading can't show them yet.
      const startedSince = (
        this.db
          .prepare(`SELECT COUNT(*) AS n FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id WHERE lp.policy_id = ? AND l.acquired_at > ?`)
          .get(policy.id, q.observedAt ?? now) as { n: number }
      ).n;
      const inflight = startedSince * s.inflight_reserve;
      const utilization = Math.max(q.utilization + inflight, levelFloor(this.db, policy));
      return { source: 'account', fallbackReason: null, utilization, inflight, quota: q, paceMaxPriority: q.paceMaxPriority, paceReason: q.paceReason };
    }
    const why = q.state === 'stale' ? `account usage last read ${Math.round((now - (q.observedAt ?? now)) / 60_000)} min ago` : `account usage unavailable (${q.error ?? 'unknown'})`;
    return { source: 'tokens', fallbackReason: `${why}; using the token budget`, utilization: tokens, quota: q, paceMaxPriority: 3, paceReason: null };
  }

  load(policy: ModelPolicy, now = this.clock.now(), s = this.settings()): ModelLoad {
    const c = this.db
      .prepare(
        `SELECT COUNT(*) AS active, COALESCE(SUM(CASE WHEN l.priority = 0 THEN 1 ELSE 0 END), 0) AS p0
         FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id WHERE lp.policy_id = ?`,
      )
      .get(policy.id) as { active: number; p0: number };
    const st = this.db.prepare(`SELECT last_launch_at, provider_hold_until FROM model_state WHERE policy_id = ?`).get(policy.id) as
      | { last_launch_at: number; provider_hold_until: number }
      | undefined;
    const b = this.budget(policy, now, s);
    return {
      active: c.active,
      activeP0: c.p0,
      utilization: b.utilization,
      msSinceLastLaunch: now - (st?.last_launch_at ?? 0),
      providerHoldMs: Math.max(0, (st?.provider_hold_until ?? 0) - now),
      paceMaxPriority: b.paceMaxPriority,
      paceReason: b.paceReason,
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
    this.db.prepare(`DELETE FROM quota_samples WHERE at < ?`).run(now - 86_400_000);
    this.db
      .prepare(
        `DELETE FROM thread_class WHERE first_seen_at < ? AND source != 'set by hand'
           AND thread_id NOT IN (SELECT thread_id FROM leases UNION SELECT thread_id FROM waiters UNION SELECT thread_id FROM resume_pending)`,
      )
      .run(cutoff);
  }
}

export function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
