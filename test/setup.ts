import { afterEach, beforeEach, vi } from 'vitest';

// The SDK's test host makes a temp folder and removes it only on dispose: dispose every one after its test, passed or failed.
const hosts = vi.hoisted(() => [] as { harness: { dispose(): Promise<void> } }[]);
vi.mock('@cloudroom-dev/plugin-sdk/testing', async (original) => {
  const sdk = await original<typeof import('@cloudroom-dev/plugin-sdk/testing')>();
  type Host = ReturnType<typeof sdk.createFakePluginHost>;
  // A reload hands the folder on to a new host, which then has to be disposed too.
  const track = (host: Host): Host => {
    hosts.push(host);
    const reload = host.harness.reload.bind(host.harness);
    host.harness.reload = async (...args: Parameters<typeof reload>) => track((await reload(...args)) as Host);
    return host;
  };
  const { refuseAsRealServer } = await import('./real-server.js');
  // Every stubbed call is checked first, the way the live server would check it.
  const strict = (node: unknown, path: string): unknown => {
    if (typeof node === 'function')
      return (...a: unknown[]) => {
        refuseAsRealServer(path, a[0]);
        return (node as (...x: unknown[]) => unknown)(...a);
      };
    if (!node || typeof node !== 'object' || Object.getPrototypeOf(node) !== Object.prototype) return node;
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, strict(v, path ? `${path}.${k}` : k)]));
  };
  return {
    ...sdk,
    createFakePluginHost: (...args: Parameters<typeof sdk.createFakePluginHost>) => {
      const [options, ...rest] = args;
      const checked = options?.sdk ? ({ ...options, sdk: strict(options.sdk, '') } as typeof options) : options;
      return track(sdk.createFakePluginHost(checked, ...(rest as [])));
    },
  };
});
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.dispose();
});

// Each page test starts with no cached views, as a fresh browser would.
beforeEach(async () => {
  if (typeof window === 'undefined') return;
  const { clearViewCache } = await import('../src/ui/shared.js');
  clearViewCache();
});
