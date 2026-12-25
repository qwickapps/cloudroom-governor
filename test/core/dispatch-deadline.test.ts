// Live failure: 11 pending workers failed "usage-governor message.dispatch did not decide within 10000ms", with no sendAt.
// Decisions run one at a time, so a slow Cloudroom call (or a queue of starts) pushed every later message past the limit.
import { describe, expect, it, vi } from 'vitest';
import { DEFER_MAX_MS, DispatchGate, FAIL_OPEN_AFTER, boundPort, deferMs, isTransient } from '../../src/core/dispatch-deadline.js';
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
    expect(await gate().answer('a', async () => PROCEED, () => false)).toEqual(PROCEED);
  });

  it('defers a slow decision with a bounded sendAt, never proceed, and keeps the work running', async () => {
    const g = gate();
    let finished = false;
    const d = await g.answer('a', async () => { await tick(120); finished = true; return PROCEED; }, () => false);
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
    const answers = await Promise.all(Array.from({ length: 11 }, (_, i) => g.answer(`w${i}`, () => serial(30), () => false)));
    expect(Date.now() - t0).toBeLessThan(150); // never 11 × 30 ms in a row
    expect(answers.filter((a) => a.action === 'wait').length).toBeGreaterThanOrEqual(5);
    for (const a of answers) if (a.action === 'wait') expect(a.sendAt).toBeGreaterThan(t);
    await chain;
  });

  it('a second attempt for the same thread joins the decision still running: the work runs once', async () => {
    const g = gate({ deadlineMs: 30 });
    const work = vi.fn(async () => { await tick(60); return PROCEED; });
    const first = await g.answer('a', work, () => false);
    expect(first.action).toBe('wait');
    const second = await g.answer('a', work, () => false);
    expect(work).toHaveBeenCalledTimes(1);
    expect(second.action === 'proceed' || second.action === 'wait').toBe(true);
    await tick(80);
    const fast = vi.fn(async () => PROCEED);
    expect(await g.answer('a', fast, () => false)).toEqual(PROCEED); // nothing left running: a fresh decision
    expect(fast).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('deferrals in a row back off, and a good answer resets them', async () => {
    const g = gate({ deadlineMs: 10 });
    const slow = async () => { await tick(40); return PROCEED; };
    const gaps: number[] = [];
    for (let i = 0; i < 3; i++) {
      const d = await g.answer(`x${i}`, slow, () => false);
      void d;
    }
    for (let i = 0; i < 3; i++) {
      await tick(45);
      const d = await g.answer('r', slow, () => false);
      if (d.action === 'wait') gaps.push(d.sendAt! - t);
    }
    expect(gaps[1]!).toBeGreaterThan(gaps[0]!);
    await tick(50);
    expect(await g.answer('r', async () => PROCEED, () => false)).toEqual(PROCEED);
    await tick(45);
    const again = await g.answer('r', slow, () => false);
    expect(again.action === 'wait' && again.sendAt! - t).toBe(5_000);
  });
});

describe('DispatchGate: transient failures', () => {
  it('defers a timeout or an HTTP 409 and 5xx instead of failing open', async () => {
    for (const text of ['threads.get timed out after 4000 ms', 'HTTP 409: the thread changed', 'HTTP 503', 'fetch failed', 'ECONNRESET']) {
      expect(isTransient(new Error(text))).toBe(true);
      const d = await gate().answer('a', async () => { throw new Error(text); }, () => false);
      expect(d.action).toBe('wait');
    }
  });

  it('rethrows a bug, so the caller fails open or holds as before', async () => {
    await expect(gate().answer('a', async () => { throw new TypeError('x is undefined'); }, () => false)).rejects.toThrow('x is undefined');
  });

  it('ungoverned work is let through only after repeated transient failures; route- or key-governed work never is', async () => {
    const fail = async () => { throw new Error('timed out'); };
    const open = gate();
    const seen: string[] = [];
    for (let i = 0; i <= FAIL_OPEN_AFTER; i++) seen.push((await open.answer('u', fail, () => false)).action);
    expect(seen.slice(0, FAIL_OPEN_AFTER)).toEqual(Array(FAIL_OPEN_AFTER).fill('wait'));
    expect(seen[FAIL_OPEN_AFTER]).toBe('proceed');
    const held = gate();
    for (let i = 0; i < FAIL_OPEN_AFTER + 4; i++) expect((await held.answer('g', fail, () => true)).action).toBe('wait');
  });

  it('a late answer that fails is counted and logged, not thrown as an unhandled rejection', async () => {
    const log = vi.fn();
    const g = gate({ deadlineMs: 10, log });
    const d = await g.answer('a', async () => { await tick(40); throw new Error('late bug'); }, () => false);
    expect(d.action).toBe('wait');
    await tick(60);
    expect(g.lateCount).toBe(1);
    expect(log).toHaveBeenCalledWith('info', expect.stringContaining('after its message was deferred'));
  });
});

describe('boundPort', () => {
  it('turns a hung read or change into a timeout error, and leaves other calls alone', async () => {
    const port = { threadStatus: () => new Promise<string>(() => undefined), updateThread: () => new Promise<void>(() => undefined), recheck: async () => 'ok', plain: 7 };
    const p = boundPort(port, 20, 30);
    await expect(p.threadStatus()).rejects.toThrow(/timed out/);
    await expect(p.updateThread()).rejects.toThrow(/timed out/);
    expect(await p.recheck()).toBe('ok');
    expect(p.plain).toBe(7);
  });
});
