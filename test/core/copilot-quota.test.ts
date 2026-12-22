// GitHub Copilot (acp-gh-copilot) reports one monthly window ('Chat messages', resetting on the 1st
// of next month). Optimus refused any window resetting more than 8 days out, so the whole reading
// was refused and the lane fell back to its token budget (live: 'account usage unavailable
// (refused reading for Chat messages: 2.9% resetting 2027-01-01T00:00:00.000Z)').
//
// The rule now: a window of known length (from its label: 5h, 7d, weekly...) may reset at most its
// length and a day away, and never less than the old 8 days; a window of unknown length at most 35
// days away: the longest calendar month is 31 days, and a reset on the 1st is never further, with
// 4 days for time zones and billing days. A window of unknown length gets no pace line and no daily
// cap (the existing rule); the fixed budget thresholds of its policy apply.
import { describe, expect, it } from 'vitest';
import { windowLength, windowLengthMs } from '../../src/core/pace.js';
import { quotaView, recordQuota, type QuotaReading } from '../../src/core/quota.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { getSettings } from '../../src/core/settings.js';
import { setSource } from '../../src/core/upstreams.js';
import { input, memoryDb, setup } from '../helpers.js';

const DAY = 86_400_000;
const T = Date.UTC(2026, 11, 21, 12);
const chat = (usedPercent: number, resetsAt: number, label = 'Chat messages'): QuotaReading => ({ status: 'ok', windows: [{ label, usedPercent, resetsAt }] });

function read(reading: QuotaReading) {
  const db = memoryDb();
  const s = getSettings(db);
  recordQuota(db, 'acp-gh-copilot', reading, T, s);
  return quotaView(db, 'acp-gh-copilot', T, s);
}

describe('a monthly window (Copilot)', () => {
  for (const days of [10, 30])
    it(`is read when it resets ${days} days out, with no pace line of its own`, () => {
      const q = read(chat(2.9, T + days * DAY));
      expect(q.state).toBe('ok');
      expect(q.windows).toHaveLength(1);
      expect(q.windows[0]!.used).toBeCloseTo(0.029);
      expect(q.windows[0]).toMatchObject({ label: 'Chat messages', lengthMs: null, pace: null, holdsP2: false, holdsP3: false });
      expect(q.tightest).toBeNull();
      expect(q.utilization).toBeCloseTo(0.029);
      expect(q.unpacedUtilization).toBeCloseTo(0.029);
    });

  for (const [label, reading] of [
    ['below 0%', chat(-1, T + 10 * DAY)],
    ['above 100%', chat(101, T + 10 * DAY)],
    ['not a number', chat(Number.NaN, T + 10 * DAY)],
    ['a reset in the past', chat(2.9, T - 1)],
    ['a reset at the epoch', chat(2.9, 0)],
    ['a reset beyond a month (36 days)', chat(2.9, T + 36 * DAY)],
    ['a 7-day window resetting in 9 days', chat(2.9, T + 9 * DAY, '7d')],
    // A hard maximum: no label reaches past 35 days (Copilot's review of 3e4dec8).
    ['a 999999-hour label resetting in 90 days', chat(2.9, T + 90 * DAY, '999999 hour limit')],
    ['an annual label resetting in 90 days', chat(2.9, T + 90 * DAY, 'Annual limit')],
    ['an annual label resetting in 400 days', chat(2.9, T + 400 * DAY, 'Annual limit')],
  ] as const)
    it(`is still refused with ${label}`, () => {
      const q = read(reading);
      expect(q.state).toBe('unavailable');
      expect(q.error).toMatch(/^refused reading for /);
    });

  it('reads a weekly window resetting a week and a day out', () => {
    expect(read(chat(10, T + 8 * DAY, 'Weekly limit')).state).toBe('ok');
  });

  it('gives a label longer than 31 days no length (no pace line, no daily cap)', () => {
    expect(windowLengthMs('999999 hour limit')).toBeNull();
    expect(windowLengthMs('90d')).toBeNull();
    expect(windowLengthMs('30d')).toBe(30 * DAY);
    expect(windowLengthMs('Weekly limit')).toBe(7 * DAY);
  });

  it('keeps the 8 days a short window always had', () => {
    expect(read(chat(10, T + 3 * DAY, '5h')).state).toBe('ok');
  });
});

