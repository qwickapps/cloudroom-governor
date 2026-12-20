import { describe, expect, it } from 'vitest';
import { commandWords, itemWords, liveFrom } from '../../src/core/activity.js';

const ev = (type: string, seq: number, item: Record<string, unknown>) => ({ type, seq, createdAt: 1000 + seq, data: { item } });

describe('what a thread is doing, in plain words', () => {
  it('names the kind of work, not the command line', () => {
    expect(commandWords('npx vitest run')).toBe('Running tests');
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
      { id: 'f', text: 'Editing parse.ts', at: 1005, active: true },
      { id: 'p', text: 'Planning', at: 1004, active: true },
      { id: 'm', text: 'Said: Done with the parser.', at: 1003, active: false },
      { id: 'r', text: 'Reading x.ts', at: 1002, active: false },
    ]);
    const idle = liveFrom([ev('item/started', 1, { type: 'commandExecution', id: 'c', command: 'npm test' }), ev('item/completed', 2, { type: 'commandExecution', id: 'c', command: 'npm test' })]);
    expect(idle).toMatchObject({ doing: 'Running tests', active: false });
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
