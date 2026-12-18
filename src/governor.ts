import crypto from 'node:crypto';
import { admit, backoffMs } from './admission.js';
import type { Clock } from './clock.js';
import { systemClock } from './clock.js';
import type { DB } from './db.js';
import { getPolicy, listPolicies } from './policies.js';
import type { LiveThread, RoomCli } from './room-cli.js';
import { RoomCliError } from './room-cli.js';
import { getSettings, type GovernorSettings } from './settings.js';
import {
  P0_ROLES,
  ROLES,
  type DispatchRequest,
  type EventKind,
  type LeaseRow,
  type ModelPolicy,
  type Priority,
  type QueueRow,
} from './types.js';

export class EnqueueError extends Error {}

export interface TickReport {
  dispatched: { queueId: string; modelId: string; priority: number; threadId: string }[];
  failed: { queueId: string; modelId: string; error: string; willRetry: boolean }[];
  preempted: { threadId: string; modelId: string; priority: number; forQueueId: string }[];
  held: Record<string, string | null>;
}

/** Tag written into every spawned thread's title so orphaned spawns can be matched after a crash. */
export function govTag(queueId: string): string {
  return `[gov:${queueId.slice(0, 8)}]`;
}

const RESUME_PREFIX = '[RESUMED AFTER P0 PREEMPTION';

