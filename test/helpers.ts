import { FakeClock } from '../src/clock.js';
import { openDb, type DB } from '../src/db.js';
import { UsageGovernor } from '../src/governor.js';
import { upsertPolicy } from '../src/policies.js';
import { RoomCliError, type LiveThread, type RoomCli, type SpawnRequest } from '../src/room-cli.js';
import type { DispatchRequest, Priority, Role } from '../src/types.js';

export interface FakeThread {
  id: string;
  status: string;
  title: string;
  req: SpawnRequest;
  tokens: number | null;
}

/** In-process room-cli double that records calls and tracks peak concurrency. */
export class FakeRoomCli implements RoomCli {
  threads: FakeThread[] = [];
  spawnCalls: SpawnRequest[] = [];
  stopCalls: string[] = [];
  failNextSpawns: { rateLimited: boolean }[] = [];
  listFails = false;
  stopFails = false;
  peakRunning = 0;
  peakByModel: Record<string, number> = {};
  /** Optional hook to await inside spawn (to test overlap). */
  spawnGate: Promise<void> | null = null;
  private seq = 0;

  running(model?: string): FakeThread[] {
    return this.threads.filter((t) => t.status === 'running' && (!model || t.req.model === model));
  }

  async spawn(req: SpawnRequest): Promise<{ threadId: string }> {
    this.spawnCalls.push(req);
    if (this.spawnGate) await this.spawnGate;
    const fail = this.failNextSpawns.shift();
    if (fail) throw new RoomCliError(fail.rateLimited ? '429 Too Many Requests' : 'harness crashed', '', fail.rateLimited);
    const id = `t${++this.seq}`;
    this.threads.push({ id, status: 'running', title: req.title, req, tokens: 0 });
    this.peakRunning = Math.max(this.peakRunning, this.running().length);
    this.peakByModel[req.model] = Math.max(this.peakByModel[req.model] ?? 0, this.running(req.model).length);
    return { threadId: id };
  }

  async listThreads(): Promise<LiveThread[]> {
    if (this.listFails) throw new RoomCliError('backend unreachable');
    return this.threads.map((t) => ({ id: t.id, status: t.status, title: t.title, totalTokens: t.tokens }));
  }

  async stopThread(threadId: string): Promise<void> {
    this.stopCalls.push(threadId);
    if (this.stopFails) throw new RoomCliError('no such command: stop');
    const t = this.threads.find((x) => x.id === threadId);
    if (t) t.status = 'stopped';
  }

  complete(id: string, status = 'completed'): void {
    const t = this.threads.find((x) => x.id === id);
    if (t) t.status = status;
  }

  byPrompt(fragment: string): FakeThread | undefined {
    return this.threads.find((t) => t.req.prompt.includes(fragment));
  }
}

export interface Harness {
  db: DB;
  clock: FakeClock;
  room: FakeRoomCli;
  gov: UsageGovernor;
  req(over: Partial<DispatchRequest> & { priority: Priority }): DispatchRequest;
}

export const QWEN = 'local/qwen4-35b-a3b';

export function harness(): Harness {
  const db = openDb(':memory:');
  const clock = new FakeClock();
  const room = new FakeRoomCli();
  const gov = new UsageGovernor(db, room, clock);
  // Leave only the qwen policy enabled so tests reason about one model.
  for (const id of ['anthropic/claude-opus-4-6', 'openai/codex', 'hermes/default']) upsertPolicy(db, { model_id: id, enabled: 0 }, clock.now());
  let n = 0;
  return {
    db,
    clock,
    room,
    gov,
    req: (over) => {
      n += 1;
      const role: Role = over.role ?? (over.priority === 0 ? 'director' : over.priority === 3 ? 'loop' : 'worker');
      return { projectId: 'proj', modelId: QWEN, prompt: `task ${n}`, ...over, role };
    },
  };
}

export function activeLeases(db: DB, model = QWEN): { priority: number; thread_id: string | null; status: string }[] {
  return db
    .prepare(`SELECT priority, thread_id, status FROM active_leases WHERE model_id = ? AND status IN ('starting','running') ORDER BY acquired_at`)
    .all(model) as { priority: number; thread_id: string | null; status: string }[];
}

export function queued(db: DB, model = QWEN): { priority: number; prompt: string; enqueued_at: number; not_before: number; status: string }[] {
  return db
    .prepare(`SELECT priority, prompt, enqueued_at, not_before, status FROM dispatch_queue WHERE model_id = ? AND status = 'queued' ORDER BY priority, enqueued_at, (resumed_from_thread IS NULL), rowid`)
    .all(model) as { priority: number; prompt: string; enqueued_at: number; not_before: number; status: string }[];
}
