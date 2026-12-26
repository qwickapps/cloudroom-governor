// #32 (folded into #36): the progress read and the live view through the real server code, against a
// fake host that behaves as Cloudroom does: threads.events.list refuses a limit over 100 (HTTP 400),
// filters by type, pages with afterSeq, and orders by seq. A step is open until its item completes,
// its turn ends (turn/completed or system/thread/interrupted), or a newer turn is requested.
import { createFakePluginHost } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin, sdkPort } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

type Ev = { type: string; seq: number; createdAt: number; data: Record<string, unknown> };

function host(events: Ev[]) {
  const calls: { limit: number; afterSeq: string | null }[] = [];
  const list = ({ types, order, limit, afterSeq }: { threadId: string; types?: readonly string[]; order?: 'asc' | 'desc'; limit?: string; afterSeq?: string }) => {
    const n = Number(limit ?? 50);
    calls.push({ limit: n, afterSeq: afterSeq ?? null });
    if (n > 100) throw new Error('HTTP 400: Thread event limit cannot exceed 100');
    let rows = events.filter((e) => !types || types.includes(e.type));
    if (afterSeq !== undefined) rows = rows.filter((e) => e.seq > Number(afterSeq));
    rows = [...rows].sort((a, b) => (order === 'desc' ? b.seq - a.seq : a.seq - b.seq));
    return rows.slice(0, n);
  };
  const h = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: { list: () => [], get: () => ({}), events: { list } } as never,
      providers: { list: () => [], models: () => ({ models: [] }) } as never,
      system: { providerStates: () => ({ providers: [] }), usageLimits: () => ({}) } as never,
    },
  });
  return { h, calls };
}

let seq = 0;
const ev = (type: string, data: Record<string, unknown> = {}): Ev => ({ type, seq: ++seq, createdAt: 1_000 + seq, data });
const cmd = { type: 'commandExecution', id: 'c1', command: 'npx vitest run' };

/** A started command followed by `others` completions of other items, then (maybe) its own. */
function turn(others: number, done: boolean): Ev[] {
  seq = 0;
  return [
    ev('turn/started'),
    ev('item/started', { item: { ...cmd, status: 'pending' } }),
    ...Array.from({ length: others }, (_, i) => ev('item/completed', { item: { type: 'fileRead', id: `r${i}`, path: `f${i}.ts`, status: 'completed' } })),
    ...(done ? [ev('item/completed', { item: { ...cmd, status: 'completed' } })] : []),
  ];
}

describe('the progress read pages within Cloudroom\'s limit (#32)', () => {
  for (const n of [50, 100, 101, 250])
    it(`${n} later events: never asks for more than 100 at once, and finds the step's completion`, async () => {
      for (const done of [true, false]) {
        const { h, calls } = host(turn(n, done));
        const a = await sdkPort(h.bb).turnActivity('t');
        expect(calls.every((c) => c.limit <= 100)).toBe(true);
        expect(a.openItem ?? null).toEqual(done ? null : { id: 'c1', kind: 'commandExecution', startedAt: 1_002 });
      }
    });
});

describe('a turn that failed or was replaced leaves no step open (#32)', () => {
  it('system/thread/interrupted with no turn/completed ends the open step', async () => {
    const events = turn(3, false);
    events.push(ev('system/thread/interrupted', { reason: 'provider error' }));
    const { h } = host(events);
    expect((await sdkPort(h.bb).turnActivity('t')).openItem ?? null).toBeNull();
  });

  it('a newer turn request supersedes the pending step; a steer does not', async () => {
    const steer = turn(2, false);
    steer.push(ev('client/turn/requested', { requestId: 'r2', target: { kind: 'steer' } }));
    expect((await sdkPort(host(steer).h.bb).turnActivity('t')).openItem).toMatchObject({ id: 'c1' });
    const next = turn(2, false);
    next.push(ev('client/turn/requested', { requestId: 'r2', target: { kind: 'new' } }));
    expect((await sdkPort(host(next).h.bb).turnActivity('t')).openItem ?? null).toBeNull();
  });
});

async function live(events: Ev[]) {
  const { h, calls } = host(events);
  await createPlugin({ clock: new FakeClock(), complete: null, seedPolicies: TEST_POLICIES, hostRoom: null })(h.bb);
  const r = (await h.harness.callRpc('threads.live', { threadIds: ['t'] })) as { live: Record<string, { doing: string | null; active: boolean; feed: { text: string; active: boolean }[] } | null> };
  return { l: r.live.t!, calls };
}

describe('live activity through the server (#32)', () => {
  it('an item completed while its turn still runs is said as done; the turn goes on', async () => {
    seq = 0;
    const { l } = await live([
      ev('turn/started'),
      ev('item/started', { item: { ...cmd, status: 'pending' } }),
      ev('item/completed', { item: { ...cmd, status: 'completed' } }),
      ev('item/started', { item: { type: 'reasoning', id: 'th', status: 'pending' } }),
    ]);
    expect(l.feed.find((f) => /unit tests/.test(f.text))).toEqual(expect.objectContaining({ text: 'Ran unit tests', active: false }));
    expect(l).toMatchObject({ doing: 'Thinking', active: true });
  });

  it('a failed command says so and is not running', async () => {
    seq = 0;
    const { l } = await live([ev('item/started', { item: { ...cmd, status: 'pending' } }), ev('item/completed', { item: { ...cmd, status: 'failed', exitCode: 1 } })]);
    expect(l).toMatchObject({ doing: 'Ran unit tests (failed)', active: false });
  });

  it('a turn interrupted without turn/completed, or replaced by a newer request, leaves nothing running', async () => {
    for (const end of [ev('system/thread/interrupted', { reason: 'provider error' }), ev('client/turn/requested', { requestId: 'r2', target: { kind: 'new' } })]) {
      seq = 0;
      const started = ev('item/started', { item: { ...cmd, status: 'pending' } });
      const { l } = await live([started, { ...end, seq: 2, createdAt: 1_002 }]);
      expect(l.active).toBe(false);
      expect(l.doing).toBe('Ran unit tests');
      expect(l.feed.every((f) => !f.active)).toBe(true);
    }
  });

  it('takes +N -M from the edit event itself: its counts, or its diff when it gives no counts', async () => {
    seq = 0;
    const diff = ['--- a/README.md', '+++ b/README.md', '@@ -1,3 +1,4 @@', ' keep', '-old line', '+new line', '+another', ' keep'].join('\n');
    const { l } = await live([
      ev('item/completed', { item: { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: 'docs/README.md', kind: 'update', diff, diffStats: { added: 30, removed: 2 } }] } }),
      ev('item/completed', { item: { type: 'fileChange', id: 'f2', status: 'completed', changes: [{ path: 'src/notes.md', kind: 'update', diff }] } }),
    ]);
    expect(l.feed.map((f) => f.text)).toEqual(['Edited notes.md +2 -1', 'Edited README.md +30 -2']);
  });

  it('reads the live view within the limit', async () => {
    seq = 0;
    const { calls } = await live(turn(150, false));
    expect(calls.every((c) => c.limit <= 100)).toBe(true);
  });
});