export class UsageGovernor {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    readonly db: DB,
    readonly roomCli: RoomCli,
    readonly clock: Clock = systemClock,
  ) {}

  settings(): GovernorSettings {
    return getSettings(this.db);
  }

  /** Validate and queue a request. Dispatch happens on the next tick. */
  enqueue(req: DispatchRequest): { queueId: string; status: 'queued'; position: number } {
    const policy = getPolicy(this.db, req.modelId);
    if (!policy) throw new EnqueueError(`no policy for model "${req.modelId}"; add one with \`cloudroom-governor policy set\``);
    if (![0, 1, 2, 3].includes(req.priority)) throw new EnqueueError('priority must be 0, 1, 2 or 3');
    if (!ROLES.includes(req.role)) throw new EnqueueError(`role must be one of ${ROLES.join(', ')}`);
    if (req.priority === 0 && !P0_ROLES.includes(req.role))
      throw new EnqueueError(`priority 0 is reserved for roles ${P0_ROLES.join(' and ')}`);
    if (!req.projectId?.trim()) throw new EnqueueError('project is required');
    if (!req.prompt?.trim()) throw new EnqueueError('prompt is required');
    const machine = req.machine ?? 'local';
    if (machine !== 'local' && machine !== 'cloud') throw new EnqueueError('machine must be local or cloud');

    const queueId = crypto.randomUUID();
    const now = this.clock.now();
    this.db
      .prepare(
        `INSERT INTO dispatch_queue
          (queue_id, project_id, machine, provider, model_id, priority, role, parent_thread_id, title, prompt,
           enqueued_at, not_before)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        queueId,
        req.projectId,
        machine,
        req.provider || policy.provider,
        req.modelId,
        req.priority,
        req.role,
        req.parentThreadId ?? null,
        req.title ?? null,
        req.prompt,
        now,
        now,
      );
    this.event('enqueued', { model_id: req.modelId, queue_id: queueId, priority: req.priority });
    const position = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM dispatch_queue
           WHERE model_id = ? AND status = 'queued' AND (priority < ? OR (priority = ? AND enqueued_at <= ?))`,
        )
        .get(req.modelId, req.priority, req.priority, now) as { n: number }
    ).n;
    return { queueId, status: 'queued', position };
  }

  cancel(queueId: string): boolean {
    const row = this.db.prepare(`SELECT * FROM dispatch_queue WHERE queue_id = ?`).get(queueId) as QueueRow | undefined;
    if (!row || row.status !== 'queued') return false;
    this.db.prepare(`UPDATE dispatch_queue SET status = 'cancelled' WHERE queue_id = ?`).run(queueId);
    this.event('cancelled', { model_id: row.model_id, queue_id: queueId, priority: row.priority });
    return true;
  }

  /** Record tokens used by a thread (used by the reconciler, and by `usage record` for manual feeds). */
  recordUsage(modelId: string, threadId: string, role: string, tokens: number): void {
    if (!(tokens > 0)) return;
    this.db
      .prepare(`INSERT INTO usage_ledger (model_id, thread_id, role, tokens_used, recorded_at) VALUES (?, ?, ?, ?, ?)`)
      .run(modelId, threadId, role, Math.round(tokens), this.clock.now());
  }

  windowTokens(policy: ModelPolicy, now = this.clock.now()): number {
    return (
      this.db
        .prepare(`SELECT COALESCE(SUM(tokens_used), 0) AS total FROM usage_ledger WHERE model_id = ? AND recorded_at >= ?`)
        .get(policy.model_id, now - policy.window_seconds * 1000) as { total: number }
    ).total;
  }

  /**
   * One scheduling pass over every enabled model. Passes are serialized: a tick started
   * while another runs waits for it, so two ticks can never admit the same slot.
   */
  tick(): Promise<TickReport> {
    const run = this.chain.then(() => this.tickOnce());
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async tickOnce(): Promise<TickReport> {
    const report: TickReport = { dispatched: [], failed: [], preempted: [], held: {} };
    for (const policy of listPolicies(this.db, { enabledOnly: true })) {
      await this.tickModel(policy, report);
    }
    return report;
  }

  private load(policy: ModelPolicy) {
    const now = this.clock.now();
    const counts = this.db
      .prepare(
        `SELECT COUNT(*) AS active, COALESCE(SUM(CASE WHEN priority = 0 THEN 1 ELSE 0 END), 0) AS p0
         FROM active_leases WHERE model_id = ? AND status IN ('starting', 'running')`,
      )
      .get(policy.model_id) as { active: number; p0: number };
    const last = this.db.prepare(`SELECT last_launch_at FROM model_state WHERE model_id = ?`).get(policy.model_id) as
      | { last_launch_at: number }
      | undefined;
    return {
      active: counts.active,
      activeP0: counts.p0,
      utilization: this.windowTokens(policy, now) / policy.window_token_budget,
      msSinceLastLaunch: now - (last?.last_launch_at ?? 0),
    };
  }

  private nextTask(modelId: string, maxPriority: number): QueueRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM dispatch_queue
         WHERE model_id = ? AND status = 'queued' AND priority <= ? AND not_before <= ?
         ORDER BY priority ASC, enqueued_at ASC, (resumed_from_thread IS NULL) ASC, rowid ASC
         LIMIT 1`,
      )
      .get(modelId, maxPriority, this.clock.now()) as QueueRow | undefined;
  }

  private async tickModel(policy: ModelPolicy, report: TickReport): Promise<void> {
    const settings = this.settings();
    // Bounded loop: P0 tasks skip pacing, so several may start in one pass.
    for (let i = 0; i < policy.max_concurrent + 4; i++) {
      const load = this.load(policy);
      const adm = admit(policy, load);
      report.held[policy.model_id] = adm.holdReason;

      let task: QueueRow | undefined;
      if (adm.maxNonP0Priority >= 0) task = this.nextTask(policy.model_id, adm.maxNonP0Priority);
      else if (adm.p0) task = this.nextTask(policy.model_id, 0);

      if (!task) {
        // A P0 is waiting, no slot is free, and the budget still allows P0: preempt.
        const waitingP0 = this.nextTask(policy.model_id, 0);
        const budgetAllowsP0 = load.utilization < policy.hard_stop_pct;
        if (waitingP0 && !adm.p0 && budgetAllowsP0 && settings.preemption_enabled) {
          const victim = await this.preempt(policy, settings, waitingP0.queue_id);
          if (victim) {
            report.preempted.push({ threadId: victim.thread_id!, modelId: policy.model_id, priority: victim.priority, forQueueId: waitingP0.queue_id });
            continue;
          }
        }
        return;
      }
      const ok = await this.dispatch(task, policy, settings, report);
      if (!ok) return; // don't hammer a failing model in the same pass
    }
  }

  /**
   * Stop the newest lowest-priority preemptible thread and re-queue its work.
   * The re-queued task keeps its original enqueue time, so it goes back to the front of its tier.
   */
  private async preempt(policy: ModelPolicy, settings: GovernorSettings, forQueueId: string): Promise<LeaseRow | null> {
    const victim = this.db
      .prepare(
        `SELECT * FROM active_leases
         WHERE model_id = ? AND status = 'running' AND thread_id IS NOT NULL AND priority >= ?
         ORDER BY priority DESC, acquired_at DESC
         LIMIT 1`,
      )
      .get(policy.model_id, settings.preemptible_min_priority) as LeaseRow | undefined;
    if (!victim) return null;

    let stopError: string | null = null;
    try {
      await this.roomCli.stopThread(victim.thread_id!);
    } catch (err) {
      // The thread may already have exited; the reconciler releases it if so.
      stopError = errMsg(err);
    }
    const now = this.clock.now();
    const prompt = victim.prompt.startsWith(RESUME_PREFIX)
      ? victim.prompt
      : `${RESUME_PREFIX} - previous thread ${victim.thread_id}] ${victim.prompt}`;
    this.db.transaction(() => {
      this.db
        .prepare(`UPDATE active_leases SET status = 'preempted', released_at = ?, release_reason = ?, heartbeat_at = ? WHERE lease_id = ?`)
        .run(now, `preempted for ${forQueueId}`, now, victim.lease_id);
      this.db
        .prepare(
          `INSERT INTO dispatch_queue
            (queue_id, project_id, machine, provider, model_id, priority, role, parent_thread_id, title, prompt,
             enqueued_at, not_before, resumed_from_thread)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          victim.project_id,
          victim.machine,
          victim.provider,
          victim.model_id,
          victim.priority,
          victim.role,
          victim.parent_thread_id,
          victim.title,
          prompt,
          victim.enqueued_at,
          now + settings.resume_delay_ms,
          victim.thread_id,
        );
    })();
    this.event('preempted', {
      model_id: policy.model_id,
      lease_id: victim.lease_id,
      thread_id: victim.thread_id,
      priority: victim.priority,
      queue_id: forQueueId,
      detail: stopError ? `stop failed: ${stopError}` : null,
    });
    return victim;
  }

  private async dispatch(task: QueueRow, policy: ModelPolicy, settings: GovernorSettings, report: TickReport): Promise<boolean> {
    const now = this.clock.now();
    const leaseId = crypto.randomUUID();
    const title = `${govTag(task.queue_id)} ${task.title ?? firstWords(task.prompt)}`;

    // Take the slot before calling room-cli, so the lease counts while spawn is in flight.
    this.db.transaction(() => {
      this.db.prepare(`UPDATE dispatch_queue SET status = 'dispatching', attempts = attempts + 1 WHERE queue_id = ?`).run(task.queue_id);
      this.db
        .prepare(
          `INSERT INTO active_leases
            (lease_id, queue_id, thread_id, model_id, priority, role, project_id, machine, provider, title, prompt,
             parent_thread_id, enqueued_at, acquired_at, heartbeat_at, status)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting')`,
        )
        .run(
          leaseId, task.queue_id, task.model_id, task.priority, task.role, task.project_id, task.machine,
          task.provider, task.title, task.prompt, task.parent_thread_id, task.enqueued_at, now, now,
        );
      this.db
        .prepare(`INSERT INTO model_state (model_id, last_launch_at) VALUES (?, ?)
                  ON CONFLICT(model_id) DO UPDATE SET last_launch_at = excluded.last_launch_at`)
        .run(task.model_id, now);
    })();

    try {
      const { threadId } = await this.roomCli.spawn({
        projectId: task.project_id,
        provider: task.provider,
        model: policy.cli_model || policy.model_id,
        title,
        prompt: task.prompt,
        machine: task.machine,
        parentThreadId: task.parent_thread_id,
      });
      const t = this.clock.now();
      this.db.transaction(() => {
        this.db
          .prepare(`UPDATE active_leases SET thread_id = ?, status = 'running', heartbeat_at = ? WHERE lease_id = ?`)
          .run(threadId, t, leaseId);
        this.db
          .prepare(`UPDATE dispatch_queue SET status = 'dispatched', dispatched_at = ?, thread_id = ?, last_error = NULL WHERE queue_id = ?`)
          .run(t, threadId, task.queue_id);
      })();
      this.event('dispatched', { model_id: task.model_id, queue_id: task.queue_id, lease_id: leaseId, thread_id: threadId, priority: task.priority });
      report.dispatched.push({ queueId: task.queue_id, modelId: task.model_id, priority: task.priority, threadId });
      return true;
    } catch (err) {
      const message = errMsg(err);
      const rateLimited = err instanceof RoomCliError && err.rateLimited;
      const attempts = task.attempts + 1;
      const giveUp = attempts >= settings.max_spawn_attempts;
      const delay = backoffMs(attempts, rateLimited ? settings.rate_limit_backoff_ms : settings.spawn_backoff_ms, settings.max_backoff_ms);
      const t = this.clock.now();
      this.db.transaction(() => {
        this.db.prepare(`DELETE FROM active_leases WHERE lease_id = ?`).run(leaseId);
        this.db
          .prepare(`UPDATE dispatch_queue SET status = ?, not_before = ?, last_error = ? WHERE queue_id = ?`)
          .run(giveUp ? 'failed' : 'queued', t + delay, message.slice(0, 2000), task.queue_id);
      })();
      this.event(giveUp ? 'gave_up' : 'spawn_failed', {
        model_id: task.model_id,
        queue_id: task.queue_id,
        priority: task.priority,
        detail: `${rateLimited ? 'rate limited; ' : ''}attempt ${attempts}: ${message}`.slice(0, 2000),
      });
      report.failed.push({ queueId: task.queue_id, modelId: task.model_id, error: message, willRetry: !giveUp });
      return false;
    }
  }

  /**
   * After a crash, leases stuck in 'starting' may or may not have a thread. Match them to live
   * threads by the [gov:xxxx] title tag; re-queue the ones with no thread.
   */
  recoverOrphans(live: LiveThread[]): number {
    const orphans = this.db.prepare(`SELECT * FROM active_leases WHERE status = 'starting'`).all() as LeaseRow[];
    const now = this.clock.now();
    for (const lease of orphans) {
      const tag = govTag(lease.queue_id);
      const match = live.find((t) => t.title?.includes(tag));
      this.db.transaction(() => {
        if (match) {
          this.db.prepare(`UPDATE active_leases SET thread_id = ?, status = 'running', heartbeat_at = ? WHERE lease_id = ?`).run(match.id, now, lease.lease_id);
          this.db.prepare(`UPDATE dispatch_queue SET status = 'dispatched', dispatched_at = ?, thread_id = ? WHERE queue_id = ?`).run(now, match.id, lease.queue_id);
        } else {
          this.db.prepare(`DELETE FROM active_leases WHERE lease_id = ?`).run(lease.lease_id);
          this.db.prepare(`UPDATE dispatch_queue SET status = 'queued' WHERE queue_id = ? AND status = 'dispatching'`).run(lease.queue_id);
        }
      })();
      this.event('recovered', {
        model_id: lease.model_id,
        queue_id: lease.queue_id,
        lease_id: lease.lease_id,
        thread_id: match?.id ?? null,
        priority: lease.priority,
        detail: match ? 'matched a live thread' : 're-queued',
      });
    }
    // Queue rows stuck in 'dispatching' with no lease at all.
    this.db
      .prepare(
        `UPDATE dispatch_queue SET status = 'queued'
         WHERE status = 'dispatching' AND queue_id NOT IN (SELECT queue_id FROM active_leases)`,
      )
      .run();
    return orphans.length;
  }

  event(
    kind: EventKind,
    f: Partial<{ model_id: string | null; queue_id: string | null; lease_id: string | null; thread_id: string | null; priority: number | null; detail: string | null }>,
  ): void {
    this.db
      .prepare(
        `INSERT INTO governor_events (at, kind, model_id, queue_id, lease_id, thread_id, priority, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(this.clock.now(), kind, f.model_id ?? null, f.queue_id ?? null, f.lease_id ?? null, f.thread_id ?? null, f.priority ?? null, f.detail ?? null);
  }

  /** Delete ledger and event rows older than the retention period, and finished queue rows. */
  prune(): void {
    const cutoff = this.clock.now() - this.settings().retention_days * 86_400_000;
    const maxWindow = (this.db.prepare(`SELECT COALESCE(MAX(window_seconds), 0) AS w FROM model_policies`).get() as { w: number }).w * 1000;
    const ledgerCutoff = Math.min(cutoff, this.clock.now() - maxWindow);
    this.db.prepare(`DELETE FROM usage_ledger WHERE recorded_at < ?`).run(ledgerCutoff);
    this.db.prepare(`DELETE FROM governor_events WHERE at < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM dispatch_queue WHERE status IN ('dispatched','cancelled','failed') AND enqueued_at < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM active_leases WHERE status IN ('released','preempted','failed') AND usage_final = 1 AND acquired_at < ?`).run(cutoff);
  }
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function firstWords(s: string, n = 8): string {
  const w = s.replace(/\s+/g, ' ').trim().split(' ').slice(0, n).join(' ');
  return w.length > 60 ? `${w.slice(0, 57)}...` : w;
}

export type { Priority };
