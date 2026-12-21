// Review of #22: an account whose 0% is not measured (its reset moves with each read) is not
// measured spare capacity. It may still take work, after every lane whose room is known.
import { describe, expect, it } from 'vitest';
import { laneOpen } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { input, setup } from '../helpers.js';

const DAY = 86_400_000;
const week = (used: number, resetsAt: number): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }] });

/** Claude is over its pace line; Codex has a little measured room; Antigravity's reset moves with each read. */
async function fleet(codex: number) {
  const ctx = setup();
  const { core, cloud, clock, db } = ctx;
  const reset = clock.t + 4.5 * DAY;
  cloud.ready = ['claude-code', 'codex', 'acp-antigravity'];
  cloud.catalog.set('acp-antigravity', [{ model: 'gemini-helium', isDefault: true }]);
  upsertPolicy(db, { id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 }, clock.t);
  upsertPolicy(db, { id: 'claude-code', fallbacks: 'acp-antigravity, codex' }, clock.t);
  for (let i = 0; i < 3; i++) {
    cloud.quota.set('claude-code', week(40, reset));
    cloud.quota.set('codex', week(codex, reset));
    cloud.quota.set('acp-antigravity', week(0, clock.t + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    clock.advance(600_000);
  }
  return ctx;
}
const held = () => input('w', { providerId: 'claude-code', model: 'claude-x', initiator: 'agent', parentThreadId: 'lead' });

describe('an unmeasured account is not measured spare capacity', () => {
  it('ranks after a lane with measured room', async () => {
    const { core, cloud } = await fleet(34);
    await core.decide(held());
    expect(cloud.moved).toEqual([{ threadId: 'w', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  it('still takes work when no lane has measured room, and says its use is not measured', async () => {
    const { core, cloud } = await fleet(60);
    await core.decide(held());
    expect(cloud.moved).toEqual([{ threadId: 'w', providerId: 'acp-antigravity', model: 'gemini-helium' }]);
    expect(laneOpen(core, { provider: 'acp-antigravity', model: 'gemini-helium' }, 'x', 2, null)).toEqual({ ok: true, why: 'may have room: its account records no use, so its room isn’t measured' });
  });
});
