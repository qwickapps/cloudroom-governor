// Grading a whole catalog, the longest run of completed turns, and trusted reports. Synthetic catalogs and made-up models only.
import { describe, expect, it } from 'vitest';
import { applyNew, describe as describeOps, undo, validateOps } from '../../src/core/changes.js';
import { autoLanes, AGENT_REPORT_CAP, recordCompleted, recordFailure, recordReport, statsFor } from '../../src/core/auto.js';
import { gradeCatalog, parseParameters } from '../../src/core/grades.js';
import { getPreset, recordCatalog, type CatalogModel } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

const DAY = 86_400_000;

/** A big catalog: familiar families, unfamiliar ones with and without an advertised size, and bare ids. */
function bigCatalog(): Map<string, CatalogModel[]> {
  const out = new Map<string, CatalogModel[]>();
  const add = (provider: string, m: CatalogModel) => out.set(provider, [...(out.get(provider) ?? []), m]);
  add('claude-code', { model: 'claude-opus-5-5', contextWindow: 1_000_000 }, );
  add('claude-code', { model: 'claude-sonnet-5-6', contextWindow: 200_000 });
  add('claude-code', { model: 'claude-haiku-5-5', contextWindow: 200_000 });
  add('codex', { model: 'gpt-6-astra', contextWindow: 400_000 });
  for (let p = 0; p < 10; p++) {
    for (let i = 0; i < 60; i++) {
      const sized = i % 3 !== 0;
      add(`hub-${p}`, {
        model: `vendor${p}/family${i % 20}-v${1 + Math.floor(i / 20)}-${sized ? `${[7, 13, 34, 70, 180][i % 5]}b` : 'x'}`,
        contextWindow: [4_096, 32_000, 128_000, 1_000_000][i % 4]!,
        parameters: sized ? `${[7, 13, 34, 70, 180][i % 5]}B` : null,
        vision: i % 7 === 0,
        efforts: i % 5 === 0 ? ['low', 'high'] : [],
      });
    }
  }
  return out;
}

function withCatalog() {
  const w = setup();
  for (const [provider, models] of bigCatalog()) recordCatalog(w.db, provider, models, w.clock.t);
  return w;
}

