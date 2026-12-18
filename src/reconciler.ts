import type { UsageGovernor } from './governor.js';
import type { LiveThread } from './room-cli.js';
import type { LeaseRow } from './types.js';

export interface ReconcileReport {
  checked: number;
  released: { threadId: string; reason: string }[];
  tokensRecorded: number;
  missing: string[];
}

/**
 * Sync leases with Cloudroom's live thread list: release finished threads and record
 * token deltas into usage_ledger.
 *
 * Changes from the spec's sample (docs/DEVIATIONS.md):
 *  - If `thread list` fails, nothing is released (the spec would throw before the loop, which
 *    is fine, but a parse of a partial list would release everything). A thread missing from
 *    the list is released only after `missing_grace_ms`.
 *  - Preempted leases keep being reconciled until their thread is gone, so the tokens a
 *    preempted thread used before it stopped still count against the budget.
 *  - tokens_seen tracks the cumulative total already recorded (the spec reused
 *    estimated_tokens for this). A counter that goes backwards resets the baseline.
 */
export async function reconcileLeases(gov: UsageGovernor, live?: LiveThread[]): Promise<ReconcileReport> {
  const { db, clock } = gov;
  const settings = gov.settings();
  const leases = db
    .prepare(`SELECT * FROM active_leases WHERE thread_id IS NOT NULL AND (status = 'running' OR (status = 'preempted' AND usage_final = 0))`)
    .all() as LeaseRow[];
  const report: ReconcileReport = { checked: leases.length, released: [], tokensRecorded: 0, missing: [] };
  if (leases.length === 0) return report;

  const threads = live ?? (await gov.roomCli.listThreads());
  const byId = new Map(threads.map((t) => [t.id, t]));
  const terminal = new Set(settings.terminal_statuses.map((s) => s.toLowerCase()));
  const now = clock.now();

  for (const lease of leases) {
    const t = byId.get(lease.thread_id!);
    db.transaction(() => {
      if (t) {
        if (t.totalTokens !== null) {
          if (t.totalTokens > lease.tokens_seen) {
            const delta = t.totalTokens - lease.tokens_seen;
            gov.recordUsage(lease.model_id, lease.thread_id!, lease.role, delta);
            report.tokensRecorded += delta;
          }
          if (t.totalTokens !== lease.tokens_seen) {
            db.prepare(`UPDATE active_leases SET tokens_seen = ? WHERE lease_id = ?`).run(t.totalTokens, lease.lease_id);
          }
        }
        const isTerminal = t.status !== null && terminal.has(t.status.toLowerCase());
        if (lease.status === 'running') {
          if (isTerminal) release(lease, `thread ${t.status}`);
          else db.prepare(`UPDATE active_leases SET heartbeat_at = ?, missing_since = NULL WHERE lease_id = ?`).run(now, lease.lease_id);
        } else if (isTerminal) {
          db.prepare(`UPDATE active_leases SET usage_final = 1 WHERE lease_id = ?`).run(lease.lease_id);
        }
      } else {
        report.missing.push(lease.thread_id!);
        if (lease.missing_since === null) {
          db.prepare(`UPDATE active_leases SET missing_since = ? WHERE lease_id = ?`).run(now, lease.lease_id);
          if (settings.missing_grace_ms === 0) finishMissing(lease);
        } else if (now - lease.missing_since >= settings.missing_grace_ms) {
          finishMissing(lease);
        }
      }
    })();
  }
  return report;

  function finishMissing(lease: LeaseRow) {
    if (lease.status === 'running') release(lease, 'thread no longer listed');
    else db.prepare(`UPDATE active_leases SET usage_final = 1 WHERE lease_id = ?`).run(lease.lease_id);
  }

  function release(lease: LeaseRow, reason: string) {
    db.prepare(
      `UPDATE active_leases SET status = 'released', released_at = ?, release_reason = ?, heartbeat_at = ?, usage_final = 1 WHERE lease_id = ?`,
    ).run(now, reason, now, lease.lease_id);
    gov.event('released', { model_id: lease.model_id, lease_id: lease.lease_id, thread_id: lease.thread_id, priority: lease.priority, detail: reason });
    report.released.push({ threadId: lease.thread_id!, reason });
  }
}
