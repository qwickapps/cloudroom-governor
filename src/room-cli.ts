import { execFile } from 'node:child_process';
import type { GovernorSettings } from './settings.js';
import type { Machine } from './types.js';

/**
 * The governor talks to Cloudroom only through this interface, so tests can use a fake.
 *
 * Verified against Cloudroom's public docs (cloudroom.dev/docs/subagents, Dec 2026):
 *   room-cli thread spawn --project P --provider X --model M --title T --prompt "..."
 *   room-cli thread list
 *   room-cli thread tell ID "..."
 * Assumed (not in the public docs; check with `cloudroom-governor doctor`):
 *   --json on spawn/list, --parent ID on spawn, a machine flag, `room-cli thread stop ID`,
 *   and the JSON field names parsed below.
 */
export interface SpawnRequest {
  projectId: string;
  provider: string;
  model: string;
  title: string;
  prompt: string;
  machine: Machine;
  parentThreadId: string | null;
}

export interface LiveThread {
  id: string;
  status: string | null;
  title: string | null;
  /** Cumulative tokens the thread has used so far, when room-cli reports it. */
  totalTokens: number | null;
}

export interface RoomCli {
  spawn(req: SpawnRequest): Promise<{ threadId: string }>;
  listThreads(): Promise<LiveThread[]>;
  stopThread(threadId: string): Promise<void>;
}

export class RoomCliError extends Error {
  constructor(
    message: string,
    readonly stderr = '',
    readonly rateLimited = false,
  ) {
    super(message);
  }
}

const RATE_LIMIT_RE = /\b429\b|rate.?limit|too many requests|quota/i;

export function isRateLimitText(text: string): boolean {
  return RATE_LIMIT_RE.test(text);
}

export type Exec = (
  bin: string,
  args: string[],
  opts: { timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export const nodeExec: Exec = (bin, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: opts.timeoutMs, maxBuffer: 32 * 1024 * 1024, env: opts.env ?? process.env },
      (err, stdout, stderr) => {
        if (err) {
          const text = `${err.message}\n${stderr}\n${stdout}`;
          reject(new RoomCliError(`${bin} ${args.slice(0, 2).join(' ')} failed: ${firstLine(stderr) || err.message}`, stderr, isRateLimitText(text)));
        } else resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

function firstLine(s: string): string {
  return s.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
}

export class ExecRoomCli implements RoomCli {
  constructor(
    private readonly settings: () => GovernorSettings,
    private readonly exec: Exec = nodeExec,
    private readonly timeoutMs = 120_000,
  ) {}

  private bin(): string {
    return process.env.GOVERNOR_ROOM_CLI || this.settings().room_cli_bin;
  }

  buildSpawnArgs(req: SpawnRequest): string[] {
    const s = this.settings();
    const args = [
      'thread', 'spawn',
      '--project', req.projectId,
      '--provider', req.provider,
      '--model', req.model,
      '--title', req.title,
      '--prompt', req.prompt,
    ];
    if (s.machine_flag) args.push(s.machine_flag, req.machine);
    if (req.parentThreadId && s.parent_flag) args.push(s.parent_flag, req.parentThreadId);
    if (s.use_json_flag) args.push('--json');
    args.push(...s.spawn_extra_args);
    return args;
  }

  async spawn(req: SpawnRequest): Promise<{ threadId: string }> {
    const { stdout, stderr } = await this.exec(this.bin(), this.buildSpawnArgs(req), { timeoutMs: this.timeoutMs });
    const threadId = parseSpawnOutput(stdout);
    if (!threadId) {
      const text = `${stdout}\n${stderr}`;
      throw new RoomCliError(`could not find a thread id in room-cli spawn output: ${stdout.slice(0, 200)}`, stderr, isRateLimitText(text));
    }
    return { threadId };
  }

  async listThreads(): Promise<LiveThread[]> {
    const args = ['thread', 'list'];
    if (this.settings().use_json_flag) args.push('--json');
    const { stdout } = await this.exec(this.bin(), args, { timeoutMs: this.timeoutMs });
    return parseThreadList(stdout);
  }

  async stopThread(threadId: string): Promise<void> {
    const args = this.settings().stop_args.map((a) => a.replaceAll('{id}', threadId));
    if (!args.some((a) => a.includes(threadId))) args.push(threadId);
    await this.exec(this.bin(), args, { timeoutMs: this.timeoutMs });
  }
}

/** Extract a thread id from spawn output: JSON object, JSON on the last line, or `id: X` text. */
export function parseSpawnOutput(stdout: string): string | null {
  const tryJson = (s: string): string | null => {
    try {
      const v = JSON.parse(s) as unknown;
      return pickId(v);
    } catch {
      return null;
    }
  };
  const whole = tryJson(stdout.trim());
  if (whole) return whole;
  const lines = stdout.trim().split('\n').reverse();
  for (const l of lines) {
    const t = l.trim();
    if (t.startsWith('{')) {
      const id = tryJson(t);
      if (id) return id;
    }
  }
  const m = /\b(?:thread[_ ]?id|id)\s*[:=]\s*["']?([\w.:-]+)/i.exec(stdout) ?? /\bthread\s+([\w-]{6,})\b/i.exec(stdout);
  return m?.[1] ?? null;
}

function pickId(v: unknown): string | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  for (const k of ['id', 'thread_id', 'threadId']) {
    if (typeof o[k] === 'string' && o[k]) return o[k] as string;
    if (typeof o[k] === 'number') return String(o[k]);
  }
  if (o.thread && typeof o.thread === 'object') return pickId(o.thread);
  return null;
}

/** Parse `thread list --json`. Accepts an array, {threads: [...]}, or JSON lines. */
export function parseThreadList(stdout: string): LiveThread[] {
  const text = stdout.trim();
  if (!text) return [];
  let items: unknown[] | null = null;
  try {
    const v = JSON.parse(text) as unknown;
    if (Array.isArray(v)) items = v;
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const arr = o.threads ?? o.data ?? o.items;
      if (Array.isArray(arr)) items = arr;
    }
  } catch {
    items = text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('{'))
      .map((l) => {
        try {
          return JSON.parse(l) as unknown;
        } catch {
          return null;
        }
      })
      .filter((x) => x !== null);
    // Plain-text output (no --json support) must not read as "no threads", or every lease
    // would look vanished and be released.
    if (items.length === 0) items = null;
  }
  if (!items) throw new RoomCliError(`unrecognized room-cli thread list output: ${text.slice(0, 200)}`);
  const out: LiveThread[] = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const id = pickId(o);
    if (!id) continue;
    out.push({
      id,
      status: str(o.status) ?? str(o.state) ?? null,
      title: str(o.title) ?? str(o.name) ?? null,
      totalTokens: tokens(o),
    });
  }
  return out;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function tokens(o: Record<string, unknown>): number | null {
  const usage = (o.usage ?? o.tokens ?? o.token_usage) as Record<string, unknown> | number | undefined;
  if (typeof usage === 'number') return usage;
  if (usage && typeof usage === 'object') {
    const direct = num(usage.total_tokens) ?? num(usage.totalTokens) ?? num(usage.total);
    if (direct !== null) return direct;
    const inp = num(usage.input_tokens) ?? num(usage.inputTokens);
    const outp = num(usage.output_tokens) ?? num(usage.outputTokens);
    if (inp !== null || outp !== null) return (inp ?? 0) + (outp ?? 0);
  }
  return num(o.total_tokens) ?? num(o.totalTokens);
}