describe('grading a whole catalog', () => {
  it('reads advertised sizes', () => {
    expect([parseParameters('70B'), parseParameters('8b'), parseParameters('1.2T'), parseParameters('400M'), parseParameters('large'), parseParameters(null)]).toEqual([70, 8, 1200, 0.4, null, null]);
  });

  it('grades a 600-model catalog with a stated basis, and leaves what it cannot judge ungraded', () => {
    const w = withCatalog();
    const t0 = performance.now();
    const all = gradeCatalog(w.db, { limit: 200 });
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(all.total).toBe(604);
    expect(Object.values(all.counts).reduce((a, b) => a + b, 0)).toBe(604);
    expect(all.counts.ungraded).toBeGreaterThan(150); // the bare-id, no-size models
    // A familiar family inherits from your presets, with the member named.
    const sonnet = gradeCatalog(w.db, { query: 'claude-sonnet-5-6' }).rows[0]!;
    expect(sonnet).toMatchObject({ grade: 'smart', source: 'family' });
    expect(sonnet.basis[0]).toMatch(/same family as claude-sonnet-5-5, which your Smart preset lists/);
    // An unfamiliar sized model is graded from its size, never Super Smart, and capped by a small context.
    const sized = gradeCatalog(w.db, { provider: 'hub-0' }).rows.filter((r) => r.parameters === '180B');
    expect(sized.length).toBeGreaterThan(0);
    expect(sized.every((r) => r.source === 'parameters' && r.grade !== 'super-smart' && /never makes a model Super Smart/.test(r.basis[0]!))).toBe(true);
    expect(gradeCatalog(w.db, { provider: 'hub-0', query: '34b' }).rows.some((r) => r.context === 4_096 && r.grade === 'lightweight' && /4k context is Lightweight at most/.test(r.basis[1]!))).toBe(true);
    // No evidence: ungraded, and it says what was missing.
    const bare = gradeCatalog(w.db, { grade: 'ungraded', limit: 1 }).rows[0]!;
    expect(bare).toMatchObject({ grade: null, source: 'none' });
    expect(bare.basis.join(' ')).toMatch(/no model of the same family is listed on your four grade presets/);
    expect(bare.basis.join(' ')).toMatch(/advertises no size/);
  });

  it('filters and sorts by grade, provider, text and context, and pages', () => {
    const w = withCatalog();
    const big = gradeCatalog(w.db, { minContext: 1_000_000, sort: 'context', limit: 200 });
    expect(big.rows.length).toBeGreaterThan(0);
    expect(big.rows.every((r) => (r.context ?? 0) >= 1_000_000)).toBe(true);
    const byCtx = gradeCatalog(w.db, { provider: 'hub-1', sort: 'context', limit: 60 }).rows.map((r) => r.context ?? -1);
    expect(byCtx).toEqual([...byCtx].sort((a, b) => b - a));
    const page1 = gradeCatalog(w.db, { provider: 'hub-2', limit: 25 });
    const page2 = gradeCatalog(w.db, { provider: 'hub-2', limit: 25, offset: 25 });
    expect(page1.total).toBe(60);
    expect(new Set([...page1.rows, ...page2.rows].map((r) => r.model)).size).toBe(50);
    expect(gradeCatalog(w.db, { grade: 'smart', query: 'family3' }).rows.every((r) => r.grade === 'smart' && /family3/.test(r.model))).toBe(true);
  });

  it('keeps discovery apart from permission: a graded model is routed to only when a preset lists it', () => {
    const w = withCatalog();
    const rows = gradeCatalog(w.db, { limit: 200, sort: 'name' }).rows;
    expect(rows.find((r) => r.model === 'claude-sonnet-5-6')!.routedBy).toEqual(['Smart']); // the auto successor of a listed model
    expect(rows.filter((r) => r.provider.startsWith('hub-')).every((r) => r.routedBy.length === 0)).toBe(true);
    for (const id of ['super-smart', 'smart', 'average', 'lightweight']) {
      const lanes = autoLanes(w.db, getPreset(w.db, id)!);
      expect(lanes.every((l) => !l.lane.provider.startsWith('hub-'))).toBe(true);
    }
  });

  it('takes an operator correction, previewed first and undone from the log', async () => {
    const w = withCatalog();
    const model = gradeCatalog(w.db, { grade: 'ungraded', limit: 1 }).rows[0]!;
    const ops = validateOps(w.core, [{ kind: 'modelGrade', provider: model.provider, model: model.model, grade: 'average' }]);
    expect(describeOps(w.core, ops)[0]).toMatchObject({ before: 'worked out from the catalog', after: 'Average (set by you)' });
    const done = await applyNew(w.core, { title: 'Set a grade', ops, note: null, who: 'you', source: 'page' });
    expect(gradeCatalog(w.db, { query: model.model }).rows.find((r) => r.model === model.model)).toMatchObject({ grade: 'average', source: 'operator', basis: ['set by you'] });
    expect(() => validateOps(w.core, [{ kind: 'modelGrade', provider: 'p', model: 'm', grade: 'genius' }])).toThrow(/a grade is one of/);
    await undo(w.core, done.id, 'you');
    expect(gradeCatalog(w.db, { query: model.model }).rows.find((r) => r.model === model.model)).toMatchObject({ grade: null, source: 'none' });
  });
});

