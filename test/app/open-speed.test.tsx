// @vitest-environment jsdom
// Not a check: times each page's first open and reopen with a 250 ms round trip per call.
// Run it with PERF=1 npx vitest run test/app/open-speed.test.tsx (RTT=ms and N=threads to vary).
import { makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { loadPluginApp, renderSlot } from '@cloudroom-dev/plugin-sdk/testing/app';
import { cleanup, screen } from '@testing-library/react';
import { it } from 'vitest';
import app from '../../app.js';
import { clearViewCache, forgetViewMemory } from '../../src/ui/shared.js';
import './backend.js';
import { backend } from './fake-backend.js';

const RTT = Number(process.env.RTT ?? 250);
const out = (s: string) => process.stderr.write(s + '\n');

async function timeOpen(route: string, testid: string, rpc: unknown) {
  const captured = await loadPluginApp(app);
  const t0 = performance.now();
  renderSlot(captured.navPanels[0]!, { subPath: route }, { rpc: rpc as never, pluginId: 'usage-governor' });
  const page = await screen.findByTestId(testid, {}, { timeout: 10_000 });
  // Content: no loading skeleton left in the page.
  for (;;) {
    if (!page.querySelector('[aria-label="Loading"]') && !document.querySelector('[aria-label="Loading"]')) break;
    if (performance.now() - t0 > 10_000) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const ms = performance.now() - t0;
  cleanup();
  return ms;
}

it.skipIf(!process.env.PERF)('times opening each page', async () => {
  const listed = Array.from({ length: Number(process.env.N ?? 300) }, (_, i) => ({
    ...makeThreadResponse({
      id: `t${i}`,
      title: `Thread ${i}`,
      status: i % 3 ? 'idle' : 'active',
      providerId: 'opencode',
    }),
    model: 'qwen3-coder-30b',
    parentThreadId: null,
  }));
  const b = await backend({ listed });
  for (let i = 0; i < 20; i++) await b.dispatch(`t${i}`);
  const slow = Object.fromEntries(
    Object.entries(b.rpc).map(([k, f]) => [
      k,
      async (x: unknown) => {
        await new Promise((r) => setTimeout(r, RTT));
        return (f as (x: unknown) => unknown)(x);
      },
    ]),
  );
  const pages: [string, string][] = [
    ['', 'optimus-overview'],
    ['threads', 'optimus-threads'],
    ['presets', 'optimus-presets'],
    ['settings', 'optimus-settings'],
    ['machines', 'optimus-machines'],
    ['history', 'optimus-history'],
    ['logs', 'optimus-logs'],
  ];
  for (const [r, id] of pages) {
    clearViewCache();
    const first = await timeOpen(r, id, slow);
    const again = await timeOpen(r, id, slow);
    // A reload of the page: the in-memory copy is gone, the browser's copy stays.
    forgetViewMemory();
    const reload = await timeOpen(r, id, slow);
    out(
      `OPEN ${(r || 'overview').padEnd(9)} first ${first.toFixed(0).padStart(5)} ms  reopen ${again.toFixed(0).padStart(5)} ms  after reload ${reload.toFixed(0).padStart(5)} ms`,
    );
  }
});
