// The governor's log: every decision and change it records, filtered and paged for the page and
// the CLI. Pages go back in time by event id; a live view asks for what came after its newest row.

import type { DB } from './schema.js';
import type { EventKind, GovernorEvent } from './types.js';

/** Event kinds grouped the way the page filters them. */
export const LOG_GROUPS: Record<string, { name: string; kinds: EventKind[] }> = {
  starts: { name: 'Starts', kinds: ['admitted', 'released'] },
  waits: { name: 'Waits', kinds: ['held'] },
  moves: { name: 'Model moves', kinds: ['rerouted', 'reroute_stuck', 'returned', 'reroute_failed', 'no_lane', 'moved_by_hand', 'lane_manual'] },
  stops: { name: 'Stops', kinds: ['preempted', 'resumed', 'hard_stop', 'stop_failed', 'resume_failed', 'resume_deferred'] },
  limits: { name: 'Limits', kinds: ['rate_limited', 'quota_unavailable', 'quota_paused'] },
  retries: { name: 'Retries', kinds: ['retry_scheduled', 'recovery_escalated', 'context_give_up'] },
  stalls: { name: 'Stalls', kinds: ['stall_restarted', 'stall_escalated', 'stall_left', 'director_stalled'] },
  outages: { name: 'Outages', kinds: ['lane_closed', 'provider_down', 'provider_up', 'host_busy', 'host_ok'] },
  changes: {
    name: 'Changes',
    kinds: [
      'policy_updated',
      'policy_deleted',
      'settings_updated',
      'priority_set',
      'preset_set',
      'preset_updated',
      'auto_policy',
      'change_proposed',
      'change_applied',
      'change_undone',
      'change_discarded',
    ],
  },
  reservations: { name: 'Reservations', kinds: ['reserved', 'reserve_released'] },
};

export interface LogQuery {
  /** Group ids from LOG_GROUPS; empty or absent: every kind. */
  groups?: string[];
  threadId?: string;
  policyId?: string;
  /** Words to find in the detail, the thread's title or the kind. */
  text?: string;
  /** Only events at or after this time (ms). */
  since?: number;
  /** A page older than this event id. */
  before?: number;
  /** Only events newer than this id, oldest first (the live view). */
  after?: number;
  limit?: number;
}

export interface LogRow extends GovernorEvent {
  title: string | null;
}

export interface LogPage {
  events: LogRow[];
  /** Pass as `before` for the next older page; null at the oldest. */
  nextBefore: number | null;
  /** How many events match the filters in all (capped at 10000). */
  total: number;
  newestId: number | null;
}

export function kindsFor(groups: string[] | undefined): EventKind[] | null {
  if (!groups?.length) return null;
  const out = new Set<EventKind>();
  for (const g of groups) for (const k of LOG_GROUPS[g]?.kinds ?? []) out.add(k);
  return [...out];
}

export function queryLogs(db: DB, q: LogQuery): LogPage {
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 50), 1), 200);
  const where: string[] = [];
  const args: unknown[] = [];
  const kinds = kindsFor(q.groups);
  if (kinds) {
    if (!kinds.length) return { events: [], nextBefore: null, total: 0, newestId: null };
    where.push(`e.kind IN (${kinds.map(() => '?').join(',')})`);
    args.push(...kinds);
  }
  if (q.threadId) {
    where.push('e.thread_id = ?');
    args.push(q.threadId);
  }
  if (q.policyId) {
    where.push('e.policy_id = ?');
    args.push(q.policyId);
  }
  if (q.since) {
    where.push('e.at >= ?');
    args.push(q.since);
  }
  const text = q.text?.trim();
  if (text) {
    const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(`(e.detail LIKE ? ESCAPE '\\' OR c.title LIKE ? ESCAPE '\\' OR e.kind LIKE ? ESCAPE '\\' OR e.thread_id = ?)`);
    args.push(like, like, like, text);
  }
  const base = `FROM governor_events e LEFT JOIN thread_class c ON c.thread_id = e.thread_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 ${base} LIMIT 10000)`).get(...args) as { n: number }).n;
  const newest = (db.prepare(`SELECT MAX(e.id) AS id ${base}`).get(...args) as { id: number | null }).id;
  let rows: LogRow[];
  if (q.after !== undefined) {
    rows = db
      .prepare(`SELECT e.*, c.title AS title ${base} ${where.length ? 'AND' : 'WHERE'} e.id > ? ORDER BY e.id ASC LIMIT ?`)
      .all(...args, q.after, limit) as LogRow[];
    return { events: rows.reverse(), nextBefore: null, total, newestId: newest };
  }
  const page = q.before !== undefined ? `${where.length ? 'AND' : 'WHERE'} e.id < ?` : '';
  rows = db
    .prepare(`SELECT e.*, c.title AS title ${base} ${page} ORDER BY e.id DESC LIMIT ?`)
    .all(...args, ...(q.before !== undefined ? [q.before] : []), limit + 1) as LogRow[];
  const more = rows.length > limit;
  rows = rows.slice(0, limit);
  return { events: rows, nextBefore: more && rows.length ? rows[rows.length - 1]!.id : null, total, newestId: newest };
}
