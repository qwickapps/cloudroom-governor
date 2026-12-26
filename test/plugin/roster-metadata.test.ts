// Tier metadata from the plugin that started a thread (tier_metadata_plugins). On a thread's first
// dispatch only, if Cloudroom stamped the thread's origin as a listed plugin, Optimus reads that
// plugin's metadata namespace for the thread and takes priority 1|2, a preset among the four
// standard ones, and a role. Precedence: a manual override or an existing class > this plugin's own
// metadata > the origin plugin's metadata > the existing rules. 'roster' is a fixture id.
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

type Meta = Record<string, unknown>;

async function load(opts: { trusted?: string[] } = { trusted: ['roster'] }) {
  const clock = new FakeClock();
  // metadata[threadId][pluginId]
  const metadata = new Map<string, Map<string, Meta>>();
  const reads: { threadId: string; pluginId: string }[] = [];
  const failing = new Set<string>();
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        getPluginMetadata: ({ threadId, pluginId }: { threadId: string; pluginId?: string }) => {
          const plugin = pluginId ?? 'usage-governor';
          reads.push({ threadId, pluginId: plugin });
          if (failing.has(`${threadId}:${plugin}`)) throw new Error('metadata read failed');
          return metadata.get(threadId)?.get(plugin) ?? {};
        },
        stop: () => ({ ok: true }),
        send: () => ({ ok: true }),
        events: { list: () => [] },
      } as never,
      system: { providerStates: () => ({ providers: [{ providerId: 'opencode', status: 'ready' }] }), usageLimits: () => ({}) } as never,
    },
  });
  await createPlugin({ clock, complete: null, seedPolicies: TEST_POLICIES, hostRoom: null })(host.bb);
  if (opts.trusted?.length) {
    const r = (await host.harness.callRpc('settings.update', { tier_metadata_plugins: opts.trusted })) as { ok: boolean; error: string | null };
    expect(r).toMatchObject({ ok: true });
  }
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const set = (threadId: string, pluginId: string, m: Meta) => {
    const per = metadata.get(threadId) ?? new Map<string, Meta>();
    per.set(pluginId, m);
    metadata.set(threadId, per);
  };
  /** A first message: `stamped` is the thread's server-stamped origin, `claimed` the message's own. */
  const dispatch = (id: string, o: { stamped?: string | null; claimed?: string | null } = {}) =>
    hook(
      makeMessageDispatchHookContext({
        thread: { id, title: id, parentThreadId: null, originPluginId: o.stamped ?? null },
        requestedExecution: { providerId: 'opencode', model: 'qwen3-coder-30b' },
        parentThreadId: null,
        originPluginId: o.claimed ?? null,
      }),
    );
  const row = (id: string) =>
    host.bb.storage.database().prepare(`SELECT priority, role, preset, source FROM thread_class WHERE thread_id = ?`).get(id) as
      | { priority: number; role: string; preset: string | null; source: string }
      | undefined;
  const defaults = async () => {
    const s = ((await host.harness.callRpc('settings.get', null)) as { settings: { default_preset: string | null; default_priority: number } }).settings;
    // An empty default_preset means a new thread gets no preset.
    return { preset: s.default_preset || null, priority: s.default_priority };
  };
  const rosterReads = () => reads.filter((r) => r.pluginId === 'roster');
  const ownReads = () => reads.filter((r) => r.pluginId === 'usage-governor');
  const event = (name: 'thread.idle' | 'thread.archived' | 'thread.deleted', id: string) =>
    host.harness.emitThreadEvent(name, { thread: makeThreadResponse({ id, status: 'idle' }) } as never);
  const setting = async (patch: Record<string, unknown>) =>
    expect(await host.harness.callRpc('settings.update', patch)).toMatchObject({ ok: true });
  /** One pass of the control loop (it prunes old rows on its first pass). */
  const tick = async () => {
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
  };
  return { host, set, dispatch, row, defaults, reads, rosterReads, ownReads, failing, clock, event, setting, tick };
}

const ROSTER: Meta = { priority: 1, preset: 'smart', role: 'interactive', other: 'ignored', budget: 9 };

