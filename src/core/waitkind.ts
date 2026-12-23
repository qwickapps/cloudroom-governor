// Why a held thread is held, in three kinds a person acts on differently:
//  - capacity: it waits for room and starts by itself; `ahead` threads are in front of it on the same model policy
//    (threads set aside as stuck or retrying are not counted, and shown as `ignored`);
//  - retry: Cloudroom refused a switch (its turn is pending or running); Optimus asks again at `nextAt` by itself;
//  - stuck: it asks for a model its thread has been moved away from; it will not start by itself and needs a resend or a pick.
import type { DB } from './schema.js';

export interface WaitInfo {
  kind: 'capacity' | 'retry' | 'stuck';
  /** Threads in front of it on the same model policy (capacity waits only). */
  ahead: number;
  /** Earlier threads on that policy set aside as stuck or retrying, so they do not hold it up. */
  ignored: number;
  /** When a retry is asked again. */
  nextAt: number | null;
}

interface Row {
  thread_id: string;
  policy_id: string | null;
  priority: number;
  first_seen_at: number;
  last_asked_at: number;
  stuck: number;
  guard_reason: string | null;
  next_at: number | null;
}

export function waitInfo(db: DB, staleMs: number, now: number): Map<string, WaitInfo> {
  const rows = db
    .prepare(
      `SELECT w.thread_id, w.policy_id, w.priority, w.first_seen_at, w.last_asked_at, w.stuck, g.reason AS guard_reason, g.next_at
       FROM waiters w LEFT JOIN reroute_guard g ON g.thread_id = w.thread_id
       WHERE w.thread_id NOT IN (SELECT thread_id FROM leases)`,
    )
    .all() as Row[];
  const fresh = rows.filter((r) => r.last_asked_at >= now - staleMs);
  const out = new Map<string, WaitInfo>();
  for (const r of rows) {
    if (r.stuck === 1) {
      out.set(r.thread_id, r.guard_reason === 'refused' ? { kind: 'retry', ahead: 0, ignored: 0, nextAt: r.next_at } : { kind: 'stuck', ahead: 0, ignored: 0, nextAt: null });
      continue;
    }
    const before = fresh.filter((o) => o.thread_id !== r.thread_id && o.policy_id === r.policy_id && (o.priority < r.priority || (o.priority === r.priority && o.first_seen_at < r.first_seen_at)));
    out.set(r.thread_id, { kind: 'capacity', ahead: before.filter((o) => o.stuck === 0).length, ignored: before.filter((o) => o.stuck === 1).length, nextAt: null });
  }
  return out;
}
