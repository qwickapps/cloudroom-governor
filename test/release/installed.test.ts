import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const script = resolve('scripts/check-installed.mjs');
const dir = mkdtempSync(join(tmpdir(), 'optimus-installed-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('a release must contain the installed build', () => {
  it('passes when HEAD contains it and stops when it does not or cannot tell', () => {
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
    const commit = (name: string) => {
      writeFileSync(join(dir, name), name);
      git('add', name);
      git('commit', '-qm', name);
    };
    const check = (ref: string) => spawnSync(process.execPath, [script, ref], { cwd: dir }).status;
    git('init', '-q', '-b', 'main');
    commit('one');
    git('branch', 'installed');
    commit('two');
    expect(check('installed')).toBe(0);
    git('switch', '-q', 'installed');
    commit('hotfix');
    git('switch', '-q', 'main');
    expect(check('installed')).toBe(1);
    expect(check('nothing-here')).toBe(1);
  });
});
