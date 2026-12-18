import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEnv, startDaemon, waitFor, type Daemon, type Env } from './support.js';

const QWEN = 'local/qwen4-35b-a3b';

/**
 * Loads the real pages from a running daemon into jsdom, runs their scripts against the live
 * API, and checks what a person would see and do: the dashboard's stats, and editing a
 * policy and a global setting from the settings view.
 */
async function openPage(d: Daemon, path: string) {
  const html = await (await fetch(d.base + path)).text();
  const dom = new JSDOM(html, {
    url: d.base + path,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      // jsdom has no fetch; give the page Node's, resolved against the daemon.
      (window as unknown as { fetch: typeof fetch }).fetch = (input: RequestInfo | URL, init?: RequestInit) =>
        fetch(new URL(String(input), d.base), init);
      window.confirm = () => true;
      window.alert = () => undefined;
      window.prompt = () => null;
    },
  });
  return dom;
}

describe('e2e: web UI', () => {
  let e: Env;
  let d: Daemon;
  const doms: JSDOM[] = [];
  beforeEach(async () => {
    e = makeEnv();
    e.cli(['init']);
    e.cli(['settings', 'set', 'tick_interval_ms', '250']);
    e.cli(['policy', 'set', QWEN, '--min-launch-interval-ms', '100']);
    d = await startDaemon(e);
  });
  afterEach(async () => {
    for (const dom of doms.splice(0)) dom.window.close();
    await d.stop();
    e.cleanup();
  });

  it('dashboard shows slots, queue, budget, holds, threads and activity', async () => {
    for (let i = 0; i < 4; i++) e.cli(['enqueue', '--model', QWEN, '--priority', '2', '--role', 'worker', '--title', `w${i}`, '--prompt', `p${i}`]);
    e.cli(['usage', 'record', '--model', QWEN, '--thread', 'thr_x', '--tokens', '500000']);
    await waitFor('3 running', () => e.fakeState().threads.filter((t) => t.status === 'running').length === 3);
    const dom = await openPage(d, '/dashboard');
    doms.push(dom);
    const doc = dom.window.document;
    const card = await waitFor('qwen card', () => doc.querySelector(`.card[data-model="${QWEN}"]`));
    await waitFor('3 slots drawn as P2', () => card.querySelectorAll('.slot.p2').length === 3 || null);
    expect(card.querySelectorAll('.slot')).toHaveLength(4);
    expect(card.querySelectorAll('.slot.reserved')).toHaveLength(1);
    expect(card.querySelector('.slot.reserved.p2')).toBeNull(); // P2 never drawn in the reserved slot
    expect(card.textContent).toMatch(/3 \/ 4 \(3 shared, 1 P0\)/);
    expect(card.textContent).toMatch(/500\.0k \/ 2\.00M · 25\.0%/);
    expect(card.textContent).toMatch(/Holding: shared slots full/);
    expect(card.querySelectorAll('svg.spark rect').length).toBeGreaterThan(10);
    const kpis = [...doc.querySelectorAll('.kpi')].map((k) => k.textContent);
    expect(kpis).toContain('3Running threads');
    expect(kpis).toContain('1Queued tasks');
    expect(doc.querySelectorAll('#leases tbody tr')).toHaveLength(3);
    expect(doc.querySelector('#queue tbody')!.textContent).toMatch(/w3/);
    expect(doc.querySelector('#events tbody')!.textContent).toMatch(/dispatched/);
    expect(doc.getElementById('health')!.textContent).toMatch(/room-cli ok/);

    // A P0 arrives: the card shows it in the reserved slot.
    e.cli(['enqueue', '--model', QWEN, '--priority', '0', '--role', 'emergency', '--prompt', 'fire']);
    await waitFor('P0 drawn in reserved slot', () => card.ownerDocument.querySelector(`.card[data-model="${QWEN}"] .slot.reserved.p0`), 10_000);

    // Cancelling from the queue table.
    const btn = doc.querySelector<HTMLButtonElement>('#queue button[data-cancel]')!;
    btn.click();
    await waitFor('queue empty', () => doc.querySelector('#queue')!.textContent!.includes('Queue is empty.') || null, 10_000);
  });

  it('settings view edits a policy, adds one, deletes one, and saves global settings', async () => {
    const dom = await openPage(d, '/settings');
    doms.push(dom);
    const doc = dom.window.document;
    const form = await waitFor('qwen form', () => doc.querySelector<HTMLFormElement>(`form[data-model="${QWEN}"]`));
    (form.elements.namedItem('max_concurrent') as HTMLInputElement).value = '5';
    (form.elements.namedItem('reserved_budget_pct') as HTMLInputElement).value = '30';
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor('saved', () => form.querySelector('.msg.ok'));
    const show = JSON.parse(e.cli(['policy', 'show', QWEN]).stdout);
    expect(show).toMatchObject({ max_concurrent: 5, reserved_budget_pct: 0.3 });

    // Invalid input shows the server's reason and changes nothing.
    (form.elements.namedItem('reserved_slots') as HTMLInputElement).value = '9';
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    const err = await waitFor('error shown', () => form.querySelector('.msg.bad'));
    expect(err.textContent).toMatch(/reserved_slots cannot exceed max_concurrent/);
    expect(JSON.parse(e.cli(['policy', 'show', QWEN]).stdout).reserved_slots).toBe(1);

    // Add a policy.
    const add = doc.querySelector<HTMLFormElement>('form[data-new]')!;
    (add.elements.namedItem('model_id') as HTMLInputElement).value = 'ollama/llama4';
    (add.elements.namedItem('display_name') as HTMLInputElement).value = 'Llama 4';
    add.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor('new policy listed', () => doc.querySelector('form[data-model="ollama/llama4"]'));
    expect(e.cli(['policy', 'list']).stdout).toMatch(/ollama\/llama4/);

    // Delete it.
    doc.querySelector<HTMLButtonElement>('form[data-model="ollama/llama4"] button[data-delete]')!.click();
    await waitFor('policy gone', () => !doc.querySelector('form[data-model="ollama/llama4"]'));
    expect(e.cli(['policy', 'list']).stdout).not.toMatch(/ollama\/llama4/);

    // Global settings.
    const sf = await waitFor('settings form', () => doc.querySelector<HTMLFormElement>('#settings-form input[name="missing_grace_ms"]')?.form);
    (sf.elements.namedItem('missing_grace_ms') as HTMLInputElement).value = '12345';
    (sf.elements.namedItem('preemption_enabled') as HTMLInputElement).checked = false;
    (sf.elements.namedItem('terminal_statuses') as HTMLInputElement).value = 'idle, done';
    sf.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor('settings saved', () => sf.querySelector('.msg.ok'));
    const settings = JSON.parse(e.cli(['settings', 'get']).stdout);
    expect(settings).toMatchObject({ missing_grace_ms: 12345, preemption_enabled: false, terminal_statuses: ['idle', 'done'], tick_interval_ms: 250 });
  });
});
