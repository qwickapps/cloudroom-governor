// Replay tests: a week of the fleet's work through the real governor, compared with no governor
// and with the governor as it was before the pacing work (slots, tiers and a hard stop only).
// They show that the pacing never lets an account run out before it resets, that the Director
// keeps running all week, and that more of the agents' work gets done.
import { beforeAll, describe, expect, it } from 'vitest';
import { fleetWeek, replay, type Result } from './sim.js';

// The local lane names its model: a Hermes lane with no model could run anything, so its account
// is unknown and it is never a fallback.
const LANES = { 'claude-code': 'codex, acp-hermes-lead:qwen4-think', codex: 'claude-code, acp-hermes-lead:qwen4-think' };
const results: Record<string, Result> = {};
const row = (name: string, r: Result) =>
  `${name.padEnd(22)} done ${String(r.completedSteps).padStart(5)}  lost ${String(r.lostSteps).padStart(4)}  refused ${String(r.refusals).padStart(5)}  ` +
  `claude week ${r.weekUsedAtReset['claude-code']!.toFixed(1).padStart(5)}% (full on day ${r.weekFullOnDay['claude-code'] ?? '-'})  ` +
  `codex week ${r.weekUsedAtReset.codex!.toFixed(1).padStart(5)}% (full on day ${r.weekFullOnDay.codex ?? '-'})  Director max wait ${r.directorMaxWaitMin} min`;

beforeAll(async () => {
  results.none = await replay(fleetWeek(), 'none');
  results.static = await replay(fleetWeek(), 'static');
  results.full = await replay(fleetWeek(), 'full');
  results.fullLocal = await replay(fleetWeek({ local: true }), 'full', { fallbacks: LANES });
  results.outside = await replay(fleetWeek({ outside: true }), 'full');
  console.log(['', row('no governor', results.none), row('slots and hard stop', results.static), row('adaptive pacing', results.full), row('pacing + local lane', results.fullLocal), row('pacing, shared account', results.outside)].join('\n'));
}, 300_000);

describe('a week of fleet work (6 leads, 2 loops, the Director, a person)', () => {
  it('without a governor the accounts run out days before they reset, and the Director is shut out', () => {
    const r = results.none!;
    expect(r.weekFullOnDay['claude-code']).toBeLessThan(5);
    expect(r.exhaustedSteps['claude-code 7d']).toBeGreaterThan(2 * 288); // more than two days at 100%
    expect(r.refusals).toBeGreaterThan(1000);
    expect(r.lostSteps).toBeGreaterThan(0); // turns cut off mid-way
    expect(r.directorMaxWaitMin).toBeGreaterThan(24 * 60);
  });

  it('with adaptive pacing no window ever reaches its limit, and nothing is refused or cut off', () => {
    for (const key of ['full', 'fullLocal', 'outside'] as const) {
      const r = results[key]!;
      expect(r.exhaustedSteps, key).toEqual({});
      expect(r.refusals, key).toBe(0);
      expect(r.lostSteps, key).toBe(0);
      expect(Math.max(...Object.values(r.peak)), key).toBeLessThan(95);
    }
  });

  it('it still spends the accounts: close to the pace line by the reset, not hoarded', () => {
    const r = results.full!;
    // The pace line ends at 90% (10 points kept back); the forecast and min slack cost a little more.
    expect(r.weekUsedAtReset['claude-code']).toBeGreaterThan(85);
    expect(r.weekUsedAtReset.codex).toBeGreaterThan(85);
    // The old governor stopped well short on Codex, with its fixed thresholds on the weekly window.
    expect(r.weekUsedAtReset.codex).toBeGreaterThan(results.static!.weekUsedAtReset.codex! + 25);
  });

  it('gets more of the agents\' work done than either baseline', () => {
    const full = results.full!;
    expect(full.completedSteps).toBeGreaterThan(results.static!.completedSteps * 1.3);
    // The leads (P2) do twice the work they do with no governor, where the loops flood Codex.
    expect(full.completedByTier.P2).toBeGreaterThan(results.none!.completedByTier.P2! * 2);
    // With a local lane to fall back on, the fleet keeps working when both accounts are at their line.
    expect(results.fullLocal!.completedSteps).toBeGreaterThan(results.none!.completedSteps * 2);
    expect(results.fullLocal!.completedByProvider['acp-hermes-lead']).toBeGreaterThan(0);
  });

  it('the Director never waits more than one check, all week', () => {
    for (const key of ['full', 'fullLocal', 'outside'] as const) {
      expect(results[key]!.directorMaxWaitMin, key).toBeLessThanOrEqual(5);
      expect(results[key]!.completedByTier.P0, key).toBe(results.static!.completedByTier.P0);
    }
  });

  it('adapts to use from outside the governor (another machine on the same account)', () => {
    const r = results.outside!;
    expect(r.weekUsedAtReset['claude-code']).toBeGreaterThan(85);
    // The governor gave up Claude Code work to make room for the outside use.
    expect(r.completedByProvider['claude-code']).toBeLessThan(results.full!.completedByProvider['claude-code']!);
  });
});
