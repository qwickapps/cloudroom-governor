import { describe, expect, it } from 'vitest';
import { commandWords, itemWords, liveFrom } from '../../src/core/activity.js';

const ev = (type: string, seq: number, item: Record<string, unknown>) => ({ type, seq, createdAt: 1000 + seq, data: { item } });

describe('what a thread is doing, in plain words', () => {
  it('names the kind of work, not the command line', () => {
    expect(commandWords('npx vitest run')).toBe('Running unit tests');
    expect(commandWords('npm test')).toBe('Running tests');
    expect(commandWords('npx playwright test')).toBe('Running end-to-end tests');
    expect(commandWords('npm ci')).toBe('Installing packages');
    expect(commandWords('git push -u origin x')).toBe('Syncing with GitHub');
    expect(commandWords('npx tsc --noEmit')).toBe('Checking the code');
    expect(commandWords('python3 do_thing.py')).toBe('Running a command');
    expect(itemWords({ type: 'fileChange', changes: [{ path: 'src/a/server.ts' }] })).toBe('Editing server.ts');
    expect(itemWords({ type: 'fileChange', changes: [{ path: 'a' }, { path: 'b' }] })).toBe('Editing 2 files');
    expect(itemWords({ type: 'toolCall', tool: 'mcp__github__create_pull_request' })).toBe('Using create pull request');
    expect(itemWords({ type: 'userMessage' })).toBeNull();
  });

  it('shows the open item, or the last finished one, the plan step and the last reply', () => {
    const live = liveFrom([
      ev('item/started', 1, { type: 'fileRead', id: 'r', path: 'x.ts' }),
      ev('item/completed', 2, { type: 'fileRead', id: 'r', path: 'x.ts' }),
      ev('item/completed', 3, { type: 'agentMessage', id: 'm', text: '**Done** with the parser.' }),
      ev('item/started', 4, { type: 'planSteps', id: 'p', steps: [{ step: 'A', status: 'completed' }, { step: 'B' }] }),
      ev('item/started', 5, { type: 'fileChange', id: 'f', changes: [{ path: 'lib/parse.ts' }] }),
    ]);
    expect(live).toMatchObject({ doing: 'Editing parse.ts', active: true, at: 1005, step: { n: 2, of: 2, text: 'B' }, said: 'Done with the parser.' });
    // The running feed, newest first: one line per item, whether it is still going, its reply in short.
    expect(live.feed).toEqual([
      { id: 'f', text: 'Editing parse.ts', at: 1005, active: true, outcome: 'running' },
      { id: 'p', text: 'Planning', at: 1004, active: true, outcome: 'running' },
      { id: 'm', text: 'Said: Done with the parser.', at: 1003, active: false, outcome: 'done' },
      { id: 'r', text: 'Read x.ts', at: 1002, active: false, outcome: 'done' },
    ]);
    const idle = liveFrom([ev('item/started', 1, { type: 'commandExecution', id: 'c', command: 'npm test' }), ev('item/completed', 2, { type: 'commandExecution', id: 'c', command: 'npm test' })]);
    expect(idle).toMatchObject({ doing: 'Ran tests', active: false });
    expect(liveFrom([])).toEqual({ doing: null, active: false, at: null, step: null, said: null, feed: [] });
  });
});

describe('review on #10', () => {
  it('reads git after a newline, sudo, env vars or -C as git (review of d49d066)', () => {
    expect(commandWords('cd repo\ngit push origin x')).toBe('Syncing with GitHub');
    expect(commandWords('GIT_PAGER=cat git push')).toBe('Syncing with GitHub');
    expect(commandWords('sudo git pull')).toBe('Syncing with GitHub');
    expect(commandWords("cd repo\ngit commit -m 'make it work'")).toBe('Saving its work in git');
    expect(commandWords('git -C repo commit -m "make"')).toBe('Saving its work in git');
    expect(commandWords('make build')).toBe('Building');
  });

  it('reads a git command as git, whatever its message says', () => {
    expect(commandWords('git commit -m "make it work"')).toBe('Saving its work in git');
    expect(commandWords('cd repo && git push origin x')).toBe('Syncing with GitHub');
    expect(commandWords('make build')).toBe('Building');
    expect(commandWords('cd repo\ngit push origin x')).toBe('Syncing with GitHub');
    expect(commandWords('GIT_PAGER=cat git push')).toBe('Syncing with GitHub');
    expect(commandWords('sudo git pull')).toBe('Syncing with GitHub');
    expect(commandWords("cd repo\ngit commit -m 'make it work'")).toBe('Saving its work in git');
    expect(commandWords('git -C repo commit -m "make"')).toBe('Saving its work in git');
  });
});

