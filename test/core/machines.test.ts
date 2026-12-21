import { describe, expect, it } from 'vitest';
import { laneOnMachine, loadErrorWords, type MachineCatalog } from '../../src/core/machines.js';

const machine = (over: Partial<MachineCatalog> = {}): MachineCatalog => ({
  id: 'host-a',
  name: 'Machine A',
  online: true,
  reason: null,
  providers: [
    {
      id: 'gateway',
      name: 'Team gateway',
      available: true,
      scope: 'host',
      error: null,
      models: [
        { model: 'team/coder', displayName: 'Team Coder', isDefault: true, selectedOnly: false },
        { model: 'team/old', displayName: null, isDefault: false, selectedOnly: true },
      ],
    },
    { id: 'codex', name: 'Codex', available: true, scope: 'host', error: 'reading its model list timed out', models: [] },
    { id: 'off', name: 'Off', available: false, scope: 'host', error: null, models: [] },
  ],
  ...over,
});

describe('laneOnMachine', () => {
  it('reads a listed model as available, a selected-only one as such, and an unlisted one as absent', () => {
    expect(laneOnMachine(machine(), { provider: 'gateway', model: 'team/coder' })).toEqual({ state: 'available', why: null });
    expect(laneOnMachine(machine(), { provider: 'gateway', model: 'team/old' }).state).toBe('selected-only');
    expect(laneOnMachine(machine(), { provider: 'gateway', model: 'team/none' })).toEqual({ state: 'absent', why: "team/none isn't in Team gateway's list on Machine A" });
  });

  it('takes a provider-only lane as available when the provider lists a normal model', () => {
    expect(laneOnMachine(machine(), { provider: 'gateway', model: null }).state).toBe('available');
  });

  it('never calls a model absent when its list could not be read or the machine is offline', () => {
    expect(laneOnMachine(machine(), { provider: 'codex', model: 'codex-mini' })).toEqual({ state: 'unknown', why: 'reading its model list timed out' });
    expect(laneOnMachine(machine({ online: false, reason: 'Machine A is disconnected', providers: [] }), { provider: 'gateway', model: 'team/coder' })).toEqual({
      state: 'unknown',
      why: 'Machine A is disconnected',
    });
  });

  it('reads a provider that lists no models without an error as unknown, not absent', () => {
    const m = machine({ providers: [{ id: 'quiet', name: 'Quiet', available: true, scope: 'host', error: null, models: [] }] });
    expect(laneOnMachine(m, { provider: 'quiet', model: 'x' }).state).toBe('unknown');
    expect(laneOnMachine(m, { provider: 'quiet', model: null }).state).toBe('unknown');
  });

  it('calls a provider that is missing or not available on the machine absent', () => {
    expect(laneOnMachine(machine(), { provider: 'nowhere', model: 'x' }).state).toBe('absent');
    expect(laneOnMachine(machine(), { provider: 'off', model: 'x' })).toEqual({ state: 'absent', why: "Off isn't available on Machine A" });
  });

  it('puts Cloudroom load errors in plain words without their detail', () => {
    expect(loadErrorWords({ code: 'auth_required' })).toBe('it needs signing in on this machine');
    expect(loadErrorWords({ code: 'timeout', hostUnavailable: 'suspended' })).toBe('the machine is suspended');
    expect(loadErrorWords({ code: 'something-new' })).toBe("its model list couldn't be read");
  });
});
