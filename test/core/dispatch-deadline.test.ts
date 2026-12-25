// Live failure: 11 pending workers failed "usage-governor message.dispatch did not decide within 10000ms", with no sendAt.
// Decisions run one at a time, so a slow Cloudroom call (or a queue of starts) pushed every later message past the limit.
import { describe, expect, it, vi } from 'vitest';
import { DEFER_MAX_MS, DispatchGate, boundPort, deferMs, isTransient } from '../../src/core/dispatch-deadline.js';
import type { Decision } from '../../src/core/governor.js';

const PROCEED: Decision = { action: 'proceed' };
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t = 1_000_000;
const gate = (over: Partial<ConstructorParameters<typeof DispatchGate>[0]> = {}) => new DispatchGate({ now: () => t, rand: () => 0.5, deadlineMs: 40, ...over });

describe('deferMs', () => {
  it('doubles from 5 s, caps at 60 s, and jitters within ±25% and never under 1 s', () => {
    expect(deferMs(1, () => 0.5)).toBe(5_000);
    expect(deferMs(2, () => 0.5)).toBe(10_000);
    expect(deferMs(9, () => 0.5)).toBe(DEFER_MAX_MS);
    expect(deferMs(1, () => 0)).toBe(3_750);
    expect(deferMs(1, () => 1)).toBe(6_250);
    expect(deferMs(1, () => 0, 100, 100)).toBe(1_000);
    const seen = new Set(Array.from({ length: 50 }, () => deferMs(3)));
    expect(seen.size).toBeGreaterThan(5);
  });
});

