// Review of 1.2.6: one odd refusal, and a reserve met exactly.
import { describe, expect, it } from 'vitest';
import { promptLimit, recordRefusal } from '../../src/core/context.js';
import { updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

describe('a refused prompt size', () => {
  const sonnet = { provider: 'claude-code', model: 'claude-sonnet-5-6' };
  it('never cripples a listed model, but lowers it when near the listed size', () => {
    const { db } = setup();
    const listed = promptLimit(db, sonnet)!;
    recordRefusal(db, sonnet, 100, true);
    expect(promptLimit(db, sonnet)).toBe(listed);
    recordRefusal(db, sonnet, listed - 10_000); // estimated, not counted by the provider
    expect(promptLimit(db, sonnet)).toBe(listed);
    recordRefusal(db, sonnet, listed - 10_000, true);
    expect(promptLimit(db, sonnet)).toBe(listed - 10_001);
  });

  it('never lowers a size only the machine lists, by an estimate', () => {
    const { db } = setup();
    const lane = { provider: 'oc', model: 'machine-only' };
    recordRefusal(db, lane, 200_000, false, 400_000);
    expect(promptLimit(db, lane, 400_000)).toBe(400_000);
  });

  it('is the limit of a model nobody lists', () => {
    const { db } = setup();
    const lane = { provider: 'oc', model: 'mystery' };
    recordRefusal(db, lane, 90_000);
    expect(promptLimit(db, lane)).toBe(89_999);
  });
});

describe('the emergency reserve', () => {
  it.each([[82, 18], [59, 41], [58, 42], [57, 43]])('holds background work at exactly %i%% used with %i%% kept', async (used, keep_pct) => {
    const w = setup();
    updateSettings(w.db, { reroute_enabled: false, account_pace: { codex: { ahead: true, keep_pct } } });
    w.cloud.quota.set('codex', { status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt: w.clock.t + 6 * 86_400_000 }] });
    await w.core.pollQuotas(w.clock.t, undefined, true);
    const d = await w.core.decide(input('bg', { providerId: 'codex', model: 'gpt-6-astra', initiator: 'agent', parentThreadId: 'lead' }));
    expect(d.action).toBe('wait');
  });
});
