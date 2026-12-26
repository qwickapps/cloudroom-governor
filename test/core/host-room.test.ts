import { describe, expect, it } from 'vitest';
import { ROOM_CHECK_MS } from '../../src/core/governor.js';
import { fromMeminfo, judgeRoom, type HostPressure } from '../../src/core/hostload.js';
import { listChanges } from '../../src/core/changes.js';
import { updateSettings } from '../../src/core/settings.js';
import { snapshot } from '../../src/core/stats.js';
import { input, setup } from '../helpers.js';

const OVERLOADED: HostPressure = { memAvailFrac: 0.04, swapUsedFrac: 1, loadPerCpu: 7.5 };
const RECOVERED: HostPressure = { memAvailFrac: 0.45, swapUsedFrac: 0.4, loadPerCpu: 0.8 };
// Dec 26, 18:30 UTC on the 4 GB server: 500 MB available, swap 4093 of 4095 MB, load 15 on 2 CPUs.
const THAT_EVENING = { ...fromMeminfo('MemTotal: 3960936 kB\nMemAvailable: 512000 kB\nSwapTotal: 4193280 kB\nSwapFree: 2048 kB\n'), loadPerCpu: 15 / 2 };

describe('room on a machine', () => {
  it('judges memory, swap and load in plain words, and eases only once all clear', () => {
    const t = judgeRoom(OVERLOADED, false);
    expect(t.tight).toBe(true);
    expect(t.why).toBe('only 4% of its memory is free, its swap is 100% full and it has 7.5 times more work waiting than CPU cores');
    expect(judgeRoom({ memAvailFrac: 0.5, swapUsedFrac: 0.81, loadPerCpu: 0.5 }, false)).toMatchObject({ tight: false, slow: 'its swap is 81% full' });
    expect(judgeRoom({ memAvailFrac: 0.5, swapUsedFrac: 0.9, loadPerCpu: 0.5 }, false).tight).toBe(true); // full swap alone is a shortage
    expect(judgeRoom({ memAvailFrac: 0.5, swapUsedFrac: 0.86, loadPerCpu: 0.5 }, true).tight).toBe(true); // not yet eased
    expect(judgeRoom({ memAvailFrac: 0.15, swapUsedFrac: 0, loadPerCpu: 0.5 }, false).tight).toBe(false);
    expect(judgeRoom({ memAvailFrac: 0.15, swapUsedFrac: 0, loadPerCpu: 0.5 }, true).tight).toBe(true); // not yet eased
    expect(judgeRoom(RECOVERED, true).tight).toBe(false);
    expect(judgeRoom({ memAvailFrac: null, swapUsedFrac: null, loadPerCpu: null }, true).tight).toBe(false);
  });

  it('replays the server’s own record of Dec 26: a healthy day never stops, the bad minutes do', () => {
    const at = (availMb: number, swap: number, load5 = 0.5) => ({ memAvailFrac: availMb / 3868, memAvailBytes: availMb * 1024 ** 2, swapUsedFrac: swap / 100, loadPerCpu: load5 / 2 });
    // 06:00 to 15:00: 1000 to 1450 MB free, swap 63 to 80%, load 0.5 to 3.5, in every combination.
    for (const mb of [1000, 1200, 1450]) for (const swap of [63, 72, 80]) for (const load of [0.5, 2, 3.5]) expect(judgeRoom(at(mb, swap, load), false).tight).toBe(false);
    expect(judgeRoom(at(1200, 75), false)).toMatchObject({ tight: false, slow: null });
    for (const [mb, swap, load] of [[595, 91, 0.5], [841, 100, 0.5], [556, 99, 15]] as const) expect(judgeRoom(at(mb, swap, load), false).tight).toBe(true); // 16:30, 16:40, 18:30
    expect(judgeRoom(at(728, 70, 12.5), false).tight).toBe(true); // 16:50, on load
    expect(judgeRoom(at(1333, 86), false)).toMatchObject({ tight: false, slow: 'its swap is 86% full' }); // 18:20
    expect(judgeRoom(at(1351, 57, 11.4), true)).toEqual({ tight: true, slow: null, why: 'it has 5.7 times more work waiting than CPU cores' }); // 18:40
    expect(judgeRoom(at(900, 85), true).tight).toBe(false); // clears here
  });

  it('reads /proc/meminfo', () => {
    const text = 'MemTotal:        4000000 kB\nMemFree:          100000 kB\nMemAvailable:     200000 kB\nSwapTotal:       2000000 kB\nSwapFree:          20000 kB\n';
    expect(fromMeminfo(text)).toEqual({ memAvailFrac: 0.05, swapUsedFrac: 0.99, memAvailBytes: 200000 * 1024 });
    expect(fromMeminfo('MemTotal: 100 kB\n')).toEqual({ memAvailFrac: null, swapUsedFrac: null, memAvailBytes: null });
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

  it('on the numbers of Dec 26 18:30 only urgent work and a person start, urgent a minute apart, then the rest one a minute', async () => {
    let now: HostPressure = THAT_EVENING;
    const { core, clock } = await ctx(() => now);
    // Before the first tick, as right after a restart.
    const fromLead = await core.decide(input('relayed', { initiator: 'user', parentThreadId: null }));
    expect(fromLead).toMatchObject({ action: 'wait', reason: expect.stringMatching(/only 500 MB of memory is free, its swap is 100% full and it has 7\.5 times/) });
    core.setThreadPriority('u1', 0);
    core.setThreadPriority('u2', 0);
    clock.advance(6000);
    expect(await core.decide(input('u1'))).toEqual({ action: 'proceed' });
    clock.advance(6000);
    expect(await core.decide(input('u2'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('a minute apart') });
    clock.advance(ROOM_CHECK_MS * 2);
    now = RECOVERED;
    await core.tick();
    clock.advance(6000);
    expect(await core.decide(input('u2'))).toEqual({ action: 'proceed' }); // the urgent one that waited goes first
    clock.advance(60_000);
    expect(await core.decide(input('relayed', { initiator: 'user', parentThreadId: null }))).toEqual({ action: 'proceed' }); // then the lead's message
    clock.advance(60_000);
    expect(await core.decide(input('a', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
    clock.advance(6000);
    expect(await core.decide(input('b', { parentThreadId: 'lead' }))).toMatchObject({ action: 'wait', reason: expect.stringContaining('a minute apart') });
    clock.advance(60_000);
    for (const done of ['u1', 'u2']) await core.threadEnded(done, 'thread idle'); // free slots: only the pacing is under test
    expect(await core.decide(input('b', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
  });

  it('getting short of room only spaces the starts, and ends as soon as both measures are fine', async () => {
    let now: HostPressure = { memAvailFrac: 0.34, memAvailBytes: 1333 * 1024 ** 2, swapUsedFrac: 0.86, loadPerCpu: 0.5 };
    const { core, clock } = await ctx(() => now);
    expect(await core.decide(input('a', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
    clock.advance(6000);
    expect(await core.decide(input('b', { parentThreadId: 'lead' }))).toMatchObject({ action: 'wait', reason: expect.stringContaining('getting short of room (its swap is 86% full)') });
    expect(snapshot(core).busyHosts).toEqual([]); // nothing is held for good
    now = { ...now, swapUsedFrac: 0.7 };
    clock.advance(ROOM_CHECK_MS);
    await core.tick();
    expect(await core.decide(input('b', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
  });

  it('holds while a usage reset waits too, and each machine on its own', async () => {
    const { core, clock, db, cloud } = await ctx(() => OVERLOADED);
    cloud.hostPressure = async (id) => (id === 'other' ? null : OVERLOADED); // a machine is read before its first start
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
