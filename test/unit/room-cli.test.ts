import { describe, expect, it } from 'vitest';
import { ExecRoomCli, isRateLimitText, parseSpawnOutput, parseThreadList, RoomCliError, type Exec } from '../../src/room-cli.js';
import { DEFAULT_SETTINGS, type GovernorSettings } from '../../src/settings.js';

const req = { projectId: 'p1', provider: 'opencode', model: 'qwen', title: '[gov:abc] t', prompt: 'do it', machine: 'local' as const, parentThreadId: null };

function recorder(stdout = '{"id":"thr_1"}', fail?: Error) {
  const calls: { bin: string; args: string[] }[] = [];
  const exec: Exec = async (bin, args) => {
    calls.push({ bin, args });
    if (fail) throw fail;
    return { stdout, stderr: '' };
  };
  return { calls, exec };
}

describe('ExecRoomCli', () => {
  it('builds the documented spawn flags plus the assumed --json', async () => {
    const { calls, exec } = recorder();
    const cli = new ExecRoomCli(() => DEFAULT_SETTINGS, exec);
    expect(await cli.spawn(req)).toEqual({ threadId: 'thr_1' });
    expect(calls[0]!.bin).toBe('room-cli');
    expect(calls[0]!.args).toEqual(['thread', 'spawn', '--project', 'p1', '--provider', 'opencode', '--model', 'qwen', '--title', '[gov:abc] t', '--prompt', 'do it', '--json']);
  });

  it('adds parent, machine and extra args when configured', () => {
    const s: GovernorSettings = { ...DEFAULT_SETTINGS, machine_flag: '--machine', use_json_flag: false, spawn_extra_args: ['--quiet'] };
    const cli = new ExecRoomCli(() => s, recorder().exec);
    expect(cli.buildSpawnArgs({ ...req, parentThreadId: 'thr_parent', machine: 'cloud' }).slice(12)).toEqual(['--machine', 'cloud', '--parent', 'thr_parent', '--quiet']);
    const noParent = new ExecRoomCli(() => ({ ...s, parent_flag: '' }), recorder().exec);
    expect(noParent.buildSpawnArgs({ ...req, parentThreadId: 'x' })).not.toContain('x');
  });

  it('honours GOVERNOR_ROOM_CLI', async () => {
    const { calls, exec } = recorder('[]');
    process.env.GOVERNOR_ROOM_CLI = '/opt/room/bin/room-cli';
    try {
      await new ExecRoomCli(() => DEFAULT_SETTINGS, exec).listThreads();
    } finally {
      delete process.env.GOVERNOR_ROOM_CLI;
    }
    expect(calls[0]).toEqual({ bin: '/opt/room/bin/room-cli', args: ['thread', 'list', '--json'] });
  });

  it('substitutes {id} in stop args, or appends the id', async () => {
    const a = recorder('');
    await new ExecRoomCli(() => DEFAULT_SETTINGS, a.exec).stopThread('thr_9');
    expect(a.calls[0]!.args).toEqual(['thread', 'stop', 'thr_9']);
    const b = recorder('');
    await new ExecRoomCli(() => ({ ...DEFAULT_SETTINGS, stop_args: ['thread', 'interrupt'] }), b.exec).stopThread('thr_9');
    expect(b.calls[0]!.args).toEqual(['thread', 'interrupt', 'thr_9']);
  });

  it('flags a spawn with no id in its output as an error', async () => {
    const cli = new ExecRoomCli(() => DEFAULT_SETTINGS, recorder('ok').exec);
    await expect(cli.spawn(req)).rejects.toBeInstanceOf(RoomCliError);
  });
});

describe('parseSpawnOutput', () => {
  it.each([
    ['{"id":"thr_1"}', 'thr_1'],
    ['{"thread_id":"thr_2","status":"running"}', 'thr_2'],
    ['{"thread":{"id":"thr_3"}}', 'thr_3'],
    ['Spawning...\n{"id":"thr_4"}\n', 'thr_4'],
    ['Started thread thr_0005', 'thr_0005'],
    ['id: abc-123', 'abc-123'],
    ['{"id": 42}', '42'],
  ])('%j -> %s', (out, id) => expect(parseSpawnOutput(out)).toBe(id));

  it('returns null when there is no id', () => expect(parseSpawnOutput('done')).toBeNull());
});

describe('parseThreadList', () => {
  it('reads arrays, wrapped arrays and JSON lines', () => {
    expect(parseThreadList('[{"id":"a","status":"running"}]')).toEqual([{ id: 'a', status: 'running', title: null, totalTokens: null }]);
    expect(parseThreadList('{"threads":[{"thread_id":"b","state":"idle","name":"x"}]}')).toEqual([{ id: 'b', status: 'idle', title: 'x', totalTokens: null }]);
    expect(parseThreadList('{"id":"c"}\n{"id":"d"}')).toHaveLength(2);
    expect(parseThreadList('')).toEqual([]);
  });

  it.each([
    [{ usage: { total_tokens: 10 } }, 10],
    [{ usage: { totalTokens: 11 } }, 11],
    [{ usage: { input_tokens: 5, output_tokens: 7 } }, 12],
    [{ tokens: { total: 13 } }, 13],
    [{ usage: 14 }, 14],
    [{ total_tokens: '15' }, 15],
    [{}, null],
  ])('token field %j -> %s', (extra, n) => {
    expect(parseThreadList(JSON.stringify([{ id: 'x', ...extra }]))[0]!.totalTokens).toBe(n);
  });

  it('throws on text it cannot read', () => {
    expect(() => parseThreadList('thr_1 running')).toThrow(/unrecognized/);
  });
});

it('recognises rate-limit errors', () => {
  expect(isRateLimitText('HTTP 429 from provider')).toBe(true);
  expect(isRateLimitText('Rate limit exceeded')).toBe(true);
  expect(isRateLimitText('usage quota reached')).toBe(true);
  expect(isRateLimitText('file not found')).toBe(false);
});
