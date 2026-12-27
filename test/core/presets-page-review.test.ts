import { describe, expect, it } from 'vitest';
import { backend } from '../app/fake-backend.js';
import { setRoute } from '../../src/core/routes.js';
import type { DB } from '../../src/core/schema.js';

async function fixture() {
  let db!: DB;
  const b = await backend({ seed: (value) => { db = value; } });
  await b.rpc['presets.upsert']({ id: 'research', name: 'Research', lanes: 'codex' });
  return { ...b, db };
}
function assign(db: DB, id: string, archived = false) {
  if (archived) db.prepare("INSERT INTO thread_seen (thread_id, priority, role, source, preset, pinned, saved_at) VALUES (?, 2, 'worker', 'set by hand', 'research', 1, 1)").run(id);
  else db.prepare("INSERT INTO thread_class (thread_id, priority, role, source, first_seen_at, preset, pinned) VALUES (?, 2, 'worker', 'set by hand', 1, 'research', 1)").run(id);
}
async function undoDeletion(b: Awaited<ReturnType<typeof fixture>>) {
  const changes = (await b.rpc['changes.list']({})).changes;
  const deletion = changes.find((c: { title: string }) => c.title === 'Deleted preset Research');
  expect((await b.rpc['changes.undo']({ id: deletion.id })).ok).toBe(true);
}
describe('Presets review regressions (#109)', () => {
  it('counts archived assignments and reassigns them without resurrecting rows', async () => {
    const b = await fixture();
    assign(b.db, 'archived', true);
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'research').thread_count).toBe(1);
    expect(await b.rpc['presets.delete']({ id: 'research', replacement: 'smart', expectedThreads: 1 })).toMatchObject({ ok: true });
    expect(b.db.prepare('SELECT preset, pinned FROM thread_seen WHERE thread_id = ?').get('archived')).toEqual({ preset: 'smart', pinned: 1 });
    expect(b.db.prepare('SELECT * FROM thread_class WHERE thread_id = ?').get('archived')).toBeUndefined();
    await undoDeletion(b);
    expect(b.db.prepare('SELECT preset FROM thread_seen WHERE thread_id = ?').get('archived')).toEqual({ preset: 'research' });
  });
  it('preserves a manual model pin and stored lane through deletion and undo', async () => {
    const b = await fixture();
    assign(b.db, 'pinned');
    b.db.prepare("INSERT INTO thread_lanes (thread_id, home_provider, current_provider, since) VALUES ('pinned', 'codex', 'codex', 1)").run();
    const before = b.db.prepare("SELECT * FROM thread_lanes WHERE thread_id = 'pinned'").get();
    expect(await b.rpc['presets.delete']({ id: 'research', replacement: 'smart' })).toMatchObject({ ok: true });
    await undoDeletion(b);
    expect(b.db.prepare("SELECT pinned, preset FROM thread_class WHERE thread_id = 'pinned'").get()).toEqual({ pinned: 1, preset: 'research' });
    expect(b.db.prepare("SELECT * FROM thread_lanes WHERE thread_id = 'pinned'").get()).toEqual(before);
  });
  it('deletes a preset with more than thirty assignments in one undoable change', async () => {
    const b = await fixture();
    for (let i = 0; i < 35; i++) assign(b.db, `thread-${i}`);
    expect(await b.rpc['presets.delete']({ id: 'research', replacement: 'smart', expectedThreads: 35 })).toMatchObject({ ok: true });
    expect(b.db.prepare("SELECT COUNT(*) AS n FROM thread_class WHERE preset = 'smart'").get()).toEqual({ n: 35 });
    await undoDeletion(b);
    expect(b.db.prepare("SELECT COUNT(*) AS n FROM thread_class WHERE preset = 'research'").get()).toEqual({ n: 35 });
  });
  it('refuses deletion while a preset-scoped route would be orphaned', async () => {
    const b = await fixture();
    setRoute(b.db, { id: 'scoped', label: 'Restricted work', preset: 'research', exclusive: true, steps: [{ label: 'Codex only', provider: 'codex' }] }, 1);
    expect(await b.rpc['presets.delete']({ id: 'research', replacement: 'smart' })).toMatchObject({ ok: false, error: expect.stringContaining('Restricted work') });
    expect((await b.rpc['presets.list'](null)).presets.some((p: { id: string }) => p.id === 'research')).toBe(true);
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'research').route_names).toEqual(['Restricted work']);
  });

  it('rejects a second create instead of overwriting the first owner', async () => {
    const b = await fixture();
    const create = (name: string) => b.host.harness.callRpc('presets.upsert', { id: 'shared', name, lanes: 'codex', expected: null });
    expect(await create('First owner')).toMatchObject({ ok: true });
    expect(await create('Second owner')).toMatchObject({ ok: false });
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'shared').name).toBe('First owner');
  });
  it('rejects stale edits and edits of a deleted preset', async () => {
    const b = await fixture();
    const row = (await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'research');
    const guard = { expected: row.revision };
    expect(typeof guard.expected).toBe('string');
    await b.rpc['presets.upsert']({ id: 'research', name: 'Other owner' });
    expect(await b.host.harness.callRpc('presets.upsert', { id: 'research', name: 'Stale owner', ...guard })).toMatchObject({ ok: false });
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'research').name).toBe('Other owner');
    await b.rpc['presets.delete']({ id: 'research' });
    expect(await b.host.harness.callRpc('presets.upsert', { id: 'research', name: 'Resurrected', ...guard })).toMatchObject({ ok: false });
    expect((await b.rpc['presets.list'](null)).presets.some((p: { id: string }) => p.id === 'research')).toBe(false);
  });

  it('refuses a replacement that would become its own fallback and rolls back all moves', async () => {
    const b = await fixture();
    assign(b.db, 'unchanged');
    await b.rpc['presets.upsert']({ id: 'dependent', lanes: 'codex', step_down: 'research' });
    expect(await b.rpc['presets.delete']({ id: 'research', replacement: 'dependent' })).toMatchObject({ ok: false });
    expect(b.db.prepare("SELECT preset FROM thread_class WHERE thread_id = 'unchanged'").get()).toEqual({ preset: 'research' });
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'dependent').step_down).toBe('research');
  });
  it('undoes replacement after an assigned thread is archived in the meantime', async () => {
    const b = await fixture();
    assign(b.db, 'later-archived');
    expect(await b.rpc['presets.delete']({ id: 'research', replacement: 'smart' })).toMatchObject({ ok: true });
    b.db.prepare("INSERT INTO thread_seen (thread_id, priority, role, source, preset, pinned, saved_at) SELECT thread_id, priority, role, source, preset, pinned, 1 FROM thread_class WHERE thread_id = 'later-archived'").run();
    b.db.prepare("DELETE FROM thread_class WHERE thread_id = 'later-archived'").run();
    await undoDeletion(b);
    expect(b.db.prepare("SELECT preset, pinned FROM thread_seen WHERE thread_id = 'later-archived'").get()).toEqual({ preset: 'research', pinned: 1 });
  });

  it('counts each effective assignment once and ignores superseded archive records', async () => {
    const b = await fixture();
    assign(b.db, 'same'); assign(b.db, 'same', true);
    assign(b.db, 'superseded', true);
    b.db.prepare("INSERT INTO thread_class (thread_id, priority, role, source, first_seen_at, preset) VALUES ('superseded', 2, 'worker', 'set by hand', 1, 'smart')").run();
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'research').thread_count).toBe(1);
  });
  it('undoes an account pace change without erasing another account saved afterwards', async () => {
    const b = await fixture();
    expect(await b.rpc['settings.accountPace']({ account: 'codex', value: { ahead: true, keep_pct: 20 } })).toMatchObject({ ok: true });
    const change = (await b.rpc['changes.list']({})).changes.find((c: { title: string }) => c.title === 'Changed pace for codex');
    expect(await b.rpc['settings.accountPace']({ account: 'claude-code', value: { ahead: false, keep_pct: 10 } })).toMatchObject({ ok: true });
    await b.rpc['changes.undo']({ id: change.id });
    expect((await b.rpc['settings.get'](null)).settings.account_pace).toEqual({ 'claude-code': { ahead: false, keep_pct: 10 } });
  });

  it('keeps newer automatic constraints when restoring an old automatic seed list', async () => {
    const b = await fixture();
    await b.rpc['presets.upsert']({ id: 'research', mode: 'auto', lanes: 'codex', auto_exclude: 'codex:old-model' });
    await b.rpc['presets.upsert']({ id: 'research', mode: 'manual', lanes: 'codex:codex-mini' });
    await b.rpc['presets.upsert']({ id: 'research', auto_exclude: 'codex:new-model' });
    expect(await b.rpc['presets.upsert']({ id: 'research', mode: 'auto' })).toMatchObject({ ok: true });
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'research')).toMatchObject({ lanes: 'codex', auto_exclude: 'codex:new-model' });
  });
  it('honors an explicitly supplied Automatic seed list rather than restoring history over it', async () => {
    const b = await fixture();
    await b.rpc['presets.upsert']({ id: 'research', mode: 'auto', lanes: 'codex' });
    await b.rpc['presets.upsert']({ id: 'research', mode: 'manual', lanes: 'codex:codex-mini' });
    expect(await b.rpc['presets.upsert']({ id: 'research', mode: 'auto', lanes: 'codex:new-model' })).toMatchObject({ ok: true });
    expect((await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === 'research').lanes).toBe('codex:new-model');
  });

});
