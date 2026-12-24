// The change log, the log query and Ask: every change can be previewed, applied, undone; a
// proposal waits for Apply; the log pages and filters; Ask turns words into a proposal only.
import { describe, expect, it } from 'vitest';
import { ask, context, type Complete } from '../../src/core/ask.js';
import { applyNew, applyProposed, ChangeError, describe as describeOps, discard, forecast, getChange, listChanges, propose, settlePending, undo } from '../../src/core/changes.js';
import { laneLabel, modelLabel, providerLabel } from '../../src/core/labels.js';
import { queryLogs } from '../../src/core/logs.js';
import { getPolicy } from '../../src/core/policies.js';
import { getPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

const agent = (id: string) => input(id, { parentThreadId: 'lead', initiator: 'agent' });

describe('the change log', () => {
  it('applies a change, records it with plain lines, and undoes it', async () => {
    const { core } = setup();
    const c = await applyNew(core, {
      title: 'Careful, and more room on Qwen',
      ops: [
        { kind: 'settings', patch: { pace_reserve_pct: 25, hold_new_work: true } },
        { kind: 'policy', input: { id: 'local-qwen', max_concurrent: 6 } },
      ],
      who: 'you',
      source: 'page',
    });
    expect(c.status).toBe('applied');
    expect(c.canUndo).toBe(true);
    expect(c.lines).toEqual([
      { label: 'How hard to use each account', before: 'Balanced (ends near 90%)', after: 'Careful (ends near 75%)' },
      { label: 'Hold all new non-P0 work', before: 'off', after: 'on' },
      { label: 'Local Qwen: most running threads', before: '4', after: '6' },
    ]);
    expect(core.settings().pace_reserve_pct).toBe(25);
    expect(getPolicy(core.db, 'local-qwen')!.max_concurrent).toBe(6);

    const u = await undo(core, c.id);
    expect(u.status).toBe('undone');
    expect(core.settings().pace_reserve_pct).toBe(10);
    expect(core.settings().hold_new_work).toBe(false);
    expect(getPolicy(core.db, 'local-qwen')!.max_concurrent).toBe(4);
    // The undo is logged as a change of its own, newest first.
    const log = listChanges(core).changes;
    expect(log[0]).toMatchObject({ title: 'Undo: Careful, and more room on Qwen', source: 'undo', status: 'applied' });
    await expect(undo(core, c.id)).rejects.toThrow(ChangeError);
  });

  it('undoes an added lane or preset by deleting it, and a deleted one by putting it back', async () => {
    const { core, db } = setup();
    const add = await applyNew(core, { title: 'Add', ops: [{ kind: 'policy', input: { id: 'gpt', provider: 'codex', model_pattern: 'gpt-*' } }, { kind: 'preset', input: { id: 'quick', lanes: 'codex' } }], who: 'you', source: 'page' });
    expect(getPolicy(db, 'gpt')).toBeTruthy();
    await undo(core, add.id);
    expect(getPolicy(db, 'gpt')).toBeUndefined();
    expect(getPreset(db, 'quick')).toBeUndefined();
    const before = getPreset(db, 'smart')!;
    const del = await applyNew(core, { title: 'Drop smart', ops: [{ kind: 'presetDelete', id: 'smart' }], who: 'you', source: 'page' });
    expect(getPreset(db, 'smart')).toBeUndefined();
    await undo(core, del.id);
    expect(getPreset(db, 'smart')).toMatchObject({ lanes: before.lanes, name: before.name });
  });

  it('refuses a bad change whole, so nothing half-applies', async () => {
    const { core } = setup();
    await expect(applyNew(core, { title: 'x', ops: [{ kind: 'settings', patch: { pace_reserve_pct: 25 } }, { kind: 'policy', input: { id: 'local-qwen', max_concurrent: -1 } }], who: 'you', source: 'page' })).rejects.toThrow(ChangeError);
    expect(core.settings().pace_reserve_pct).toBe(10);
    await expect(applyNew(core, { title: 'x', ops: [{ kind: 'bogus' }] as never, who: 'you', source: 'page' })).rejects.toThrow(/unknown operation/);
    await expect(applyNew(core, { title: 'x', ops: [{ kind: 'threadPriority', threadId: 'nope', priority: 0 }], who: 'you', source: 'page' })).rejects.toThrow(/no such thread/);
  });

  it('a proposal changes nothing until applied, carries its forecast, and can be discarded', async () => {
    const { core } = setup();
    for (const id of ['a', 'b', 'c', 'd']) await core.decide(agent(id));
    // d waits: the three shared slots are full. Raising its priority to Urgent lets it use the P0 slot.
    const p = propose(core, { title: 'd first', ops: [{ kind: 'threadPriority', threadId: 'd', priority: 0, reason: 'release' }], who: 'agent', source: 'an agent', threadId: 'lead', note: 'Others wait.' });
    expect(p.status).toBe('proposed');
    expect(core.threadPriority('d')).toBe(2);
    expect(p.forecast!.starts.map((s) => s.threadId)).toEqual(['d']);
    expect(p.note).toBe('Others wait.');
    expect(p.lines).toEqual([{ label: 'd: priority', before: 'Background', after: 'Urgent' }]);
    const applied = await applyProposed(core, p.id);
    expect(applied.status).toBe('applied');
    expect(core.threadPriority('d')).toBe(0);
    await expect(applyProposed(core, p.id)).rejects.toThrow(/already applied/);
    const q = propose(core, { title: 'nope', ops: [{ kind: 'settings', patch: { hold_new_work: true } }], who: 'agent', source: 'an agent' });
    expect(discard(core, q.id).status).toBe('discarded');
    expect(core.settings().hold_new_work).toBe(false);
  });

  it('forecasts without writing anything', () => {
    const { core } = setup();
    const f = forecast(core, [{ kind: 'settings', patch: { hold_new_work: true } }]);
    expect(f.starts).toEqual([]);
    expect(core.settings().hold_new_work).toBe(false);
    expect(describeOps(core, [{ kind: 'settings', patch: { hold_new_work: false } }])).toEqual([]);
  });

  it('moves a thread by hand and back on undo', async () => {
    const { core, cloud } = setup();
    await core.decide(agent('a'));
    const c = await applyNew(core, { title: 'a on codex', ops: [{ kind: 'threadMove', threadId: 'a', provider: 'codex', model: 'gpt-6-astra' }], who: 'you', source: 'page' });
    expect(cloud.moved.at(-1)).toMatchObject({ threadId: 'a', providerId: 'codex', model: 'gpt-6-astra' });
    expect(core.threadLane('a')).toEqual({ provider: 'codex', model: 'gpt-6-astra' });
    expect(c.lines[0]).toMatchObject({ label: 'a: model', after: 'GPT 6 Astra (Codex)' });
    await undo(core, c.id);
    expect(core.threadLane('a')).toEqual({ provider: 'opencode', model: 'qwen3-coder-30b' });
  });

  it('pages the change log', async () => {
    const { core } = setup();
    for (let i = 0; i < 7; i++) await applyNew(core, { title: `c${i}`, ops: [{ kind: 'settings', patch: { auto_max_concurrent: i + 1 } }], who: 'you', source: 'page' });
    const one = listChanges(core, { limit: 5 });
    expect(one.changes.map((c) => c.title)).toEqual(['c6', 'c5', 'c4', 'c3', 'c2']);
    const two = listChanges(core, { limit: 5, before: one.nextBefore! });
    expect(two.changes.map((c) => c.title)).toEqual(['c1', 'c0']);
    expect(two.nextBefore).toBeNull();
  });
});

describe('the log', () => {
  it('filters by group, thread and words, pages back, and reads what came after', async () => {
    const { core, db, clock } = setup();
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      await core.decide(agent(id));
      clock.advance(5000);
    }
    const all = queryLogs(db, { limit: 3 });
    expect(all.events.length).toBe(3);
    expect(all.total).toBeGreaterThanOrEqual(5);
    const older = queryLogs(db, { limit: 3, before: all.nextBefore! });
    expect(older.events[0]!.id).toBeLessThan(all.events.at(-1)!.id);
    expect(queryLogs(db, { groups: ['waits'] }).events.every((e) => e.kind === 'held')).toBe(true);
    expect(queryLogs(db, { groups: ['starts'] }).events.map((e) => e.thread_id).sort()).toEqual(['a', 'b', 'c']);
    expect(queryLogs(db, { threadId: 'd' }).events.every((e) => e.thread_id === 'd')).toBe(true);
    expect(queryLogs(db, { text: 'd' }).events.some((e) => e.thread_id === 'd')).toBe(true);
    expect(queryLogs(db, { text: '100%_' }).events).toEqual([]);
    const newest = all.newestId!;
    core.event('settings_updated', { detail: 'later' });
    const after = queryLogs(db, { after: newest });
    expect(after.events.map((e) => e.detail)).toEqual(['later']);
  });

  it('tells the page about each new event, but not ones inside a transaction that may roll back', () => {
    const { core } = setup();
    const seen: string[] = [];
    core.onEvent = (e) => seen.push(e.kind);
    core.event('settings_updated', {});
    forecast(core, [{ kind: 'settings', patch: { hold_new_work: true } }]);
    expect(seen).toEqual(['settings_updated']);
  });
});

