import { describe, expect, it } from 'vitest';
import { soleLane } from '../../src/core/insight.js';

const lane = (provider: string, model: string | null = null) => ({ lane: { provider, model } });

describe('a held thread with no other lane says why', () => {
  const out = (why: string) => ({ ...lane('acp-opencode', 'x'), ok: false, why });
  it('names the only lane, groups the reasons, and says it cannot move when a harness cannot run in its permission mode', () => {
    const text = soleLane('claude-code (claude-haiku-5-5)', [out('its harness does not support auto permission'), out('its harness does not support auto permission'), { ...lane('pi', 'free'), ok: false, why: 'its harness does not support auto permission' }], 'Lightweight');
    expect(text).toContain('claude-code (claude-haiku-5-5) is the only lane it can run on right now');
    expect(text).toContain('3 lanes: its harness does not support auto permission');
    expect(text).toContain('It cannot move, so it waits for this lane.');
  });
  it('says it moves when another lane has room when the reasons are only room', () => {
    const text = soleLane('claude-code', [{ ...lane('codex', 'x'), ok: false, why: 'has no room for this tier now' }], 'Smart');
    expect(text).toContain('The other 1 lane of Smart is out');
    expect(text).toContain('It moves when a lane that is only short of room has room');
  });
  it('a mix of reasons says only the room-short lanes can open up', () => {
    const text = soleLane('claude-code', [{ ...lane('codex', 'x'), ok: false, why: 'has no room for this tier now' }, { ...lane('pi', 'free'), ok: false, why: 'its harness does not support auto permission' }], 'Smart');
    expect(text).toContain('The other 2 lanes of Smart are out');
    expect(text).toContain('the others cannot change by waiting');
  });
  it('says nothing when a lane is open, there is no preset or there is nothing else', () => {
    expect(soleLane('a', [{ ...lane('b'), ok: true, why: 'has room now' }], 'Smart')).toBe('');
    expect(soleLane('a', [out('x')], null)).toBe('');
    expect(soleLane('a', [], 'Smart')).toBe('');
  });
});
