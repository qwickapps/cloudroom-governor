// Test only: the real Optimus page (app.tsx) in a real browser, its rpc forwarded to the real
// plugin server in the SDK's fake host (test/e2e/live.e2e.mjs). Not part of the plugin.
import { loadPluginApp, renderSlot } from '@cloudroom-dev/plugin-sdk/testing/app';
import app from '../../../app.js';

const params = new URLSearchParams(location.search);
// The page behind the panel is Cloudroom's, light or dark; Optimus reads its colour.
document.body.style.background = params.get('theme') === 'dark' ? '#141416' : '#f6f6f3';

async function call(method: string, input: unknown) {
  const r = await fetch(`/rpc/${encodeURIComponent(method)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input ?? null) });
  const body = (await r.json()) as { result?: unknown; error?: string };
  if (!r.ok) throw new Error(body.error ?? `rpc ${method} failed`);
  return body.result;
}
const rpc = new Proxy({} as Record<string, (input: unknown) => Promise<unknown>>, {
  get: (_t, method) => (typeof method === 'string' ? (input: unknown) => call(method, input) : undefined),
});

const captured = await loadPluginApp(app);
renderSlot(captured.navPanels[0]!, { subPath: params.get('path') ?? '' }, { rpc: rpc as never, pluginId: 'usage-governor' });
document.documentElement.dataset.ready = '1';
