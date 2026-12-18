import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FAKE_ROOM, makeEnv, type Env } from './support.js';

let e: Env;
beforeEach(() => {
  e = makeEnv();
});
afterEach(() => e.cleanup());

it('scripts/validate-live.mjs passes against the fake room-cli and cleans up its threads', () => {
  const script = path.resolve(FAKE_ROOM, '..', '..', '..', 'scripts', 'validate-live.mjs');
  const env = { ...e.env };
  delete env.GOVERNOR_STATE_DIR; // the script makes its own
  const r = spawnSync(process.execPath, [script, '--project', 'proj-live', '--model', 'qwen-under-test'], { env, encoding: 'utf8', timeout: 120_000 });
  expect(r.stdout, r.stderr).toMatch(/PASS: all 10 checks passed/);
  expect(r.status).toBe(0);
  const fake = e.fakeState();
  expect(fake.threads.every((t) => t.model === 'qwen-under-test' && t.project === 'proj-live')).toBe(true);
  expect(fake.threads.filter((t) => t.status === 'running')).toHaveLength(0);
  expect(fake.peak.byModel['qwen-under-test']).toBe(4);
});