describe('a Copilot lane on its monthly reading', () => {
  async function lane(used: number) {
    const ctx = setup();
    const { core, cloud, clock, db } = ctx;
    cloud.ready = ['claude-code', 'codex', 'acp-gh-copilot'];
    cloud.catalog.set('acp-gh-copilot', [{ model: 'auto', isDefault: true }]);
    upsertPolicy(db, { id: 'auto-acp-gh-copilot', provider: 'acp-gh-copilot', model_pattern: '*', max_concurrent: 4, min_launch_interval_ms: 0 }, clock.t);
    cloud.quota.set('acp-gh-copilot', chat(used, clock.t + 10 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    return ctx;
  }
  const p2 = (id: string) => input(id, { providerId: 'acp-gh-copilot', model: 'auto', initiator: 'agent', parentThreadId: 'lead' });

  it('follows the account reading, not the token budget', async () => {
    const { core } = await lane(2.9);
    const b = core.budget(core.policiesFor('acp-gh-copilot', 'auto')[0]!, core.clock.now(), core.settings(), null);
    expect(b).toMatchObject({ source: 'account', fallbackReason: null });
    expect(b.utilization).toBeCloseTo(0.029);
    expect((await core.decide(p2('a'))).action).toBe('proceed');
  });

  it('still holds and stops by the policy rules at high use', async () => {
    // 75%: past p2_pause_pct (70%); at 80% the 20% reserve leaves room for P0 only.
    const held = await lane(75);
    expect(await held.core.decide(p2('a'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/P2 and P3 held at 75/) });
    const full = await lane(99);
    expect(await full.core.decide(input('u', { providerId: 'acp-gh-copilot', model: 'auto', fromComposer: true }))).toMatchObject({ action: 'wait' });
  });
});

// The owner's configuration: Copilot's source set 'free' (change #24), its policy the automatic one.
// An account with a reading wins over a source label (docs/DEVIATIONS: a 'free' lane is one with no
// account limit), so the real monthly reading meters the lane; the token cap is only the fallback.
describe("the owner's Copilot configuration (source free, automatic policy)", () => {
  const HOST = 'host_sample0002';
  async function lane(used: number | 'error') {
    const ctx = setup();
    const { core, cloud, clock, db } = ctx;
    cloud.ready = ['claude-code', 'codex', 'acp-gh-copilot'];
    cloud.catalog.set('acp-gh-copilot', [{ model: 'auto', isDefault: true }]);
    upsertPolicy(db, { id: 'auto-acp-gh-copilot', provider: 'acp-gh-copilot', model_pattern: '*', max_concurrent: 4, min_launch_interval_ms: 0 }, clock.t);
    setSource(db, { id: 'acp-gh-copilot', kind: 'free' }, clock.t);
    const reading = (u: number): QuotaReading => chat(u, clock.t + 10 * DAY);
    cloud.quota.set('acp-gh-copilot', reading(used === 'error' ? 2.9 : used));
    cloud.hostQuota.set(HOST, new Map([['acp-gh-copilot', reading(used === 'error' ? 2.9 : used)]]));
    await core.decide(input('seen', { providerId: 'claude-code', model: 'claude-x', hostId: HOST }));
    await core.threadEnded('seen', 'thread idle');
    await core.pollQuotas(clock.t, undefined, true);
    if (used === 'error') {
      // Read once, then it fails for longer than a reading is trusted.
      const fail: QuotaReading = { status: 'unavailable', error: 'usage endpoint failed' };
      cloud.quota.set('acp-gh-copilot', fail);
      cloud.hostQuota.set(HOST, new Map([['acp-gh-copilot', fail]]));
      clock.advance(core.settings().quota_stale_ms + 60_000);
      await core.pollQuotas(clock.t, undefined, true);
    }
    const policy = core.policiesFor('acp-gh-copilot', 'auto').find((p) => p.id === 'auto-acp-gh-copilot')!;
    return { ...ctx, policy };
  }
  const start = (id: string, o = {}) => input(id, { providerId: 'acp-gh-copilot', model: 'auto', initiator: 'agent', parentThreadId: 'lead', hostId: HOST, ...o });

  it('is metered by the real reading (2.9%), and is an account lane for routing', async () => {
    const { core, policy } = await lane(2.9);
    expect(core.accountOf(policy, null)).toBe('acp-gh-copilot');
    expect(core.laneKind({ provider: 'acp-gh-copilot', model: 'auto' }, HOST)).toBe('account');
    const b = core.budget(policy, core.clock.now(), core.settings(), null);
    expect(b).toMatchObject({ source: 'account', fallbackReason: null });
    expect(b.utilization).toBeCloseTo(0.029);
    expect(core.laneCapacity({ provider: 'acp-gh-copilot', model: 'auto' }, 'x', 2, core.clock.now(), core.settings(), HOST).ok).toBe(true);
    expect((await core.decide(start('a'))).action).toBe('proceed');
  });

  it('holds P2 and P3 at 75%', async () => {
    const { core } = await lane(75);
    expect(await core.decide(start('a'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/P2 and P3 held at 75/) });
  });

  it('holds new work when used up, like any account', async () => {
    const { core } = await lane(100);
    expect(await core.decide(start('a'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/Chat messages window is used up/) });
    expect(await core.decide(start('u', { fromComposer: true, initiator: 'user' }))).toMatchObject({ action: 'wait' });
  });

  it("falls back to Optimus's own token cap only when the reading is unavailable, and says so", async () => {
    const { core, policy } = await lane('error');
    const b = core.budget(policy, core.clock.now(), core.settings(), null);
    expect(b.source).toBe('tokens');
    expect(b.fallbackReason).toMatch(/^account usage (unavailable|last read)/);
    expect(b.fallbackReason).toMatch(/nothing running is stopped, and new work follows Optimus's own token cap of [0-9.]+[kM] per 5 h, not GitHub Copilot's$/);
  });
});

describe('controls: unchanged from main', () => {
  it('another ACP provider with a source set free and a valid reading stays metered', async () => {
    const { core, cloud, clock, db } = setup();
    cloud.ready = ['claude-code', 'acp-antigravity'];
    upsertPolicy(db, { id: 'auto-acp-antigravity', provider: 'acp-antigravity', model_pattern: '*', max_concurrent: 4 }, clock.t);
    setSource(db, { id: 'acp-antigravity', kind: 'free' }, clock.t);
    cloud.quota.set('acp-antigravity', chat(75, clock.t + 3 * DAY, '7d'));
    await core.pollQuotas(clock.t, undefined, true);
    const policy = core.policiesFor('acp-antigravity', 'gemini-helium').find((p) => p.id === 'auto-acp-antigravity')!;
    expect(core.accountOf(policy, null)).toBe('acp-antigravity');
    expect(core.budget(policy, clock.t, core.settings(), null).source).toBe('account');
  });

  it('a model-specific source stays local and unmetered', async () => {
    const { core, clock, db } = setup();
    upsertPolicy(db, { id: 'auto-acp-hermes-agent', provider: 'acp-hermes-agent', model_pattern: '*', max_concurrent: 4 }, clock.t);
    setSource(db, { id: 'custom:qwen4-think', kind: 'local' }, clock.t);
    setSource(db, { id: 'opencode-free', kind: 'free' }, clock.t);
    expect(core.laneKind({ provider: 'acp-hermes-agent', model: 'custom:qwen4-think:default_model' }, null)).toBe('local');
    expect(core.laneKind({ provider: 'acp-opencode', model: 'opencode/deepseek-v4.1-flash-free' }, null)).toBe('local');
    expect(core.accountOf(core.policiesFor('acp-hermes-agent', 'custom:qwen4-think:default_model').find((p) => p.id === 'auto-acp-hermes-agent')!, null)).toBeNull();
  });
});

// #42: Copilot's monthly window resets on the 1st at 00:00 UTC. Its label gives no length, so it had
// no pace line and no daily cap; its month is read from that reset instead.
describe('a monthly window that resets on the 1st (Copilot, #42)', () => {
  const FIRST = Date.UTC(2027, 0, 1);
  it('takes its length from the calendar month it ends', () => {
    expect(windowLength('Chat messages', FIRST)).toBe(31 * DAY);
    expect(windowLength('Chat messages', Date.UTC(2027, 2, 1))).toBe(28 * DAY);
    expect(windowLength('Chat messages', Date.UTC(2028, 2, 1))).toBe(29 * DAY);
  });
  it('leaves a label that gives its length, and a reset that is not the 1st at midnight UTC, as they were', () => {
    expect(windowLength('Weekly limit', FIRST)).toBe(7 * DAY);
    expect(windowLength('Chat messages', FIRST + 1)).toBeNull();
    expect(windowLength('Chat messages', Date.UTC(2027, 0, 2))).toBeNull();
    expect(windowLength('Chat messages', null)).toBeNull();
  });
  it('also for a 30-day month, and never for a window that limits one model only', () => {
    expect(windowLength('Chat messages', Date.UTC(2027, 4, 1))).toBe(30 * DAY);
    expect(windowLength('Fable', FIRST, 'fable')).toBeNull();
    expect(windowLength('Weekly limit', FIRST, 'fable')).toBe(7 * DAY);
  });
  it('gets a pace line: 30.6% used late in the month is under its pace and holds nothing', () => {
    const q = read(chat(30.6, FIRST));
    expect(q.state).toBe('ok');
    expect(q.windows[0]).toMatchObject({ label: 'Chat messages', lengthMs: 31 * DAY });
    expect(q.windows[0]!.pace).not.toBeNull();
    expect(q.windows[0]!.pace!.slack).toBeGreaterThan(0);
  });
  it('and 80% used on the 21st is past its pace line', () => {
    const q = read(chat(80, FIRST));
    expect(q.windows[0]!.pace).not.toBeNull();
    expect(q.windows[0]!.pace!.slack).toBeLessThan(0);
  });
});

describe('the monthly window and the daily cap (#42)', () => {
  it('steps whole days from the 1st, so a day ends at midnight UTC and the cap counts that day', async () => {
    const { accountDay } = await import('../../src/core/quota.js');
    const db = memoryDb();
    const s = getSettings(db);
    const FIRST = Date.UTC(2027, 0, 1);
    recordQuota(db, 'acp-gh-copilot', chat(30.6, FIRST), T, s);
    const day = accountDay(db, 'acp-gh-copilot', T);
    expect(day.start).toBe(Date.UTC(2026, 11, 21));
    expect(day.endsAt).toBe(Date.UTC(2026, 11, 22));
    expect(day.key).toMatch(/^Chat messages@/);
  });
  it('a window with no length and a reset that is not the 1st keeps the plain UTC day', async () => {
    const { accountDay } = await import('../../src/core/quota.js');
    const db = memoryDb();
    const s = getSettings(db);
    recordQuota(db, 'acp-gh-copilot', chat(30.6, T + 10 * DAY), T, s);
    expect(accountDay(db, 'acp-gh-copilot', T).key).toMatch(/^utc@/);
  });
});

describe('an account that reports a week and a monthly window together (review of 1.0.0)', () => {
  it('is capped by the week, not by the month read from a reset on the 1st', async () => {
    const { accountDay } = await import('../../src/core/quota.js');
    const db = memoryDb();
    const s = getSettings(db);
    const FIRST = Date.UTC(2027, 0, 1);
    recordQuota(
      db,
      'claude-code',
      { status: 'ok', windows: [{ label: 'Weekly limit', usedPercent: 40, resetsAt: T + 3 * DAY }, { label: 'Extra usage', usedPercent: 5, resetsAt: FIRST }] },
      T,
      s,
    );
    expect(accountDay(db, 'claude-code', T).key).toMatch(/^Weekly limit@/);
  });
});
