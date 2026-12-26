import { describe, expect, it } from 'vitest';
import { ROOM_CHECK_MS } from '../../src/core/governor.js';
import { fromMeminfo, judgeRoom, type HostPressure } from '../../src/core/hostload.js';
import { listChanges } from '../../src/core/changes.js';
import { updateSettings } from '../../src/core/settings.js';
import { snapshot } from '../../src/core/stats.js';
import { input, setup } from '../helpers.js';

const OVERLOADED: HostPressure = { memAvailFrac: 0.04, swapUsedFrac: 1, loadPerCpu: 7.5 };
const RECOVERED: HostPressure = { memAvailFrac: 0.45, swapUsedFrac: 0.9, loadPerCpu: 0.8 };

describe('room on a machine', () => {
  it('judges memory, swap and load in plain words, and eases only once all clear', () => {
    const t = judgeRoom(OVERLOADED, false);
    expect(t.tight).toBe(true);
    expect(t.why).toBe('only 4% of its memory is free, its swap is 100% full and it has 7.5 times more work waiting than CPU cores');
    expect(judgeRoom({ memAvailFrac: 0.5, swapUsedFrac: 1, loadPerCpu: 0.5 }, false).tight).toBe(false); // old swap alone is no shortage
    expect(judgeRoom({ memAvailFrac: 0.15, swapUsedFrac: 0, loadPerCpu: 0.5 }, false).tight).toBe(false);
    expect(judgeRoom({ memAvailFrac: 0.15, swapUsedFrac: 0, loadPerCpu: 0.5 }, true).tight).toBe(true); // not yet eased
    expect(judgeRoom(RECOVERED, true).tight).toBe(false);
    expect(judgeRoom({ memAvailFrac: null, swapUsedFrac: null, loadPerCpu: null }, true).tight).toBe(false);
  });

  it('reads /proc/meminfo', () => {
    const text = 'MemTotal:        4000000 kB\nMemFree:          100000 kB\nMemAvailable:     200000 kB\nSwapTotal:       2000000 kB\nSwapFree:          20000 kB\n';
    expect(fromMeminfo(text)).toEqual({ memAvailFrac: 0.05, swapUsedFrac: 0.99 });
    expect(fromMeminfo('MemTotal: 100 kB\n')).toEqual({ memAvailFrac: null, swapUsedFrac: null });
  });

  async function ctx(reading: () => HostPressure | null) {
    const c = setup();
    c.cloud.hostPressure = async () => reading();
    return c;
  }

  it('holds new agent work on an overloaded machine, lets a person and urgent work through, stops nothing, and starts the work once it recovers', async () => {
    let now: HostPressure | null = null;
    const { core, clock, cloud } = await ctx(() => now);
    expect(await core.decide(input('running', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
    now = OVERLOADED;
    await core.tick();
    clock.advance(6000);
    const held = await core.decide(input('next', { parentThreadId: 'lead' }));
    expect(held).toMatchObject({ action: 'wait', reason: expect.stringMatching(/^Optimus: The Cloudroom server is short of room \(only 4% of its memory is free.*\); new work there starts once it has room$/), sendAt: clock.t + ROOM_CHECK_MS });
    expect(await core.decide(input('mine', { fromComposer: true, initiator: 'user' }))).toEqual({ action: 'proceed' });
    expect(cloud.stopped).toEqual([]);
    expect(snapshot(core).busyHosts).toEqual([{ hostId: null, name: 'The Cloudroom server', why: expect.stringContaining('memory'), since: expect.any(Number) }]);
    const hist = listChanges(core, {}).changes;
    expect(hist[0]).toMatchObject({ title: 'Held new agent work on The Cloudroom server: it is short of room', who: 'optimus', status: 'applied', canUndo: false });

    now = RECOVERED;
    clock.advance(ROOM_CHECK_MS);
    await core.tick();
    expect(snapshot(core).busyHosts).toEqual([]);
    expect(listChanges(core, {}).changes[0]).toMatchObject({ title: 'Let new work start on The Cloudroom server again', who: 'optimus' });
    clock.advance(6000);
    expect(await core.decide(input('next', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
  });

  it('holds while a usage reset waits too, and each machine on its own', async () => {
    const { core, clock, db } = await ctx(() => OVERLOADED);
    updateSettings(db, { usage_resets: [{ id: 'r1', account: 'opencode', expiresAt: clock.t + 3_600_000, note: null, usedAt: null }] });
    await core.tick();
    clock.advance(6000);
    expect(await core.decide(input('a', { parentThreadId: 'lead' }))).toMatchObject({ action: 'wait', reason: expect.stringContaining('short of room') });
    clock.advance(1_000);
    expect(await core.decide(input('b', { parentThreadId: 'lead', hostId: 'other' }))).toEqual({ action: 'proceed' });
  });

  it('keeps today’s behaviour on a machine it can’t read, and when the guard is off', async () => {
    const off = await ctx(() => null);
    await off.core.tick();
    expect(await off.core.decide(input('a', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
    expect(listChanges(off.core, {}).changes).toEqual([]);

    const g = await ctx(() => OVERLOADED);
    updateSettings(g.db, { room_guard: false });
    await g.core.tick();
    expect(await g.core.decide(input('a', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
  });
});

describe('reading the room from Cloudroom', () => {
  it('reads only the server’s own machine: no machine, or one named like this computer', async () => {
    const { hostname } = await import('node:os');
    const { sdkPort } = await import('../../server.js');
    const bb = { sdk: { hosts: { list: async () => [{ id: 'own', name: hostname().toUpperCase() }, { id: 'other', name: 'some-other-box' }] } } } as never;
    const port = sdkPort(bb, undefined, async () => OVERLOADED);
    expect(await port.hostPressure!(null)).toEqual(OVERLOADED);
    expect(await port.hostPressure!('own')).toEqual(OVERLOADED);
    expect(await port.hostPressure!('other')).toBeNull();
    expect(await sdkPort(bb, undefined, null).hostPressure!(null)).toBeNull();
  });
});
