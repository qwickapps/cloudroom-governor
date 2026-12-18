import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEnv, startDaemon, waitFor, type Daemon, type Env, type StatusBody } from './support.js';

const QWEN = 'local/qwen4-35b-a3b';

describe('e2e: CLI', () => {
  let e: Env;
  beforeEach(() => {
    e = makeEnv();
  });
  afterEach(() => e.cleanup());

  it('prints help and rejects unknown commands with exit code 2', () => {
    expect(e.cli(['help']).stdout).toMatch(/Usage: cloudroom-governor <command>/);
    const r = e.cli(['frobnicate']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/unknown command frobnicate/);
  });

  it('manages policies and settings', () => {
    expect(e.cli(['init']).stdout).toMatch(/4 policies/);
    const set = e.cli(['policy', 'set', 'ollama/llama4', '--display-name', 'Llama 4', '--provider', 'opencode', '--cli-model', 'llama4:latest', '--max-concurrent', '2', '--reserved-slots', '0', '--window-token-budget', '500000']);
    expect(set.code, set.stderr).toBe(0);
    expect(JSON.parse(set.stdout)).toMatchObject({ model_id: 'ollama/llama4', max_concurrent: 2, cli_model: 'llama4:latest' });
    expect(e.cli(['policy', 'list']).stdout).toMatch(/ollama\/llama4\s+max 2 \(P0 0\)/);
    const bad = e.cli(['policy', 'set', QWEN, '--reserved-slots', '9']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/reserved_slots cannot exceed max_concurrent/);
    expect(e.cli(['policy', 'set', 'ollama/llama4', '--enabled', 'false']).code).toBe(0);
    expect(JSON.parse(e.cli(['policy', 'show', 'ollama/llama4']).stdout).enabled).toBe(0);
    expect(e.cli(['policy', 'delete', 'ollama/llama4']).stdout).toMatch(/deleted/);
    expect(e.cli(['settings', 'set', 'terminal_statuses', 'idle,done']).stdout.trim()).toBe(JSON.stringify(['idle', 'done'], null, 2));
    expect(JSON.parse(e.cli(['settings', 'get', 'terminal_statuses']).stdout)).toEqual(['idle', 'done']);
    expect(e.cli(['settings', 'set', 'tick_interval_ms', 'soon']).code).toBe(2);
  });

  it('validates enqueue input and reads ROOM_PROJECT_ID / ROOM_THREAD_ID', () => {
    e.cli(['init']);
    expect(e.cli(['enqueue', '--model', QWEN, '--priority', '0', '--role', 'worker', '--prompt', 'x']).stderr).toMatch(/reserved for roles director and emergency/);
    expect(e.cli(['enqueue', '--model', 'nope', '--priority', '1', '--role', 'worker', '--prompt', 'x']).stderr).toMatch(/no policy for model "nope"/);
    expect(e.cli(['enqueue', '--model', QWEN, '--priority', '1', '--role', 'worker', '--prompt', 'x', '--parent-self']).stderr).toMatch(/ROOM_THREAD_ID/);
    const ok = e.cli(['enqueue', '--model', QWEN, '--priority', 'p1', '--role', 'worker', '--prompt', 'x', '--parent-self', '--json'], { ROOM_THREAD_ID: 'thr_parent' });
    expect(ok.code, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ status: 'queued', position: 1, daemonNotified: false });
    const st = JSON.parse(e.cli(['status', '--json']).stdout) as StatusBody;
    expect(st.totals.queued).toBe(1);
    // A one-off tick dispatches it through the fake room-cli with the parent passed on.
    const tick = JSON.parse(e.cli(['tick']).stdout) as { tick: { dispatched: unknown[] } };
    expect(tick.tick.dispatched).toHaveLength(1);
    const t = e.fakeState().threads[0]!;
    expect(t).toMatchObject({ project: 'proj-e2e', provider: 'opencode', model: QWEN, parent: 'thr_parent', prompt: 'x' });
  });

  it('cancels queued tasks', () => {
    e.cli(['init']);
    const { queueId } = JSON.parse(e.cli(['enqueue', '--model', QWEN, '--priority', '3', '--role', 'loop', '--prompt', 'x', '--json']).stdout) as { queueId: string };
    expect(e.cli(['cancel', queueId]).stdout).toMatch(/cancelled/);
    expect(e.cli(['cancel', queueId]).code).toBe(2);
  });

  it('records manual usage and shows it in status', () => {
    e.cli(['init']);
    expect(e.cli(['usage', 'record', '--model', QWEN, '--thread', 'thr_x', '--tokens', '1200000']).code).toBe(0);
    const text = e.cli(['status']).stdout;
    expect(text).toMatch(/budget\s+1\.20M\/2\.00M \(60\.0%\)/);
    expect(text).toMatch(/P3 paused at 60%/);
  });

  it('doctor checks room-cli for the commands and flags in use', () => {
    const r = e.cli(['doctor']);
    expect(r.stdout).toMatch(/^ok\s+.*runs/m);
    expect(r.stdout).toMatch(/^ok\s+spawn --json \(assumed\)/m);
    expect(r.stdout).toMatch(/^ok\s+thread stop \(assumed\)/m);
    expect(r.stdout).toMatch(/^ok\s+thread list parses/m);
    expect(r.code).toBe(0);
    const broken = e.cli(['doctor'], { GOVERNOR_ROOM_CLI: '/nonexistent/room-cli' });
    expect(broken.code).toBe(1);
    expect(broken.stdout).toMatch(/^NO\s+\/nonexistent\/room-cli runs/m);
  });
});

