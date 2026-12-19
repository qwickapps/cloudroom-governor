// Merge blocker found after the review of 719a111: two starts arriving together must not both
// pass a cap, on any matching policy.
import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { input, setup } from '../helpers.js';

const agent = { parentThreadId: 'lead', initiator: 'agent' as const };

describe('concurrent starts never oversubscribe a cap', () => {
  it('two agent starts at once on a cap of 1: exactly one proceeds', async () => {
    const { core, db, clock } = setup();
    upsertPolicy(db, { id: 'one', display_name: 'One', provider: 'acp-x', model_pattern: '*', max_concurrent: 1, reserved_slots: 0, min_launch_interval_ms: 0 }, clock.t);
    const d = await Promise.all([core.decide(input('a', { providerId: 'acp-x', model: 'm', ...agent })), core.decide(input('b', { providerId: 'acp-x', model: 'm', ...agent }))]);
    expect(d.filter((x) => x.action === 'proceed')).toHaveLength(1);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM leases`).get() as { n: number }).n).toBe(1);
  });

  it('also across every matching policy: a secondary cap of 1 is not oversubscribed', async () => {
    const { core, db, clock } = setup();
    // Hermes has room; Qwen (every Qwen model, any provider) has one slot.
    upsertPolicy(db, { id: 'local-qwen', max_concurrent: 1, reserved_slots: 0, min_launch_interval_ms: 0 }, clock.t);
    upsertPolicy(db, { id: 'hermes', min_launch_interval_ms: 0 }, clock.t);
    const hermesQwen = (id: string) => input(id, { providerId: 'acp-hermes-agent', model: 'qwen3-coder-30b', ...agent });
    const opencodeQwen = (id: string) => input(id, { providerId: 'opencode', model: 'qwen3-coder-30b', ...agent });
    const d = await Promise.all([core.decide(hermesQwen('a')), core.decide(opencodeQwen('b')), core.decide(hermesQwen('c'))]);
    expect(d.filter((x) => x.action === 'proceed')).toHaveLength(1);
    const qwen = db.prepare(`SELECT COUNT(*) AS n FROM lease_policies WHERE policy_id = 'local-qwen'`).get() as { n: number };
    expect(qwen.n).toBe(1);
  });

  it('many starts at once on a cap of 3 admit exactly 3', async () => {
    const { core, db, clock } = setup();
    upsertPolicy(db, { id: 'three', display_name: 'Three', provider: 'acp-y', model_pattern: '*', max_concurrent: 3, reserved_slots: 0, min_launch_interval_ms: 0 }, clock.t);
    const ids = Array.from({ length: 10 }, (_, i) => `t${i}`);
    const d = await Promise.all(ids.map((id) => core.decide(input(id, { providerId: 'acp-y', model: 'm', ...agent }))));
    expect(d.filter((x) => x.action === 'proceed')).toHaveLength(3);
  });
});
