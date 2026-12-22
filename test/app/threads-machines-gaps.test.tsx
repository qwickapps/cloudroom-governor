// @vitest-environment jsdom
// #35: the Threads and Machines pages against the approved preview (#29). Threads: counts that
// filter, what needs you first, search across everything, a selection that keeps your place, the
// thread's state, activity (live and recorded) and actions together, standing priority apart from
// smartness, read-only machine eligibility, scope in the clean-up dialogs, and model choice on
// demand. Machines: find capacity for a task, and a status table to diagnose a harness. Looking
// changes nothing. Sanitized fixture: made-up titles, machines and ids.
import { makeHostResponse, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

const ok = (id: string, models: { model: string; displayName?: string }[], modes = ['accept-edits', 'auto', 'full']) => ({
  providers: [{ id, available: true, capabilities: { modelCatalogScope: 'host', permissionModes: modes } }],
  models,
  selectedOnlyModels: [],
  modelLoadError: null,
});
const failed = (id: string, code: string) => ({ providers: [], models: [], selectedOnlyModels: [], modelLoadError: { providerId: id, code } });

async function fleet(actions: unknown[] = []) {
  const listed = [
    { ...makeThreadResponse({ id: 'ask', title: 'Migrate the auth tokens', status: 'idle' }), hasPendingInteraction: true, environmentHostId: 'host-a', lastActivityAt: 50 },
    { ...makeThreadResponse({ id: 'notes', title: 'Draft the release notes', status: 'idle' }), providerId: 'codex', model: 'gpt-6-astra', environmentHostId: 'host-b', lastActivityAt: 40 },
    { ...makeThreadResponse({ id: 'lead', title: 'Release work', status: 'idle' }), environmentHostId: 'host-a', lastActivityAt: 30 },
  ];
  const b = await backend({
    listed,
    actions,
    hosts: {
      a: makeHostResponse({ id: 'host-a', name: 'Machine A' }),
      b: makeHostResponse({ id: 'host-b', name: 'Machine B' }),
      c: makeHostResponse({ id: 'host-c', name: 'Machine C', status: 'disconnected' as const }),
    },
    hostProviders: {
      'host-a': [{ id: 'opencode', displayName: 'OpenCode' }, { id: 'codex', displayName: 'Codex' }],
      'host-b': [{ id: 'opencode', displayName: 'OpenCode' }, { id: 'codex', displayName: 'Codex' }],
    },
    hostModels: {
      'host-a': { opencode: ok('opencode', [{ model: 'qwen3-coder-30b', displayName: 'Qwen3 Coder' }]), codex: ok('codex', [{ model: 'gpt-6-astra', displayName: 'Astra' }]) },
      'host-b': { opencode: failed('opencode', 'missing_executable'), codex: ok('codex', [{ model: 'gpt-6-astra', displayName: 'Astra' }], ['accept-edits', 'full']) },
    },
  });
  // Four subagents of the lead on the local lane: the fourth waits for room.
  for (const id of ['a', 'b', 'c', 'd']) {
    await b.dispatch(id, { parent: 'lead', title: `Subagent ${id}` });
    b.clock.advance(2000);
  }
  return b;
}

const list = () => screen.findByRole('list', { name: 'Threads, live' });
const rowNames = async () => within(await list()).getAllByRole('button', { name: /^Open / }).map((x) => x.getAttribute('aria-label'));

describe('Threads: counts and what needs you first (#35)', () => {
  it('counts each state and filters the list by one; All shows everything again', async () => {
    await open('threads', await fleet());
    const counts = await screen.findByRole('group', { name: 'Show threads' });
    const btn = (n: RegExp) => within(counts).getByRole('button', { name: n });
    await waitFor(() => expect(btn(/^All \d+$/).getAttribute('aria-pressed')).toBe('true'));
    expect(btn(/^Needs you 1$/)).toBeTruthy();
    expect(btn(/^Waiting 1$/)).toBeTruthy();
    fireEvent.click(btn(/^Waiting 1$/));
    expect(btn(/^Waiting 1$/).getAttribute('aria-pressed')).toBe('true');
    await waitFor(async () => expect(await rowNames()).toEqual(['Open Subagent d']));
    fireEvent.click(btn(/^All \d+$/));
    await waitFor(async () => expect((await rowNames()).length).toBeGreaterThan(3));
  });

  it('says what the queue holds in states, not "busy"', async () => {
    await open('threads', await fleet());
    const head = (await screen.findByRole('heading', { name: 'Thread queue' })).parentElement!;
    await waitFor(() => expect(head.textContent).toMatch(/\d+ threads/));
    expect(head.textContent).not.toMatch(/busy/);
    expect(head.textContent).toMatch(/3 running/);
    expect(head.textContent).toMatch(/1 waiting/);
  });

  it('the list is a region you can reach by keyboard, named as scrolling', async () => {
    await open('threads', await fleet());
    const region = await screen.findByTestId('thread-list-scroll');
    expect(region.getAttribute('role')).toBe('region');
    expect(region.getAttribute('aria-label')).toMatch(/scrolls/i);
    expect(region.getAttribute('tabindex')).toBe('0');
  });

  it('puts what needs you first, with why, and See details selects it', async () => {
    await open('threads', await fleet());
    const attn = await screen.findByRole('region', { name: 'Needs attention' });
    const items = within(attn).getAllByRole('listitem');
    expect(items[0]!.textContent).toMatch(/Migrate the auth tokens/);
    expect(items[0]!.textContent).toMatch(/waiting for your answer/i);
    expect(items.some((li) => /Subagent d/.test(li.textContent ?? '') && /room/i.test(li.textContent ?? ''))).toBe(true);
    fireEvent.click(within(items[0]!).getByRole('button', { name: /See details/ }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Migrate the auth tokens' })).toBeTruthy());
  });
});

describe('Threads: browse, search and select (#35)', () => {
  it('finds a thread by its machine, its model or its parent, not only its title', async () => {
    await open('threads', await fleet());
    const box = await screen.findByRole('searchbox', { name: 'Find a thread' });
    fireEvent.change(box, { target: { value: 'machine b' } });
    await waitFor(async () => expect(await rowNames()).toEqual(['Open Draft the release notes']));
    fireEvent.change(box, { target: { value: 'gpt-6-astra' } });
    await waitFor(async () => expect(await rowNames()).toEqual(['Open Draft the release notes']));
    fireEvent.change(box, { target: { value: 'release work' } });
    await waitFor(async () => expect(await rowNames()).toEqual(expect.arrayContaining(['Open Release work', 'Open Subagent a', 'Open Subagent d'])));
  });

  it('selecting keeps the list where it is: same order, same scroll, focus stays on the row', async () => {
    await open('threads', await fleet());
    await waitFor(async () => expect((await rowNames()).length).toBeGreaterThan(3));
    // A wide screen: the thread shows beside the list, so focus stays on the list. (Busy threads
    // still move up as their state changes, as before (#19); selecting never moves the list.)
    (document.querySelector('.op') as HTMLElement).dataset.layout = 'desktop';
    const before = await rowNames();
    const scroller = screen.getByTestId('thread-list-scroll');
    scroller.scrollTop = 120;
    const pick = within(await list()).getAllByRole('button', { name: /^Draft the release notes/ })[0]!;
    pick.focus();
    fireEvent.click(pick);
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Draft the release notes' })).toBeTruthy());
    expect(await rowNames()).toEqual(before);
    expect(scroller.scrollTop).toBe(120);
    expect(document.activeElement).toBe(pick);
  });
});

describe('Threads: one place for state, activity and actions (#35)', () => {
  it('shows activity as Live and Recorded tabs; Recorded is what Optimus logged for this thread', async () => {
    await open('threads/d', await fleet());
    const tabs = await screen.findByRole('tablist', { name: 'Activity' });
    const live = within(tabs).getByRole('tab', { name: 'Live' });
    const recorded = within(tabs).getByRole('tab', { name: 'Recorded' });
    expect(live.getAttribute('aria-selected')).toBe('true');
    expect(document.getElementById(live.getAttribute('aria-controls')!)).not.toBeNull();
    fireEvent.click(recorded);
    expect(recorded.getAttribute('aria-selected')).toBe('true');
    const panel = document.getElementById(recorded.getAttribute('aria-controls')!)!;
    await waitFor(() => expect(panel.textContent).toMatch(/Waiting/));
    // Arrow keys move between the tabs.
    fireEvent.keyDown(recorded, { key: 'ArrowLeft' });
    expect(live.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps standing priority apart from smartness, and says both stay until changed', async () => {
    await open('threads/notes', await fleet());
    const standing = await screen.findByRole('region', { name: 'Standing settings' });
    expect(standing.textContent).toMatch(/stay until you change them/i);
    expect(within(standing).getByRole('radiogroup', { name: 'Priority' })).toBeTruthy();
    expect(within(standing).getByLabelText('Preset')).toBeTruthy();
    expect(standing.textContent).toMatch(/who goes first/i);
    expect(standing.textContent).toMatch(/which models/i);
  });

  it("lists where it could run, read only: its machine, others it can or can't start on and why; no move", async () => {
    const actions: unknown[] = [];
    await open('threads/notes', await fleet(actions));
    const where = await screen.findByRole('list', { name: 'Machines for this thread' });
    await waitFor(() => expect(within(where).getAllByRole('listitem')).toHaveLength(3));
    const item = (n: string) => within(where).getAllByRole('listitem').find((li) => li.textContent?.includes(n))!;
    await waitFor(() => expect(item('Machine B').textContent).toMatch(/Its machine/));
    expect(item('Machine A').textContent).toMatch(/Can start here/);
    expect(item('Machine C').textContent).toMatch(/Can't check/);
    expect(item('Machine C').textContent).toMatch(/offline|disconnected/i);
    expect(within(where).queryAllByRole('button')).toHaveLength(0);
    expect(actions).toEqual([]);
  });

  it("says why it can't start on a machine where its harness is missing", async () => {
    await open('threads/a', await fleet());
    const where = await screen.findByRole('list', { name: 'Machines for this thread' });
    await waitFor(() => expect(within(where).getAllByRole('listitem').find((li) => li.textContent?.includes('Machine B'))?.textContent).toMatch(/Can't start here/));
    expect(within(where).getAllByRole('listitem').find((li) => li.textContent?.includes('Machine B'))?.textContent).toMatch(/isn't installed/);
  });

  it('offers Choose model on demand, not only while it waits', async () => {
    await open('threads/notes', await fleet());
    const model = await screen.findByRole('region', { name: 'Model' });
    expect(within(model).getByRole('button', { name: 'Choose model…' })).toBeTruthy();
    expect(model.textContent).toMatch(/gpt-6-astra|Astra/);
  });

  it('says what clean up applies to: the thread alone, or with its subagents', async () => {
    await open('threads/lead', await fleet());
    const clean = await screen.findByRole('region', { name: 'Clean up' });
    await waitFor(() => expect(clean.textContent).toMatch(/this thread and its 4 subagents/));
    cleanup();
    await open('threads/notes', await fleet());
    expect((await screen.findByRole('region', { name: 'Clean up' })).textContent).toMatch(/this thread only/);
  });
});

describe('Machines: find capacity and diagnose (#35)', () => {
  it('finds which harnesses on a machine can take a task in a permission mode, and why others cannot', async () => {
    const actions: unknown[] = [];
    await open('machines', await fleet(actions));
    const form = await screen.findByRole('region', { name: 'Find capacity for a task' });
    fireEvent.change(within(form).getByLabelText('Machine'), { target: { value: 'host-b' } });
    fireEvent.change(within(form).getByLabelText('Permission mode'), { target: { value: 'auto' } });
    const results = await within(form).findByRole('list', { name: 'Machine B: who can take it' });
    await waitFor(() => expect(within(results).getAllByRole('listitem')).toHaveLength(2));
    // The list is drawn again for each question: look it up each time.
    const item = (n: string) => within(within(form).getByRole('list', { name: 'Machine B: who can take it' })).getAllByRole('listitem').find((li) => li.textContent?.includes(n))!;
    expect(item('Codex').textContent).toMatch(/Can't take it/);
    expect(item('Codex').textContent).toMatch(/auto/);
    expect(item('OpenCode').textContent).toMatch(/isn't installed/);
    fireEvent.change(within(form).getByLabelText('Permission mode'), { target: { value: 'full' } });
    await waitFor(() => expect(item('Codex').textContent).toMatch(/Can take it/));
    fireEvent.change(within(form).getByLabelText('Machine'), { target: { value: 'host-a' } });
    const a = await within(form).findByRole('list', { name: 'Machine A: who can take it' });
    await waitFor(() => expect(within(a).getAllByText(/Can take it/).length).toBe(2));
    expect(actions).toEqual([]);
  });

  it('shows every machine and harness in one table; a cell opens its diagnosis', async () => {
    await open('machines', await fleet());
    const table = await screen.findByRole('table', { name: 'Harnesses and machines' });
    await waitFor(() => expect(within(table).getAllByRole('row').length).toBe(4)); // header + 3 machines
    const cell = within(table).getByRole('button', { name: /^Machine B, OpenCode: / });
    expect(cell.textContent).toMatch(/Can't run/);
    expect(within(table).getByRole('button', { name: /^Machine C, Codex: / }).textContent).toMatch(/Offline/);
    fireEvent.click(cell);
    await waitFor(() => expect(screen.getByRole('list', { name: 'Harnesses that need attention on Machine B' })).toBeTruthy());
  });
});

describe("Copilot review of 356f707: state words and counts (#35)", () => {
  /** Hold a thread's lease in a state, as a stale or stopping lease would be. */
  const lease = (b: Awaited<ReturnType<typeof fleet>>, id: string, status: string) =>
    (b.host.bb.storage.database() as { prepare: (q: string) => { run: (...a: unknown[]) => void } }).prepare(`UPDATE leases SET status = ? WHERE thread_id = ?`).run(status, id);
  const counts = async () => {
    const g = await screen.findByRole('group', { name: 'Show threads' });
    return Object.fromEntries(within(g).getAllByRole('button').map((x) => { const m = /^(.*) (\d+)$/.exec(x.getAttribute('aria-label') ?? x.textContent ?? '')!; return [m[1]!.trim(), Number(m[2])]; }));
  };

  it("Cloudroom's failed status wins over a stale running lease (Threads.tsx:73-78)", async () => {
    const b = await fleet();
    const row = b.listed.find((t) => t.id === 'a')!;
    row.status = 'error';
    await open('threads', b);
    const list = await screen.findByRole('list', { name: 'Threads, live' });
    await waitFor(() => expect(within(list).getByRole('button', { name: /^Subagent a/ }).textContent).toMatch(/Failed/));
    expect(within(list).getByRole('button', { name: /^Subagent a/ }).textContent).not.toMatch(/Running/);
    const c = await counts();
    expect(c.Failed).toBe(1);
    expect(c.Running).toBe(2);
  });

  it('Stopping is neither counted nor filtered as Running (Threads.tsx:127-131)', async () => {
    const b = await fleet();
    lease(b, 'b', 'preempting');
    await open('threads', b);
    await waitFor(async () => expect((await counts()).Stopping).toBe(1));
    expect((await counts()).Running).toBe(2);
    fireEvent.click(within(await screen.findByRole('group', { name: 'Show threads' })).getByRole('button', { name: /^Running \d+$/ }));
    await waitFor(async () => expect(await rowNames()).toEqual(['Open Subagent a', 'Open Subagent c']));
  });

  it('the state counts add up to All', async () => {
    const b = await fleet();
    b.listed.find((t) => t.id === 'a')!.status = 'error';
    lease(b, 'b', 'preempting');
    await open('threads', b);
    await waitFor(async () => expect((await counts()).Stopping).toBe(1));
    const { All, ...rest } = await counts();
    expect(Object.values(rest).reduce((n, x) => n + x, 0)).toBe(All);
  });
});

describe('the rest of the #29 preview (#35)', () => {
  it('filters by Subagents and by machine, and Group by parent turns families off and on', async () => {
    await open('threads', await fleet());
    const chips = await screen.findByRole('group', { name: 'Filter threads' });
    fireEvent.click(within(chips).getByRole('button', { name: 'Subagents' }));
    expect(within(chips).getByRole('button', { name: 'Subagents' }).getAttribute('aria-pressed')).toBe('true');
    await waitFor(async () => expect((await rowNames()).sort()).toEqual(['Open Subagent a', 'Open Subagent b', 'Open Subagent c', 'Open Subagent d']));
    fireEvent.click(within(chips).getByRole('button', { name: 'Subagents' }));
    fireEvent.click(within(chips).getByRole('button', { name: 'On Machine B' }));
    await waitFor(async () => expect(await rowNames()).toEqual(['Open Draft the release notes']));
    fireEvent.click(within(chips).getByRole('button', { name: 'On Machine B' }));
    const group = within(chips).getByRole('button', { name: 'Group by parent' });
    expect(group.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByRole('button', { name: /^Family: / }).length).toBe(1);
    fireEvent.click(group);
    expect(group.getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(screen.queryAllByRole('button', { name: /^Family: / })).toHaveLength(0));
    expect((await rowNames()).length).toBe(7);
  });

  it('sets priority with radios in Standing settings', async () => {
    const b = await fleet();
    await open('threads/notes', b);
    const standing = await screen.findByRole('region', { name: 'Standing settings' });
    const group = within(standing).getByRole('radiogroup', { name: 'Priority' });
    expect(within(group).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['0', '1', '2', '3']);
    fireEvent.click(within(group).getByRole('radio', { name: /^Urgent/ }));
    await waitFor(async () => expect((await b.rpc['threads.explain']({ threadId: 'notes' })).priority).toBe(0));
    await waitFor(() => expect((within(group).getByRole('radio', { name: /^Urgent/ }) as HTMLInputElement).checked).toBe(true));
  });

  it("the selected thread's header says its real state, where it runs and when it was last active", async () => {
    await open('threads/ask', await fleet());
    const head = (await screen.findByRole('heading', { level: 2, name: 'Migrate the auth tokens' })).closest('section')!;
    expect(head.textContent).toMatch(/Needs you/);
    expect(head.textContent).toMatch(/Machine A/);
    expect(head.textContent).toMatch(/active .* ago|active just now/i);
  });

  it("puts the thread's activity and its actions side by side (two regions)", async () => {
    await open('threads/notes', await fleet());
    const split = await screen.findByTestId('thread-detail-columns');
    expect(within(split).getByRole('region', { name: 'Activity' })).toBeTruthy();
    const actions = within(split).getByRole('region', { name: 'Actions' });
    for (const n of ['Standing settings', 'Where it runs', 'Model', 'Clean up']) expect(within(actions).getByRole('region', { name: n })).toBeTruthy();
  });
});

describe('families (#35)', () => {
  it('a family shows the parent and every subagent', async () => {
    await open('threads', await fleet());
    const fam = await screen.findByRole('button', { name: /^Family: Release work/ });
    const ul = document.getElementById(fam.getAttribute('aria-controls')!)!;
    await waitFor(() => expect(within(ul).getAllByRole('button', { name: /^Open / }).map((x) => x.getAttribute('aria-label')).sort()).toEqual(['Open Release work', 'Open Subagent a', 'Open Subagent b', 'Open Subagent c', 'Open Subagent d']));
  });
});
