// @vitest-environment jsdom
import { makeHostResponse, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { loadPluginApp, renderSlot } from '@cloudroom-dev/plugin-sdk/testing/app';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VERSION } from '../../src/version.js';
import app, { parseRoute } from '../../app.js';
import { WRITE_RPCS } from '../../server.js';
import type { Complete } from '../../src/core/ask.js';
import { markUseful, resetStar } from '../../src/ui/star.js';
import { familyState } from '../../src/ui/Threads.js';
import { backend, open, readQuota } from './backend.js';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  resetStar();
});

const ok = (id: string, models: { model: string; displayName: string; isDefault?: boolean }[], selected: { model: string; displayName: string }[] = []) => ({
  providers: [{ id, available: true, capabilities: { modelCatalogScope: 'host' } }],
  models,
  selectedOnlyModels: selected,
  modelLoadError: null,
});
/** Anonymized: two machines, a generic registered gateway on both, an account harness on one, and one offline. */
const machineFleet = () => ({
  hosts: {
    a: makeHostResponse({ id: 'host-a', name: 'Machine A' }),
    b: makeHostResponse({ id: 'host-b', name: 'Machine B' }),
    c: makeHostResponse({ id: 'host-c', name: 'Machine C', status: 'disconnected' as const }),
  },
  hostProviders: {
    'host-a': [{ id: 'codex', displayName: 'Codex' }, { id: 'gateway', displayName: 'Team gateway' }],
    'host-b': [{ id: 'gateway', displayName: 'Team gateway' }, { id: 'codex', displayName: 'Codex' }],
  },
  hostModels: {
    'host-a': { codex: ok('codex', [{ model: 'codex-mini', displayName: 'Codex Mini' }]), gateway: ok('gateway', [{ model: 'team/coder', displayName: 'Team Coder', isDefault: true }]) },
    'host-b': {
      gateway: ok('gateway', [{ model: 'team/coder', displayName: 'Team Coder', isDefault: true }, { model: 'team/vision', displayName: 'Team Vision' }], [{ model: 'team/old', displayName: 'Team Old' }]),
      codex: { providers: [], models: [], selectedOnlyModels: [], modelLoadError: { providerId: 'codex', code: 'timeout', detail: 'private detail /Users/someone/secret' } },
    },
  },
});

/** The confirm button of the open Archive or Delete dialog. */
async function confirmIn(action: string) {
  const dialog = await screen.findByRole('dialog');
  return within(dialog).getByRole('button', { name: new RegExp(`^${action === 'archive' ? 'Archive' : 'Delete'} thread( family)?$`) });
}


describe('one Ask on every page (#19)', () => {
  it.each(['', 'threads', 'machines', 'presets', 'settings', 'history', 'logs'])('page "%s" has exactly one Ask Optimus button, in the header, and it opens Ask', async (path) => {
    await open(path, await backend());
    const header = document.querySelector('.op-header')!;
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Ask Optimus' })).toHaveLength(1));
    const button = screen.getByRole('button', { name: 'Ask Optimus' });
    expect(header.contains(button)).toBe(true);
    button.focus();
    fireEvent.click(button);
    const dock = await screen.findByRole('complementary', { name: 'Ask Optimus' });
    fireEvent.keyDown(dock, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Ask Optimus' })).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it('drafts a question about the selected thread without sending it', async () => {
    const b = await backend();
    await b.dispatch('w', { title: 'Fix the flaky test' });
    const view = await open('threads/w', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Ask about this thread' }));
    const box = (await screen.findByRole('textbox', { name: 'Message Optimus' })) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('What should I do about Fix the flaky test?'));
    expect(view.inspection.rpcCalls.some((c) => c.method === 'ask')).toBe(false);
  });
});

describe('review of 26869d8 (PR #20)', () => {
  it('keeps Open thread and Ask about this thread for a thread the list leaves out', async () => {
    // Archived, hidden, or past the list's first page: known to Optimus, not in threads.all.
    const b = await backend();
    await b.rpc['threads.setPreset']({ threadId: 'ghost', preset: null });
    const view = await open('threads/ghost', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Open thread' }));
    expect(view.inspection.navigateCalls.at(-1)).toEqual({ method: 'toThread', threadId: 'ghost' });
    fireEvent.click(screen.getByRole('button', { name: 'Ask about this thread' }));
    expect(await screen.findByRole('complementary', { name: 'Ask Optimus' })).toBeTruthy();
  });

  it("says a preset couldn't be checked when the thread's catalog fails, never 0 of N", async () => {
    const b = await backend({ machine: true, envModelError: true });
    await b.dispatch('worker');
    await b.rpc['presets.upsert']({ id: 'mixed', name: 'Mixed', lanes: 'codex:codex-mini, gateway:litellm/qwen' });
    const fit = await b.rpc['presets.forThread']({ threadId: 'worker' });
    expect(fit.presets.find((p: { id: string }) => p.id === 'mixed')).toMatchObject({ usable: 0, unknown: 2, total: 2 });
    await open('threads/worker', b);
    const select = (await screen.findByLabelText('Preset')) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map((o) => o.textContent)).toContain("Mixed (couldn't check this thread's machine)"));
    expect([...select.options].map((o) => o.textContent).join('|')).not.toMatch(/0 of 2/);
  });

  it("names the thread's machine beside it and shows that machine's models", async () => {
    const listed = [{ ...makeThreadResponse({ id: 'on-b', title: 'Work on B', status: 'idle' }), environmentHostId: 'host-b' }];
    await open('threads/on-b', await backend({ listed, ...machineFleet() }));
    const focus = (await screen.findByRole('heading', { level: 2, name: 'Work on B' })).closest('section')!;
    await waitFor(() => expect(focus.textContent).toContain('Machine B'));
    // #23: a compact status of that machine, not its whole catalog (that is on the Machines page).
    await waitFor(() => expect(screen.getByTestId('thread-machine-status').textContent).toContain('Machine: Machine B'));
    expect(screen.queryByRole('list', { name: /^Models on / })).toBeNull();
  });

  it("says it is checking the thread's machine while Cloudroom's machine list loads", async () => {
    const listed = [{ ...makeThreadResponse({ id: 'on-b', title: 'Work on B', status: 'idle' }), environmentHostId: 'host-b' }];
    await open('threads/on-b', await backend({ listed, ...machineFleet(), hostsDelayMs: 400 }));
    const focus = (await screen.findByRole('heading', { level: 2, name: 'Work on B' })).closest('section')!;
    expect(focus.textContent).toContain('Checking its machine…');
    expect(focus.textContent).not.toContain('not reported');
    await waitFor(() => expect(focus.textContent).toContain('Machine B'), { timeout: 3000 });
  });

  it("does not present any machine as the thread's own when its machine is unknown", async () => {
    const listed = [makeThreadResponse({ id: 'nowhere', title: 'Unplaced work', status: 'idle' })];
    await open('threads/nowhere', await backend({ listed, ...machineFleet() }));
    const focus = (await screen.findByRole('heading', { level: 2, name: 'Unplaced work' })).closest('section')!;
    await waitFor(() => expect(focus.textContent).toContain('On an unknown machine'));
    // #23: the compact status names no machine as its own (#36: in the same words).
    const status = await screen.findByTestId('thread-machine-status');
    expect(status.textContent).toContain('It runs on an unknown machine.');
    for (const name of ['Machine A', 'Machine B', 'Machine C']) expect(status.textContent).not.toContain(name);
  });

  it('moves focus to the notice again when a second removal gives the same message', async () => {
    // The fake host keeps the thread listed, so one mounted page can remove it twice.
    const b = await backend({ listed: [makeThreadResponse({ id: 'one', title: 'Thread one', status: 'idle' })] });
    await open('threads/one', b);
    for (let i = 0; i < 2; i++) {
      (await screen.findByRole('searchbox')).focus();
      fireEvent.click(await screen.findByRole('button', { name: 'Delete thread' }));
      fireEvent.click(await confirmIn('delete'));
      await waitFor(() => expect(document.activeElement?.textContent).toBe('Thread deleted.'));
    }
  });

  it('answers an unrelated question normally when a machine is in context', async () => {
    const b = await backend({ ...machineFleet() });
    const r = await b.rpc.ask({ text: 'How many threads are running?', machineId: 'host-b' });
    expect(r.reply).not.toMatch(/^Machine B can run/);
    const m = await b.rpc.ask({ text: 'Which models are available here?', machineId: 'host-b' });
    expect(m.reply).toMatch(/^Machine B can run/);
  });
});

describe('capacity (#19)', () => {
  it('never shows a free slot kept for Urgent as room for the Background thread waiting on it', async () => {
    const b = await backend();
    for (const id of ['a', 'b', 'c', 'd']) {
      await b.dispatch(id, { parent: 'lead' });
      b.clock.advance(2000);
    }
    expect((await b.rpc['threads.explain']({ threadId: 'd' })).state).toBe('waiting');
    await open('', b);
    await screen.findByTestId('optimus-overview');
    const slots = await screen.findByRole('img', { name: '3 of 3 shared slots busy · 1 free slot kept for Urgent' });
    expect(slots.querySelectorAll('.op-slot.op-on')).toHaveLength(3);
    expect(slots.querySelectorAll('.op-slot.op-kept')).toHaveLength(1);
    const row = slots.closest('.op-pool')!;
    expect(row.textContent).toContain('Urgent only');
    expect(row.textContent).not.toContain('Room to spare');
    expect(row.textContent).toContain('Your own machine · starts counted by Optimus, not account quota');
  });
});

