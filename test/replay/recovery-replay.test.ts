// Recovery replay: failures, outages and stalls across many threads, step by step on a fake
// clock, through the real GovernorCore and a Cloudroom stand-in (RecoveryWorld in sim.ts) whose
// queue, stops and events behave as Cloudroom's are documented to. Each scenario asserts what
// happened end to end; after every step the world also checks its invariants (slots within caps,
// one lease per running turn and none without one, no agent turn on a provider held as down or
// beside another turn's one try, no request retried twice, retries and restarts within the storm
// limit, events matching recovery_attempts), and at the end no attempt is left half-handled.
import { beforeAll, describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { RecoveryWorld, seeded, TICK, type Outcome, type WorldThreadSpec, type WorldTurn } from './sim.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Minutes since the world started. */
const mins = (w: RecoveryWorld, t: number) => (t - w.start) / MIN;

/** The world's books balance: no invariant broken at any step, nothing left half-handled. */
function balanced(w: RecoveryWorld) {
  expect(w.steps).toBeGreaterThan(0);
  expect(w.violations).toEqual([]);
  expect(w.unfinished()).toEqual([]);
  expect(w.bookMismatches()).toEqual([]);
}

/** A turn that makes progress every step and ends after `n` steps. */
const work = (turn: WorldTurn, n = 4): Outcome => (turn.steps >= n ? { kind: 'done' } : { kind: 'progress' });

const qwen = (id: string, over: Partial<WorldThreadSpec> = {}): WorldThreadSpec => ({ id, kind: 'agent', provider: 'opencode', model: 'qwen3-coder-30b', ...over });
const claude = (id: string, over: Partial<WorldThreadSpec> = {}): WorldThreadSpec => ({ id, kind: 'agent', provider: 'claude-code', model: 'opus', ...over });
const codex = (id: string, over: Partial<WorldThreadSpec> = {}): WorldThreadSpec => ({ id, kind: 'agent', provider: 'codex', model: 'gpt-5', ...over });

describe('a network blip storm: 20 agents, connection failures twice in two hours', () => {
  // Twenty busy subagents on local Qwen (18 shared slots, 2 kept for P0, no launch pacing so they
  // all fail together). Every turn on the provider fails with connection-failed during two blips:
  // minutes 5 to 15 and 75 to 80. Each turn.failed is delivered three times: twice at once and
  // once more a step later, after its retry may already be queued.
  const inBlip = (m: number) => (m >= 5 && m < 15) || (m >= 75 && m < 80);
  let w: RecoveryWorld;

  beforeAll(async () => {
    const specs: WorldThreadSpec[] = [];
    for (let i = 1; i <= 20; i++) specs.push(qwen(`a${String(i).padStart(2, '0')}`, { busy: true }));
    w = new RecoveryWorld(specs);
    upsertPolicy(w.db, { id: 'local-qwen', max_concurrent: 20, reserved_slots: 2, min_launch_interval_ms: 0, window_token_budget: 100_000_000 }, w.start);
    w.behave = (_t, turn, world) =>
      inBlip(mins(world, world.now)) ? { kind: 'fail', category: 'connection-failed', copies: 2, lateCopy: true } : work(turn);
    await w.runMinutes(120);
  }, 120_000);

  it('keeps its books at every step', () => balanced(w));

  it('handles each failed request once, however often turn.failed arrives', () => {
    expect(w.failures.length).toBeGreaterThan(20);
    expect(w.turnFailedCalls).toHaveLength(3 * w.failures.length);
    const rows = w.attempts();
    expect(rows.map((r) => r.request_id).sort()).toEqual(w.failures.map((f) => f.requestId).sort());
    expect(new Set(w.retries.map((r) => r.turnRequestId)).size).toBe(w.retries.length);
  });

  it('caps retries per policy per hour at the storm limit, and the cap opens again after the hour', () => {
    const blipA = w.failures.filter((f) => mins(w, f.at) < 60);
    const blipB = w.failures.filter((f) => mins(w, f.at) >= 60);
    const retried = (fs: typeof blipA) => fs.filter((f) => w.retries.some((r) => r.turnRequestId === f.requestId)).length;
    // More failed than the limit in each blip: 12 were retried, every other one went to a person.
    for (const fs of [blipA, blipB]) {
      expect(fs.length).toBeGreaterThan(12);
      expect(retried(fs)).toBe(12);
    }
    const escalated = w.events('recovery_escalated');
    expect(escalated).toHaveLength(w.failures.length - 24);
    for (const e of escalated) expect(e.detail).toMatch(/^not retried: 12 retries and restarts on local-qwen in the last hour \(limit 12\); the provider failed \(connection-failed\)$/);
    // An escalated thread is left alone: nothing ran on it again.
    for (const e of escalated) expect(w.starts.filter((s) => s.threadId === e.thread_id && s.at > e.at)).toEqual([]);
  });

  it('backs off each retry by 30 s doubling, ±20% jitter, and never runs one before then', () => {
    const rows = w.attempts(`action = 'retry'`);
    expect(rows).toHaveLength(24);
    for (const r of rows) {
      const base = 30_000 * 2 ** (r.attempt - 1);
      expect(r.due_at! - r.at).toBeGreaterThanOrEqual(0.8 * base);
      expect(r.due_at! - r.at).toBeLessThanOrEqual(1.2 * base);
    }
    // The jitter spreads them: threads that failed together don't come back together.
    expect(new Set(rows.map((r) => r.due_at)).size).toBeGreaterThan(12);
    for (const r of w.retries) {
      const start = w.starts.find((s) => s.requestId === r.queuedAs);
      if (start) expect(start.at).toBeGreaterThanOrEqual(r.sendAt);
    }
  });

  it('marks the provider down in each blip, holds the retries until it works, then everyone left works again', () => {
    expect(w.events('provider_down').map((e) => e.detail)).toEqual([
      expect.stringMatching(/^opencode: 3 failures in a row \(connection-failed\).* 5 min$/),
      expect.stringMatching(/^opencode: failed again after a pause \(connection-failed\).* 10 min$/),
      expect.stringMatching(/^opencode: 3 failures in a row \(connection-failed\).* 5 min$/),
    ]);
    expect(w.events('provider_up')).toHaveLength(2);
    // No retry started while the provider was down (also an invariant at every step).
    expect(w.starts.filter((s) => s.down)).toEqual([]);
    const escalated = new Set(w.events('recovery_escalated').map((e) => e.thread_id));
    for (const t of w.threads.values()) {
      if (escalated.has(t.id)) continue;
      expect(w.starts.some((s) => s.threadId === t.id && mins(w, s.at) > 82), t.id).toBe(true);
    }
  });
});

describe('a provider outage, then recovery', () => {
  // Claude Code: four movable subagents, two pinned to it, and a person. Every turn on Claude
  // Code fails with connection-failed from minute 10 to minute 18. Codex is its fallback lane.
  // Launch pacing as seeded (one Claude Code start per 5 s).
  let w: RecoveryWorld;
  const outage = (m: number) => m >= 10 && m < 18;

  beforeAll(async () => {
    w = new RecoveryWorld([
      ...['m1', 'm2', 'm3', 'm4'].map((id) => claude(id, { busy: true })),
      claude('p1', { busy: true, pinned: true }),
      claude('p2', { busy: true, pinned: true }),
      claude('raaj', { kind: 'user' }),
    ]);
    for (const id of ['claude-code', 'codex']) upsertPolicy(w.db, { id, max_concurrent: 8, window_token_budget: 100_000_000 }, w.start);
    w.behave = (_t, turn, world) => (turn.provider === 'claude-code' && outage(mins(world, world.now)) ? { kind: 'fail', category: 'connection-failed' } : work(turn));
    for (let m = 0; m < 70; m++) {
      if (m === 12 || m === 40) w.want('raaj');
      await w.runMinutes(1);
    }
  }, 120_000);

  it('keeps its books at every step', () => balanced(w));

  it('trips the breaker, doubles the pause when the one try fails, and clears it when a try works', () => {
    const down = w.events('provider_down');
    expect(down.map((e) => e.detail)).toEqual([
      expect.stringMatching(/^claude-code: 3 failures in a row \(connection-failed\).* 5 min$/),
      expect.stringMatching(/^claude-code: failed again after a pause \(connection-failed\).* 10 min$/),
    ]);
    const up = w.events('provider_up');
    expect(up.map((e) => e.detail)).toEqual(['claude-code works again']);
    expect(mins(w, up[0]!.at)).toBeGreaterThanOrEqual(18);
  });

  it('admits exactly one agent turn as the try each time the pause ends, while the others wait', () => {
    const firstDown = w.events('provider_down')[0]!.at;
    const upAt = w.events('provider_up')[0]!.at;
    const during = w.starts.filter((s) => s.provider === 'claude-code' && s.kind !== 'user' && s.at > firstDown && s.at < upAt);
    // One try after the 5-minute pause (it failed) and one after the 10-minute pause (it worked).
    expect(during.map((s) => ({ thread: s.threadId, trial: s.trial }))).toEqual([
      { thread: during[0]!.threadId, trial: true },
      { thread: during[1]!.threadId, trial: true },
    ]);
    expect(during[1]!.at - during[0]!.at).toBeGreaterThanOrEqual(10 * MIN);
    // The other pinned thread was told another turn was trying it first.
    const other = during[0]!.threadId === 'p1' ? 'p2' : 'p1';
    expect(w.events('held').some((e) => e.thread_id === other && /another turn is trying it first/.test(e.detail!))).toBe(true);
  });

  it('moves the movable agents to the fallback lane and back, and holds the pinned ones', () => {
    const rerouted = w.events('rerouted');
    expect(rerouted.map((e) => e.thread_id).sort()).toEqual(['m1', 'm2', 'm3', 'm4']);
    for (const e of rerouted) expect(e.detail).toBe('claude-code (opus) → codex (gpt-5): claude-code is down');
    // They kept working on Codex through the outage.
    for (const id of ['m1', 'm2', 'm3', 'm4']) expect(w.starts.some((s) => s.threadId === id && s.provider === 'codex' && outage(mins(w, s.at))), id).toBe(true);
    // Back home once Claude Code works again.
    const upAt = w.events('provider_up')[0]!.at;
    expect(w.events('returned').map((e) => e.thread_id).sort()).toEqual(['m1', 'm2', 'm3', 'm4']);
    for (const e of w.events('returned')) expect(e.at).toBeGreaterThan(upAt);
    // Pinned threads never moved: they waited.
    expect(w.starts.filter((s) => (s.threadId === 'p1' || s.threadId === 'p2') && s.provider !== 'claude-code')).toEqual([]);
  });

  it("lets a person's turn through while it is down, and leaves its failure to them", () => {
    const mine = w.starts.filter((s) => s.threadId === 'raaj');
    expect(mine).toHaveLength(2);
    expect(mine[0]!.down).toBe(true);
    expect(w.attempts(`thread_id = 'raaj'`).map((r) => r.action)).toEqual(['left']);
    expect(w.retries.filter((r) => r.threadId === 'raaj')).toEqual([]);
  });

  it('resumes held work a few at a time, not all at once', () => {
    const upAt = w.events('provider_up')[0]!.at;
    const perTick = [...w.startsPerTick].filter(([t]) => t >= upAt).map(([, m]) => m.get('claude-code') ?? 0);
    expect(Math.max(...perTick)).toBe(1);
    // Both pinned threads ran on Claude Code again within a minute of it working again.
    for (const id of ['p1', 'p2']) {
      const next = w.starts.find((s) => s.threadId === id && s.at >= upAt - 2 * MIN && !s.trial);
      expect(next, id).toBeDefined();
      expect(next!.at - upAt, id).toBeLessThanOrEqual(MIN);
    }
    // The try's retry waited twice as long as the first retry.
    const trialRetry = w.attempts(`action = 'retry' AND attempt = 2`);
    expect(trialRetry).toHaveLength(1);
    expect(trialRetry[0]!.detail).toMatch(/retry 2 of 3/);
  });
});

describe('stalled turns among quiet ones that are working', () => {
  // On local Qwen: a turn running a long command (40 min), one waiting on a person's approval
  // (30 min), one waiting on background agents (25 min), one that makes progress only every 8
  // minutes, one that is stuck on every turn (s1), one stuck only on its first turn (s2), the
  // Director stuck on its first turn, and a person's own thread that is stuck. A stopped turn's
  // idle reaches the plugin a step after the restart was dispatched.
  let w: RecoveryWorld;
  let atDayOne: { s1Running: boolean; s1Lease: boolean; mineRunning: boolean };

  beforeAll(async () => {
    w = new RecoveryWorld([qwen('w-open'), qwen('w-ask'), qwen('w-bg'), qwen('w-slow'), qwen('s1'), qwen('s2'), qwen('boss', { kind: 'director' }), qwen('mine', { kind: 'user' })]);
    upsertPolicy(w.db, { id: 'local-qwen', max_concurrent: 10, window_token_budget: 100_000_000 }, w.start);
    for (const id of w.threads.keys()) w.want(id);
    w.behave = (t, turn) => {
      const n = turn.steps;
      switch (t.id) {
        case 'w-open':
          return n < 80 ? { kind: 'quiet', openItem: 'commandExecution' } : { kind: 'done' };
        case 'w-ask':
          return n < 60 ? { kind: 'quiet', waitingOn: 'a question or approval waiting for a person' } : { kind: 'done' };
        case 'w-bg':
          return n < 50 ? { kind: 'quiet', waitingOn: 'background agents running' } : { kind: 'done' };
        case 'w-slow':
          return n >= 120 ? { kind: 'done' } : n % 16 === 0 ? { kind: 'progress' } : { kind: 'quiet' };
        case 's2':
        case 'boss':
          return turn.source === 'new' ? { kind: 'stuck' } : work(turn);
        default: // s1, mine
          return { kind: 'stuck' };
      }
    };
    await w.runMinutes(24 * 60);
    atDayOne = { s1Running: !!w.thread('s1').turn, s1Lease: !!w.lease('s1'), mineRunning: !!w.thread('mine').turn };
    // A day later a person stops s1's escalated turn and asks it again.
    await w.runMinutes(60);
    await w.personStops('s1');
    w.want('s1');
    await w.runMinutes(60);
  }, 120_000);

  it('keeps its books at every step', () => balanced(w));

  it('restarts only the stuck turns', () => {
    expect(w.stops.map((s) => s.threadId)).toEqual(['boss', 's1', 's2', 's1', 's1', 's1']);
    for (const id of ['w-open', 'w-ask', 'w-bg', 'w-slow']) {
      expect(w.starts.filter((s) => s.threadId === id)).toHaveLength(1);
      expect(w.events('released').filter((e) => e.thread_id === id).map((e) => e.detail)).toEqual(['thread idle']);
      expect(w.attempts(`thread_id = '${id}'`)).toEqual([]);
    }
  });

  it('puts each restart through admission with a new lease, before the stopped turn idles, and that idle frees nothing', () => {
    for (const stop of w.stops.filter((s) => s.at < 24 * HOUR + w.start)) {
      // Dispatched in the same step as the stop, before the stopped turn's idle arrived.
      const restart = w.starts.find((s) => s.threadId === stop.threadId && s.source === 'restart' && s.at === stop.at);
      expect(restart, `${stop.threadId} at ${mins(w, stop.at)}`).toBeDefined();
      // The late idle a step later released nothing.
      expect(w.events('released').filter((e) => e.thread_id === stop.threadId && e.at === stop.at + TICK)).toEqual([]);
    }
    // Every start, restarts included, was admitted.
    for (const id of w.threads.keys()) {
      expect(w.events('admitted').filter((e) => e.thread_id === id), id).toHaveLength(w.starts.filter((s) => s.threadId === id).length);
    }
    for (const e of w.events('released').filter((e) => /stalled/.test(e.detail!))) expect(e.detail).toBe('stalled; stopped to restart (no progress for 10 min)');
  });

  it('restarts a thread twice in 24 h, then leaves it running for a person; the cap counts the last 24 h', () => {
    const s1 = w.attempts(`thread_id = 's1'`);
    expect(s1.map((r) => [Math.floor(mins(w, r.at)), r.action, r.attempt])).toEqual([
      [13, 'restart', 1],
      [23, 'restart', 2],
      [33, 'escalated', 0],
      [1510, 'restart', 1],
      [1520, 'restart', 2],
      [1530, 'escalated', 0],
    ]);
    expect(w.events('stall_escalated').map((e) => e.detail)).toEqual([
      'not restarted: 2 restarts in the last 24 h (limit 2); no progress for 10 min',
      'not restarted: 2 restarts in the last 24 h (limit 2); no progress for 10 min',
    ]);
    expect(atDayOne.s1Running && atDayOne.s1Lease).toBe(true);
    // The person's stop of the escalated turn was not retried.
    expect(w.retries).toEqual([]);
    expect(w.turnFailedCalls.filter((c) => c.requestId === 's1-m1#3')).toHaveLength(1);
  });

  it('restarts a turn stuck once and its restart finishes', () => {
    expect(w.attempts(`thread_id = 's2'`).map((r) => r.action)).toEqual(['restart']);
    expect(w.starts.filter((s) => s.threadId === 's2').map((s) => s.source)).toEqual(['new', 'restart']);
    expect(w.thread('s2').turn).toBeNull();
  });

  it('always restarts the Director, with director_stalled', () => {
    expect(w.events('director_stalled')).toEqual([expect.objectContaining({ thread_id: 'boss', priority: 0, detail: 'no progress for 10 min' })]);
    expect(w.events('stall_restarted').filter((e) => e.thread_id === 'boss')).toHaveLength(1);
    expect(w.starts.filter((s) => s.threadId === 'boss').map((s) => s.source)).toEqual(['new', 'restart']);
  });

  it("leaves a person's own stuck thread for them, with stall_left", () => {
    expect(w.events('stall_left')).toEqual([expect.objectContaining({ thread_id: 'mine', priority: 1, detail: "no progress for 10 min; a person's thread, left for them" })]);
    expect(w.stops.filter((s) => s.threadId === 'mine')).toEqual([]);
    expect(atDayOne.mineRunning).toBe(true);
    expect(w.lease('mine')?.status).toBe('running');
  });
});

describe('recovery paths that meet', () => {
  // x-race: stuck; when the governor stops it, Cloudroom's idle watchdog reports stopping the same
  // turn (provider-turn-idle) a step later. x-cloud: stuck; Cloudroom's watchdog stops it at 8 min,
  // before the governor's 10. x-manual: a person stops its turn. x-rl1: its first turn is rate
  // limited for 25 min; x-rl2 has work on the same provider. Both are pinned to Codex.
  let w: RecoveryWorld;
  let resetsAt = 0;

  beforeAll(async () => {
    w = new RecoveryWorld([
      qwen('x-race', { stopReport: 'provider-turn-idle' }),
      qwen('x-cloud', { cloudIdleStopMs: 8 * MIN }),
      qwen('x-manual', { busy: true }),
      codex('x-rl1', { pinned: true }),
      codex('x-rl2', { pinned: true, busy: true }),
    ]);
    upsertPolicy(w.db, { id: 'local-qwen', max_concurrent: 10, window_token_budget: 100_000_000 }, w.start);
    upsertPolicy(w.db, { id: 'codex', window_token_budget: 100_000_000 }, w.start);
    for (const id of ['x-race', 'x-cloud', 'x-rl1']) w.want(id);
    w.behave = (t, turn, world) => {
      if ((t.id === 'x-race' || t.id === 'x-cloud') && turn.source === 'new') return { kind: 'stuck' };
      if (t.id === 'x-rl1' && turn.source === 'new' && turn.steps >= 2) {
        resetsAt = world.now + 25 * MIN;
        return { kind: 'fail', category: 'rate-limit', resetsAt };
      }
      return work(turn);
    };
    for (let m = 0; m < 60; m++) {
      if (m === 5) await w.personStops('x-manual');
      await w.runMinutes(1);
    }
  }, 120_000);

  it('keeps its books at every step', () => balanced(w));

  it("doesn't retry Cloudroom's own idle stop of a turn the governor is restarting", () => {
    expect(w.stops.map((s) => s.threadId)).toEqual(['x-race']);
    expect(w.turnFailedCalls.filter((c) => c.requestId === 'x-race-m1')).toHaveLength(1); // it did arrive
    expect(w.attempts(`thread_id = 'x-race'`).map((r) => [r.failure, r.action])).toEqual([['stall', 'restart']]);
    expect(w.retries.filter((r) => r.threadId === 'x-race')).toEqual([]);
    expect(w.starts.filter((s) => s.threadId === 'x-race').map((s) => s.source)).toEqual(['new', 'restart']);
  });

  it("retries Cloudroom's own idle stop once, as a stall, when the governor hadn't acted", () => {
    expect(w.attempts(`thread_id = 'x-cloud'`).map((r) => [r.failure, r.action])).toEqual([['stall', 'retry']]);
    expect(w.events('stall_restarted').filter((e) => e.thread_id === 'x-cloud')).toEqual([]);
    expect(w.starts.filter((s) => s.threadId === 'x-cloud').map((s) => s.source)).toEqual(['new', 'retry']);
  });

  it('never retries a turn a person stopped', () => {
    expect(w.turnFailedCalls.some((c) => c.requestId.startsWith('x-manual'))).toBe(true);
    expect(w.attempts(`thread_id = 'x-manual'`)).toEqual([]);
    expect(w.retries.filter((r) => r.threadId === 'x-manual')).toEqual([]);
    expect(w.starts.filter((s) => s.threadId === 'x-manual' && mins(w, s.at) > 5)).toEqual([]);
  });

  it('waits until the provider lifts a rate limit before the retry or any other turn there', () => {
    const failedAt = w.failures.find((f) => f.threadId === 'x-rl1')!.at;
    expect(w.events('rate_limited')).toHaveLength(1);
    const retry = w.retries.find((r) => r.threadId === 'x-rl1')!;
    expect(retry.sendAt).toBe(resetsAt);
    const codexStarts = w.starts.filter((s) => s.provider === 'codex' && s.at > failedAt);
    expect(codexStarts.filter((s) => s.at < resetsAt)).toEqual([]);
    expect(codexStarts.find((s) => s.threadId === 'x-rl1')).toMatchObject({ source: 'retry', requestId: retry.queuedAs });
    // Held meanwhile, not failed and not moved.
    expect(w.events('held').some((e) => e.thread_id === 'x-rl2' && /rate limited/.test(e.detail!))).toBe(true);
    expect(w.events('rerouted')).toEqual([]);
    expect(codexStarts.filter((s) => s.threadId === 'x-rl2').length).toBeGreaterThan(5);
  });
});

describe('a mixed day: random failures, stalls, outages and stops on 20 threads', () => {
  // A seeded mix over 10 hours: three lanes, the Director, a person, loops and subagents. Each turn
  // draws what it does: work, a transient or outage failure, a rate limit, a full context, an
  // unfixable or unknown failure, a stall, a long command or a wait; Claude Code has two outages;
  // a person stops a running agent now and then. The checks are the invariants.
  let w: RecoveryWorld;
  const plans = new Map<string, Outcome & { at: number }>();

  beforeAll(async () => {
    const specs: WorldThreadSpec[] = [];
    for (let i = 1; i <= 6; i++) specs.push(claude(`c${i}`, { busy: true, pinned: i > 4 }));
    for (let i = 1; i <= 4; i++) specs.push(codex(`x${i}`, { busy: true }));
    for (let i = 1; i <= 6; i++) specs.push(qwen(`q${i}`, { busy: true, ...(i === 6 ? { cloudIdleStopMs: 7 * MIN } : {}) }));
    specs.push(claude('boss', { kind: 'director', busy: true }));
    specs.push(claude('raaj', { kind: 'user' }));
    specs.push(codex('loop1', { kind: 'loop', busy: true }), codex('loop2', { kind: 'loop', busy: true }));
    w = new RecoveryWorld(specs, { seed: 42 });
    const rand = seeded(1234);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
    const claudeDown = (m: number) => (m >= 120 && m < 150) || (m >= 400 && m < 420);
    w.behave = (_t, turn, world) => {
      if (turn.provider === 'claude-code' && claudeDown(mins(world, world.now))) {
        return { kind: 'fail', category: pick(['connection-failed', 'overloaded', 'stream-disconnected']), copies: 1 + Math.floor(rand() * 2) };
      }
      let plan = plans.get(turn.requestId);
      if (!plan) {
        const r = rand();
        const o: Outcome =
          r < 0.62
            ? { kind: 'done' }
            : r < 0.72
              ? { kind: 'fail', category: pick(['connection-failed', 'internal', 'max-output-tokens', null]), httpStatus: rand() < 0.5 ? 503 : null, copies: 1 + Math.floor(rand() * 2), lateCopy: rand() < 0.3 }
              : r < 0.75
                ? { kind: 'fail', category: 'rate-limit', resetsAt: world.now + (5 + Math.floor(rand() * 20)) * MIN }
                : r < 0.77
                  ? { kind: 'fail', category: 'context-window-exceeded' }
                  : r < 0.79
                    ? { kind: 'fail', category: pick(['unauthorized', 'billing', 'something-new']) }
                    : r < 0.87
                      ? { kind: 'stuck' }
                      : r < 0.93
                        ? { kind: 'quiet', openItem: 'commandExecution' }
                        : { kind: 'quiet', waitingOn: 'background agents running' };
        // Steps until it ends (a quiet turn: until its step completes).
        plan = { ...o, at: o.kind === 'quiet' ? 20 + Math.floor(rand() * 100) : 1 + Math.floor(rand() * 8) };
        plans.set(turn.requestId, plan);
      }
      if (plan.kind === 'stuck') return { kind: 'stuck' };
      if (turn.steps < plan.at) return plan.kind === 'quiet' ? plan : { kind: 'progress' };
      return plan.kind === 'quiet' ? { kind: 'done' } : plan;
    };
    for (let m = 0; m < 600; m++) {
      if (m % 45 === 10) w.want('raaj');
      if (m % 40 === 25) {
        const running = [...w.threads.values()].filter((t) => t.turn && t.kind === 'agent');
        if (running.length) await w.personStops(pick(running).id);
      }
      if (m % 60 === 59) {
        // A person picks up what was left for them: stops a turn left stuck and asks every idle thread again.
        for (const t of w.threads.values()) {
          if (t.kind === 'user') continue;
          const left = t.turn && w.attempts(`request_id = 'stall:${t.id}:${w.lease(t.id)?.acquired_at}' AND action IN ('escalated', 'left')`).length > 0;
          if (left) await w.personStops(t.id);
          if (!t.turn && t.queue.length === 0) w.want(t.id);
        }
      }
      await w.runMinutes(1);
    }
  }, 120_000);

  it('keeps its books at every step', () => balanced(w));

  it('went through every kind of recovery on the way', () => {
    const actions = new Set(w.attempts().map((r) => `${r.failure}:${r.action}`));
    for (const a of ['transient:retry', 'rate-limit:retry', 'too-big:escalated', 'fatal:escalated', 'stall:restart']) expect(actions.has(a), a).toBe(true);
    expect(w.events('provider_down').length).toBeGreaterThanOrEqual(2);
    expect(w.events('provider_up').length).toBeGreaterThanOrEqual(1);
    expect(w.starts.length).toBeGreaterThan(500);
  });
});
