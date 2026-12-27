// A hold by the spare points or the forecast, with use still under the line, said no opening time (Dec 27: codex at 10% of 12.9% allowed).
import { describe, expect, it } from 'vitest';
import { closeLane } from '../../src/core/blocks.js';
import { paceLine, stepOpens } from '../../src/core/pace.js';
import { setup } from '../helpers.js';

const DAY = 86_400_000;
const WEEK = 7 * DAY;

describe('when a pace line opens', () => {
  const resetsAt = 10 * WEEK;
  const start = resetsAt - WEEK;

  it('names the next step when only the spare points hold it', () => {
    const line = paceLine(10, resetsAt, WEEK, start + DAY / 2, 10)!;
    expect(line.opensAt).toBeNull();
    expect(stepOpens(line, 10 + 0.1 + 3)).toBe(start + DAY);
  });

  it('skips the steps that are still too low, and ends at the reset', () => {
    const line = paceLine(64, resetsAt, WEEK, start + 4.5 * DAY, 10)!;
    expect(stepOpens(line, 67)).toBe(start + 5 * DAY);
    expect(stepOpens(line, 88)).toBe(start + 6 * DAY);
    expect(stepOpens(line, 95)).toBe(resetsAt);
  });
});

describe('a silent stall and a stronger block', () => {
  it('never shortens a model that is gone', () => {
    const { db } = setup();
    const lane = { provider: 'oc', model: 'a' };
    closeLane(db, 'model-gone', lane, null, 'oc', 0, () => 24 * 3_600_000);
    expect(closeLane(db, 'silent', lane, null, 'oc', 1, () => 2 * 3_600_000)).toMatchObject({ kind: 'model-gone', until: 24 * 3_600_000 });
  });
});
