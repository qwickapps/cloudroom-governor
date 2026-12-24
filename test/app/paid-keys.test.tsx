// @vitest-environment jsdom
// The paid keys and routes section of Settings: spend, what is left, resets, where the numbers come
// from and how old they are, the reason a key is held, and the honest line about admission versus
// the provider's own enforcement. Sanitized: made-up keys, sources and projects.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

async function withKey() {
  const b = await backend();
  const ok = (r: { ok: boolean }) => expect(r.ok).toBe(true);
  ok((await b.host.harness.callRpc('changes.apply', { title: 'k', ops: [{ kind: 'paidKey', input: { id: 'k1', label: 'Example key', source: 'openrouter', daily_usd: 2, weekly_usd: 10, monthly_usd: 30, turn_reserve_usd: 0.25, reader: 'openrouter', secret_slot: 'paid_key_secret_1' } }] })) as { ok: boolean });
  ok((await b.host.harness.callRpc('changes.apply', { title: 'r', ops: [{ kind: 'route', input: { id: 'r1', label: 'Example route', project: 'proj-a', exclusive: true, steps: [{ label: 'Local model', provider: 'acp-free-local' }, { label: 'Paid API', kind: 'emergency-only', provider: 'pay-api', key_id: 'k1' }] } }] })) as { ok: boolean });
  return b;
}

