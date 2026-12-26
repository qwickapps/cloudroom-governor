// Why a held thread is held, in three kinds a person acts on differently:
//  - capacity: it waits for room and starts by itself; `ahead` threads are in front of it on the same model policy
//    (threads set aside as stuck or retrying are not counted, and shown as `ignored`);
//  - retry: Cloudroom refused a switch (its turn is pending or running) once or twice; Optimus asks again at `nextAt` by itself;
//  - unverified: it asks for a lane its preset does not list and no verified, eligible preset lane exists right now (a model list could
//    not be read, or nothing eligible): held, asked again at `nextAt`, and it does not hold anyone else up;
//  - moving: Optimus has just switched its thread to the preset's model and checks again in a moment. A queued message cannot follow a
//    switch, so one that still asks for another model becomes stuck on that check; nothing here promises it recovers;
//  - stuck: it asks for a model its thread has been moved away from, or Cloudroom has refused the switch three times in a row (the
//    pending turn may be this message itself, which no retry can end): it will not start by itself and needs a resend or a pick.
import type { DB } from './schema.js';

export interface WaitInfo {
  kind: 'capacity' | 'retry' | 'unverified' | 'moving' | 'stuck';
  /** Threads in front of it on the same model policy (capacity waits only). */
  ahead: number;
  /** Earlier threads on that policy set aside as stuck or retrying, so they do not hold it up. */
  ignored: number;
  /** When a retry is asked again. */
  nextAt: number | null;
  /** How many times Cloudroom refused the switch (a refused hold). */
  refusals: number;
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
  guard_count: number | null;
  guard_stuck: number | null;
}

export function waitInfo(db: DB, staleMs: number, now: number): Map<string, WaitInfo> {
  const rows = db
    .prepare(
      `SELECT w.thread_id, w.policy_id, w.priority, w.first_seen_at, w.last_asked_at, w.stuck, g.reason AS guard_reason, g.next_at, g.count AS guard_count, g.stuck AS guard_stuck
       FROM waiters w LEFT JOIN reroute_guard g ON g.thread_id = w.thread_id
       WHERE w.thread_id NOT IN (SELECT thread_id FROM leases)`,
    )
    .all() as Row[];
  const fresh = rows.filter((r) => r.last_asked_at >= now - staleMs);
  const out = new Map<string, WaitInfo>();
  for (const r of rows) {
    if (r.stuck === 1) {
      if (r.guard_reason === 'unverified') {
        out.set(r.thread_id, { kind: 'unverified', ahead: 0, ignored: 0, nextAt: r.next_at, refusals: 0 });
        continue;
      }
      if (r.guard_reason === 'noroom') {
        // No model of its preset has room now: it waits for room like any capacity wait (and is asked again on a timer), but is not ahead of anyone on the lane it sits on.
        out.set(r.thread_id, { kind: 'capacity', ahead: 0, ignored: 0, nextAt: r.next_at, refusals: 0 });
        continue;
      }
      if (r.guard_reason === 'moved' && (r.guard_count ?? 0) <= 1 && r.guard_stuck !== 1) {
        out.set(r.thread_id, { kind: 'moving', ahead: 0, ignored: 0, nextAt: null, refusals: 0 });
        continue;
      }
      if (r.guard_reason === 'failed' && (r.guard_count ?? 0) < 3) {
        out.set(r.thread_id, { kind: 'retry', ahead: 0, ignored: 0, nextAt: r.next_at, refusals: 0 });
        continue;
      }
      const refused = r.guard_reason === 'refused';
      const repeated = refused && ((r.guard_count ?? 0) >= 3 || r.guard_stuck === 1);
      out.set(r.thread_id, refused && !repeated ? { kind: 'retry', ahead: 0, ignored: 0, nextAt: r.next_at, refusals: r.guard_count ?? 1 } : { kind: 'stuck', ahead: 0, ignored: 0, nextAt: null, refusals: refused ? (r.guard_count ?? 0) : 0 });
      continue;
    }
    const before = fresh.filter((o) => o.thread_id !== r.thread_id && o.policy_id === r.policy_id && (o.priority < r.priority || (o.priority === r.priority && o.first_seen_at < r.first_seen_at)));
    out.set(r.thread_id, { kind: 'capacity', ahead: before.filter((o) => o.stuck === 0).length, ignored: before.filter((o) => o.stuck === 1).length, nextAt: null, refusals: 0 });
  }
  return out;
}
