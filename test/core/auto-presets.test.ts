// Auto presets: the reproduction of the Smart / Sonnet 5.5 -> 5.6 loop first, then each behavior. Fixtures only:
// providers and models here are generic stand-ins, and nothing is a real account, key or prompt.
import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { input, setup } from '../helpers.js';

const MIN = 60_000;
const rerouted = (db: ReturnType<typeof setup>['db'], thread: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'rerouted' AND thread_id = ?`).get(thread) as { n: number }).n;

/** Smart lists claude-sonnet-5-5 first; the catalog then replaces it with 5.6 (as a provider update does). */
async function afterReplacement() {
  const w = setup();
  w.cloud.ready = ['claude-code', 'codex', 'acp-hermes-lead'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-5', contextWindow: 1_000_000, vision: true }, { model: 'claude-sonnet-5-5', contextWindow: 200_000, vision: true }, { model: 'claude-haiku-5-5', contextWindow: 200_000 }]);
  w.cloud.catalog.set('codex', [{ model: 'gpt-6-astra', contextWindow: 400_000 }]);
  w.cloud.catalog.set('acp-hermes-lead', [{ model: 'custom:qwen4-think:default_model' }, { model: 'custom:qwen4-local:default_model' }]);
  await w.core.syncProviders();
  for (const id of ['claude-code', 'codex']) upsertPolicy(w.db, { id, min_launch_interval_ms: 0 }, w.clock.t);
  // The provider update: 5.5 is gone, 5.6 is there.
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-5', contextWindow: 1_000_000, vision: true }, { model: 'claude-sonnet-5-6', contextWindow: 200_000, vision: true }, { model: 'claude-haiku-5-5', contextWindow: 200_000 }]);
  await w.core.syncProviders();
  w.core.setThreadPreset('t', 'smart');
  return w;
}
const agent = (provider: string, model: string, id = 't') => input(id, { providerId: provider, model, initiator: 'agent', parentThreadId: 'lead' });

describe('reproduction: Smart loses Sonnet 5.5 to 5.6', () => {
  it('a thread on the replacement model is kept on it (it is Smart\'s successor), not moved off the preset', async () => {
    const w = await afterReplacement();
    const d = await w.core.decide(agent('claude-code', 'claude-sonnet-5-6'));
    expect(d.action).toBe('proceed');
    expect(w.cloud.moved).toEqual([]);
    expect(rerouted(w.db, 't')).toBe(0);
  });

  it('a stale provider/model pair is never re-issued in a loop: one move, then backed-off holds and one "stuck" event', async () => {
    const w = await afterReplacement();
    // The queued message keeps asking for the model it was sent with, whatever lane the thread is moved to.
    for (let i = 0; i < 6; i++) {
      w.clock.advance(2_000);
      await w.core.decide(agent('codex', 'claude-sonnet-5-6'));
    }
    expect(w.cloud.moved.length).toBeLessThanOrEqual(1);
    expect(rerouted(w.db, 't')).toBeLessThanOrEqual(1);
    expect((w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'reroute_stuck' AND thread_id = 't'`).get() as { n: number }).n).toBe(1);
    void MIN;
  });
});