describe('DispatchGate: answers inside the deadline', () => {
  it('passes a fast decision through unchanged', async () => {
    expect(await gate().answer('a', async () => PROCEED)).toEqual(PROCEED);
  });

  it('defers a slow decision with a bounded sendAt, never proceed, and keeps the work running', async () => {
    const g = gate();
    let finished = false;
    const d = await g.answer('a', async () => { await tick(120); finished = true; return PROCEED; });
    expect(d.action).toBe('wait');
    if (d.action !== 'wait') return;
    expect(d.sendAt).toBeGreaterThan(t);
    expect(d.sendAt! - t).toBeLessThanOrEqual(DEFER_MAX_MS);
    expect(d.reason.length).toBeLessThan(200);
    expect(d.reason).toMatch(/^Optimus: /);
    expect(finished).toBe(false);
    await tick(150);
    expect(finished).toBe(true);
    expect(g.running).toBe(0);
    expect(g.lateCount).toBe(1);
  });

  it('11 starts queued behind one slow decision: every one is answered inside the deadline', async () => {
    const g = gate({ deadlineMs: 50 });
    let chain: Promise<unknown> = Promise.resolve();
    const serial = (ms: number): Promise<Decision> => { const r = chain.then(() => tick(ms)).then(() => PROCEED); chain = r; return r; };
    const t0 = Date.now();
    const answers = await Promise.all(Array.from({ length: 11 }, (_, i) => g.answer(`w${i}`, () => serial(30))));
    expect(Date.now() - t0).toBeLessThan(150); // never 11 × 30 ms in a row
    expect(answers.filter((a) => a.action === 'wait').length).toBeGreaterThanOrEqual(5);
    for (const a of answers) if (a.action === 'wait') expect(a.sendAt).toBeGreaterThan(t);
    await chain;
  });

  it('a second attempt for the same thread joins the decision still running: the work runs once', async () => {
    const g = gate({ deadlineMs: 30 });
    const work = vi.fn(async () => { await tick(120); return PROCEED; });
    const first = await g.answer('a', work);
    expect(first.action).toBe('wait');
    const second = await g.answer('a', work);
    expect(work).toHaveBeenCalledTimes(1);
    expect(second.action).toBe('wait'); // still undecided at its own deadline, and it did not start a second decision
    await tick(130);
    const fast = vi.fn(async () => PROCEED);
    expect(await g.answer('a', fast)).toEqual(PROCEED); // nothing left running: a fresh decision
    expect(fast).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('deferrals in a row back off, and a good answer resets them', async () => {
    const g = gate({ deadlineMs: 10 });
    const slow = async () => { await tick(40); return PROCEED; };
    const gaps: number[] = [];
    for (let i = 0; i < 3; i++) {
      const d = await g.answer(`x${i}`, slow);
      void d;
    }
    for (let i = 0; i < 3; i++) {
      await tick(45);
      const d = await g.answer('r', slow);
      if (d.action === 'wait') gaps.push(d.sendAt! - t);
    }
    expect(gaps[1]!).toBeGreaterThan(gaps[0]!);
    await tick(50);
    expect(await g.answer('r', async () => PROCEED)).toEqual(PROCEED);
    await tick(45);
    const again = await g.answer('r', slow);
    expect(again.action === 'wait' && again.sendAt! - t).toBe(5_000);
  });
});

describe('DispatchGate: transient failures', () => {
  it('defers a timeout or an HTTP 409 and 5xx instead of failing open', async () => {
    for (const text of ['threads.get timed out after 4000 ms', 'HTTP 409: the thread changed', 'HTTP 503', 'fetch failed', 'ECONNRESET']) {
      expect(isTransient(new Error(text))).toBe(true);
      const d = await gate().answer('a', async () => { throw new Error(text); });
      expect(d.action).toBe('wait');
    }
  });

  it('rethrows a bug, so the caller fails open or holds as before', async () => {
    await expect(gate().answer('a', async () => { throw new TypeError('x is undefined'); })).rejects.toThrow('x is undefined');
  });

  it('a decision that is not made never becomes proceed, however many times it is deferred', async () => {
    const fail = async () => { throw new Error('timed out'); };
    const g = gate();
    for (let i = 0; i < 25; i++) expect((await g.answer('u', fail)).action).toBe('wait');
    const slow = () => new Promise<Decision>(() => undefined); // never decided, however slow the machine
    const h = gate({ deadlineMs: 5 });
    for (let i = 0; i < 12; i++) expect((await h.answer('s', slow)).action).toBe('wait');
  });

  it('a late answer that fails is counted and logged, not thrown as an unhandled rejection', async () => {
    const log = vi.fn();
    const g = gate({ deadlineMs: 10, log });
    const d = await g.answer('a', async () => { await tick(40); throw new Error('late bug'); });
    expect(d.action).toBe('wait');
    await tick(60);
    expect(g.lateCount).toBe(1);
    expect(log).toHaveBeenCalledWith('info', expect.stringContaining('after its message was deferred'));
  });
});

describe('boundPort', () => {
  it('turns a hung read into a timeout error; changes and other calls are never cut short', async () => {
    const port = { threadStatus: () => new Promise<string>(() => undefined), updateThread: async () => { await tick(60); return 'moved'; }, recheck: async () => 'ok', plain: 7 };
    const p = boundPort(port, 20);
    await expect(p.threadStatus()).rejects.toThrow(/timed out/);
    expect(await p.updateThread()).toBe('moved'); // a change that takes longer than a read limit still completes and is seen to
    expect(await p.recheck()).toBe('ok');
    expect(p.plain).toBe(7);
  });
});

describe('production deadline under load (fake timers, the real defaults)', () => {
  it('50 workers behind a decision that takes 30 s: every one is answered by 6 s, far inside Cloudroom\'s 10 s', async () => {
    vi.useFakeTimers();
    try {
      const { DISPATCH_DEADLINE_MS } = await import('../../src/core/dispatch-deadline.js');
      expect(DISPATCH_DEADLINE_MS).toBeLessThan(10_000 - 2_000);
      const g = new DispatchGate({ now: () => Date.now() });
      let chain: Promise<unknown> = Promise.resolve();
      const serial = (): Promise<Decision> => { const r = chain.then(() => new Promise<void>((res) => setTimeout(res, 30_000))).then(() => PROCEED); chain = r; return r; };
      const start = Date.now();
      const answered: number[] = [];
      const all = Array.from({ length: 50 }, (_, i) => g.answer(`w${i}`, serial).then((d) => { answered.push(Date.now() - start); return d; }));
      await vi.advanceTimersByTimeAsync(DISPATCH_DEADLINE_MS);
      const decisions = await Promise.all(all);
      expect(answered.length).toBe(50);
      expect(Math.max(...answered)).toBeLessThanOrEqual(DISPATCH_DEADLINE_MS);
      for (const d of decisions) {
        expect(d.action).toBe('wait');
        if (d.action === 'wait') { expect(d.sendAt! - Date.now()).toBeGreaterThan(0); expect(d.sendAt! - Date.now()).toBeLessThanOrEqual(DEFER_MAX_MS); }
      }
      await vi.advanceTimersByTimeAsync(60 * 30_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('late mutations, duplicate starts and stale work', () => {
  it('a mutation that lands after the deferral happens once, and later asks see it instead of repeating it', async () => {
    const g = gate({ deadlineMs: 20 });
    let moves = 0;
    let lane = 'a';
    const work = async (): Promise<Decision> => { await tick(60); moves++; lane = 'b'; return PROCEED; };
    const asks = await Promise.all(Array.from({ length: 6 }, () => g.answer('t', work)));
    expect(asks.every((a) => a.action === 'wait')).toBe(true);
    await tick(90);
    expect(moves).toBe(1);
    expect(lane).toBe('b');
    expect(g.running).toBe(0);
  });

  it('20 simultaneous asks for one thread start exactly one decision', async () => {
    const g = gate({ deadlineMs: 200 });
    const work = vi.fn(async (): Promise<Decision> => { await tick(30); return PROCEED; });
    const out = await Promise.all(Array.from({ length: 20 }, () => g.answer('same', work)));
    expect(work).toHaveBeenCalledTimes(1);
    expect(out.every((d) => d.action === 'proceed')).toBe(true);
  });

  it('a thread archived while its deferred decision runs gets what the late decision took given back, once', async () => {
    const released: string[] = [];
    const g = gate({ deadlineMs: 20, onLateEnded: (id, e) => { released.push(`${id}:${e.gone}:${e.deleted}`); } });
    const d = await g.answer('gone', async () => { await tick(60); return PROCEED; });
    expect(d.action).toBe('wait');
    g.noteEnded('gone', { gone: true, deleted: false });
    await tick(90);
    expect(released).toEqual(['gone:true:false']); // told how it ended, so the cleanup is the full one
  });

  it('a thread archived while a decision that answers in time runs is also given back (nothing on it can ever run)', async () => {
    const released: string[] = [];
    const g = gate({ deadlineMs: 100, onLateEnded: (id) => { released.push(id); } });
    const p = g.answer('ok', async () => { await tick(20); return PROCEED; });
    g.noteEnded('ok', { gone: true, deleted: true });
    expect((await p).action).toBe('proceed');
    await tick(20);
    expect(released).toEqual(['ok']);
  });

  it('a superseded slow decision and its replacement both release for an archived thread (no slot leaks)', async () => {
    let now = 1_000_000;
    const released: string[] = [];
    const g = new DispatchGate({ now: () => now, rand: () => 0.5, deadlineMs: 10, onLateEnded: (id) => { released.push(id); } });
    const a = await g.answer('t', async () => { await tick(80); return PROCEED; });
    expect(a.action).toBe('wait');
    g.noteEnded('t', { gone: true, deleted: false });
    now += 31_000; // the next ask finds A older than 30 s and starts B
    const b = await g.answer('t', async () => { await tick(60); return PROCEED; });
    expect(b.action).toBe('wait');
    await tick(150);
    expect(released.length).toBe(2);
    expect(g.running).toBe(0);
  });

  it('a release or a logger that throws synchronously is contained (no unhandled rejection)', async () => {
    const unhandled: unknown[] = [];
    const on = (e: unknown) => { unhandled.push(e); };
    process.on('unhandledRejection', on);
    try {
      let finish: (d: Decision) => void = () => undefined;
      const g = new DispatchGate({ now: () => t, rand: () => 0.5, deadlineMs: 5, onLateEnded: () => { throw new Error('boom'); }, log: () => { throw new Error('log boom'); } });
      const d = await g.answer('t', () => new Promise<Decision>((r) => { finish = r; }));
      expect(d.action).toBe('wait');
      g.noteEnded('t', { gone: true, deleted: false });
      finish(PROCEED);
      await tick(40);
      expect(unhandled).toEqual([]);
      expect(g.running).toBe(0);
    } finally {
      process.off('unhandledRejection', on);
    }
  });

  it('a logger that throws inside answer() (join-age and transient-failure warnings) never breaks the answer', async () => {
    let now = 1_000_000;
    const g = new DispatchGate({ now: () => now, rand: () => 0.5, deadlineMs: 5, log: () => { throw new Error('log boom'); } });
    const hung = () => new Promise<Decision>(() => undefined);
    expect((await g.answer('x', hung)).action).toBe('wait');
    now += 31_000; // the join-age warning fires here
    expect((await g.answer('x', async () => { throw new Error('HTTP 503'); })).action).toBe('wait'); // and the transient warning here
  });

  it('a hung decision does not strand the thread: after 30 s the next ask starts a fresh one', async () => {
    let now = 1_000_000;
    const g = new DispatchGate({ now: () => now, rand: () => 0.5, deadlineMs: 15 });
    const hung = vi.fn(() => new Promise<Decision>(() => undefined));
    expect((await g.answer('h', hung)).action).toBe('wait');
    expect((await g.answer('h', hung)).action).toBe('wait');
    expect(hung).toHaveBeenCalledTimes(1); // joined while young
    now += 31_000;
    const fresh = vi.fn(async (): Promise<Decision> => PROCEED);
    expect(await g.answer('h', fresh)).toEqual(PROCEED);
    expect(fresh).toHaveBeenCalledTimes(1);
  });
});

describe('two ends of one thread at once', () => {
  it('releasing a lease twice at once records one release and learns the turn length once', async () => {
    const { setup, input } = await import('../helpers.js');
    const w = setup();
    w.cloud.ready = ['claude-code'];
    await w.core.syncProviders();
    const d = await w.core.decide(input('gone', { providerId: 'claude-code', model: 'claude-opus-5-6', initiator: 'agent', parentThreadId: 'lead' }));
    expect(d.action).toBe('proceed');
    expect((w.db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE thread_id = 'gone'`).get() as { n: number }).n).toBe(1);
    w.clock.advance(5_000);
    await Promise.all([w.core.threadEnded('gone', 'thread archived', { gone: true }), w.core.threadEnded('gone', 'ended while its dispatch was being decided', { gone: true })]);
    const n = (w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'released' AND thread_id = 'gone'`).get() as { n: number }).n;
    expect(n).toBe(1);
    expect((w.db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE thread_id = 'gone'`).get() as { n: number }).n).toBe(0);
  });
});