describe('Ask', () => {
  it('answers a question with no change', async () => {
    const { core } = setup();
    let prompt = '';
    const complete: Complete = async (a) => {
      prompt = a.prompt;
      return { reply: 'Nothing is waiting.', threadId: null, change: null };
    };
    const a = await ask(core, complete, 'anything stuck?');
    expect(a).toEqual({ reply: 'Nothing is waiting.', change: null, threadId: null, fallback: null });
    expect(prompt).toContain('Person: anything stuck?');
    expect(prompt).toContain('lane local-qwen');
  });

  it('decides a request itself: applies it at once, with its undo (Raaj, Dec 24: "AI first plugins that must be smart enough to make decisions autonomously")', async () => {
    const { core } = setup();
    const complete: Complete = async () => ({ reply: 'Done.', threadId: null, change: { title: 'More Qwen room', tradeoff: 'More load on the Mac.', ops: [{ kind: 'policy', json: '{"input":{"id":"local-qwen","max_concurrent":8}}' }] } });
    const a = await ask(core, complete, 'give qwen more room');
    expect(a.change).toMatchObject({ status: 'applied', title: 'More Qwen room', note: 'More load on the Mac.', source: 'Ask', canUndo: true });
    expect(getPolicy(core.db, 'local-qwen')!.max_concurrent).toBe(8);
    await undo(core, a.change!.id);
    expect(getPolicy(core.db, 'local-qwen')!.max_concurrent).toBe(4);
  });

  it('keeps a change that deletes a lane or preset waiting, with the reason and a recommendation', async () => {
    const { core } = setup();
    const complete: Complete = async () => ({ reply: 'Ok.', threadId: null, change: { title: 'Drop the Qwen lane', tradeoff: '', ops: [{ kind: 'policyDelete', json: '{"id":"local-qwen"}' }] } });
    const a = await ask(core, complete, 'remove qwen');
    expect(a.change).toMatchObject({ status: 'proposed', note: expect.stringMatching(/Waits for you because it deletes the lane "local-qwen"\. I recommend/) });
    expect(getPolicy(core.db, 'local-qwen')).not.toBeNull();
  });

  it('settles proposals from before: applies what it may decide, drops what no longer checks out, keeps deletes', async () => {
    const { core } = setup();
    const ok = propose(core, { title: 'More room', ops: [{ kind: 'policy', input: { id: 'local-qwen', max_concurrent: 6 } as never }], who: 'agent', source: 'an agent' });
    const del = propose(core, { title: 'Delete', ops: [{ kind: 'policyDelete', id: 'local-qwen' }], who: 'agent', source: 'an agent' });
    core.db.prepare(`INSERT INTO changes (at, title, who, source, status, ops) VALUES (?, 'Old', 'agent', 'an agent', 'proposed', ?)`).run(1, JSON.stringify([{ kind: 'threadPriority', threadId: 'gone', priority: 1 }]));
    expect(await settlePending(core)).toBe(2);
    expect(getChange(core, ok.id)).toMatchObject({ status: 'applied', who: 'optimus' });
    expect(getChange(core, del.id)!.status).toBe('proposed');
    expect(getPolicy(core.db, 'local-qwen')!.max_concurrent).toBe(6);
    expect((listChanges(core, { status: ['discarded'] }).changes[0]!.note ?? '')).toMatch(/Optimus dropped it/);
  });

  it('says so when the model proposes something it cannot check', async () => {
    const { core } = setup();
    const complete: Complete = async () => ({ reply: 'Sure.', threadId: null, change: { title: 'x', tradeoff: '', ops: [{ kind: 'threadPriority', json: '{"threadId":"ghost","priority":0}' }] } });
    const a = await ask(core, complete, 'make ghost urgent');
    expect(a.change).toBeNull();
    expect(a.reply).toMatch(/couldn't turn that into a change/);
  });

  it('falls back to the governor alone when the model fails or the host has none', async () => {
    const { core } = setup();
    await core.decide(agent('a'));
    const failed = await ask(core, async () => Promise.reject(new Error('timeout')), 'how busy?');
    expect(failed.fallback).toMatch(/timeout/);
    expect(failed.reply).toMatch(/1 threads are running/);
    expect((await ask(core, null, 'how busy?')).fallback).toMatch(/needs Cloudroom/);
    expect(context(core)).toContain('Threads running now:');
  });
});

describe('plain names', () => {
  it('names providers, models and lanes the way people say them', () => {
    expect(providerLabel('claude-code')).toBe('Claude Code');
    expect(providerLabel('acp-hermes-lead')).toBe('Hermes lead');
    expect(modelLabel('claude-sonnet-5-5')).toBe('Claude Sonnet 5.5');
    expect(modelLabel('gpt-6-astra')).toBe('GPT 6 Astra');
    expect(modelLabel('custom:qwen4-think:default_model')).toBe('Qwen4 Think');
    expect(laneLabel({ provider: 'codex', model: null })).toBe('Codex');
  });
});