describe('tier metadata from the origin plugin', () => {
  it('is a setting, empty by default, editable like the origin lists', async () => {
    const t = await load({ trusted: [] });
    const s = (await t.host.harness.callRpc('settings.get', null)) as { settings: { tier_metadata_plugins: string[] }; defaults: { tier_metadata_plugins: string[] } };
    expect(s.defaults.tier_metadata_plugins).toEqual([]);
    expect(s.settings.tier_metadata_plugins).toEqual([]);
    expect(await t.host.harness.callRpc('settings.update', { tier_metadata_plugins: ['Not An Id'] })).toMatchObject({ ok: false });
  });

  it("uses a trusted origin's priority, preset and role on the first dispatch, and nothing else", async () => {
    const t = await load();
    t.set('a', 'roster', ROSTER);
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 1, role: 'interactive', preset: 'smart' });
    expect(t.row('a')!.source).toMatch(/roster/);
    expect(t.rosterReads()).toEqual([{ threadId: 'a', pluginId: 'roster' }]);
  });

  it('reads nothing from a plugin when the list is empty (the default)', async () => {
    const t = await load({ trusted: [] });
    t.set('a', 'roster', ROSTER);
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.rosterReads()).toEqual([]);
    expect(t.row('a')).toMatchObject({ source: 'default', preset: (await t.defaults()).preset });
  });

  for (const [label, o] of [
    ['an untrusted origin', { stamped: 'other' }],
    ['no origin', { stamped: null }],
    ["the message's own origin claim (not the thread's stamp)", { stamped: null, claimed: 'roster' }],
  ] as const)
    it(`ignores identical metadata from ${label}`, async () => {
      const t = await load();
      t.set('a', 'roster', ROSTER);
      t.set('a', 'other', ROSTER);
      await t.dispatch('a', o);
      expect(t.reads.filter((r) => r.pluginId !== 'usage-governor')).toEqual([]);
      expect(t.row('a')).toMatchObject({ source: 'default', preset: (await t.defaults()).preset });
    });

  it('falls back to the existing rules when the read fails, and still decides', async () => {
    const t = await load();
    t.set('a', 'roster', ROSTER);
    t.failing.add('a:roster');
    const d = await t.dispatch('a', { stamped: 'roster' });
    expect(d).toMatchObject({ action: expect.stringMatching(/proceed|wait/) });
    expect(t.row('a')).toMatchObject({ source: 'default', preset: (await t.defaults()).preset });
  });

  for (const priority of [0, 3, '1', '2', 1.5, null])
    it(`ignores priority ${JSON.stringify(priority)} (only 1 or 2 counts)`, async () => {
      const t = await load();
      t.set('a', 'roster', { priority, preset: 'smart', role: 'loop' });
      await t.dispatch('a', { stamped: 'roster' });
      const r = t.row('a')!;
      expect(r.priority).toBe((await t.defaults()).priority);
      expect(r.priority).not.toBe(0);
      expect(r.source).toBe('default');
    });

  it('uses the default preset for an unknown preset, or one outside the four standard ones', async () => {
    const t = await load();
    await t.host.harness.callRpc('presets.upsert', { id: 'custom', name: 'Custom', lanes: 'opencode:qwen3-coder-30b' });
    t.set('a', 'roster', { priority: 2, preset: 'no-such-preset' });
    t.set('b', 'roster', { priority: 2, preset: 'custom' });
    await t.dispatch('a', { stamped: 'roster' });
    await t.dispatch('b', { stamped: 'roster' });
    const { preset } = await t.defaults();
    expect(t.row('a')).toMatchObject({ priority: 2, preset });
    expect(t.row('b')).toMatchObject({ priority: 2, preset });
  });

  it('takes worker for a role outside interactive, worker and loop', async () => {
    const t = await load();
    t.set('a', 'roster', { priority: 2, role: 'director' });
    t.set('b', 'roster', { priority: 2, role: 'loop' });
    await t.dispatch('a', { stamped: 'roster' });
    await t.dispatch('b', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 2, role: 'worker' });
    expect(t.row('b')).toMatchObject({ priority: 2, role: 'loop' });
  });

  it("lets this plugin's own metadata win over the origin plugin's", async () => {
    const t = await load();
    t.set('a', 'roster', ROSTER);
    t.set('a', 'usage-governor', { priority: 2, preset: 'lightweight' });
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 2, preset: 'lightweight', source: 'thread metadata' });
  });

  it('does not read a known thread again', async () => {
    const t = await load();
    t.set('a', 'roster', { priority: 2 });
    await t.dispatch('a', { stamped: 'roster' });
    t.set('a', 'roster', { priority: 1 });
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.rosterReads()).toHaveLength(1);
    expect(t.row('a')).toMatchObject({ priority: 2 });
  });

  it('keeps a manual priority set before the first dispatch, and reads nothing for it', async () => {
    const t = await load();
    t.set('p', 'roster', ROSTER);
    await t.host.harness.callRpc('threads.setPriority', { threadId: 'p', priority: 2, reason: 'by hand' });
    await t.dispatch('p', { stamped: 'roster' });
    expect(t.row('p')).toMatchObject({ priority: 2, source: 'set by hand' });
    expect(t.rosterReads()).toEqual([]);
    expect(t.ownReads()).toEqual([]);
  });

  it('lets a manual preset set before the first dispatch override only the preset; priority still follows metadata', async () => {
    const t = await load();
    // Roster's priority (2) differs from the default (1), so using it shows.
    t.set('q', 'roster', { ...ROSTER, priority: 2 });
    await t.host.harness.callRpc('threads.setPreset', { threadId: 'q', preset: 'lightweight' });
    await t.dispatch('q', { stamped: 'roster' });
    expect(t.row('q')).toMatchObject({ priority: 2, role: 'interactive', preset: 'lightweight' });
    expect(t.row('q')!.source).toMatch(/roster/);
    expect(t.rosterReads()).toEqual([{ threadId: 'q', pluginId: 'roster' }]);
  });

  for (const priority of [0, 3])
    it(`still applies a valid standard preset when priority ${priority} is rejected (intended)`, async () => {
      const t = await load();
      t.set('a', 'roster', { priority, preset: 'smart' });
      await t.dispatch('a', { stamped: 'roster' });
      expect(t.row('a')).toMatchObject({ priority: (await t.defaults()).priority, source: 'default', preset: 'smart' });
    });
});