describe('the longest run of completed turns', () => {
  const run = (w: ReturnType<typeof setup>, n: number, model = 'claude-sonnet-5-5', thread = 't') => {
    for (let i = 0; i < n; i++) recordCompleted(w.db, 'claude-code', model, 'worker', w.clock.t, null, thread);
  };
  const best = (w: ReturnType<typeof setup>, model = 'claude-sonnet-5-5', task: string | null = 'worker') => statsFor(w.db, 'claude-code', model, task, w.clock.t).maxStreak;

  it('counts consecutive completed turns on one thread for one model, apart from tokens and quality', () => {
    const w = setup();
    run(w, 7);
    const st = statsFor(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', w.clock.t);
    expect(st).toMatchObject({ maxStreak: 7, completed: 7, maxContext: 0, evidence: 0, score: null });
  });

  it('ends a run at a failed turn (any kind) and at a change of model, and keeps the longest', () => {
    const w = setup();
    run(w, 5);
    recordFailure(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', 'other', w.clock.t, 't');
    run(w, 3);
    expect(best(w)).toBe(5);
    run(w, 4, 'claude-opus-5-5'); // a model change starts a new run for the new model
    run(w, 2); // ...and back to the first model starts from one again, not from 3
    expect(best(w, 'claude-opus-5-5')).toBe(4);
    expect(best(w)).toBe(5);
    run(w, 6, 'claude-sonnet-5-5', 'other-thread'); // runs are per thread
    expect(best(w)).toBe(6);
  });

  it('is a lower bound: turns before Optimus first saw a thread are unknown, and a new thread starts at one', () => {
    const w = setup();
    run(w, 1, 'claude-sonnet-5-5', 'seen-mid-life');
    expect(best(w)).toBe(1);
    const rows = w.db.prepare(`SELECT max_streak FROM model_outcomes WHERE model = 'claude-sonnet-5-5'`).all();
    expect(rows).toHaveLength(1);
  });

  it('is kept by the governor from real turn events: completion counts, a failure resets, a cancellation neither counts nor resets', async () => {
    const w = setup();
    w.cloud.ready = ['claude-code'];
    const lane = { providerId: 'claude-code', model: 'claude-sonnet-5-5' };
    const turn = async () => {
      w.clock.advance(60_000);
      await w.core.decide(input('s', lane));
      await w.core.threadEnded('s', 'thread idle');
    };
    await turn();
    await turn();
    await turn();
    expect(best(w, 'claude-sonnet-5-5', null)).toBe(3);
    await w.core.turnFailed({ threadId: 's', requestId: 'r1', category: 'overloaded', httpStatus: null, inputAccepted: true, attemptNumber: 1, interruptionReason: null, turnStartedBeforeBoot: false });
    await turn();
    await turn();
    expect(best(w, 'claude-sonnet-5-5', null)).toBe(3);
    await w.core.turnFailed({ threadId: 's', requestId: 'r2', category: null, httpStatus: null, inputAccepted: true, attemptNumber: 1, interruptionReason: 'manual-stop', turnStartedBeforeBoot: false });
    await turn(); // continues: 2 + 1 = 3, then more
    await turn();
    expect(best(w, 'claude-sonnet-5-5', null)).toBe(4);
  });
});

describe('trusted, deduplicated reports', () => {
  const report = (w: ReturnType<typeof setup>, over: Partial<Parameters<typeof recordReport>[1]> = {}) =>
    recordReport(w.db, { threadId: 't', provider: 'codex', model: 'gpt-6-astra', task: 'worker', kind: 'tests-pass', ref: 'turn-1', reporter: 'operator', now: w.clock.t, ...over });

  it('counts the same report for the same turn once, however often it is sent', () => {
    const w = setup();
    expect(report(w)).toBe('recorded');
    expect(report(w)).toBe('duplicate');
    expect(report(w, { reporter: 'thread-x' })).toBe('duplicate');
    expect(report(w, { ref: 'turn-2' })).toBe('recorded');
    expect(report(w, { kind: 'review-approved' })).toBe('recorded');
    expect(statsFor(w.db, 'codex', 'gpt-6-astra', 'worker', w.clock.t).signals).toMatchObject({ testsPass: 2, reviewOk: 1 });
  });

  it('caps what one reporting thread may add per model per day, but not the operator', () => {
    const w = setup();
    for (let i = 0; i < AGENT_REPORT_CAP; i++) expect(report(w, { reporter: 'agent-1', ref: `a${i}` })).toBe('recorded');
    expect(report(w, { reporter: 'agent-1', ref: 'one-more' })).toBe('capped');
    expect(report(w, { reporter: 'agent-2', ref: 'x' })).toBe('recorded'); // another reporter has its own allowance
    for (let i = 0; i < 8; i++) expect(report(w, { ref: `op${i}`, kind: 'feedback-up' })).toBe('recorded');
    expect(report(w, { reporter: 'agent-1', ref: 'next-day', now: w.clock.t + DAY + 1 })).toBe('recorded');
  });
});
