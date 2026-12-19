import { describe, expect, it } from 'vitest';
import type { GovernorCore } from '../../src/core/governor.js';
import type { FailedTurn } from '../../src/core/recovery.js';
import { updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const events = (core: GovernorCore, kind: string) =>
  core.db.prepare(`SELECT thread_id, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { thread_id: string | null; detail: string }[];

const fail = (threadId: string, over: Partial<FailedTurn> = {}): FailedTurn => ({
  threadId,
  requestId: `req-${threadId}`,
  category: 'connection-failed',
  httpStatus: null,
  inputAccepted: false,
  attemptNumber: 1,
  interruptionReason: null,
  turnStartedBeforeBoot: false,
  ...over,
});

type Ctx = ReturnType<typeof setup>;

/** Start a subagent on the provider, then fail its turn and free its slot. */
async function runAndFail(ctx: Ctx, id: string, provider = 'opencode', over: Partial<FailedTurn> = {}) {
  ctx.clock.advance(6000); // past every policy's launch interval
  const model = provider === 'opencode' ? 'qwen3-coder-30b' : 'some-model';
  expect(await ctx.core.decide(input(id, { parentThreadId: 'lead', providerId: provider, model }))).toEqual({ action: 'proceed' });
  ctx.cloud.status.set(id, 'error');
  await ctx.core.turnFailed(fail(id, over));
  await ctx.core.threadEnded(id, 'thread failed');
}

async function downed(over: Partial<FailedTurn> = {}) {
  const ctx = setup();
  for (const id of ['a', 'b', 'c']) await runAndFail(ctx, id, 'opencode', over);
  return ctx;
}

describe('provider outages', () => {
  it('marks a provider down after 3 network failures in a row and holds its agent work', async () => {
    const ctx = await downed();
    const { core, clock } = ctx;
    expect(events(core, 'provider_down')).toHaveLength(1);
    expect(events(core, 'provider_down')[0]!.detail).toMatch(/opencode: 3 failures in a row \(connection-failed\).*5 min/);
    const d = await core.decide(input('next', { parentThreadId: 'lead' }));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('opencode is down'), sendAt: clock.t + 300_000 });
  });

  it('lets a message a person sent through', async () => {
    const { core, clock } = await downed();
    clock.advance(3000);
    expect(await core.decide(input('mine', { fromComposer: true, initiator: 'user' }))).toEqual({ action: 'proceed' });
  });

  it("doesn't count failures a retry can't fix, or ones spread past the window", async () => {
    const ctx = setup();
    for (const id of ['a', 'b', 'c']) await runAndFail(ctx, id, 'opencode', { category: 'unauthorized' });
    expect(events(ctx.core, 'provider_down')).toEqual([]);
    await runAndFail(ctx, 'd');
    await runAndFail(ctx, 'e');
    ctx.clock.advance(600_001);
    await runAndFail(ctx, 'f');
    expect(events(ctx.core, 'provider_down')).toEqual([]);
  });

  it('a turn that ends normally resets the count', async () => {
    const ctx = setup();
    await runAndFail(ctx, 'a');
    await runAndFail(ctx, 'b');
    ctx.clock.advance(3000);
    await ctx.core.decide(input('ok', { parentThreadId: 'lead' }));
    await ctx.core.threadEnded('ok', 'thread idle');
    await runAndFail(ctx, 'c');
    expect(events(ctx.core, 'provider_down')).toEqual([]);
  });

  it('after the pause one try is allowed; a failure sends it back down for twice as long', async () => {
    const ctx = await downed();
    ctx.clock.advance(300_000);
    await runAndFail(ctx, 'trial');
    const down = events(ctx.core, 'provider_down');
    expect(down).toHaveLength(2);
    expect(down[1]!.detail).toMatch(/failed again after a pause.*10 min/);
  });

  it('a turn that ends normally after the pause brings it back', async () => {
    const ctx = await downed();
    ctx.clock.advance(300_000);
    expect(await ctx.core.decide(input('trial', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
    await ctx.core.threadEnded('trial', 'thread idle');
    expect(events(ctx.core, 'provider_up')[0]!.detail).toBe('opencode works again');
    expect(ctx.core.providerOutage('opencode')).toBeNull();
  });

  it('still counts outages when retries are switched off', async () => {
    const ctx = setup();
    updateSettings(ctx.db, { recovery_enabled: false });
    for (const id of ['a', 'b', 'c']) await runAndFail(ctx, id);
    expect(events(ctx.core, 'provider_down')).toHaveLength(1);
    expect(ctx.cloud.retries).toEqual([]);
  });

  it('moves agent work off a down provider to a fallback lane', async () => {
    const ctx = setup();
    for (const id of ['a', 'b', 'c']) await runAndFail(ctx, id, 'claude-code');
    expect(ctx.core.providerOutage('claude-code')).not.toBeNull();
    ctx.clock.advance(3000);
    const d = await ctx.core.decide(input('lead-2', { parentThreadId: 'lead', providerId: 'claude-code', model: 'some-model' }));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('claude-code is down') });
    expect(ctx.cloud.moved).toEqual([{ threadId: 'lead-2', providerId: 'codex', model: null }]);
    expect(events(ctx.core, 'rerouted')[0]!.detail).toMatch(/claude-code is down/);
  });

  it('never moves work onto a down provider', async () => {
    const ctx = setup();
    for (const id of ['a', 'b', 'c']) await runAndFail(ctx, id, 'codex');
    expect(ctx.core.laneCapacity({ provider: 'codex', model: null }, 'x', 2).ok).toBe(false);
  });
});
