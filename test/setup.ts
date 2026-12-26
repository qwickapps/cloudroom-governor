import { afterEach, beforeEach, vi } from 'vitest';

// The SDK's test host makes a temp folder and removes it only on dispose: dispose every one after its test, passed or failed.
const hosts = vi.hoisted(() => [] as { harness: { dispose(): Promise<void> } }[]);
vi.mock('@cloudroom-dev/plugin-sdk/testing', async (original) => {
  const sdk = await original<typeof import('@cloudroom-dev/plugin-sdk/testing')>();
  return {
    ...sdk,
    createFakePluginHost: (...args: Parameters<typeof sdk.createFakePluginHost>) => {
      const host = sdk.createFakePluginHost(...args);
      hosts.push(host);
      return host;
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
