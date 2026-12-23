// A provider refusing a task (content-policy / cyber-safety, errorInfo.category "policy") is not a
// quota or rate limit: retrying the same provider is refused again. The thread's work moves to
// the next provider of its preset, and the refusing provider is skipped for that thread.
// Event shape: Cloudroom `turn.failed` / `provider/error` carry errorInfo
// { category: 'policy', providerCode: 'cyberPolicy' | 'misalignmentPolicyViolation' } (seen in a live thread log).
import { describe, expect, it } from 'vitest';
import { classifyFailure, type FailedTurn } from '../../src/core/recovery.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset, type CatalogModel } from '../../src/core/presets.js';
import { updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const fail = (over: Partial<FailedTurn> = {}): FailedTurn => ({
  threadId: 't', requestId: 'req-1', category: 'policy', providerCode: 'cyberPolicy', httpStatus: null,
  inputAccepted: false, attemptNumber: 1, interruptionReason: null, turnStartedBeforeBoot: false, ...over,
});
const ALL = ['accept-edits', 'auto', 'full'];
const MACHINE: Record<string, CatalogModel[]> = {
  codex: [{ model: 'gpt-6.2-sol', isDefault: true, permissionModes: ALL }],
  'claude-code': [{ model: 'claude-opus-5-6', isDefault: true, permissionModes: ALL }],
};
async function fleet(lanes = 'codex:gpt-6.2-sol, claude-code:claude-opus-5-6') {
  const ctx = setup();
  const { core, cloud, db, clock } = ctx;
  cloud.ready = ['claude-code', 'codex'];
  for (const id of ['claude-code', 'codex']) upsertPolicy(db, { id, min_launch_interval_ms: 0 }, clock.t);
  Object.assign(cloud, { threadCatalog: async (_t: string, ps: string[]) => new Map(ps.filter((p) => MACHINE[p]).map((p) => [p, MACHINE[p]!])) });
  upsertPreset(db, { id: 'p', name: 'P', lanes }, clock.t);
  core.setThreadPreset('t', 'p');
  // Priority 2 (agent work) so recovery applies; the thread runs on codex.
  await core.decide(input('t', { providerId: 'codex', model: 'gpt-6.2-sol', initiator: 'agent', parentThreadId: 'lead', hostId: 'mac', permissionMode: 'full' }));
  cloud.status.set('t', 'error');
  return ctx;
}
const next = () => input('t', { providerId: 'codex', model: 'gpt-6.2-sol', initiator: 'agent', parentThreadId: 'lead', hostId: 'mac', permissionMode: 'full' });

describe('provider refusal', () => {
  it('is its own failure class, retried (on another provider) and not treated as fatal', () => {
    const v = classifyFailure(fail());
    expect(v.cls).toBe('refusal');
    expect(v.retry).toBe(true);
    expect(v.maxRetries).toBe(1);
    expect(classifyFailure(fail({ providerCode: 'misalignmentPolicyViolation' })).cls).toBe('refusal');
  });
  it('queues a retry and the retry starts on the next preset provider, not the refusing one', async () => {
    const { core, cloud } = await fleet();
    await core.turnFailed(fail());
    expect(cloud.retries).toHaveLength(1);
    await core.threadEnded('t', 'thread failed');
    await core.decide(next());
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'claude-code', model: 'claude-opus-5-6' }]);
  });
  it('does not retry when no other provider of the preset can take it; escalates', async () => {
    const { core, cloud, db } = await fleet('codex:gpt-6.2-sol');
    await core.turnFailed(fail());
    expect(cloud.retries).toEqual([]);
    expect((db.prepare(`SELECT detail FROM governor_events WHERE kind = 'recovery_escalated'`).get() as { detail: string }).detail).toMatch(/no other provider/);
  });
  it('does nothing different when refusal_failover is off (stays fatal-like: no retry)', async () => {
    const { core, cloud, db } = await fleet();
    updateSettings(db, { refusal_failover: false });
    await core.turnFailed(fail());
    expect(cloud.retries).toEqual([]);
  });
  it('a rate limit does not exclude the provider', async () => {
    const { core, cloud } = await fleet();
    await core.turnFailed(fail({ category: 'rate-limit', providerCode: null }));
    await core.threadEnded('t', 'thread failed');
    await core.decide(next());
    expect(cloud.moved).toEqual([]);
  });
});
