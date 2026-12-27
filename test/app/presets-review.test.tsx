// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backend, open } from './backend.js';
import { setRoute } from '../../src/core/routes.js';
import { clearViewCache } from '../../src/ui/shared.js';
afterEach(() => { cleanup(); vi.restoreAllMocks(); clearViewCache(); });
const findPreset = async (b: Awaited<ReturnType<typeof backend>>, id: string) => (await b.rpc['presets.list'](null)).presets.find((p: { id: string }) => p.id === id);
async function customSave() {
  fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Make it mine' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
}
describe('reviewed Presets editor (#109)', () => {
  it('preserves automatic overrides, exclusions and base through a mode round trip', async () => {
    const b = await backend();
    await b.rpc['presets.upsert']({ id: 'smart', auto_order: 'codex:codex-mini', auto_exclude: 'claude-code:claude-sonnet-5-5' });
    const before = await findPreset(b, 'smart');
    await open('presets', b);
    fireEvent.click(await screen.findByRole('button', { name: /^Smart Most coding/ }));
    await customSave();
    await screen.findByText('Saved. Threads use it from their next message.');
    expect(await findPreset(b, 'smart')).toMatchObject({ auto_order: before.auto_order, auto_exclude: before.auto_exclude });
    fireEvent.click(screen.getByRole('button', { name: /^Smart Most coding/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
    await screen.findByText('Saved. Threads use it from their next message.');
    expect(await findPreset(b, 'smart')).toMatchObject({ mode: 'auto', lanes: before.lanes, auto_order: before.auto_order, auto_exclude: before.auto_exclude });
  });
  it('can save a custom list that includes a provider default', async () => {
    const b = await backend();
    await b.rpc['presets.upsert']({ id: 'provider-default', name: 'Provider default', mode: 'auto', lanes: 'codex' });
    await open('presets', b);
    fireEvent.click(await screen.findByRole('button', { name: /^Provider default/ }));
    await customSave();
    await screen.findByText('Saved. Threads use it from their next message.');
    expect(await findPreset(b, 'provider-default')).toMatchObject({ mode: 'manual', auto_order: '' });
  });
  it('keeps a stale editor open with its changes instead of overwriting another owner', async () => {
    const b = await backend();
    await b.rpc['presets.upsert']({ id: 'mine', name: 'Mine', lanes: 'codex' });
    await open('presets', b);
    fireEvent.click(await screen.findByRole('button', { name: /^Mine / }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'My edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await b.rpc['presets.upsert']({ id: 'mine', name: 'Other owner' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await within(screen.getByRole('dialog', { name: 'My edit' })).findByText(/Not saved:.*changed or was deleted/);
    expect((await findPreset(b, 'mine')).name).toBe('Other owner');
  });
  it('renders and saves distinct account pools under the same provider', async () => {
    const b = await backend({ seed: (db) => {
      const add = db.prepare('INSERT INTO host_accounts (provider, host, account, at) VALUES (?, ?, ?, ?)');
      add.run('codex', 'lab-a', 'codex:alpha@example.test', Date.now());
      add.run('codex', 'lab-b', 'codex:beta@example.test', Date.now());
    } });
    const keys = (await b.rpc.pools(null)).pools.filter((p: { kind: string }) => p.kind === 'account').map((p: { key: string }) => p.key);
    expect(keys).toContain('codex:alpha@example.test');
    expect(keys).toContain('codex:beta@example.test');
    await open('settings', b);
    fireEvent.click(await screen.findByRole('button', { name: 'Customize Codex (alpha@example.test)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Customize Codex (beta@example.test)' }));
    await waitFor(async () => expect((await b.rpc['settings.get'](null)).settings.account_pace).toHaveProperty('codex:beta@example.test'));
    expect((await b.rpc['settings.get'](null)).settings.account_pace).toHaveProperty('codex:alpha@example.test');
  });
  it('preserves simultaneous saves to different account pace cards', async () => {
    const b = await backend();
    // Force both old client-side read/modify/writes to read the same settings version.
    const get = b.rpc['settings.get'];
    let editing = false;
    let waiting: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { waiting = resolve; });
    let reads = 0;
    vi.spyOn(b.rpc, 'settings.get').mockImplementation(async (input) => {
      const value = await get(input);
      if (editing && reads < 2) { reads++; if (reads === 2) waiting!(); await gate; }
      return value;
    });
    await open('settings', b);
    const claude = await screen.findByRole('button', { name: 'Customize Claude Code' });
    const codex = await screen.findByRole('button', { name: 'Customize Codex' });
    editing = true;
    fireEvent.click(claude);
    fireEvent.click(codex);
    await waitFor(() => expect(screen.getAllByText('Saved')).toHaveLength(2));
    const pace = (await get(null)).settings.account_pace;
    expect(pace).toHaveProperty('claude-code');
    expect(pace).toHaveProperty('codex');
  });

  it.each(['auto', 'manual'] as const)('shows the ready inherited fallback read-only in a %s preset', async (mode) => {
    const b = await backend();
    await b.rpc['presets.upsert']({ id: 'backup', name: 'Backup', lanes: 'codex:codex-mini' });
    await b.rpc['presets.upsert']({ id: 'main-list', name: 'Main list', lanes: '', mode, step_down: 'backup' });
    await open('presets', b);
    const row = await screen.findByRole('button', { name: /^Main list / });
    expect(row.textContent).toContain('Now:');
    expect(row.textContent).not.toContain('none ready');
    fireEvent.click(row);
    const inherited = await screen.findByRole('list', { name: 'Fallback models' });
    expect(inherited.querySelector('strong')!.textContent).toBe(row.querySelector('.op-preset-now')!.textContent!.replace('Now: ', ''));
    expect(within(inherited).queryByRole('button', { name: /Actions for/ })).toBeNull();
    fireEvent.click(within(inherited).getByRole('button', { name: 'Why this model?' }));
    await screen.findByText('Ready now.');
  });
  it('names route references and refuses deletion without claiming nothing uses the preset', async () => {
    const b = await backend({ seed: (db) => {
      db.prepare("INSERT INTO presets (id, name, lanes, updated_at) VALUES ('route-only', 'Route only', 'codex', 1)").run();
      setRoute(db, { id: 'scope', label: 'Restricted work', preset: 'route-only', exclusive: true, steps: [{ label: 'Codex', provider: 'codex' }] }, 1);
    } });
    await open('presets', b);
    fireEvent.click(await screen.findByRole('button', { name: /^Route only / }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete preset' }));
    const warning = screen.getByRole('dialog', { name: 'Delete Route only?' });
    expect(warning.textContent).toContain('Restricted work');
    expect(warning.textContent).not.toContain('Nothing uses it');
    expect((within(warning).getByRole('button', { name: /^Delete$/ }) as HTMLButtonElement).disabled).toBe(true);
  });

});
