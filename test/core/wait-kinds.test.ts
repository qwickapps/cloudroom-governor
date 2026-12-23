// The three holds a person acts on differently, from the stored state alone: waiting for room (starts by itself, with how many
// are ahead), a refused switch Optimus asks again (not stuck), and a message that asks for a model its thread left (stuck).
// Sanitized: generic ids, no thread content.
import { describe, expect, it } from 'vitest';
import { heldLine } from '../../src/ui/Threads.js';
import { waitInfo } from '../../src/core/waitkind.js';
import { setup } from '../helpers.js';

const NOW = 10_000_000;
function put(w: ReturnType<typeof setup>, id: string, o: { priority?: number; first?: number; stuck?: boolean; guard?: 'refused' | 'moved'; nextAt?: number; stale?: boolean; count?: number }) {
  w.db.prepare(`INSERT INTO waiters (thread_id, policy_id, priority, role, first_seen_at, last_asked_at, reason, stuck) VALUES (?, 'claude', ?, 'worker', ?, ?, 'r', ?)`).run(id, o.priority ?? 2, o.first ?? NOW - 1000, o.stale ? 0 : NOW, o.stuck ? 1 : 0);
  if (o.guard) w.db.prepare(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES (?, 't:m', ?, 0, 0, 0, ?, ?)`).run(id, o.count ?? 1, o.guard, o.nextAt ?? null);
}

describe('what kind of hold a waiting thread is in', () => {
  it('tells a capacity wait, a refused switch being retried and a stuck message apart, and counts who is ahead', () => {
    const w = setup({ seed: false });
    put(w, 'stuck-1', { first: NOW - 9000, stuck: true, guard: 'moved', count: 2 });
    put(w, 'stuck-2', { first: NOW - 8000, stuck: true, guard: 'moved', count: 2 });
    put(w, 'just-moved', { first: NOW - 9500, stuck: true, guard: 'moved', count: 1 });
    put(w, 'retry-1', { first: NOW - 7000, stuck: true, guard: 'refused', nextAt: NOW + 5000 });
    put(w, 'ahead-1', { first: NOW - 6000 });
    put(w, 'gone', { first: NOW - 5000, stale: true });
    put(w, 'reviewer', { first: NOW - 100 });
    const info = waitInfo(w.db, 60_000, NOW);
    expect(info.get('stuck-1')).toMatchObject({ kind: 'stuck' });
    expect(info.get('just-moved')).toMatchObject({ kind: 'moving' }); // a normal switch, not a problem
    expect(info.get('retry-1')).toMatchObject({ kind: 'retry', nextAt: NOW + 5000, refusals: 1 });
    // Refused three times: the pending turn may be the message itself, so retrying cannot end it.
    put(w, 'refused-3', { first: NOW - 4000, stuck: true, guard: 'refused', nextAt: NOW + 5000, count: 3 });
    expect(waitInfo(w.db, 60_000, NOW).get('refused-3')).toMatchObject({ kind: 'stuck', refusals: 3 });
    // The reviewer: one real thread ahead, four set aside (two stuck, one retrying, one just switched) and not counted, a stale one ignored.
    expect(info.get('reviewer')).toMatchObject({ kind: 'capacity', ahead: 1, ignored: 4 });
    // A more urgent waiter is ahead of an earlier, less urgent one.
    put(w, 'urgent', { priority: 1, first: NOW - 10 });
    expect(waitInfo(w.db, 60_000, NOW).get('reviewer')).toMatchObject({ ahead: 2 });
  });

  it('the page words say so: waiting for room with who is ahead, a retry with when, stuck as stuck', () => {
    const base = { governed: 'waiting', since: NOW - 3 * 3_600_000, provider: 'claude-code', model: 'claude-opus-5-6' };
    expect(heldLine({ ...base, ahead: 1, ignored: 3 }, NOW)).toMatch(/^Waiting 3 h for room on .*, 1 thread ahead \(3 stuck, not counted\)$/);
    expect(heldLine({ ...base, ahead: 0, ignored: 0 }, NOW)).not.toMatch(/ahead/);
    expect(heldLine({ ...base, stuck: true, refusals: 3 }, NOW)).toMatch(/^Switch refused 3 times over 3 h: the pending turn may be this message itself, so it will not start by itself$/);
    expect(heldLine({ ...base, retry: true, retryAt: Date.UTC(2026, 11, 23, 20, 5) }, NOW)).toMatch(/^Switch refused for 3 h: asking again at 20:05 UTC$/);
    expect(heldLine({ ...base, stuck: true }, NOW)).toMatch(/^Stuck for 3 h, not waiting for room: it will not start by itself$/);
  });
});