// A thread's class row is removed when it is archived and by the retention prune. Coming back must
// not re-read metadata: that could lift a manual P3 to P1, or take a preset back off it.
describe('a thread seen before', () => {
  it('keeps its manual priority and preset after it is archived and comes back, reading no metadata', async () => {
    const t = await load();
    t.set('a', 'roster', { priority: 2 });
    await t.host.harness.callRpc('threads.setPriority', { threadId: 'a', priority: 3, reason: 'by hand' });
    await t.host.harness.callRpc('threads.setPreset', { threadId: 'a', preset: 'lightweight' });
    await t.dispatch('a', { stamped: 'roster' });
    await t.event('thread.archived', 'a');
    expect(t.row('a')).toBeUndefined();

    t.set('a', 'roster', ROSTER);
    t.set('a', 'usage-governor', { priority: 1, preset: 'super-smart' });
    const before = t.reads.length;
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 3, role: 'loop', source: 'set by hand', preset: 'lightweight' });
    expect(t.reads.slice(before)).toEqual([]);
  });

  it('keeps a metadata class it got before, after it is archived and comes back', async () => {
    const t = await load();
    t.set('a', 'roster', { priority: 2, preset: 'smart' });
    await t.dispatch('a', { stamped: 'roster' });
    await t.event('thread.archived', 'a');
    t.set('a', 'roster', ROSTER);
    const before = t.reads.length;
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 2, preset: 'smart' });
    expect(t.reads.slice(before)).toEqual([]);
  });

  it('keeps its class and manual preset after the retention prune, even once its origin is trusted', async () => {
    const t = await load({ trusted: [] });
    await t.setting({ p3_origin_plugins: ['roster'] });
    await t.host.harness.callRpc('threads.setPreset', { threadId: 'a', preset: 'lightweight' });
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 3, preset: 'lightweight' });
    await t.event('thread.idle', 'a');

    await t.setting({ tier_metadata_plugins: ['roster'] });
    t.set('a', 'roster', ROSTER);
    t.clock.advance(15 * 86_400_000);
    await t.tick();
    expect(t.row('a')).toBeUndefined();

    const before = t.reads.length;
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 3, role: 'loop', preset: 'lightweight' });
    expect(t.reads.slice(before)).toEqual([]);
  });

  it('forgets it once the thread is deleted', async () => {
    const t = await load();
    await t.host.harness.callRpc('threads.setPriority', { threadId: 'a', priority: 3, reason: 'by hand' });
    await t.dispatch('a', { stamped: 'roster' });
    await t.event('thread.archived', 'a');
    await t.event('thread.deleted', 'a');
    t.set('a', 'roster', ROSTER);
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 1, preset: 'smart' });
    expect(t.rosterReads()).toEqual([{ threadId: 'a', pluginId: 'roster' }]);
  });

  it('keeps its preset when a priority is set on it while archived, and undo restores the priority', async () => {
    const t = await load();
    t.set('a', 'roster', { priority: 2, preset: 'smart' });
    await t.dispatch('a', { stamped: 'roster' });
    await t.event('thread.archived', 'a');
    const r = (await t.host.harness.callRpc('changes.apply', { title: 'low', ops: [{ kind: 'threadPriority', threadId: 'a', priority: 3, reason: 'by hand' }] })) as { ok: boolean; change: { id: number } };
    // Known from before, though it has no row: the change finds it.
    expect(r).toMatchObject({ ok: true });
    expect(t.row('a')).toMatchObject({ priority: 3, source: 'set by hand', preset: 'smart' });
    expect(await t.host.harness.callRpc('changes.undo', { id: r.change.id })).toMatchObject({ ok: true });
    expect(t.row('a')).toMatchObject({ priority: 2, preset: 'smart' });
  });

  it('keeps its priority when a preset is set on it while archived, and shows it at once', async () => {
    const t = await load();
    await t.host.harness.callRpc('threads.setPriority', { threadId: 'a', priority: 3, reason: 'by hand' });
    await t.dispatch('a', { stamped: 'roster' });
    await t.event('thread.archived', 'a');
    await t.host.harness.callRpc('threads.setPreset', { threadId: 'a', preset: 'lightweight' });
    expect(t.row('a')).toMatchObject({ priority: 3, role: 'loop', source: 'set by hand', preset: 'lightweight' });
    expect(((await t.host.harness.callRpc('threads.explain', { threadId: 'a' })) as { priority: number }).priority).toBe(3);
    const before = t.reads.length;
    await t.dispatch('a', { stamped: 'roster' });
    expect(t.row('a')).toMatchObject({ priority: 3, preset: 'lightweight' });
    expect(t.reads.slice(before)).toEqual([]);
  });

  it('stays pinned to a model picked by hand after it is archived, until it is given a preset', async () => {
    const t = await load();
    const db = t.host.bb.storage.database();
    const pinned = () => (db.prepare(`SELECT pinned FROM thread_class WHERE thread_id = 'a'`).get() as { pinned: number }).pinned;
    await t.dispatch('a', { stamped: 'roster' });
    db.prepare(`UPDATE thread_class SET pinned = 1 WHERE thread_id = 'a'`).run();
    await t.event('thread.archived', 'a');
    await t.dispatch('a', { stamped: 'roster' });
    expect(pinned()).toBe(1);
    await t.event('thread.archived', 'a');
    await t.host.harness.callRpc('threads.setPreset', { threadId: 'a', preset: 'lightweight' });
    expect(pinned()).toBe(0);
  });

  it('keeps its preset when threads.setPriority (the page and CLI path) is used on it while archived', async () => {
    const t = await load();
    t.set('a', 'roster', { priority: 2, preset: 'smart' });
    await t.dispatch('a', { stamped: 'roster' });
    await t.event('thread.archived', 'a');
    expect(t.row('a')).toBeUndefined();
    expect(await t.host.harness.callRpc('threads.setPriority', { threadId: 'a', priority: 3, reason: 'by hand' })).toMatchObject({ ok: true });
    expect(t.row('a')).toMatchObject({ priority: 3, source: 'set by hand', preset: 'smart' });
  });
});