describe('Settings: paid keys and project routes', () => {
  it('says whether an allowance is measured by the provider or only estimated by Optimus, or not measured at all', async () => {
    const b = await backend();
    await b.host.harness.callRpc('changes.apply', { title: 'k', ops: [
      { kind: 'paidKey', input: { id: 'est', label: 'Estimated key', source: 'acme', monthly_usd: 100, reader: 'estimate', price_per_mtok_usd: 15, turn_reserve_usd: 0.1 } },
      { kind: 'paidKey', input: { id: 'none', label: 'Unmeasured key', source: 'acme2', monthly_usd: 100, reader: 'none' } },
    ] });
    await b.host.harness.callRpc('keys.refresh', { id: 'est' });
    await open('settings', b);
    const est = await screen.findByTestId('key-est');
    await waitFor(() => expect(est.textContent).toMatch(/Monthly: \$0\.00 of \$100\.00 used · \$99\.90 left · resets .* · Optimus checks this cap · estimated by Optimus/));
    expect(est.textContent).toMatch(/Optimus adds up tokens at \$15 per million tokens/);
    expect(est.textContent).toMatch(/Optimus's own estimate \(tokens × your price\), not the provider's number/);
    expect((await screen.findByTestId('key-none')).textContent).toMatch(/Monthly: spend not reported .* not measured/);
  });

  it('shows each cap with spend, what is left and its reset, the source and age of the numbers, and who enforces what', async () => {
    const b = await withKey();
    await open('settings', b);
    await screen.findByTestId('optimus-settings');
    const card = await screen.findByTestId('key-k1');
    // No reading yet: held, and says why.
    expect(within(card).getByText('Held')).toBeTruthy();
    expect(within(card).getByText(/no spend reading for Example key yet/)).toBeTruthy();
    expect(within(card).getByText('No reading yet')).toBeTruthy();
    expect(within(card).getByRole('list', { name: 'Caps of Example key' }).textContent).toMatch(/Daily: spend not reported/);
    expect(screen.getByText(/It cannot stop a turn that is already running: only the provider enforces its own limit\./)).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Read now: Example key' })).toBeTruthy();
  });

  it('after a read: spend, left, resets, provider limit, source and freshness, with the secret never shown', async () => {
    const doc = { data: { limit: 50, limit_reset: 'monthly', limit_remaining: 41.5, usage_daily: 0.8, usage_weekly: 2.1, usage_monthly: 8.5, effective_budget: { scope: 'key_limit', remaining_usd: 41.5, resets_at: '2027-01-01T00:00:00.000Z' } } };
    const b = await backend({ keySecret: async () => 'placeholder-secret', keyFetch: async () => ({ ok: true, status: 200, json: async () => doc }) });
    await b.host.harness.callRpc('changes.apply', { title: 'k', ops: [{ kind: 'paidKey', input: { id: 'k1', label: 'Example key', source: 'openrouter', daily_usd: 2, weekly_usd: 10, monthly_usd: 30, turn_reserve_usd: 0.25, reader: 'openrouter', secret_slot: 'paid_key_secret_1' } }] });
    await open('settings', b);
    const card = await screen.findByTestId('key-k1');
    fireEvent.click(within(card).getByRole('button', { name: 'Read now: Example key' }));
    await waitFor(() => expect(within(screen.getByTestId('key-k1')).getByText('Can start work')).toBeTruthy());
    const text = screen.getByTestId('key-k1').textContent ?? '';
    expect(text).toMatch(/Daily: \$0\.80 of \$2\.00 used · \$0\.95 left/);
    expect(text).toMatch(/Weekly: \$2\.10 of \$10\.00 used · \$7\.65 left/);
    expect(text).toMatch(/Monthly: \$8\.50 of \$30\.00 used · \$21\.25 left/);
    expect(text).toMatch(/resets \d{4}-\d\d-\d\d \d\d:\d\d UTC · Optimus checks this cap · measured by the provider/);
    expect(text).toMatch(/Your mapping: this key pays for openrouter · in every project · on every machine/);
    expect(text).toMatch(/with the inference key you put in Optimus's setting "Paid key secret 1"\. It cannot see which key a harness really uses: the mapping above is yours\./);
    expect(text).toMatch(/The provider's own limit: \$41\.50 left \(monthly\).*the provider enforces this one/);
    expect(text).toMatch(/From the provider's key endpoint · read just now/);
    expect(text).toMatch(/0 running · \$0\.25 held back for them and the next turn/);
    expect(document.body.textContent).not.toContain('placeholder-secret');
  });

  it('lists a route with its steps and what each kind means, and removes it as an undoable change', async () => {
    const b = await withKey();
    await open('settings', b);
    const route = await screen.findByTestId('route-r1');
    const steps = within(route).getByRole('list', { name: 'Steps of Example route' });
    expect(steps.textContent).toMatch(/Local model: acp-free-local/);
    expect(steps.textContent).toMatch(/Paid API \(explicitly urgent work only\): pay-api · key k1/);
    expect(within(route).getByText('Only these lanes')).toBeTruthy();
    expect(within(route).getByText(/Nothing outside these steps runs this work, even when they are used up\./)).toBeTruthy();
    fireEvent.click(within(route).getByRole('button', { name: 'Remove Example route' }));
    await waitFor(async () => expect(((await b.host.harness.callRpc('routes.list', null)) as { routes: unknown[] }).routes).toEqual([]));
  });

  it('adds a key and a route from the forms', async () => {
    const b = await backend();
    await open('settings', b);
    await screen.findByTestId('optimus-settings');
    fireEvent.click(await screen.findByText('Add a paid key'));
    fireEvent.change(screen.getByLabelText('Key id (lowercase letters, digits, dashes)'), { target: { value: 'k2' } });
    fireEvent.change(screen.getByLabelText('Model source it pays for (for example openrouter)'), { target: { value: 'acme' } });
    fireEvent.change(screen.getByLabelText('Monthly cap (USD, empty for none)'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(async () => expect(((await b.host.harness.callRpc('keys.list', null)) as { keys: { key: { id: string; monthly_usd: number } }[] }).keys.map((k) => [k.key.id, k.key.monthly_usd])).toEqual([['k2', 100]]));
    fireEvent.click(screen.getByText('Add a project route'));
    fireEvent.change(screen.getByLabelText('Route id'), { target: { value: 'r2' } });
    fireEvent.change(screen.getByLabelText('Project (empty for every project)'), { target: { value: 'proj-b' } });
    fireEvent.change(screen.getByLabelText(/Steps, best first/), { target: { value: 'normal | Local | acp-free-local | qwen4*\nlast-resort | Enterprise | claude-code | | ent-host | k2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save route' }));
    await waitFor(async () => {
      const r = ((await b.host.harness.callRpc('routes.list', null)) as { routes: { id: string; exclusive: boolean; steps: { kind: string; model: string | null; machine: string | null; key_id: string | null }[] }[] }).routes;
      expect(r[0]).toMatchObject({ id: 'r2', exclusive: true, steps: [{ kind: 'normal', model: 'qwen4*' }, { kind: 'last-resort', machine: 'ent-host', key_id: 'k2' }] });
    });
  });
});

