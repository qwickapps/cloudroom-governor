import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = path.join(root, 'dist', 'cli', 'main.js');
export const FAKE_ROOM = path.join(root, 'test', 'fixtures', 'fake-room-cli.mjs');

if (!fs.existsSync(CLI)) throw new Error('dist/ is missing: run `npm run build` before the e2e tests');

export interface Env {
  dir: string;
  env: NodeJS.ProcessEnv;
  cli(args: string[], extraEnv?: NodeJS.ProcessEnv): { code: number; stdout: string; stderr: string };
  room(args: string[]): string;
  fakeState(): FakeState;
  cleanup(): void;
}

export interface FakeState {
  seq: number;
  threads: { id: string; status: string; title: string | null; project: string; provider: string; model: string; prompt: string; parent: string | null; usage: { total_tokens: number } }[];
  log: { at: number; op: string; id: string; model?: string }[];
  peak: { total: number; byModel: Record<string, number> };
}

export function makeEnv(): Env {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-e2e-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GOVERNOR_STATE_DIR: dir,
    GOVERNOR_ROOM_CLI: FAKE_ROOM,
    FAKE_ROOM_STATE: path.join(dir, 'fake-room.json'),
    GOVERNOR_PORT: '1', // never the real default; daemons in tests pass --port 0
    ROOM_PROJECT_ID: 'proj-e2e',
  };
  delete env.GOVERNOR_API_TOKEN;
  delete env.GOVERNOR_DB;
  delete env.CLOUDROOM_PLUGIN_STATE_DIR;
  return {
    dir,
    env,
    cli(args, extraEnv = {}) {
      const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...extraEnv }, encoding: 'utf8' });
      return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
    },
    room(args) {
      const r = spawnSync(process.execPath, [FAKE_ROOM, ...args], { env, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`fake room-cli ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout;
    },
    fakeState() {
      const p = env.FAKE_ROOM_STATE!;
      return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) as FakeState) : { seq: 0, threads: [], log: [], peak: { total: 0, byModel: {} } };
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface Daemon {
  proc: ChildProcess;
  base: string;
  port: number;
  logs: () => string;
  stop(): Promise<void>;
  api<T = unknown>(p: string, init?: RequestInit): Promise<T>;
}

export async function startDaemon(e: Env, extraEnv: NodeJS.ProcessEnv = {}): Promise<Daemon> {
  const proc = spawn(process.execPath, [CLI, 'daemon', '--port', '0'], { env: { ...e.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout!.on('data', (d) => (out += String(d)));
  proc.stderr!.on('data', (d) => (out += String(d)));
  const port = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`daemon did not start:\n${out}`)), 15_000);
    const check = () => {
      const m = /http:\/\/127\.0\.0\.1:(\d+)\/dashboard/.exec(out);
      if (m) {
        clearTimeout(t);
        resolve(Number(m[1]));
      }
    };
    proc.stdout!.on('data', check);
    proc.once('exit', (code) => reject(new Error(`daemon exited ${code}:\n${out}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    proc,
    base,
    port,
    logs: () => out,
    async stop() {
      if (proc.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        proc.once('exit', () => resolve());
        proc.kill('SIGTERM');
      });
    },
    async api<T>(p: string, init: RequestInit = {}) {
      const r = await fetch(base + p, { ...init, headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) } });
      const body = (await r.json()) as T & { error?: string };
      if (!r.ok) throw new Error(`${p}: ${r.status} ${body.error ?? ''}`);
      return body;
    },
  };
}

export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 20_000, everyMs = 50): Promise<T> {
  const start = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export interface StatusBody {
  totals: { active: number; queued: number; preemptions24h: number };
  models: { policy: { model_id: string }; active: number; activeByPriority: number[]; queuedByPriority: number[]; holdReason: string | null; windowTokens: number; utilization: number }[];
  leases: { thread_id: string | null; priority: number; title: string | null }[];
  queue: { queue_id: string; priority: number; resumed_from_thread: string | null }[];
  recentEvents: { kind: string; detail: string | null; thread_id: string | null }[];
  daemon: { loops: number; roomCliReachable: boolean | null; lastError: string | null } | null;
}
