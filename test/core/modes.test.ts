import { describe, expect, it } from 'vitest';
import { allowedModes, chooseMode } from '../../src/core/modes.js';

const FULL_ONLY = ['full'];
const ALL = ['accept-edits', 'auto', 'full'];


describe('chooseMode: a flexible request takes the narrowest mode the lane, parent and launcher all allow', () => {
  it('a Full-only free lane is offered Full when the parent runs in Full', () => {
    expect(chooseMode(FULL_ONLY, { mode: 'flexible', parentMode: 'full', launcherModes: ALL as never })).toEqual({ mode: 'full', why: null });
  });
  it('a Full-only lane is refused for a parent in Auto, and says why', () => {
    const r = chooseMode(FULL_ONLY, { mode: 'flexible', parentMode: 'auto', launcherModes: ALL as never });
    expect(r.mode).toBeNull();
    expect(r.why).toMatch(/supports only full.*parent \(auto\)/);
  });
  it('a launcher that allows only Auto refuses a Full-only lane even under a Full parent', () => {
    const r = chooseMode(FULL_ONLY, { mode: 'flexible', parentMode: 'full', launcherModes: ['auto'] });
    expect(r.mode).toBeNull();
    expect(r.why).toMatch(/launcher does not allow/);
  });
  it('an Auto-capable harness gets the narrowest allowed mode, not Full', () => {
    expect(chooseMode(ALL, { mode: 'flexible', parentMode: 'full', launcherModes: ALL as never }).mode).toBe('accept-edits');
    expect(chooseMode(['auto', 'full'], { mode: 'flexible', parentMode: 'full', launcherModes: ALL as never }).mode).toBe('auto');
  });
  it('an Auto-only harness is used in Auto under an Auto or Full parent, not under an accept-edits parent', () => {
    expect(chooseMode(['auto'], { mode: 'flexible', parentMode: 'auto' }).mode).toBe('auto');
    expect(chooseMode(['auto'], { mode: 'flexible', parentMode: 'full' }).mode).toBe('auto');
    expect(chooseMode(['auto'], { mode: 'flexible', parentMode: 'accept-edits' }).mode).toBeNull();
  });
  it('missing launcher information never offers Full; missing parent information adds no cap', () => {
    expect(allowedModes({ mode: 'flexible' })).toEqual(['accept-edits', 'auto']);
    expect(chooseMode(FULL_ONLY, { mode: 'flexible', parentMode: 'full' }).mode).toBeNull();
    expect(chooseMode(FULL_ONLY, { mode: 'flexible', launcherModes: ['full'] }).mode).toBe('full');
  });
  it('parent and launcher with nothing in common allow nothing', () => {
    expect(chooseMode(ALL, { mode: 'flexible', parentMode: 'accept-edits', launcherModes: ['full'] })).toMatchObject({ mode: null });
  });
  it('a harness that reports no modes proves nothing: the narrowest allowed mode is used', () => {
    expect(chooseMode(null, { mode: 'flexible', parentMode: 'auto' }).mode).toBe('accept-edits');
  });
});

describe('chooseMode: an explicit choice is kept or refused, never swapped', () => {
  it('Auto on a Full-only lane is refused, not turned into Full', () => {
    expect(chooseMode(FULL_ONLY, { mode: 'auto', parentMode: 'full', launcherModes: ALL as never })).toEqual({ mode: null, why: 'its harness does not support auto permission' });
  });
  it('Full is refused when the parent runs in Auto', () => {
    expect(chooseMode(ALL, { mode: 'full', parentMode: 'auto', launcherModes: ALL as never }).why).toMatch(/more than its parent \(auto\)/);
  });
  it('Full is refused when the launcher does not allow it', () => {
    expect(chooseMode(ALL, { mode: 'full', launcherModes: ['auto'] }).why).toMatch(/launcher/);
  });
  it('a supported, allowed explicit mode is kept', () => {
    expect(chooseMode(ALL, { mode: 'auto', parentMode: 'full', launcherModes: ALL as never })).toEqual({ mode: 'auto', why: null });
  });
});