describe('archive and delete confirmations (#19)', () => {
  const family = () => [
    { ...makeThreadResponse({ id: 'lead', title: 'Release work', status: 'idle' }), lastActivityAt: 3 },
    { ...makeThreadResponse({ id: 'kid', title: 'Check the docs', status: 'idle' }), parentThreadId: 'lead', lastActivityAt: 2 },
    { ...makeThreadResponse({ id: 'other', title: 'Other work', status: 'idle' }), lastActivityAt: 1 },
  ];

  it.each(['archive', 'delete'] as const)('%s: a modal dialog names the thread and its family, focuses Cancel, and Escape sends nothing and returns focus', async (action) => {
    const calls: unknown[] = [];
    const listed = family();
    // A descendant this page does not list (hidden or archived) is counted, not named.
    const b = await backend({ listed, actions: calls, hiddenDescendants: { lead: ['hidden-fork'] } });
    await open('threads/lead', b);
    const label = action === 'archive' ? 'Archive thread' : 'Delete thread';
    const trigger = await screen.findByRole('button', { name: label });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: `${action === 'archive' ? 'Archive' : 'Delete'} Release work?` });
    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.textContent).toContain(`This also ${action === 'archive' ? 'archives' : 'deletes'} 2 descendant threads:`);
    expect(within(within(dialog).getByRole('list', { name: 'Descendant threads affected' })).getAllByRole('listitem').map((x) => x.textContent)).toEqual(['Check the docs']);
    expect(dialog.textContent).toContain('And 1 thread not shown in this list (hidden or archived).');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    const confirm = within(dialog).getByRole('button', { name: `${action === 'archive' ? 'Archive' : 'Delete'} thread family` });
    expect(confirm.className).toContain(action === 'archive' ? 'op-btn-primary' : 'op-btn-danger-fill');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: label }));
    expect(calls).toEqual([]);
  });

  it.each(['archive', 'delete'] as const)("%s: Escape closes the dialog without reaching Cloudroom's page, and is ignored while the request runs", async (action) => {
    // Cloudroom listens for keys above the plugin: an Escape that reaches it leaves the plugin page.
    const seen: string[] = [];
    const onWindow = (e: KeyboardEvent) => seen.push(`window:${e.key}`);
    const onDocument = (e: KeyboardEvent) => seen.push(`document:${e.key}`);
    window.addEventListener('keydown', onWindow);
    document.addEventListener('keydown', onDocument);
    try {
      const calls: unknown[] = [];
      await open('threads/lead', await backend({ listed: family(), actions: calls, actionDelayMs: 300 }));
      const label = action === 'archive' ? 'Archive thread' : 'Delete thread';
      fireEvent.click(await screen.findByRole('button', { name: label }));
      let dialog = await screen.findByRole('dialog');
      fireEvent.keyDown(within(dialog).getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
      expect(dialog.hasAttribute('open')).toBe(false);
      expect(seen).toEqual([]);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: label }));
      // While Cloudroom works on it: Escape neither closes the dialog nor reaches the page.
      fireEvent.click(screen.getByRole('button', { name: label }));
      dialog = await screen.findByRole('dialog');
      fireEvent.click(await confirmIn(action));
      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(dialog.hasAttribute('open')).toBe(true);
      expect(seen).toEqual([]);
      await waitFor(() => expect(calls).toHaveLength(1));
    } finally {
      window.removeEventListener('keydown', onWindow);
      document.removeEventListener('keydown', onDocument);
    }
  });

  it.each([0, 1])('with %s subagents, Tab and Shift+Tab wrap inside the dialog', async (n) => {
    const listed = family().filter((t) => t.id !== 'kid' || n > 0);
    await open('threads/lead', await backend({ listed }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete thread' }));
    const dialog = await screen.findByRole('dialog');
    const focusable = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex="0"]')];
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    last.focus();
    expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(false); // default prevented
    expect(document.activeElement).toBe(first);
    expect(fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(last);
  });

  it('catches an Escape pressed with focus outside the dialog, idle or busy, before Cloudroom sees it', async () => {
    const seen: string[] = [];
    const onWindow = (e: KeyboardEvent) => seen.push(`window:${e.key}`);
    window.addEventListener('keydown', onWindow);
    try {
      const calls: unknown[] = [];
      await open('threads/lead', await backend({ listed: family(), actions: calls, actionDelayMs: 300 }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete thread' }));
      let dialog = await screen.findByRole('dialog');
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(seen).toEqual([]);
      expect(dialog.hasAttribute('open')).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Delete thread' }));
      dialog = await screen.findByRole('dialog');
      fireEvent.click(await confirmIn('delete'));
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(seen).toEqual([]);
      expect(dialog.hasAttribute('open')).toBe(true);
      await waitFor(() => expect(calls).toHaveLength(1));
      // Once the dialog is gone, Escape is Cloudroom's again.
      await waitFor(() => expect(dialog.hasAttribute('open')).toBe(false));
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(seen).toEqual(['window:Escape']);
    } finally {
      window.removeEventListener('keydown', onWindow);
    }
  });

  it('gives Archive and Delete different emphasis', async () => {
    await open('threads/lead', await backend({ listed: family() }));
    const archive = await screen.findByRole('button', { name: 'Archive thread' });
    const del = screen.getByRole('button', { name: 'Delete thread' });
    expect(archive.className).not.toContain('danger');
    expect(del.className).toContain('op-btn-danger');
  });
});

describe('thread families (#19)', () => {
  async function fleet() {
    const b = await backend({
      listed: [
        { ...makeThreadResponse({ id: 'k4', title: 'Idle helper', status: 'idle' }), parentThreadId: 'p', lastActivityAt: 1 },
        { ...makeThreadResponse({ id: 'q', title: 'Second lead', status: 'idle' }), lastActivityAt: 2 },
        { ...makeThreadResponse({ id: 'qc', title: 'Second helper', status: 'idle' }), parentThreadId: 'q', lastActivityAt: 1 },
      ],
    });
    // Lead p and its subagents on the local lane (4 slots, 1 kept for Urgent): the last two wait.
    await b.dispatch('p', { title: 'Main lead' });
    for (const [id, parent, title] of [['k1', 'p', 'Write code'], ['k2', 'p', 'Run tests'], ['k3', 'p', 'Check docs'], ['g', 'k1', 'Grandchild task']]) {
      b.clock.advance(2000);
      await b.dispatch(id!, { parent, title });
    }
    return b;
  }
  const shownTitles = () => within(screen.getByRole('list', { name: 'Threads, live' })).queryAllByRole('button', { name: /^Open / }).map((x) => x.getAttribute('aria-label'));

  beforeEach(() => localStorage.clear());

  it('a folded family is its header and counts only: no rows, no Open buttons, nothing focusable, and it stays folded after a reload', async () => {
    const b = await fleet();
    const waiting = (await b.rpc['threads.all'](null)).threads.filter((t: { governed: string | null }) => t.governed === 'waiting').map((t: { id: string }) => t.id).sort();
    expect(waiting).toEqual(['g', 'k3']);
    const view = await open('threads', b);
    const toggle = await screen.findByRole('button', { name: /^Family: Main lead/ });
    expect(toggle.textContent).toContain('5 subagents, 2 waiting');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBeNull();
    expect(toggle.textContent).toContain('5 subagents, 2 waiting'); // the counts stay
    const shown = shownTitles();
    for (const t of ['Open Main lead', 'Open Write code', 'Open Run tests', 'Open Check docs', 'Open Grandchild task', 'Open Idle helper']) expect(shown).not.toContain(t);
    expect(toggle.closest('li')!.querySelectorAll('button, a, input, [tabindex]').length).toBe(1); // only the header can be focused
    expect(toggle.closest('li')!.querySelector('ul')).toBeNull();
    // Another family is untouched; the choice outlives the page.
    expect(shown.indexOf('Open Second lead')).toBeGreaterThanOrEqual(0);
    view.unmount();
    await open('threads', b);
    const again = await screen.findByRole('button', { name: /^Family: Main lead/ });
    expect(again.getAttribute('aria-expanded')).toBe('false');
    expect(shownTitles()).not.toContain('Open Main lead');
    fireEvent.click(again);
    expect(again.getAttribute('aria-expanded')).toBe('true');
    expect(shownTitles()).toEqual(expect.arrayContaining(['Open Main lead', 'Open Check docs', 'Open Grandchild task', 'Open Write code', 'Open Run tests']));
  });

  it('the folded line carries the name, the family state and the counts, and reads as one sentence to a screen reader', async () => {
    const b = await fleet();
    await open('threads', b);
    const toggle = await screen.findByRole('button', { name: /^Family: Main lead/ });
    fireEvent.click(toggle);
    expect(toggle.textContent).toContain('Family: Main lead');
    expect(toggle.getAttribute('aria-label')).toBeNull(); // the visible words are the name, so a screen reader hears what is shown
    // The visible line: the name in its own cut-off cell, the state as a pill, the counts after them.
    expect(toggle.querySelector('.op-family-name')!.textContent).toBe('Family: Main lead');
    expect(toggle.querySelector('.op-family-state')!.textContent).toBe('Waiting');
    expect(toggle.querySelector('.op-family-counts')!.textContent).toContain('5 subagents, 2 waiting');
    expect(toggle.getAttribute('title')).toBe('Main lead'); // the whole name on hover when the line cuts it
    // Another family with nothing waiting says so with its own state.
    const second = screen.getByRole('button', { name: /^Family: Second lead/ });
    expect(second.querySelector('.op-family-state')!.textContent).toBe('Idle');
  });

  it('the family state is the most urgent of the family: needs you, failed, waiting, stopping, running, idle', () => {
    const row = (o: object) => o as never;
    expect(familyState([row({ status: 'idle' }), row({ status: 'idle' })])).toBe('idle');
    expect(familyState([row({ status: 'idle' }), row({ status: 'active' })])).toBe('running');
    expect(familyState([row({ status: 'active' }), row({ governed: 'waiting' })])).toBe('waiting');
    expect(familyState([row({ governed: 'waiting' }), row({ status: 'error' })])).toBe('failed');
    expect(familyState([row({ status: 'error' }), row({ needsYou: true })])).toBe('needs');
    expect(familyState([])).toBe('idle');
  });

  it('a thread picked inside a folded family is not in the list (nothing of the family shows but its line) while its panel stays', async () => {
    const b = await fleet();
    localStorage.setItem('optimus.threads.folded', JSON.stringify(['p']));
    await open('threads/k1', b);
    const toggle = await screen.findByRole('button', { name: /^Family: Main lead/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(shownTitles()).not.toContain('Open Write code');
    expect(toggle.closest('li')!.querySelector('ul')).toBeNull();
    expect((await screen.findAllByText('Write code')).length).toBeGreaterThan(0); // its own panel
  });

  it('a new waiting subagent arriving does not unfold the family: the counts grow on the same one line', async () => {
    const b = await fleet();
    const first = await open('threads', b);
    fireEvent.click(await screen.findByRole('button', { name: /^Family: Main lead/ }));
    first.unmount();
    b.clock.advance(2000);
    await b.dispatch('k9', { parent: 'p', title: 'Late helper' }); // another page load after a new child arrived
    await open('threads', b);
    const toggle = await screen.findByRole('button', { name: /^Family: Main lead/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toMatch(/6 subagents, 3 waiting/);
    expect(shownTitles()).not.toContain('Open Late helper');
  });

  it('counts a waiting top thread on its folded header too, since no row is left to say it waits', async () => {
    const b = await fleet();
    await b.dispatch('z', { title: 'Late lead' }); // every slot is taken: the new top thread waits
    b.listed.push({ ...makeThreadResponse({ id: 'zc', title: 'Late helper', status: 'idle' }), parentThreadId: 'z', lastActivityAt: 1 });
    const waiting = (await b.rpc['threads.all'](null)).threads.filter((t: { id: string; governed: string | null }) => t.id === 'z' && t.governed === 'waiting');
    expect(waiting).toHaveLength(1);
    await open('threads', b);
    const toggle = await screen.findByRole('button', { name: /^Family: Late lead/ });
    expect(toggle.textContent).toContain('1 subagent, top thread waiting');
    expect(toggle.textContent).not.toMatch(/, 1 waiting/); // never reads as a subagent count
    fireEvent.click(toggle);
    expect(toggle.textContent).toContain('1 subagent, top thread waiting');
  });

  it('failed, running, selected and nested threads fold away too, and live refreshes keep it folded', async () => {
    const b = await fleet();
    b.listed.push(
      { ...makeThreadResponse({ id: 'broke', title: 'Broken helper', status: 'error' }), parentThreadId: 'p', lastActivityAt: 1 },
      { ...makeThreadResponse({ id: 'busy', title: 'Busy grandchild', status: 'active' }), parentThreadId: 'broke', lastActivityAt: 1 },
    );
    await open('threads/busy', b);
    const head = () => screen.getByRole('button', { name: /^Family: Main lead/ });
    fireEvent.click(await screen.findByRole('button', { name: /^Family: Main lead/ }));
    const onlyTheLine = () => {
      expect(head().closest('li')!.children.length).toBe(1);
      expect(head().closest('li')!.querySelectorAll('.op-thread-row').length).toBe(0);
    };
    onlyTheLine();
    expect(head().querySelector('.op-family-state')!.textContent).toBe('Failed');
    // The list is read again every few seconds: a new child arriving then must not open the family or add a line.
    const before = head().querySelector('.op-family-full')!.textContent;
    b.listed.push({ ...makeThreadResponse({ id: 'new', title: 'Newest helper', status: 'active' }), parentThreadId: 'p', lastActivityAt: Date.now() });
    await waitFor(() => expect(head().querySelector('.op-family-full')!.textContent).not.toBe(before), { timeout: 12_000 });
    onlyTheLine();
  }, 20_000);

  it('one button beside Group by parent collapses every family and opens them again, also after a reload', async () => {
    const b = await fleet();
    const view = await open('threads', b);
    const both = async () => [await screen.findByRole('button', { name: /^Family: Main lead/ }), screen.getByRole('button', { name: /^Family: Second lead/ })];
    await both();
    const chips = screen.getByRole('group', { name: 'Filter threads' });
    fireEvent.click(within(chips).getByRole('button', { name: 'Collapse all' }));
    for (const t of await both()) expect(t.getAttribute('aria-expanded')).toBe('false');
    expect(shownTitles()).toEqual([]);
    view.unmount();
    await open('threads', b);
    for (const t of await both()) expect(t.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Open all' }));
    for (const t of await both()) expect(t.getAttribute('aria-expanded')).toBe('true');
    expect(shownTitles()).toContain('Open Second helper');
    // One family folded by hand is not "all": the button still offers to collapse the rest.
    fireEvent.click(screen.getByRole('button', { name: /^Family: Second lead/ }));
    expect(screen.getByRole('button', { name: 'Collapse all' })).toBeTruthy();
    // No families on screen (searching, or grouping off): nothing to fold.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Run tests' } });
    expect((screen.getByRole('button', { name: 'Collapse all' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Group by parent' }));
    expect((screen.getByRole('button', { name: 'Collapse all' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows matches and their ancestors while searching, and clearing restores each family as it was', async () => {
    await open('threads', await fleet());
    fireEvent.click(await screen.findByRole('button', { name: /^Family: Main lead/ }));
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'Run tests' } });
    expect(shownTitles()).toEqual(['Open Main lead', 'Open Run tests']);
    const toggle = screen.getByRole('button', { name: /^Family: Main lead/ });
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByRole('button', { name: /^Family: Main lead/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: /^Family: Second lead/ }).getAttribute('aria-expanded')).toBe('true');
    expect(shownTitles()).not.toContain('Open Run tests');
    expect(shownTitles()).toContain('Open Second helper');
  });
});

describe('machines (#19)', () => {
  const fleet = (catalogCalls: unknown[] = []) => backend({ catalogCalls, ...machineFleet() });

  it('reads each connected machine once, never the offline one, and never passes raw error detail', async () => {
    const calls: { method: string; hostId?: string; environmentId?: string }[] = [];
    const b = await fleet(calls);
    const [r1, r2] = await Promise.all([b.rpc['machines.catalog']({}), b.rpc['machines.catalog']({})]);
    expect(r1).toEqual(r2);
    const once = calls.length;
    expect(once).toBe(6); // two provider lists and four model lists, shared by both calls
    expect(calls.some((c) => c.hostId === 'host-c')).toBe(false);
    expect(calls.some((c) => c.hostId && c.environmentId)).toBe(false);
    const byId = Object.fromEntries(r1.machines.map((m: { id: string }) => [m.id, m]));
    expect(byId['host-c']).toMatchObject({ online: false, reason: 'Machine C is disconnected', providers: [] });
    expect(byId['host-b'].providers.find((p: { id: string }) => p.id === 'codex')).toMatchObject({ error: 'reading its model list timed out', models: [] });
    expect(JSON.stringify(r1)).not.toContain('private detail');
    await b.rpc['machines.catalog']({});
    expect(calls.length).toBe(once); // cached
    await b.rpc['machines.catalog']({ refresh: true });
    expect(calls.length).toBe(once * 2); // refresh reads again
  });

  it('shows what each machine can run, grouped by harness, and why a list could not be checked (once)', async () => {
    const b = await fleet();
    const view = await open('machines/host-b', b);
    await screen.findByTestId('optimus-machines');
    // #24: models grouped by harness; a failed harness shows once, never on each model.
    const list = await screen.findByRole('list', { name: 'Team gateway on Machine B' });
    expect(screen.getByRole('button', { name: 'Machine B' }).getAttribute('aria-pressed')).toBe('true');
    for (const name of ['Team Vision', 'Team Coder']) expect(within(list).getByText(name).closest('li')!.querySelector('.op-pill')).toBeNull();
    expect(within(list).getByText('Team Old').closest('li')!.querySelector('.op-pill')!.textContent).toBe('Only for threads already using it');
    const attention = screen.getByRole('list', { name: 'Harnesses that need attention on Machine B' });
    expect(within(attention).getByRole('listitem').textContent).toContain('Codex: reading its model list timed out');
    expect(document.body.textContent).not.toContain('private detail /Users/someone/secret');
    expect(screen.queryAllByText(/Couldn't check/)).toHaveLength(0);
    cleanup();
    await open('machines/host-a', b);
    const a = await screen.findByRole('list', { name: 'Codex on Machine A' });
    expect(within(a).getByText('Codex Mini')).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Team gateway on Machine A' })).queryByText('Team Vision')).toBeNull();
    cleanup();
    const c = await open('machines/host-c', b);
    await screen.findByText("Machine C is disconnected. Its models can't be checked until it is back.");
    expect(screen.queryAllByRole('list', { name: /on Machine C$/ })).toHaveLength(0);
    // Switching machine only navigates: no write, and no thread changes.
    fireEvent.click(screen.getByRole('button', { name: 'Machine A' }));
    expect(JSON.stringify(c.inspection.navigateCalls.at(-1))).toContain('machines/host-a');
    const writes = [...view.inspection.rpcCalls, ...c.inspection.rpcCalls].filter((x) => Object.hasOwn(WRITE_RPCS, x.method));
    expect(writes).toEqual([]);
  });

  it('edits a preset against one machine: picks a model only that machine has, and keeps an unavailable lane with its reason', async () => {
    const b = await fleet();
    await b.rpc['presets.upsert']({ id: 'mixed', name: 'Mixed', lanes: 'codex:codex-mini, gateway:team/none' });
    const view = await open('presets', b);
    await screen.findByTestId('optimus-presets');
    const card = (await screen.findByRole('heading', { level: 2, name: 'Mixed' })).closest('article')!;
    fireEvent.click(await screen.findByRole('button', { name: 'Machine B' }));
    expect(screen.getByRole('button', { name: 'Machine B' }).getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(card.textContent).toContain("On Machine B: Couldn't check: reading its model list timed out"));
    expect(card.textContent).toContain('On Machine B: Not on this machine');
    // Looking writes nothing.
    expect(view.inspection.rpcCalls.filter((x) => Object.hasOwn(WRITE_RPCS, x.method))).toEqual([]);
    fireEvent.click(within(card).getByText('Edit'));
    fireEvent.click(screen.getByRole('button', { name: '+ Add models' }));
    const picker = await screen.findByRole('dialog', { name: 'Pick models' });
    fireEvent.change(within(picker).getByLabelText('Search models'), { target: { value: 'Team Vision' } });
    fireEvent.click(await within(picker).findByRole('option', { name: /Team Vision/ }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(async () => {
      const list = (await b.rpc['presets.list'](null)) as { presets: { id: string; lanes: string }[] };
      // Stored exactly as provider:model; the unavailable lanes stay, in order.
      expect(list.presets.find((p) => p.id === 'mixed')!.lanes).toBe('codex:codex-mini, gateway:team/none, gateway:team/vision');
    });
  });

  it('drafts a question about a machine, and answers it from that machine\'s catalog when no model can be reached', async () => {
    const b = await fleet();
    await open('machines/host-b', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Ask about Machine B' }));
    const box = (await screen.findByRole('textbox', { name: 'Message Optimus' })) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('Which models are available on Machine B?'));
    // A draft: nothing was sent.
    expect(screen.queryByText(/^Machine B can run /)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const answer = await screen.findByText(/^Machine B can run /);
    expect(answer.textContent).toContain('Team Coder (Team gateway), Team Vision (Team gateway)');
    expect(answer.textContent).toContain('Team Old (Team gateway) is only for threads already using it');
    expect(answer.textContent).toContain("Codex couldn't be checked (reading its model list timed out)");
    // An unknown machine just gives no note.
    const r = await b.rpc.ask({ text: 'Which models can run there?', machineId: 'no-such-host' });
    expect(r.reply).not.toMatch(/^Machine B can run /);
  });

  it('opens Overview for the empty and unknown routes, and Machines for its own', async () => {
    const b = await backend();
    await open('nonsense', b);
    await screen.findByTestId('optimus-overview');
    cleanup();
    await open('machines', b);
    await screen.findByTestId('optimus-machines');
    expect(await screen.findByText('Cloudroom reports no machines yet.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Machines' }).getAttribute('aria-current')).toBe('page');
  });
});

describe('route parsing', () => {
  it('splits the tab, the rest and the query', () => {
    expect(parseRoute('threads/abc%20d')).toMatchObject({ tab: 'threads', rest: 'abc d' });
    expect(parseRoute('ask?q=why').params.get('q')).toBe('why');
    expect(parseRoute('logs?thread=t1').params.get('thread')).toBe('t1');
    expect(parseRoute('nonsense').tab).toBe('');
  });
});

describe('app registration', () => {
  it('adds a nav panel and a settings section', async () => {
    const captured = await loadPluginApp(app);
    expect(captured.navPanels.map((p) => ({ id: p.id, path: p.path }))).toEqual([{ id: 'governor', path: 'governor' }]);
    expect(captured.settingsSections).toHaveLength(1);
  });
});

describe('navigation destinations', () => {
  it('offers Overview, Threads, Machines, Presets, Settings, History and Logs in order', async () => {
    const b = await backend();
    await open('', b);
    await screen.findByTestId('optimus-overview');
    const nav = screen.getByRole('navigation', { name: 'Optimus' });
    const names = within(nav).getAllByRole('button').map((b) => (b.textContent ?? '').replace(/\s*\d+\s*waiting$/, '').trim());
    expect(names).toEqual(['Overview', 'Threads', 'Machines', 'Presets', 'Settings', 'History', 'Logs']);
  });
});

describe('overview', () => {
  it('leads with what is running and waiting, shows the accounts, and links a waiting thread to its explanation', async () => {
    const b = await backend();
    for (const id of ['a', 'b', 'c', 'd']) {
      await b.dispatch(id, { parent: 'lead' });
      b.clock.advance(2000);
    }
    await b.dispatch('boss', { origin: 'director' });
    await readQuota(b.host);
    const view = await open('', b);
    await screen.findByTestId('optimus-overview');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/4 threads running\. 1 is waiting\./);
    // Codex's account, read live: one row (#36), its fuller window drawn, each window's use said once.
    const accounts = await screen.findByRole('list', { name: 'Accounts' });
    await waitFor(() => expect(within(accounts).getByText('Codex')).toBeTruthy());
    expect(screen.getAllByRole('img', { name: /Codex this week: 40% used/ }).length).toBe(1);
    expect(within(accounts).getByText(/This week: 40% used.* · 5-hour window: 20% used/)).toBeTruthy();
    // The local lane shows its slots, all four busy.
    expect(screen.getByRole('img', { name: '4 of 4 slots busy' })).toBeTruthy();
    // pi had no policy and got one by itself; nothing listed as not governed for it.
    expect(screen.getByText('Thread d')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Explain' }));
    expect(view.inspection.navigateCalls.at(-1)).toMatchObject({ method: 'toPluginPanel' });
    expect(JSON.stringify(view.inspection.navigateCalls.at(-1))).toContain('threads/d');
    // Every page ends with the QwickApps footer and the version.
    const footer = screen.getByRole('contentinfo', { name: 'About Optimus' });
    expect(footer.textContent).toContain(`v${VERSION}`);
    // Terms open inside Optimus, not on a website.
    fireEvent.click(within(footer).getByRole('button', { name: 'Terms' }));
    expect(JSON.stringify(view.inspection.navigateCalls.at(-1))).toContain('"terms"');
  });

  it('refreshes when the backend says something changed', async () => {
    const b = await backend();
    const view = await open('', b);
    await screen.findByTestId('optimus-overview');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Nothing is running/);
    await b.dispatch('late');
    await view.behavior.emitRealtime('changed', null);
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/1 thread running/));
  });

  it('has one way into Ask, the button at the bottom right, which opens the panel on every page', async () => {
    const b = await backend();
    await open('', b);
    await screen.findByTestId('optimus-overview');
    expect(screen.queryByRole('tab', { name: 'Ask' })).toBeNull();
    // Raaj, Dec 19: the overview's own "Ask Optimus anything" box doubled the button. It's gone.
    expect(screen.queryByLabelText('Ask Optimus anything')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Ask Optimus' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Ask Optimus' }));
    const dock = await screen.findByRole('complementary', { name: 'Ask Optimus' });
    fireEvent.change(within(dock).getByLabelText('Message Optimus'), { target: { value: 'why so slow?' } });
    fireEvent.click(within(dock).getByRole('button', { name: 'Send' }));
    await within(dock).findByText('why so slow?');
    await within(dock).findByText(/threads are running/);
    fireEvent.click(within(dock).getByRole('button', { name: 'Close Ask Optimus' }));
    expect(screen.queryByRole('complementary', { name: 'Ask Optimus' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Ask Optimus' })).toBeTruthy();
  });
});

describe('threads', () => {
  it('explains why a thread waits and changes its priority, which History can undo', async () => {
    const b = await backend();
    for (const id of ['a', 'b', 'c', 'd']) {
      await b.dispatch(id, { parent: 'lead' });
      b.clock.advance(2000);
    }
    const view = await open('threads/d', b);
    await screen.findByTestId('optimus-threads');
    // The heading names the thread; the sentence under it says why it waits.
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Thread d' })).toBeTruthy());
    // The sentence comes from its own request (threads.explain) and can land after the heading: wait for it.
    expect(await screen.findByText(/shared slots|slots/i, { selector: '.op-lead' }, { timeout: 8000 })).toBeTruthy();
    // A list line in plain words, not policy and priority names.
    expect(screen.getAllByText(/^Waiting (a moment|\d+ min) for room/).length).toBeGreaterThan(0);
    expect(screen.getByText('What you can do')).toBeTruthy();
    // #35: priority is a radio group in Standing settings.
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Priority' })).getByRole('radio', { name: 'Urgent' }));
    await waitFor(() => expect(view.inspection.rpcCalls.some((c) => c.method === 'changes.apply')).toBe(true));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Priority is Urgent now/));
    const changes = (await b.host.harness.callRpc('changes.list', {})) as { changes: { id: number; title: string; canUndo: boolean }[] };
    expect(changes.changes[0]).toMatchObject({ title: 'Thread d: priority Urgent', canUndo: true });
    await b.host.harness.callRpc('changes.undo', { id: changes.changes[0]!.id });
    const ex = (await b.host.harness.callRpc('threads.explain', { threadId: 'd' })) as { priority: number };
    expect(ex.priority).toBe(2);
  });

  it('keeps a long first message out of the title, and says plainly what each thread is doing (Raaj, Dec 19)', async () => {
    const b = await backend();
    const long =
      'Hi Claude, can you look at the failing CI on the governor repo and fix the flaky delivery test? It fails about one in five runs, and the log is attached below with the full trace.';
    await b.dispatch('long', { title: long });
    await open('threads/long', b);
    await screen.findByTestId('optimus-threads');
    const heading = await screen.findByRole('heading', { level: 2, name: /^Can you look at the failing CI/ });
    expect(heading.textContent!.length).toBeLessThanOrEqual(65);
    // The title shows from the list at once; the details (with what it was asked) load after it.
    expect(await screen.findByText('What it was asked')).toBeTruthy();
    expect(screen.getByText(long)).toBeTruthy();
    // The list: the short title and one plain line, no policy or priority jargon.
    const row = screen.getByRole('button', { name: /^Can you look at the failing CI/ });
    expect(row.textContent).toMatch(/(Working on .+ for|Admitted for .+ ·) (a moment|\d+ min)/);
    expect(row.textContent).not.toMatch(/priority/);
  });
});

describe('live threads (Raaj, Dec 19: "a live view of the thread\'s activity, with the option to go to the thread")', () => {
  it("shows what each thread is doing now, its plan step and last words, and opens the thread", { timeout: 15_000 }, async () => {
    const t = Date.now();
    const item = (type: string, seq: number, data: Record<string, unknown>) => ({ type, seq, createdAt: t - 90_000 + seq, data: { item: data } });
    const events = {
      w: [
        item('item/completed', 1, { type: 'agentMessage', id: 'm1', text: "I've found the flaky test.\nNext I'll fix the parser." }),
        item('item/started', 2, { type: 'planSteps', id: 'p', steps: [{ step: 'Find the flaky test', status: 'completed' }, { step: 'Fix the parser', status: 'active' }, { step: 'Open a PR', status: 'pending' }] }),
        item('item/started', 3, { type: 'commandExecution', id: 'c1', command: 'npx vitest run test/parser.test.ts', cwd: '/repo' }),
      ],
    };
    const b = await backend({ events });
    await b.dispatch('w', { title: 'Fix the flaky delivery test' });
    const view = await open('threads/w', b);
    await screen.findByTestId('optimus-threads');
    const list = screen.getByRole('list', { name: 'Threads, live' });
    await within(list).findByText(/^Running unit tests · (a moment|\d+ min)$/);
    expect(within(list).getByText('Step 2 of 3: Fix the parser')).toBeTruthy();
    // The thread's page: a running feed of its newest items, its last words among them, that keeps
    // up as the thread works (read every few seconds), and a way into the thread itself.
    const feed = await screen.findByRole('list', { name: 'Its newest activity' });
    await within(feed).findByText('Running unit tests');
    expect(within(feed).getByText("Said: I've found the flaky test.")).toBeTruthy();
    events.w.push(item('item/started', 4, { type: 'fileChange', id: 'f1', changes: [{ path: 'src/parser.ts' }] }));
    await within(feed).findByText('Editing parser.ts', {}, { timeout: 8000 });
    // #36: once the command and the edit complete, neither reads as still going.
    events.w.push(item('item/completed', 5, { type: 'commandExecution', id: 'c1', command: 'npx vitest run test/parser.test.ts', status: 'completed' }));
    events.w.push(item('item/completed', 6, { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: 'src/parser.ts', kind: 'update', diffStats: { added: 30, removed: 2 } }] }));
    await within(feed).findByText('Edited parser.ts +30 -2', {}, { timeout: 8000 });
    expect(within(feed).getByText('Ran unit tests')).toBeTruthy();
    // The words of a line, not the screen-reader label of a step that is still open ("Running: ").
    expect(within(feed).queryByText(/^Running [a-z]/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open thread' }));
    fireEvent.click(within(list).getByRole('button', { name: 'Open Fix the flaky delivery test' }));
    expect(view.inspection.navigateCalls.filter((c) => c.method === 'toThread')).toEqual([
      { method: 'toThread', threadId: 'w' },
      { method: 'toThread', threadId: 'w' },
    ]);
  });
});

/**
 * Cloudroom's route for a panel: getPluginPanelRoutePath (app/src/lib/routes) puts each segment of
 * subPath through encodeURIComponent, and SplitWorkspaceRoute hands the panel matchPath's raw "*",
 * which react-router does not decode. So the panel gets the encoded remainder back.
 */
const cloudroomSubPath = (subPath: string) =>
  subPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');

describe("what failed on Raaj's install of 0.6.5 (Dec 19)", () => {
  it('"This thread\'s log" opens the Logs page filtered to that thread, as Cloudroom routes it', async () => {
    expect(parseRoute(cloudroomSubPath('logs?thread=thr_9'))).toMatchObject({ tab: 'logs' });
    expect(parseRoute(cloudroomSubPath('logs?thread=thr_9')).params.get('thread')).toBe('thr_9');
    expect(parseRoute(cloudroomSubPath('ask?q=what is running')).params.get('q')).toBe('what is running');
    const b = await backend();
    await b.dispatch('w', { title: 'Fix the flaky delivery test' });
    const view = await open('threads/w', b);
    fireEvent.click(await screen.findByRole('button', { name: "This thread's log" }));
    const call = view.inspection.navigateCalls.at(-1) as { method: string; options?: { subPath?: string } };
    expect(call.method).toBe('toPluginPanel');
    cleanup();
    await open(cloudroomSubPath(call.options!.subPath!), b);
    await screen.findByTestId('optimus-logs');
  });

  it.each(['archive', 'delete'] as const)('asks Cloudroom to %s the selected thread', async action => {
    const thread = makeThreadResponse({ id: 'target', title: 'Selected work', status: 'idle' });
    const calls: unknown[] = [];
    const b = await backend({ listed: [thread], actions: calls });
    await open('threads/target', b);
    fireEvent.click(await screen.findByRole('button', { name: action === 'archive' ? 'Archive thread' : 'Delete thread' }));
    if (action === 'delete') {
      expect(calls).toEqual([]);
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete thread' }));
      expect(calls).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Delete thread' }));
    }
    fireEvent.click(await confirmIn(action));
    await waitFor(() => expect(calls).toEqual([[action, action === 'delete' ? { threadId: 'target', childThreadsConfirmed: false } : { threadId: 'target' }]]));
  });

  it('keeps the original action target after live rows reorder and checks the family again before deleting', async () => {
    const calls: unknown[] = [];
    const b = await backend({ actions: calls, listed: ['First', 'Other'].map((id, i) => ({
      ...makeThreadResponse({id, title: id, status: 'idle'}), lastActivityAt: 2-i,
    })) });
    await open('threads', b);
    await screen.findByRole('heading', {level: 2, name: 'First'});
    b.listed[1] = { ...b.listed[1], status: 'active' };
    const list = await screen.findByRole('list', {name: 'Threads, live'});
    await waitFor(() => expect(within(list).getAllByRole('button', {name:/^Open /})[0]?.getAttribute('aria-label')).toBe('Open Other'), {timeout: 7500});
    expect(screen.getByRole('heading', {level: 2, name: 'First'})).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Delete thread'}));
    const confirm = await confirmIn('delete');
    b.listed.push({...makeThreadResponse({id: 'new-child'}), parentThreadId: 'First'});
    fireEvent.click(confirm);
    await screen.findByText(/thread family changed/);
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole('button', {name: 'Delete thread'}));
    await screen.findByText(/1 descendant thread/);
    fireEvent.click(await confirmIn('delete'));
    await waitFor(() => expect(calls).toEqual([['delete', {threadId: 'First', childThreadsConfirmed: true}]]));
  });

  it('keeps a deleted family absent during the gap before lifecycle events arrive', async () => {
    const removed = new Set<string>();
    const b = await backend({ removed });
    await b.dispatch('parent');
    await b.dispatch('child', { parent: 'parent' });
    await b.dispatch('hidden');
    await b.rpc['threads.delete']({ threadId: 'parent', confirmed: true, descendantIds: ['child'] });
    // Cloudroom deleted the family; a third, still-live held thread is outside the list page.
    removed.add('parent');
    removed.add('child');
    b.listed.splice(0);
    const result = await b.rpc['threads.all'](null);
    expect(result.threads.map((t: { id: string }) => t.id)).toEqual(['hidden']);
  });

  it.each(['archive', 'delete'])('keeps the thread visible when Cloudroom declines %s', async action => {
    const b = await backend({ keptLive: true, refuse: true });
    await b.dispatch('target', { title: 'Keep this work' });
    await open('threads/target', b);
    fireEvent.click(await screen.findByRole('button', { name: action === 'archive' ? 'Archive thread' : 'Delete thread' }));
    fireEvent.click(await confirmIn(action));
    await screen.findByText(action === 'archive' ? /Cloudroom kept this thread live/ : /Cloudroom refused deletion/);
    expect(screen.getByRole('heading', { level: 2, name: 'Keep this work' })).toBeTruthy();
  });

  it('shows unavailable preset models from the thread environment and accepts its registered gateway', async () => {
    const b = await backend({ machine: true });
    await b.dispatch('worker');
    await b.rpc['presets.upsert']({ id: 'machines', lanes: 'codex:codex-mini, gateway:litellm/qwen' });
    await b.rpc['threads.setPreset']({ threadId: 'worker', preset: 'machines' });
    await open('threads/worker', b);
    expect(await screen.findByText(/Unavailable on this thread’s machine/)).toBeTruthy();
    const e = await b.rpc['threads.explain']({ threadId: 'worker' });
    expect(e.preset.lanes).toContainEqual(expect.objectContaining({ usable: true, lane: { provider: 'gateway', model: 'litellm/qwen' } }));
  });

  it("labels each preset by how many of its models are on the thread's machine, and choosing one sends one preset change", async () => {
    const b = await backend({ machine: true });
    await b.dispatch('worker');
    await b.rpc['presets.upsert']({ id: 'machines', name: 'Machines', lanes: 'codex:codex-mini, gateway:litellm/qwen' });
    const view = await open('threads/worker', b);
    const select = (await screen.findByLabelText('Preset')) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map((o) => o.textContent)).toContain("Machines (1 of 2 models on this thread's machine)"));
    const before = view.inspection.rpcCalls.length;
    fireEvent.change(select, { target: { value: 'machines' } });
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Preset is Machines now/));
    const writes = view.inspection.rpcCalls.slice(before).filter((x) => Object.hasOwn(WRITE_RPCS, x.method));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: 'changes.apply', input: { ops: [{ kind: 'threadPreset', threadId: 'worker', preset: 'machines' }] } });
  });

  it('groups a busy child under its idle parent and keeps the parent during search', async () => {
    const listed = [
      makeThreadResponse({ id: 'other', title: 'Other work', status: 'idle' }),
      makeThreadResponse({ id: 'parent', title: 'Parent work', status: 'idle' }),
      { ...makeThreadResponse({ id: 'child', title: 'Child work', status: 'active' }), parentThreadId: 'parent' },
    ];
    await open('threads', await backend({ listed }));
    const list = await screen.findByRole('list', { name: 'Threads, live' });
    const titles = () => within(list).queryAllByRole('button', { name: /^Open / }).map(b => b.getAttribute('aria-label'));
    expect(titles()).toEqual(['Open Parent work', 'Open Child work', 'Open Other work']);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Child work' } });
    expect(titles()).toEqual(['Open Parent work', 'Open Child work']);
    await screen.findByRole('heading', { level: 2, name: 'Child work' });
  });

  it('shows cycles and orphans once, including a self-parent', async () => {
    const listed = [['a','b'], ['b','a'], ['c','c'], ['d','absent']].map(([id,parentThreadId]) => ({
      ...makeThreadResponse({ id, title: id }), parentThreadId,
    }));
    await open('threads', await backend({ listed }));
    const list = await screen.findByRole('list', { name: 'Threads, live' });
    expect(within(list).getAllByRole('button', { name: /^Open / }).map(b => b.getAttribute('aria-label')).sort())
      .toEqual(['Open A', 'Open B', 'Open C', 'Open D']);
  });

  it('polls another busy family before spending the live limit on idle children', async () => {
    const first = makeThreadResponse({ id: 'first', status: 'active' });
    const second = makeThreadResponse({ id: 'second', status: 'active' });
    const children = Array.from({ length: 40 }, (_, i) => ({
      ...makeThreadResponse({ id: `child-${i}`, status: 'idle' }), parentThreadId: 'first',
    }));
    const activityReads: string[] = [];
    await open('threads', await backend({ listed: [{ ...first, lastActivityAt: Date.now() }, ...children, second], activityReads }));
    await waitFor(() => expect(activityReads).toContain('second'));
  });

  it('lists every thread that is not archived, idle ones too, and sets a preset and priority on one Optimus never saw start', async () => {
    const t0 = Date.now();
    const idle = { ...makeThreadResponse({ id: 'idle1', title: 'Write the release notes', status: 'idle', providerId: 'claude-code' }), model: 'claude-sonnet-5-5', updatedAt: t0 - 3_600_000, lastActivityAt: t0 - 3_600_000 };
    const b = await backend({ listed: [idle] });
    await b.dispatch('w', { title: 'Fix the flaky delivery test' });
    await open('threads', b);
    const list = await screen.findByRole('list', { name: 'Threads, live' });
    await within(list).findByRole('button', { name: /^Write the release notes/ });
    expect(within(list).getByRole('button', { name: /^Fix the flaky delivery test/ })).toBeTruthy();
    expect(screen.getByText('2 threads · 1 running')).toBeTruthy();
    // Busy first, then idle.
    const names = within(list).getAllByRole('button', { name: /^(Write|Fix)/ }).map((x) => x.textContent ?? '');
    expect(names[0]).toMatch(/^Fix/);
    fireEvent.click(within(list).getByRole('button', { name: /^Write the release notes/ }));
    cleanup();
    await open('threads/idle1', b);
    await screen.findByRole('heading', { level: 2, name: 'Write the release notes' });
    // The title shows from the list at once; the controls come with the thread's details.
    fireEvent.click(within(await screen.findByRole('radiogroup', { name: 'Priority' })).getByRole('radio', { name: 'Normal' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Priority is /));
    const presets = (await b.host.harness.callRpc('presets.list', null)) as { presets: { id: string }[] };
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: presets.presets[0]!.id } });
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Preset is /));
    const all = (await b.host.harness.callRpc('threads.all', null)) as { threads: { id: string; priority: number | null; preset: string | null }[] };
    expect(all.threads.find((x) => x.id === 'idle1')).toMatchObject({ priority: 1, preset: presets.presets[0]!.id });
  });

  it('never lists a thread twice when the order shifts between pages (review of d49d066)', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ ...makeThreadResponse({ id: `t${i}`, title: `Thread number ${i}`, status: 'idle' }), model: null }));
    // Before the second page, the thread at 350 becomes the newest: every row from 200 on shifts down.
    let moved = false;
    const b = await backend({ listed: many, beforeListPage: (offset, listed) => { if (offset === 200 && !moved) { moved = true; listed.unshift(...listed.splice(350, 1)); } } });
    const ids = ((await b.host.harness.callRpc('threads.all', null)) as { threads: { id: string }[] }).threads.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("says when it stopped at the cap, and not when there are exactly as many as the cap (review of d49d066)", async () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => ({ ...makeThreadResponse({ id: `t${i}`, title: `Thread number ${i}`, status: 'idle' }), model: null }));
    const at = (await (await backend({ listed: make(2000) })).host.harness.callRpc('threads.all', null)) as { threads: unknown[]; more: boolean };
    expect(at).toMatchObject({ more: false });
    expect(at.threads).toHaveLength(2000);
    const over = (await (await backend({ listed: make(2001) })).host.harness.callRpc('threads.all', null)) as { threads: unknown[]; more: boolean };
    expect(over).toMatchObject({ more: true });
    expect(over.threads).toHaveLength(2000);
  });

  it('shows the newest-threads notice at the cap, and finds a thread past the first 200 rows by search (review of d49d066)', { timeout: 60_000 }, async () => {
    const many = Array.from({ length: 2001 }, (_, i) => ({ ...makeThreadResponse({ id: `t${i}`, title: `Thread number ${i}`, status: 'idle' }), lastActivityAt: 5000 - i }));
    await open('threads/t0', await backend({ listed: many }));
    expect(await screen.findByText(/^The 2000 newest threads/, {}, { timeout: 20_000 })).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Thread number 1234' } });
    const list = screen.getByRole('list', { name: 'Threads, live' });
    await waitFor(() => expect(within(list).getAllByRole('button', { name: /^Open / }).map((x) => x.getAttribute('aria-label'))).toEqual(['Open Thread number 1234']));
  });

  it('lists threads past the first page of 200 (review on #10)', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ ...makeThreadResponse({ id: `t${i}`, title: `Thread number ${i}`, status: 'idle' }), model: null }));
    const b = await backend({ listed: many });
    const all = (await b.host.harness.callRpc('threads.all', null)) as { threads: { id: string }[]; more: boolean };
    expect(all.threads).toHaveLength(450);
    expect(all.more).toBe(false);
  });

  it('keeps one row per thread when a thread moves up between pages, and says when it stops at the cap', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ ...makeThreadResponse({ id: `t${i}`, title: `Thread number ${i}`, status: 'idle' }), model: null }));
    const b = await backend({ listed: many });
    // t350 becomes the newest just before the second page is read.
    const list = b.host.bb.sdk.threads.list as unknown as (q: { offset?: number }) => unknown;
    let moved = false;
    (b.host.bb.sdk.threads as unknown as { list: unknown }).list = (q: { offset?: number }) => {
      if ((q.offset ?? 0) === 200 && !moved) {
        moved = true;
        b.listed.unshift(...b.listed.splice(350, 1));
      }
      return list(q);
    };
    const all = (await b.host.harness.callRpc('threads.all', null)) as { threads: { id: string }[] };
    expect(new Set(all.threads.map((t) => t.id)).size).toBe(all.threads.length);
    // Exactly 2000 is all of them; one more is past the cap, and the page says so.
    b.listed.splice(0, b.listed.length, ...Array.from({ length: 2000 }, (_, i) => ({ ...makeThreadResponse({ id: `u${i}`, title: `Job ${i}`, status: 'idle' }), model: null })));
    expect(((await b.host.harness.callRpc('threads.all', null)) as { more: boolean }).more).toBe(false);
    b.listed.push({ ...makeThreadResponse({ id: 'u2000', title: 'Job 2000', status: 'idle' }), model: null });
    expect(((await b.host.harness.callRpc('threads.all', null)) as { more: boolean }).more).toBe(true);
    await open('threads', b);
    await screen.findByText('The 2000 newest threads', {}, { timeout: 8000 });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'no such job' } });
    expect(screen.getByText('No thread matches among the 2000 newest.')).toBeTruthy();
  }, 20_000);

  it("offers a Hermes model in Presets when Hermes reports no model list, from the model its threads run on", async () => {
    const hermes = { ...makeThreadResponse({ id: 'h1', title: 'Local work', status: 'idle', providerId: 'acp-hermes' }), model: 'custom:qwen4-local:default_model' };
    const b = await backend({ hermes: true, listed: [hermes] });
    await readQuota(b.host);
    const m = (await b.host.harness.callRpc('models.list', null)) as { models: { provider: string; model: string; in_catalog: number }[] };
    expect(m.models).toContainEqual(expect.objectContaining({ provider: 'acp-hermes', model: 'custom:qwen4-local:default_model', in_catalog: 1 }));
  });
});

