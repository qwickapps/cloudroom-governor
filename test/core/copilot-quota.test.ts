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
  ] as const)
    it(`is still refused with ${label}`, () => {
      const q = read(reading);
      expect(q.state).toBe('unavailable');
      expect(q.error).toMatch(/^refused reading for /);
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

// The owner set Copilot's source to 'free' (change #24). A real reading must not override that: the
// lane is not metered against the account unless its policy names the account (quota_provider) or
// the source is set to an account.
describe('a Copilot reading and the source kind the owner set', () => {
  async function lane(o: { source?: 'free' | 'account'; policyQuota?: boolean; used?: number }) {
    const ctx = setup();
    const { core, cloud, clock, db } = ctx;
    cloud.ready = ['claude-code', 'codex', 'acp-gh-copilot'];
    cloud.catalog.set('acp-gh-copilot', [{ model: 'auto', isDefault: true }]);
    upsertPolicy(db, { id: 'auto-acp-gh-copilot', provider: 'acp-gh-copilot', model_pattern: '*', max_concurrent: 4, min_launch_interval_ms: 0, ...(o.policyQuota ? { quota_provider: 'acp-gh-copilot' } : {}) }, clock.t);
    if (o.source === 'free') setSource(db, { id: 'acp-gh-copilot', kind: 'free' }, clock.t);
    if (o.source === 'account') setSource(db, { id: 'acp-gh-copilot', kind: 'account', quota_provider: 'acp-gh-copilot' }, clock.t);
    cloud.quota.set('acp-gh-copilot', chat(o.used ?? 75, clock.t + 10 * DAY));
    // A machine reading too, as live (it records the account on that machine).
    cloud.hostQuota.set('host_45ibckqjb6', new Map([['acp-gh-copilot', chat(o.used ?? 75, clock.t + 10 * DAY)]]));
    await core.decide(input('seen', { providerId: 'claude-code', model: 'claude-x', hostId: 'host_45ibckqjb6' }));
    await core.threadEnded('seen', 'thread idle');
    await core.pollQuotas(clock.t, undefined, true);
    const policy = core.policiesFor('acp-gh-copilot', 'auto').find((p) => p.id === 'auto-acp-gh-copilot')!;
    return { ...ctx, policy };
  }
  const p2 = (id: string) => input(id, { providerId: 'acp-gh-copilot', model: 'auto', initiator: 'agent', parentThreadId: 'lead', hostId: 'host_45ibckqjb6' });

  it('free source: the lane stays free (local), is not metered by the reading, and has no unavailable-account note', async () => {
    const { core, policy } = await lane({ source: 'free' });
    expect(core.laneKind({ provider: 'acp-gh-copilot', model: 'auto' }, 'host_45ibckqjb6')).toBe('local');
    expect(core.accountOf(policy, 'host_45ibckqjb6')).toBeNull();
    expect(core.budget(policy, core.clock.now(), core.settings(), 'host_45ibckqjb6')).toMatchObject({ source: 'tokens', fallbackReason: null });
    // 75% used on the account, but the lane isn't metered against it.
    expect((await core.decide(p2('a'))).action).toBe('proceed');
  });

  it("free source with the policy's quota_provider set: the reading drives admission", async () => {
    const { core } = await lane({ source: 'free', policyQuota: true });
    expect(await core.decide(p2('a'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/P2 and P3 held at 75/) });
  });

  it('account source with its quota_provider: the reading drives admission', async () => {
    const { core } = await lane({ source: 'account' });
    expect(core.laneKind({ provider: 'acp-gh-copilot', model: 'auto' }, 'host_45ibckqjb6')).toBe('account');
    expect(await core.decide(p2('a'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/P2 and P3 held at 75/) });
  });
});