describe('e2e: daemon', () => {
  let e: Env;
  let d: Daemon | null = null;
  beforeEach(() => {
    e = makeEnv();
    e.cli(['init']);
    e.cli(['settings', 'set', 'tick_interval_ms', '250']);
  });
  afterEach(async () => {
    await d?.stop();
    d = null;
    e.cleanup();
  });

  it('turns token usage reported by room-cli into budget use, and pauses P3 past 55%', async () => {
    d = await startDaemon(e);
    e.cli(['enqueue', '--model', QWEN, '--priority', '1', '--role', 'worker', '--prompt', 'big job']);
    const id = await waitFor('thread', () => e.fakeState().threads[0]?.id);
    e.room(['fake', 'set-tokens', id, '1200000']);
    const qwen = async () => (await d!.api<StatusBody>('/api/status')).models.find((m) => m.policy.model_id === QWEN)!;
    await waitFor('usage recorded', async () => (await qwen()).windowTokens === 1_200_000);
    e.cli(['enqueue', '--model', QWEN, '--priority', '3', '--role', 'loop', '--prompt', 'batch']);
    await new Promise((r) => setTimeout(r, 2500)); // > pacing interval and several ticks
    const m = await qwen();
    expect(m.queuedByPriority[3]).toBe(1);
    expect(m.holdReason).toMatch(/P3 paused at 60%/);
    expect(e.fakeState().threads).toHaveLength(1);
  });

  it('backs off on 429s from room-cli and records the failure', async () => {
    d = await startDaemon(e, { FAKE_ROOM_FAIL_SPAWN: '429' });
    e.cli(['enqueue', '--model', QWEN, '--priority', '1', '--role', 'worker', '--prompt', 'x']);
    const ev = await waitFor('spawn_failed', async () => (await d!.api<StatusBody>('/api/status')).recentEvents.find((x) => x.kind === 'spawn_failed'));
    expect(ev.detail).toMatch(/rate limited; attempt 1: .*429/);
    const s = await d.api<StatusBody>('/api/status');
    expect(s.totals.queued).toBe(1);
    expect(s.totals.active).toBe(0);
  });

  it('recovers a spawn that was in flight when the daemon died', async () => {
    d = await startDaemon(e, { FAKE_ROOM_SPAWN_DELAY_MS: '1500' });
    e.cli(['enqueue', '--model', QWEN, '--priority', '1', '--role', 'worker', '--title', 'crashy', '--prompt', 'x']);
    await waitFor('lease starting', async () => (await d!.api<StatusBody>('/api/status')).leases.some((l) => l.thread_id === null));
    d.proc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 2000)); // the fake room-cli finishes the spawn on its own
    expect(e.fakeState().threads).toHaveLength(1);
    d = await startDaemon(e);
    const s = await waitFor('recovered', async () => {
      const st = await d!.api<StatusBody>('/api/status');
      return st.recentEvents.some((x) => x.kind === 'recovered') ? st : null;
    });
    expect(s.leases).toHaveLength(1);
    expect(s.leases[0]!.thread_id).toBe(e.fakeState().threads[0]!.id);
    expect(s.totals.queued).toBe(0);
    expect(e.fakeState().threads).toHaveLength(1); // not spawned twice
  });

  it('requires the API token when GOVERNOR_API_TOKEN is set', async () => {
    d = await startDaemon(e, { GOVERNOR_API_TOKEN: 't0k' });
    expect((await fetch(`${d.base}/api/status`)).status).toBe(401);
    expect((await fetch(`${d.base}/api/status`, { headers: { Authorization: 'Bearer t0k' } })).status).toBe(200);
    // The CLI passes the token when it pokes the daemon.
    const r = e.cli(['enqueue', '--model', QWEN, '--priority', '1', '--role', 'worker', '--prompt', 'x', '--json'], { GOVERNOR_API_TOKEN: 't0k', GOVERNOR_PORT: String(d.port) });
    expect(JSON.parse(r.stdout).daemonNotified).toBe(true);
  });
});