describe('ask', () => {
  it('applies the change it decides at once, shows it with Undo, and History undoes it', async () => {
    const complete: Complete = async () => ({
      reply: 'I can do that by keeping more of each window back.',
      threadId: null,
      change: { title: 'Be more careful', tradeoff: 'Background work waits a little more.', ops: [{ kind: 'settings', json: '{"patch":{"pace_reserve_pct":25}}' }] },
    });
    const b = await backend({ complete });
    await open('presets', b);
    await screen.findByTestId('optimus-presets');
    fireEvent.click(screen.getByRole('button', { name: 'Ask Optimus' }));
    const dock = await screen.findByRole('complementary', { name: 'Ask Optimus' });
    fireEvent.change(within(dock).getByLabelText('Message Optimus'), { target: { value: 'Be more careful with Claude' } });
    fireEvent.click(within(dock).getByRole('button', { name: 'Send' }));
    await screen.findByText('I can do that by keeping more of each window back.');
    expect(screen.getByText('How hard to use each account')).toBeTruthy();
    expect(screen.getByText('Background work waits a little more.')).toBeTruthy();
    // Optimus decides it: applied at once, with an Undo, and nothing to approve.
    expect(((await b.host.harness.callRpc('settings.get')) as { settings: { pace_reserve_pct: number } }).settings.pace_reserve_pct).toBe(25);
    expect(screen.queryByRole('button', { name: 'Apply change' })).toBeNull();
    expect(within(dock).getByRole('button', { name: 'Undo' })).toBeTruthy();
    cleanup();
    await open('history', b);
    await screen.findByText('Be more careful');
    expect(screen.getByText('You, from Ask')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(async () => expect(((await b.host.harness.callRpc('settings.get')) as { settings: { pace_reserve_pct: number } }).settings.pace_reserve_pct).toBe(10));
  });

  it('answers from the governor alone when the model cannot be reached', async () => {
    const b = await backend({ complete: async () => Promise.reject(new Error('rate_limited')) });
    await open('ask?q=what%20is%20running', b);
    // A link only fills the box: you send it.
    const box = (await screen.findByRole('textbox', { name: 'Message Optimus' })) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('what is running'));
    expect(screen.queryByText(/threads are running and 0 waiting/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText(/threads are running and 0 waiting/);
    expect(screen.getByText(/couldn't answer \(rate_limited\)/)).toBeTruthy();
  });
});

describe('terms and privacy', () => {
  it('shows them inside Optimus, from the footer or a link', async () => {
    const b = await backend();
    const view = await open('privacy', b);
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Optimus Privacy Policy');
    expect(screen.getByText(/does not receive your data/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Back to Optimus/ }));
    expect(JSON.stringify(view.inspection.navigateCalls.at(-1))).toContain('"subPath":""');
  });
});

describe('presets', () => {
  it('lists presets with their models and saves an edit through History', async () => {
    const b = await backend();
    await open('presets', b);
    await screen.findByTestId('optimus-presets');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Smart' })).toBeTruthy());
    fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Smart' }).closest('article')!).getByText('Edit'));
    fireEvent.change(screen.getByDisplayValue('Smart'), { target: { value: 'Clever' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Clever' })).toBeTruthy());
    const changes = (await b.host.harness.callRpc('changes.list', {})) as { changes: { title: string }[] };
    expect(changes.changes[0]!.title).toBe('Changed preset Clever');
  });
});

describe('model picker', () => {
  it("adds a model from a provider tab and by search, like Cloudroom's own picker", async () => {
    const b = await backend();
    await readQuota(b.host);
    await open('presets', b);
    await screen.findByTestId('optimus-presets');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Average' })).toBeTruthy());
    fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Average' }).closest('article')!).getByText('Edit'));
    fireEvent.click(screen.getByRole('button', { name: '+ Add models' }));
    const picker = await screen.findByRole('dialog', { name: 'Pick models' });
    expect(
      within(picker)
        .getAllByRole('tab')
        .map((t) => t.getAttribute('aria-label')),
    ).toContain('Codex');
    // Models are added in Cloudroom itself, so there's no typed Add row.
    expect(within(picker).queryByLabelText(/provider:model/)).toBeNull();
    expect(within(picker).queryByRole('button', { name: 'Add' })).toBeNull();
    fireEvent.change(within(picker).getByLabelText('Search models'), { target: { value: 'codex-mini' } });
    fireEvent.click(await within(picker).findByRole('option', { name: /Codex Mini/ }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(async () => {
      const list = (await b.host.harness.callRpc('presets.list')) as { presets: { id: string; lanes: string }[] };
      expect(list.presets.find((p) => p.id === 'average')!.lanes).toContain('codex:codex-mini');
    });
  });
});

describe('model picker tabs (Raaj, Dec 19)', () => {
  it('shows each provider by its mark, tells apart two alike with a chip, and lists a harness that is not ready yet', async () => {
    const b = await backend({ harnesses: true });
    await readQuota(b.host);
    await open('presets', b);
    await screen.findByTestId('optimus-presets');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Average' })).toBeTruthy());
    fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Average' }).closest('article')!).getByText('Edit'));
    fireEvent.click(screen.getByRole('button', { name: '+ Add models' }));
    const picker = await screen.findByRole('dialog', { name: 'Pick models' });
    const tabs = within(picker).getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('aria-label'))).toEqual(expect.arrayContaining(['Codex', 'OpenCode · Built-in', 'OpenCode · ACP (not ready)']));
    // Cloudroom draws each mark itself (its logo as a mask in the text colour), as its own picker does.
    expect(picker.querySelector('[data-provider-id="codex"]')!.getAttribute('data-provider-logo')).toBe('/logos/codex.svg');
    // No Done button; a way to Cloudroom's Settings → Agents instead, from the foot and from "+".
    expect(within(picker).queryByRole('button', { name: 'Done' })).toBeNull();
    expect(within(picker).getByRole('button', { name: 'Connect agent' })).toBeTruthy();
    const acp = tabs.find((t) => t.getAttribute('aria-label') === 'OpenCode · ACP (not ready)')!;
    expect(acp.className).toContain('op-picker-tab-off');
    fireEvent.click(acp);
    expect(await within(picker).findByRole('option', { name: /Qwen4 Think/ })).toBeTruthy();
    expect(within(picker).getByText(/isn't ready in Cloudroom yet/)).toBeTruthy();
    fireEvent.click(within(picker).getByRole('button', { name: 'Manage agents in Settings' }));
    expect(window.location.pathname).toBe('/settings/providers');
    expect(screen.queryByRole('dialog', { name: 'Pick models' })).toBeNull();
  });
});

describe('settings', () => {
  it('asks where each model source is spent, not which account a harness uses', async () => {
    const b = await backend();
    await b.host.harness.callRpc('changes.apply', { title: 'x', ops: [{ kind: 'source', id: 'anthropic', sourceKind: 'unknown' }] });
    await open('settings', b);
    await screen.findByTestId('optimus-settings');
    expect(screen.queryByText(/Say which account/)).toBeNull();
    const select = await screen.findByLabelText('Where Anthropic is spent');
    fireEvent.change(select, { target: { value: 'account:claude-code' } });
    await waitFor(async () => {
      const r = (await b.host.harness.callRpc('sources.list')) as { sources: { source: { id: string; kind: string; quota_provider: string | null } }[] };
      expect(r.sources.find((x) => x.source.id === 'anthropic')!.source).toMatchObject({ kind: 'account', quota_provider: 'claude-code' });
    });
  });

  it("lists OpenRouter, paid and free apart, for models seen on Pi, so each can be told where it is spent", async () => {
    const paid = { ...makeThreadResponse({ id: 'p1', title: 'Pi paid', status: 'idle', providerId: 'pi' }), model: 'openrouter/acme/big-model' };
    const free = { ...makeThreadResponse({ id: 'p2', title: 'Pi free', status: 'idle', providerId: 'pi' }), model: 'openrouter/acme/small-model:free' };
    const b = await backend({ listed: [paid, free] });
    await readQuota(b.host);
    await open('settings', b);
    await screen.findByTestId('optimus-settings');
    const paidSelect = await screen.findByLabelText('Where OpenRouter is spent', {}, { timeout: 8000 });
    const freeSelect = await screen.findByLabelText('Where OpenRouter free models is spent');
    // Paid is never assumed; free starts as free.
    expect((paidSelect as HTMLSelectElement).value).toBe('unknown');
    expect((freeSelect as HTMLSelectElement).value).toBe('free');
  });

  it('sets how hard to use each account', async () => {
    const b = await backend();
    await open('settings', b);
    await screen.findByTestId('optimus-settings');
    fireEvent.click(screen.getByRole('radio', { name: /Careful/ }));
    await waitFor(async () => expect(((await b.host.harness.callRpc('settings.get')) as { settings: { pace_reserve_pct: number } }).settings.pace_reserve_pct).toBe(25));
    await waitFor(() => expect(screen.getByRole('radio', { name: /Careful/ }).getAttribute('aria-checked')).toBe('true'));
  });

  it("opens Cloudroom's settings section with the product header and a short footer", async () => {
    const b = await backend();
    const captured = await loadPluginApp(app);
    const view = renderSlot(captured.settingsSections[0]!, {}, { rpc: b.rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('optimus-settings');
    // The same head as Wall-E's: a way to the full page, and what happens to changes.
    expect(screen.getByText('Every change can be undone in History')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open Optimus' }));
    expect(view.inspection.navigateCalls.at(-1)).toMatchObject({ method: 'toPluginPanel' });
    expect(screen.getByText(`v${VERSION}`, { selector: '.qa-product-name .qa-version' })).toBeTruthy();
    expect(screen.getByText('by QwickApps')).toBeTruthy();
    expect(screen.getByRole('contentinfo', { name: 'About Optimus' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Accounts' })).toBeTruthy();
  });
});

describe('logs', () => {
  it('filters, and adds new events live', async () => {
    const b = await backend();
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      await b.dispatch(id, { parent: 'lead' });
      b.clock.advance(2000);
    }
    const view = await open('logs', b);
    await screen.findByTestId('optimus-logs');
    await waitFor(() => expect(screen.getAllByText('Started').length).toBe(3));
    expect(screen.getAllByText('Waiting').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Waits' }));
    await waitFor(() => expect(screen.queryAllByText('Started').length).toBe(0));
    fireEvent.click(screen.getByRole('button', { name: 'Everything' }));
    await waitFor(() => expect(screen.getAllByText('Started').length).toBe(3));
    await b.rpc['settings.update']({ hold_new_work: true } as never);
    await view.behavior.emitRealtime('event', { id: 0, kind: 'change_applied' });
    await waitFor(() => expect(screen.getAllByText('Change applied').length).toBe(1));
    expect(screen.getByText(/Showing 1–/)).toBeTruthy();
  });
});
describe('settings page', () => {
  it('saves a policy change and shows a validation error from the backend', async () => {
    const { rpc, host } = await backend();
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: 'settings' }, { rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('governor-settings');
    const form = document.querySelector('form[data-form="policy-local-qwen"]') as HTMLFormElement;
    const max = form.querySelector('input[name="max_concurrent"]') as HTMLInputElement;
    fireEvent.change(max, { target: { value: '6' } });
    fireEvent.submit(form);
    await waitFor(() => expect(within(form).getByRole('status').textContent).toBe('Saved'));
    const list = (await host.harness.callRpc('policies.list')) as { policies: { id: string; max_concurrent: number }[] };
    expect(list.policies.find((p) => p.id === 'local-qwen')!.max_concurrent).toBe(6);

    const reserved = form.querySelector('input[name="reserved_slots"]') as HTMLInputElement;
    fireEvent.change(reserved, { target: { value: '9' } });
    fireEvent.submit(form);
    await waitFor(() => expect(within(form).getByRole('status').textContent).toMatch(/reserved_slots/));
  });

  it('adds and deletes a policy', async () => {
    const { rpc, host } = await backend();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: 'settings' }, { rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('governor-settings');
    const form = document.querySelector('form[data-form="new-policy"]') as HTMLFormElement;
    const set = (name: string, value: string) => fireEvent.change(form.querySelector(`input[name="${name}"]`)!, { target: { value } });
    set('id', 'gpt5');
    set('display_name', 'GPT-5');
    set('provider', 'codex');
    set('model_pattern', 'gpt-5*');
    fireEvent.submit(form);
    await waitFor(async () => {
      const list = (await host.harness.callRpc('policies.list')) as { policies: { id: string }[] };
      expect(list.policies.map((p) => p.id)).toContain('gpt5');
    });
    const gptForm = await waitFor(() => document.querySelector('form[data-form="policy-gpt5"]') as HTMLFormElement);
    fireEvent.click(within(gptForm).getByText('Delete'));
    await waitFor(async () => {
      const list = (await host.harness.callRpc('policies.list')) as { policies: { id: string }[] };
      expect(list.policies.map((p) => p.id)).not.toContain('gpt5');
    });
  });

  it('saves global settings unchanged, then a change', async () => {
    const { rpc, host } = await backend();
    const captured = await loadPluginApp(app);
    renderSlot(captured.navPanels[0]!, { subPath: 'settings' }, { rpc, pluginId: 'usage-governor' });
    await screen.findByTestId('governor-settings');
    const form = document.querySelector('form[data-form="global-settings"]') as HTMLFormElement;
    fireEvent.submit(form);
    await waitFor(() => expect(within(form).getByRole('status').textContent).toBe('Nothing changed'));
    fireEvent.click(form.querySelector('input[name="preemption_enabled"]')!);
    fireEvent.submit(form);
    await waitFor(async () => {
      const s = (await host.harness.callRpc('settings.get')) as { settings: { preemption_enabled: boolean } };
      expect(s.settings.preemption_enabled).toBe(false);
    });
  });
});

// Raaj, Dec 19: "how come you are not checking these things using accessibility check in the unit
// tests/e2e validations?" Every page, light and dark, goes through axe (WCAG 2.1 A and AA). jsdom
// has no layout, so colour contrast is checked here from the theme tokens (test/a11y/contrast.test.ts)
// and in a real browser by test/e2e/a11y.e2e.mjs, which audits the pages these tests save when
// A11Y_SNAPSHOT_DIR is set.
describe('usage resets on the overview (Dec 24)', () => {
  it('adds a reset, says pacing is off for that account and how to use it, and marks it used', async () => {
    const b = await backend();
    await readQuota(b.host);
    await open('', b);
    const card = (await screen.findByRole('heading', { level: 2, name: 'Usage resets' })).closest('section')!;
    fireEvent.click(within(card).getByRole('button', { name: 'Add a reset' }));
    fireEvent.change(within(card).getByLabelText('Account'), { target: { value: 'codex' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Add reset' }));
    await within(card).findByText('Using quota fully', {}, { timeout: 12_000 });
    expect(within(card).getByText(/doesn't pace this account while the reset is available/)).toBeTruthy();
    expect(within(card).getByText(/Optimus can't use it for you/)).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'I used it' }));
    await within(card).findByText('Used', {}, { timeout: 12_000 });
    const changes = (await b.host.harness.callRpc('changes.list', {})) as { changes: { title: string }[] };
    expect(changes.changes.map((c) => c.title)).toEqual(expect.arrayContaining([expect.stringMatching(/^Usage reset for codex until/), 'Usage reset for codex used']));
  }, 30_000);
});

describe('a machine short of room (Dec 25)', () => {
  it('says on Overview why new work waits there, and History records it as Optimus’s', async () => {
    const b = await backend({ room: { memAvailFrac: 0.04, swapUsedFrac: 1, loadPerCpu: 7.5 } });
    await readQuota(b.host);
    await open('', b);
    const note = await screen.findByTestId('host-busy');
    expect(note.textContent).toBe('The Cloudroom server is short of room: only 4% of its memory is free, its swap is 100% full and it has 7.5 times more work waiting than CPU cores. New agent work there waits and starts on its own once it has room; running threads carry on.');
    cleanup();
    await open('history', b);
    expect(await screen.findByText('Held new agent work on The Cloudroom server: it is short of room')).toBeTruthy();
  });
});

describe('accessibility (axe, WCAG 2.1 AA)', () => {
  const PAGES: [string, string, ((b: Awaited<ReturnType<typeof backend>>) => Promise<void>)?][] = [
    ['overview', ''],
    ['usage-reset', ''],
    ['usage-reset-add', '', async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Add a reset' }));
      await screen.findByLabelText('Expires (your time)');
    }],
    ['threads', 'threads/d'],
    ['thread-live', 'threads/a'],
    ['machine-preset', 'threads/a', async () => {
      await screen.findByText(/Unavailable on this thread’s machine/);
    }],
    ['confirm-archive', 'threads/a', async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Archive thread' }));
      await screen.findByRole('dialog', { name: /^Archive Thread a\?$/ });
    }],
    ['confirm-delete', 'threads/a', async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Delete thread' }));
      await screen.findByRole('dialog', { name: /^Delete Thread a\?$/ });
    }],
    ['presets', 'presets'],
    ['machines', 'machines/host-b'],
    ['machines-offline', 'machines/host-c'],
    ['feedback-open', '', async () => {
      fireEvent.click(await screen.findByRole('button', { name: /Send feedback/ }));
      await screen.findByRole('dialog', { name: 'Send feedback about Optimus' });
    }],
    ['star-offer', '', async () => {
      markUseful();
      await screen.findByRole('region', { name: 'Star Optimus on GitHub' });
    }],
    ['family-collapsed', 'threads', async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^Family: Lead/ }));
    }],
    ['preset-machine', 'presets', async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Machine B' }));
      await waitFor(() => expect(screen.getAllByText(/^On Machine B:/).length).toBeGreaterThan(0));
      fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Average' }).closest('article')!).getByText('Edit'));
    }],
    [
      'model-picker',
      'presets',
      async () => {
        await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Average' })).toBeTruthy());
        fireEvent.click(within(screen.getByRole('heading', { level: 2, name: 'Average' }).closest('article')!).getByText('Edit'));
        fireEvent.click(screen.getByRole('button', { name: '+ Add models' }));
        await screen.findByRole('dialog', { name: 'Pick models' });
      },
    ],
    [
      'ask',
      '',
      async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Ask Optimus' }));
        await screen.findByRole('complementary', { name: 'Ask Optimus' });
      },
    ],
    ['settings', 'settings'],
    ['history', 'history'],
    ['logs', 'logs'],
    ['terms', 'terms'],
    // A reopened page: the last view at once, the bar while it refreshes, and the note when that fails.
    ['host-busy', ''],
    ['refreshing', ''],
    ['stale-view', '', async () => {
      await screen.findByText(/^Showing the view from/);
    }],
  ];
  afterEach(() => document.documentElement.classList.remove('dark'));
  // axe asks a canvas whether text is an icon font; jsdom has none, which only means "no".
  beforeEach(() => void vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null));

  for (const theme of ['light', 'dark'] as const) {
    for (const [name, path, then] of PAGES) {
      it(`${name} (${theme}) has no WCAG A or AA violations`, async () => {
        const axe = (await import('axe-core')).default;
        if (theme === 'dark') document.documentElement.classList.add('dark');
        const now = Date.now();
        const events = {
          a: [
            { type: 'item/completed', seq: 1, createdAt: now - 5000, data: { item: { type: 'agentMessage', id: 'm', text: 'Found it.' } } },
            { type: 'item/started', seq: 2, createdAt: now - 4000, data: { item: { type: 'planSteps', id: 'p', steps: [{ step: 'Read', status: 'completed' }, { step: 'Fix', status: 'active' }] } } },
            { type: 'item/started', seq: 3, createdAt: now - 3000, data: { item: { type: 'commandExecution', id: 'c', command: 'npm test', cwd: '/r' } } },
          ],
        };
        const b = await backend({
          harnesses: true,
          events,
          machine: name === 'machine-preset',
          ...(['machines', 'machines-offline', 'preset-machine'].includes(name) ? machineFleet() : {}),
          ...(name === 'family-collapsed' ? { listed: [makeThreadResponse({ id: 'lead', title: 'Lead', status: 'idle' })] } : {}),
          ...(name === 'host-busy' ? { room: { memAvailFrac: 0.04, swapUsedFrac: 1, loadPerCpu: 7.5 } } : {}),
        });
        for (const id of ['a', 'b', 'c', 'd']) await b.dispatch(id, { parent: 'lead' });
        await readQuota(b.host);
        if (name === 'usage-reset') {
          await b.rpc['resets.add']({ account: 'codex', expiresAt: Date.now() + 5 * 3_600_000, note: null });
          await b.rpc['resets.add']({ account: 'codex', expiresAt: Date.now() + 10 * 60_000, note: 'Second one' });
        }
        if (name === 'machine-preset') {
          await b.rpc['presets.upsert']({ id: 'machines', lanes: 'codex:codex-mini, gateway:litellm/qwen' });
          await b.rpc['threads.setPreset']({ threadId: 'a', preset: 'machines' });
        }
        if (name === 'refreshing' || name === 'stale-view') {
          await open(path, b);
          await screen.findByTestId('optimus-overview');
          await waitFor(() => expect(document.querySelector('.op-skeleton, [aria-busy="true"]')).toBeNull());
          cleanup();
          // Every read now hangs (refreshing) or fails (stale): the page draws from its last view.
          for (const k of Object.keys(b.rpc)) (b.rpc as Record<string, unknown>)[k] = name === 'refreshing' ? () => new Promise(() => {}) : async () => { throw new Error('Cloudroom did not answer'); };
        }
        await open(path, b);
        if (name === 'refreshing') await screen.findByRole('progressbar', { name: 'Refreshing' });
        const root = await screen.findByTestId('optimus');
        await waitFor(() => expect(root.getAttribute('data-op-theme')).toBe(theme));
        await waitFor(() => expect(root.querySelector('.op-skeleton, [aria-busy="true"]')).toBeNull());
        await then?.(b);
        const result = await axe.run(root, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
          // No layout in jsdom: contrast is checked from the tokens and in Chromium.
          rules: { 'color-contrast': { enabled: false } },
        });
        await saveSnapshot(`${name}-${theme}`, theme);
        expect(result.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`)).toEqual([]);
      });
    }
  }
});

/** Save the rendered page with its styles, for the real-browser audit (test/e2e/a11y.e2e.mjs). */
async function saveSnapshot(name: string, theme: 'light' | 'dark') {
  const dir = process.env.A11Y_SNAPSHOT_DIR;
  if (!dir) return;
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const read = (p: string) => readFileSync(`${process.cwd()}/${p}`, 'utf8');
  const styles = ['app.css', 'src/ui/ask/ask-dock.css', 'src/ui/brand/brand.css', 'src/vendor/shared-plugin/whats-new/whats-new.css', 'src/vendor/shared-plugin/feedback/feedback.css', 'src/ui/adoption.css'].map(read).join('\n');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    `${dir}/${name}.html`,
    // The page behind the plugin is Cloudroom's, light or dark like the theme it picked.
    `<!doctype html><html lang="en" class="${theme}"><head><meta charset="utf-8"><title>Optimus ${name}</title><style>${styles}</style></head><body style="margin:0;background:${theme === 'dark' ? '#141416' : '#f6f6f3'}">${document.body.innerHTML}</body></html>`,
  );
}
