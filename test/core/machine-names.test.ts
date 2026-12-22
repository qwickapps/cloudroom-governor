// #36: one lookup names every machine. Ids stay internal: a listed machine is its name, an offline
// one "name (offline)", one Cloudroom doesn't list "an unknown machine". Made-up ids and names.
import { describe, expect, it } from 'vitest';
import { machineName, machineNames, nameMachines } from '../../src/core/machines.js';
import { accountWords } from '../../src/core/governor.js';

const M = [
  { id: 'host_9f2c41', name: 'Studio Mac', online: true },
  { id: 'host_77ab02', name: 'Build Box', online: false },
  { id: 'host_blank1', name: '  ', online: true },
];

describe('machineName (#36)', () => {
  it('is the name Cloudroom gives, with (offline) when it is offline', () => {
    expect(machineName('host_9f2c41', M)).toBe('Studio Mac');
    expect(machineName('host_77ab02', M)).toBe('Build Box (offline)');
  });

  it('never gives an id: unknown, missing or unnamed machines are said in words', () => {
    expect(machineName('host_dead00', M)).toBe('an unknown machine');
    expect(machineName(null, M)).toBe('an unknown machine');
    expect(machineName(undefined, M)).toBe('an unknown machine');
    expect(machineName('host_9f2c41', [])).toBe('an unknown machine');
    expect(machineName('host_9f2c41', null)).toBe('an unknown machine');
    expect(machineName('host_blank1', M)).toBe('an unnamed machine');
  });

  it("'' is the Cloudroom server itself", () => {
    expect(machineName('', M)).toBe('the Cloudroom server');
  });

  it('lists several machines in words', () => {
    expect(machineNames(['', 'host_9f2c41', 'host_77ab02'], M)).toBe('the Cloudroom server, Studio Mac and Build Box (offline)');
    expect(machineNames(['host_9f2c41'], M)).toBe('Studio Mac');
    expect(machineNames([], M)).toBe('');
  });

  it('names the machines in text built earlier, so stored details never show an id', () => {
    expect(nameMachines('Codex on host_9f2c41 and host_77ab02; host_dead00 failed', M)).toBe('Codex on Studio Mac and Build Box (offline); an unknown machine failed');
    expect(nameMachines('nothing to name', M)).toBe('nothing to name');
  });

  it('names the machine in an account that is one per machine', () => {
    expect(accountWords('codex@host_9f2c41', M)).toBe('Codex on Studio Mac');
    expect(accountWords('codex@host_dead00', M)).toBe('Codex on an unknown machine');
    expect(accountWords('codex@host_dead00')).toBe('Codex on an unknown machine');
    expect(accountWords('claude-code:me@example.com', M)).toBe('Claude Code (me@example.com)');
  });
});
