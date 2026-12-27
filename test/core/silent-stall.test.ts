// Silent stalls (1.2.5): a free OpenCode model out of quota starts a turn and writes nothing at all (Dec 26: turn/started, turn/input/accepted, then
// no item event until Cloudroom's ten-minute notice).
import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import type { TurnActivity } from '../../src/core/stall.js';
import { input, setup, T0 } from '../helpers.js';

const MIN = 60_000;
const silent: TurnActivity = { progressSeq: 7, progressAt: T0, watchdog: null, itemAt: null };

async function fleet() {
  const w = setup();
  w.cloud.ready = ['oc'];
  w.cloud.catalog.set('oc', [{ model: 'a' }, { model: 'b' }, { model: 'c' }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'auto-oc', provider: 'oc', model_pattern: '*', max_concurrent: 8, min_launch_interval_ms: 0, quota_provider: null }, w.clock.t);
  upsertPreset(w.db, { id: 'build', lanes: 'oc:a, oc:b, oc:c' }, w.clock.t);
  const toParent = () => w.cloud.sent.filter((m) => m.threadId === 'lead').map((m) => m.text);
  const start = async (id: string, model = 'a', preset: string | null = 'build') => {
    w.clock.advance(3_000); // launch pacing
    if (preset) w.core.setThreadPreset(id, preset);
    const d = await w.core.decide(input(id, { providerId: 'oc', model, initiator: 'agent', parentThreadId: 'lead' }));
    w.cloud.status.set(id, 'active');
    w.cloud.parents.set(id, 'lead');
    w.cloud.activity.set(id, { ...silent, progressAt: w.clock.t });
    return d;
  };
  const run = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      w.clock.advance(MIN);
      await w.core.tick();
    }
  };
  return { ...w, start, run, toParent };
}

describe('a turn that writes nothing', () => {
  it('is noticed after 4 minutes and restarts on the next model of its preset, not the same one', async () => {
    const w = await fleet();
    await w.start('t1');
    await w.run(3);
    expect(w.cloud.stopped).toEqual([]);
    await w.run(2);
    expect(w.cloud.stopped).toEqual(['t1']);
    expect(w.cloud.moved).toEqual([{ threadId: 't1', providerId: 'oc', model: 'b' }]);
  });

  it('keeps 10 minutes once it has written, and a running command never counts as silent', async () => {
    const w = await fleet();
    await w.start('t1');
    w.cloud.activity.set('t1', { ...silent, progressAt: w.clock.t + 1, itemAt: w.clock.t + 1 });
    await w.start('t2');
    w.cloud.activity.set('t2', { ...silent, progressAt: w.clock.t, openItem: { id: 'i', kind: 'commandExecution', startedAt: w.clock.t } });
    await w.run(8);
    expect(w.cloud.stopped).toEqual([]);
    await w.run(3);
    expect(w.cloud.stopped).toEqual(['t1']);
  });

  it('keeps a pinned model and tells the parent at once', async () => {
    const w = await fleet();
    await w.start('t1', 'a', null);
    await w.run(5);
    expect(w.cloud.moved).toEqual([]);
    expect(w.toParent()).toEqual([expect.stringMatching(/no output at all for .*restarted on the same model/)]);
  });

  it('closes a model after two silent stalls, shows until when, lets one trial through and doubles', async () => {
    const w = await fleet();
    await w.start('t1');
    await w.start('t2');
    await w.run(5);
    expect(w.core.blockLines()).toEqual([expect.stringMatching(/A \(Oc\): not answering, trying again at \d\d:\d\d UTC$/)]);
    // Neither stalled thread was restarted on it, and a new start is not admitted on it.
    expect(w.cloud.moved.every((m) => m.model !== 'a')).toBe(true);
    expect(((await w.start('t3')) as { reason: string }).reason).toMatch(/moved to oc \(b\) because .*not answering/);
    const until = () => (w.db.prepare("SELECT until, strikes FROM lane_blocks WHERE kind = 'silent'").get() as { until: number; strikes: number });
    const first = until().until;
    w.clock.advance(first - w.clock.t + 1);
    expect(w.core.blockLines()).toEqual([]);
    await w.start('t4'); // the trial
    expect(until()).toMatchObject({ strikes: 2, until: w.clock.t + 4 * 3_600_000 });
    const second = await w.core.decide(input('t5', { providerId: 'oc', model: 'a', initiator: 'agent', parentThreadId: 'lead' }));
    expect(second.action).toBe('wait');
  });

  it('a trial that ends without output leaves the model closed; one with output opens it', async () => {
    const w = await fleet();
    await w.start('t1');
    await w.start('t2');
    await w.run(5);
    const blocked = () => w.db.prepare("SELECT 1 FROM lane_blocks WHERE kind = 'silent'").get() !== undefined;
    const until = (w.db.prepare("SELECT until FROM lane_blocks WHERE kind = 'silent'").get() as { until: number }).until;
    w.clock.advance(until - w.clock.t + 1);
    const trial = async (id: string, itemAt: () => number | null) => {
      await w.start(id);
      w.cloud.activity.set(id, { ...silent, progressAt: w.clock.t, itemAt: itemAt() });
      w.clock.advance(1000);
      w.cloud.status.set(id, 'idle');
      await w.core.threadEnded(id, 'thread idle');
    };
    await trial('t4', () => null);
    expect(blocked()).toBe(true);
    w.clock.advance(4 * 3_600_000);
    await trial('t6', () => undefined as never); // not known
    expect(blocked()).toBe(true);
    w.clock.advance(8 * 3_600_000);
    await trial('t5', () => w.clock.t + 500);
    expect(blocked()).toBe(false);
  });

  it('a pinned model that keeps stalling still ends with a message to the parent', async () => {
    const w = await fleet();
    await w.start('t1', 'a', null);
    for (let n = 0; n < 4; n++) {
      await w.run(6);
      w.cloud.status.set('t1', 'idle');
      await w.core.threadEnded('t1', 'thread idle');
      w.db.prepare('DELETE FROM lane_blocks').run(); // as after its pause
      w.clock.advance(MIN);
      await w.core.decide(input('t1', { providerId: 'oc', model: 'a', initiator: 'agent', parentThreadId: 'lead' }));
      w.cloud.status.set('t1', 'active');
      w.cloud.activity.set('t1', { ...silent, progressAt: w.clock.t });
    }
    expect(w.toParent().join('\n')).toMatch(/Stalled\. /);
  });
});
