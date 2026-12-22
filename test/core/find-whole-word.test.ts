import { describe, expect, it } from 'vitest';
import { resolveThreads } from '../../src/core/find.js';

// Copilot review of #39 (find.ts:90-91): the archived list matched by substring, so "Wall E" listed
// an archived "Wall Employee". Names are matched as whole words, as the visible threads are.
describe('archived threads named in an ambiguous answer', () => {
  const visible = [
    { id: 'a', title: 'Wall E Lead' },
    { id: 'b', title: 'Wall E review sweep' },
  ];
  it('lists an archived thread only when the phrase is whole words of its name', () => {
    const r = resolveThreads('Set Wall E to Smart', visible, [
      { id: 'x', title: 'Wall Employee' },
      { id: 'y', title: 'Old Wall E experiment' },
      { id: 'z', title: 'Wall Erosion study' },
    ]);
    expect(r.kind).toBe('ambiguous');
    if (r.kind !== 'ambiguous') return;
    expect(r.archived).toEqual(['Old Wall E experiment']);
  });
});
