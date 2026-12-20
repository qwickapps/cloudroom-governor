// @vitest-environment jsdom
// #23: the Threads page shows a compact status of the selected thread's machine, not its whole
// catalog (680+ rows), and a waiting thread gets Choose model: a bounded, searchable dialog of the
// models on its own machine, the ones it could start on now first, the others with why not.
// Choosing is explicit and checked again before it applies; browsing and Cancel change nothing.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { backend, open } from './backend.js';

const MANY = Array.from({ length: 80 }, (_, i) => ({ model: `gpt-mini-${i + 1}` }));

/** Four subagents on a 3-slot local lane: 'd' waits. Its machine lists Codex models and a Hermes model. */
async function waiting(codex = [{ model: 'gpt-6-astra', isDefault: true }, ...MANY]) {
  const actions: unknown[] = [];
  const b = await backend({ machine: true, hermes: true, actions, envModels: { codex, 'acp-hermes': [{ model: 'kimi-k2' }] } });
  for (const id of ['a', 'b', 'c', 'd']) {
    await b.dispatch(id, { parent: 'lead' });
    b.clock.advance(2000);
  }
  expect((await b.rpc['threads.explain']({ threadId: 'd' })).state).toBe('waiting');
  return { b, actions };
}

describe('choose model (#23): the server', () => {
  it("lists the models on the thread's own machine, eligible first, the others with why", async () => {
    const { b, actions } = await waiting();
    const r = await b.rpc['threads.modelChoices']({ threadId: 'd' });
    const first = r.choices.findIndex((c: { ok: boolean }) => !c.ok);
    expect(r.choices.slice(0, first).every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(r.choices.slice(first).every((c: { ok: boolean }) => !c.ok)).toBe(true);
    expect(r.choices.find((c: { model: string }) => c.model === 'gpt-6-astra')).toMatchObject({ provider: 'codex', ok: true });
    expect(r.choices.find((c: { model: string }) => c.model === 'kimi-k2')).toMatchObject({ provider: 'acp-hermes', ok: false, why: expect.stringMatching(/account is unknown/) });
    // Reading the choices changes nothing.
    expect(actions).toEqual([]);
  });

  it('checks the choice again before applying it, and refuses one that is no longer eligible', async () => {
    const { b, actions } = await waiting();
    expect(await b.rpc['threads.chooseModel']({ threadId: 'd', provider: 'acp-hermes', model: 'kimi-k2' })).toMatchObject({ ok: false, error: expect.stringMatching(/account is unknown/) });
    expect(await b.rpc['threads.chooseModel']({ threadId: 'd', provider: 'codex', model: 'not-on-machine' })).toMatchObject({ ok: false, error: expect.stringMatching(/not on this thread’s machine/) });
    expect(actions).toEqual([]);
    expect(await b.rpc['threads.chooseModel']({ threadId: 'd', provider: 'codex', model: 'gpt-6-astra' })).toMatchObject({ ok: true });
    expect(actions).toEqual([['update', expect.objectContaining({ threadId: 'd', providerId: 'codex', model: 'gpt-6-astra' })]]);
    expect((await b.rpc['changes.list']({ status: ['applied'] })).changes[0].title).toMatch(/codex/i);
  });
});

describe('choose model (#23): the page', () => {
  it("shows a compact status of the thread's machine, not its whole catalog", async () => {
    const { b } = await waiting();
    await open('threads/d', b);
    await screen.findByRole('button', { name: 'Choose model…' });
    expect(screen.queryByRole('list', { name: /^Models on / })).toBeNull();
    expect(await screen.findByTestId('thread-machine-status')).toBeTruthy();
  });

  it('opens a bounded, searchable dialog: eligible first, the others with why', async () => {
    const { b } = await waiting();
    await open('threads/d', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Choose model…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Choose a model' });
    const can = await within(dialog).findByRole('group', { name: /^Can start now/ });
    expect(within(can).getAllByRole('radio').length).toBeLessThanOrEqual(30);
    expect(within(dialog).getByText(/Showing 30 of \d+\. Search to narrow the list\./)).toBeTruthy();
    const cannot = within(dialog).getByRole('group', { name: /^Can’t use now/ });
    expect(within(cannot).getByText(/kimi-k2/i).closest('li')!.textContent).toMatch(/account is unknown/);
    fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Search models' }), { target: { value: 'mini-77' } });
    await waitFor(() => expect(within(can).getAllByRole('radio')).toHaveLength(1));
  });

  it('changes nothing on browse or Cancel', async () => {
    const { b, actions } = await waiting();
    const view = await open('threads/d', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Choose model…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Choose a model' });
    fireEvent.click(await within(dialog).findByRole('radio', { name: /gpt-6-astra/i }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Choose a model' })).toBeNull());
    expect(view.inspection.rpcCalls.some((c) => c.method === 'threads.chooseModel' || c.method === 'changes.apply')).toBe(false);
    expect(actions).toEqual([]);
  });

  it('applies only on an explicit choice, and closes with Escape', async () => {
    const { b, actions } = await waiting();
    const view = await open('threads/d', b);
    const trigger = await screen.findByRole('button', { name: 'Choose model…' });
    fireEvent.click(trigger);
    let dialog = await screen.findByRole('dialog', { name: 'Choose a model' });
    const use = within(dialog).getByRole('button', { name: 'Use this model' }) as HTMLButtonElement;
    expect(use.disabled).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Choose a model' })).toBeNull());
    fireEvent.click(trigger);
    dialog = await screen.findByRole('dialog', { name: 'Choose a model' });
    fireEvent.click(await within(dialog).findByRole('radio', { name: /gpt-6-astra/i }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use this model' }));
    await waitFor(() => expect(view.inspection.rpcCalls.some((c) => c.method === 'threads.chooseModel')).toBe(true));
    await waitFor(() => expect(actions).toEqual([['update', expect.objectContaining({ threadId: 'd', providerId: 'codex', model: 'gpt-6-astra' })]]));
    expect(await screen.findByRole('status')).toBeTruthy();
  });
});
