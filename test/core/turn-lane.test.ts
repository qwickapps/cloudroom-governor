// The lane a turn was REQUESTED on is not the lane its thread is SET to. A move changes the thread's setting; the queued message
// keeps its own model, and a turn runs on what it asked for. Sanitized: generic ids, no thread content.
import { describe, expect, it } from 'vitest';
import { explain } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { heldLine } from '../../src/ui/Threads.js';
import { input, setup } from '../helpers.js';

async function fleet() {
  const w = setup();
  w.cloud.ready = ['claude-code'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 0, max_concurrent: 6 }, w.clock.t);
  upsertPreset(w.db, { id: 'lightweight', lanes: 'claude-code:claude-haiku-5-5', mode: 'auto' }, w.clock.t);
  return w;
}
const asks = (id: string, model: string) => input(id, { providerId: 'claude-code', model, initiator: 'agent', parentThreadId: 'lead' });
const lease = (w: Awaited<ReturnType<typeof fleet>>, id: string) => w.db.prepare('SELECT turn_provider, turn_model FROM leases WHERE thread_id = ?').get(id);

describe('the turn that runs versus the thread setting', () => {
  it('a message for the preset\'s second model, on a thread Optimus set to its first, is admitted for what it asked and both lanes are recorded; the thread setting is no promise about the next message', async () => {
    const w = await fleet();
    upsertPreset(w.db, { id: 'both', lanes: 'claude-code:claude-haiku-5-5, claude-code:claude-opus-5-6' }, w.clock.t);
    w.core.setThreadPreset('wi', 'both');
    w.clock.advance(6_000);
    // A message that asks for the second model by default is moved to the first (ranking), so the thread is set to Haiku.
    expect(await w.core.decide(asks('wi', 'claude-opus-5-6'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/moved to claude-code \(claude-haiku-5-5\)/) });
    w.clock.advance(6_000);
    // The same message asked again: the second model is on the preset, so it takes its own checks on its own lane and the thread stays set to Haiku.
    expect((await w.core.decide(asks('wi', 'claude-opus-5-6'))).action).toBe('proceed');
    expect(lease(w, 'wi')).toEqual({ turn_provider: 'claude-code', turn_model: 'claude-opus-5-6' });
    const ev = (w.db.prepare(`SELECT detail FROM governor_events WHERE kind = 'admitted' AND thread_id = 'wi'`).get() as { detail: string }).detail;
    expect(ev).toMatch(/admitted for claude-code \(claude-opus-5-6\); thread set to claude-code \(claude-haiku-5-5\)/);
    expect(explain(w.core, 'wi').summary).toMatch(/Admitted for claude-code \(claude-opus-5-6\), which is what its message asked for \(Cloudroom's events do not confirm the model that ran\)\. Thread set to claude-code \(claude-haiku-5-5\); a new message can name its own model/);
  });

  it('a turn on the thread\'s own lane says nothing extra', async () => {
    const w = await fleet();
    w.core.setThreadPreset('ok', 'lightweight');
    w.clock.advance(6_000);
    expect((await w.core.decide(asks('ok', 'claude-haiku-5-5'))).action).toBe('proceed');
    expect(lease(w, 'ok')).toEqual({ turn_provider: 'claude-code', turn_model: 'claude-haiku-5-5' });
    expect((w.db.prepare(`SELECT detail FROM governor_events WHERE kind = 'admitted' AND thread_id = 'ok'`).get() as { detail: string }).detail).toBe('admitted for claude-code (claude-haiku-5-5)');
    expect(explain(w.core, 'ok').summary).toMatch(/^Running on claude-code \(claude-haiku-5-5\)/);
  });

  it('the page words a running turn by the lane it asked for and names the thread setting when it differs', () => {
    const base = { governed: 'running', since: 0, provider: 'claude-code', model: 'claude-haiku-5-5' };
    const line = heldLine({ ...base, turnProvider: 'claude-code', turnModel: 'claude-opus-5-6' }, 5 * 60_000)!;
    expect(line).toMatch(/^Admitted for .*Opus.* · 5 min · Thread set to .*Haiku.*$/);
    expect(heldLine({ ...base, turnProvider: 'claude-code', turnModel: 'claude-haiku-5-5' }, 5 * 60_000)).not.toMatch(/the thread is set to/);
    expect(heldLine(base, 5 * 60_000)).toMatch(/^Working on .*Haiku.* for 5 min$/); // no recorded turn: only the thread's setting is known
  });
});
