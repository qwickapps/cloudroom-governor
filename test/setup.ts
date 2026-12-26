import { beforeEach } from 'vitest';

// Each page test starts with no cached views, as a fresh browser would.
beforeEach(async () => {
  if (typeof window === 'undefined') return;
  const { clearViewCache } = await import('../src/ui/shared.js');
  clearViewCache();
});
