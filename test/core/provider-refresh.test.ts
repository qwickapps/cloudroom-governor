import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundPort } from '../../src/core/dispatch-deadline.js';
import { GovernorCore } from '../../src/core/governor.js';
import { snapshot } from '../../src/core/stats.js';
import { setup } from '../helpers.js';

afterEach(() => vi.useRealTimers());

describe('the background provider refresh', () => {
  it('has 30 seconds, while reads behind a start keep 4', async () => {
    vi.useFakeTimers();
    const slow = () => new Promise<string[]>((done) => setTimeout(() => done(['codex']), 25_000));
    const port = boundPort({ providers: slow, threadStatus: slow });
    const providers = port.providers();
    const status = expect(port.threadStatus()).rejects.toThrow(/threadStatus timed out after 4000 ms/);
    await vi.advanceTimersByTimeAsync(25_000);
    await status;
    expect(await providers).toEqual(['codex']);
    const never = boundPort({ providers: () => new Promise(() => undefined) }).providers();
    const given = expect(never).rejects.toThrow(/providers timed out after 30000 ms/);
    await vi.advanceTimersByTimeAsync(30_000);
    await given;
  });

  it('never runs twice at once', async () => {
    const { core, cloud } = setup();
    await Promise.all([core.syncProviders(), core.syncProviders()]);
    expect(cloud.providerReadsAsked).toBe(1);
  });

  it('keeps the other machines when one does not answer, and says which', async () => {
    const { core, cloud, clock } = setup();
    cloud.machines = [{ id: 'server', name: 'rupa' }, { id: 'laptop', name: 'MacBook Air' }];
    await core.syncProviders();
    const at = clock.t;
    cloud.silent.add('laptop');
    clock.advance(300_000);
    cloud.ready = ['codex'];
    await core.syncProviders();
    expect(core.readyProviderList()).toEqual(expect.arrayContaining(['codex', 'claude-code'])); // the laptop's last list still counts
    expect(snapshot(core).providers).toEqual({ at, missed: ['MacBook Air'] });
  });

  it('after a restart and a failed read still has the last good list', async () => {
    const { core, cloud, clock, db } = setup();
    cloud.machines = [{ id: 'server', name: 'rupa' }];
    await core.syncProviders();
    const before = core.readyProviderList();
    cloud.silent.add('server');
    const again = new GovernorCore(db, cloud, clock, () => undefined, () => 0.5);
    expect(again.readyProviderList()).toEqual(before);
    await again.syncProviders();
    expect(again.readyProviderList()).toEqual(before);
    expect(again.providerAge()).toEqual({ at: clock.t, missed: ['rupa'] });
  });
});
