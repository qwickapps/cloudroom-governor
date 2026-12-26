// The whole run gets a temp folder of its own; a test host folder left in it fails the run.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup() {
  const before = process.env.TMPDIR;
  const dir = mkdtempSync(join(tmpdir(), 'optimus-tests-'));
  process.env.TMPDIR = dir;
  return () => {
    const left = readdirSync(dir).filter((n) => n.startsWith('bb-fake-plugin-host-'));
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    if (left.length) {
      console.error(`${left.length} test host folders were left behind: every createFakePluginHost must be disposed`);
      process.exitCode = 1;
    }
  };
}