describe('live activity words (#36)', () => {
  const vitest = { type: 'commandExecution', id: 'c', command: 'npx vitest run' };
  it('a command still going is running; once it completes it is never "Running"', () => {
    expect(liveFrom([ev('item/started', 1, { ...vitest, status: 'pending' })])).toMatchObject({ doing: 'Running unit tests', active: true });
    const done = liveFrom([ev('item/started', 1, { ...vitest, status: 'pending' }), ev('item/completed', 2, { ...vitest, status: 'completed' })]);
    expect(done).toMatchObject({ doing: 'Ran unit tests', active: false });
    expect(done.feed).toEqual([{ id: 'c', text: 'Ran unit tests', at: 1002, active: false, outcome: 'done' }]);
  });

  it("uses the item's own completion state when the completed event is not in the page", () => {
    const l = liveFrom([ev('item/started', 1, { ...vitest, status: 'completed' })]);
    expect(l).toMatchObject({ doing: 'Ran unit tests', active: false });
    expect(l.feed[0]).toMatchObject({ text: 'Ran unit tests', active: false });
  });

  it('a command left open when its turn ended is not running', () => {
    const l = liveFrom([ev('item/started', 1, { ...vitest, status: 'pending' }), { type: 'turn/completed', seq: 2, createdAt: 1002, data: {} }]);
    expect(l.active).toBe(false);
    expect(l.doing).not.toMatch(/^Running/);
    expect(l.feed.every((f) => !f.active && !/^Running/.test(f.text))).toBe(true);
  });

  it('tells each feed line apart: running, done, failed or stopped (the page marks them differently)', () => {
    const live = liveFrom([
      ev('item/completed', 1, { type: 'commandExecution', id: 'a', command: 'npx vitest run', status: 'completed' }),
      ev('item/completed', 2, { type: 'commandExecution', id: 'b', command: 'npm ci', status: 'failed' }),
      ev('item/completed', 3, { type: 'commandExecution', id: 'c', command: 'git push', status: 'interrupted' }),
      ev('item/started', 4, { type: 'commandExecution', id: 'd', command: 'npx tsc --noEmit', status: 'pending' }),
    ]);
    const by = Object.fromEntries(live.feed.map((f) => [f.id, f.outcome]));
    expect(by).toEqual({ a: 'done', b: 'failed', c: 'stopped', d: 'running' });
  });

  it('says when a command failed or was stopped', () => {
    expect(liveFrom([ev('item/completed', 2, { ...vitest, status: 'failed' })]).doing).toBe('Ran unit tests (failed)');
    expect(liveFrom([ev('item/completed', 2, { ...vitest, status: 'interrupted' })]).doing).toBe('Ran unit tests (stopped)');
  });

  it('sums an edit: the file, its additions and deletions', () => {
    const one = { type: 'fileChange', id: 'f', changes: [{ path: 'docs/README.md', kind: 'update', diffStats: { added: 30, removed: 2 } }] };
    expect(liveFrom([ev('item/started', 1, { ...one, status: 'pending' })]).doing).toBe('Editing README.md');
    expect(liveFrom([ev('item/completed', 2, { ...one, status: 'completed' })]).doing).toBe('Edited README.md +30 -2');
    const two = { type: 'fileChange', id: 'g', status: 'completed', changes: [{ path: 'a.ts', kind: 'update', diffStats: { added: 5, removed: 1 } }, { path: 'b.ts', kind: 'update', diffStats: { added: 30, removed: 3 } }] };
    expect(itemWords(two, true)).toBe('Edited 2 files +35 -4');
    expect(itemWords({ type: 'fileChange', changes: [{ path: 'src/new.ts', kind: 'add', diffStats: { added: 12, removed: 0 } }] }, true)).toBe('Created new.ts +12');
    expect(itemWords({ type: 'fileChange', changes: [{ path: 'old.ts', kind: 'delete' }] }, true)).toBe('Deleted old.ts');
    expect(itemWords({ type: 'fileChange', changes: [{ path: 'x.ts', kind: 'update' }] }, true)).toBe('Edited x.ts');
  });

  it('folds reads in a row into one line: "Read 3 files"', () => {
    const read = (seq: number, id: string, path: string) => [ev('item/started', seq, { type: 'fileRead', id, path }), ev('item/completed', seq + 1, { type: 'fileRead', id, path, status: 'completed' })];
    const l = liveFrom([...read(1, 'r1', 'a.ts'), ...read(3, 'r2', 'b.ts'), ...read(5, 'r3', 'c.ts'), ev('item/started', 7, { ...vitest, status: 'pending' })]);
    expect(l.feed.map((f) => f.text)).toEqual(['Running unit tests', 'Read 3 files']);
    expect(l.feed[1]).toMatchObject({ id: 'r3', active: false, at: 1006 });
  });

  it('every finished item reads in the past tense', () => {
    for (const [item, words] of [
      [{ type: 'search' }, 'Searched the code'],
      [{ type: 'webSearch' }, 'Searched the web'],
      [{ type: 'webFetch' }, 'Read a web page'],
      [{ type: 'toolCall', tool: 'mcp__github__create_pull_request' }, 'Used create pull request'],
      [{ type: 'commandExecution', command: 'npm ci' }, 'Installed packages'],
      [{ type: 'commandExecution', command: 'git push' }, 'Synced with GitHub'],
      [{ type: 'commandExecution', command: 'python3 x.py' }, 'Ran a command'],
    ] as const)
      expect(itemWords(item, true)).toBe(words);
  });
});
