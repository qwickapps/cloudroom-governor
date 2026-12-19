# Cloudroom Model Usage Governance Plugin (`usage-governor`) — Implementation Specification

## 1. Context & Problem Statement

While [Cloudroom](https://www.cloudroom.dev/) tracks token usage, context meters, and trajectory estimates, its native scheduling only enforces:
* Global plan concurrency limits (e.g., 5 concurrent cloud agents on Free, 50 on Pro)
* Sequential (one-by-one) queuing within a single thread
* Loop failover (switching to a free agent *after* a loop hits a plan limit)

**What is missing natively:**
1. **Per-model/endpoint concurrency caps:** Preventing a single-instance local model (e.g., `local/qwen4-35b-a3b`) from being overloaded beyond 4 active threads.
2. **Preemptive rate-limit pacing:** Smoothing out burst thread launches and prompt turns so subscription quotas (Claude, Codex, etc.) are not exhausted early with `429 Too Many Requests` errors.
3. **Priority-aware quota reservation & preemption:** Guaranteeing reserved concurrency slots and token budget slices for critical support roles (`director`, `emergency`) while throttling or preempting lower-priority background workers and loops.

Because Cloudroom plugins are TypeScript packages running inside the local backend (`http://127.0.0.1:39886`) with access to `room-cli` and SQLite storage, this specification defines an admission-controller and priority-scheduler plugin (`usage-governor`) that can be built and installed directly into Cloudroom.

---

## 2. System Architecture & Control Loop

The `usage-governor` plugin sits between task dispatchers (interactive users, subagent spawners, Loops, and the Director) and Cloudroom's thread execution engine:

```text
[Director / Emergencies (P0)] ──┐
[Interactive / User Tasks (P1)] ─┼─► [Governance Gatekeeper] ─► [Admission & Pacing Engine] ─► room-cli thread spawn / tell
[Batch / Loops / Subagents (P2)]─┘            │                            ▲
                                              ▼                            │
                                    [SQLite State Store] ◄─── [Telemetry & Trajectory Poller]
                                    (Leases, Budgets, Queues)    (5s loop: active threads + token burn)
```

### Core Governance Mechanisms

* **Hard Concurrency Semaphores (Per Model / Endpoint):** Caps active slots per provider/endpoint (e.g., `local/qwen4-35b-a3b` = `4` max concurrent leases) so local hardware never thrashes or OOMs.
* **Token-Bucket Rate Pacing (Velocity Control):** Smooths out thread launches and prompt turns using a minimum launch interval (`min_launch_interval_ms`) and dynamic **burn-rate trajectory scaling** (pausing P2/P3 dispatches when rolling token velocity exceeds safe thresholds).
* **Priority Tiers & Quota Reservation:** Reserves explicit capacity slices for critical roles:
  * **P0 (`emergency` / `director`):** Bypasses pacing delays; draws from the **Reserved Pool** (default 20%) and dedicated reserved concurrency slots; triggers preemption of P3 tasks if a hard local concurrency cap is saturated.
  * **P1 (`interactive`):** Standard user-initiated threads; uses the **Shared Pool** (default 80%).
  * **P2 (`background` / `subagent`):** Fan-out workers; strictly paced and paused automatically when rolling trajectory utilization > 70%.
  * **P3 (`batch` / `loop`):** Scheduled automations; only runs when rolling quota utilization is < 55%, and eligible for preemption if P0 needs a local slot.

---

## 3. SQLite Database Schema (`governance.db`)

Store policies, active leases, the priority dispatch queue, and rolling token usage telemetry in a dedicated SQLite database (`WAL` mode enabled) inside the plugin's state directory.

```sql
-- 1. Model & Endpoint Policies
CREATE TABLE IF NOT EXISTS model_policies (
    model_id TEXT PRIMARY KEY,                     -- e.g., 'local/qwen4-35b-a3b', 'anthropic/claude-opus-4-6'
    display_name TEXT NOT NULL,
    max_concurrent INTEGER NOT NULL,               -- e.g., 4 for local qwen4, 6 for claude
    reserved_slots INTEGER NOT NULL DEFAULT 1,     -- Slots held strictly for P0 (Director/Emergency)
    window_seconds INTEGER NOT NULL DEFAULT 18000, -- e.g., 18000s (5h) for Claude/Codex rolling windows
    window_token_budget INTEGER NOT NULL,          -- Estimated safe token ceiling per window
    reserved_budget_pct REAL NOT NULL DEFAULT 0.20,-- 20% reserved for P0
    min_launch_interval_ms INTEGER NOT NULL DEFAULT 3000, -- Pacing delay between starts
    enabled INTEGER NOT NULL DEFAULT 1
);

-- 2. Active Execution Leases (Tracks currently running threads)
CREATE TABLE IF NOT EXISTS active_leases (
    lease_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    model_id TEXT NOT NULL REFERENCES model_policies(model_id),
    priority INTEGER NOT NULL,                     -- 0=Emergency/Director, 1=Interactive, 2=Subagent, 3=Batch
    role TEXT NOT NULL,                            -- 'director' | 'emergency' | 'worker' | 'loop'
    project_id TEXT NOT NULL,
    machine TEXT NOT NULL DEFAULT 'local',
    provider TEXT NOT NULL,
    prompt TEXT NOT NULL,
    parent_thread_id TEXT,
    acquired_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL,
    estimated_tokens INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'running'         -- 'running' | 'preempted' | 'released'
);

-- 3. Priority Dispatch Queue (Holds tasks waiting for slots or pacing)
CREATE TABLE IF NOT EXISTS dispatch_queue (
    queue_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    machine TEXT NOT NULL DEFAULT 'local',         -- 'local' | 'cloud'
    provider TEXT NOT NULL,                        -- 'claude' | 'codex' | 'opencode' | 'hermes'
    model_id TEXT NOT NULL REFERENCES model_policies(model_id),
    priority INTEGER NOT NULL,
    role TEXT NOT NULL,
    parent_thread_id TEXT,
    prompt TEXT NOT NULL,
    enqueued_at INTEGER NOT NULL,
    not_before INTEGER NOT NULL DEFAULT 0,         -- Timestamp for rate-limit pacing backoff
    status TEXT NOT NULL DEFAULT 'queued'          -- 'queued' | 'dispatched' | 'cancelled'
);

-- 4. Rolling Usage Telemetry (Tracks token burn & trajectory)
CREATE TABLE IF NOT EXISTS usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    tokens_used INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queue_schedule
    ON dispatch_queue(status, priority ASC, not_before ASC, enqueued_at ASC);

CREATE INDEX IF NOT EXISTS idx_ledger_window
    ON usage_ledger(model_id, recorded_at);
```

---

## 4. Recommended Initial Policy Seed Data

Seed `model_policies` with conservative baseline caps tailored to local and cloud providers:

| Model / Endpoint (`model_id`) | `max_concurrent` | `reserved_slots` (P0) | `min_launch_interval_ms` | `window_seconds` | `window_token_budget` | `reserved_budget_pct` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `local/qwen4-35b-a3b` | `4` | `1` (3 shared, 1 P0) | `2000` | `3600` (1h) | `2000000` | `0.25` (25%) |
| `anthropic/claude-opus-4-6` | `6` | `1` (5 shared, 1 P0) | `5000` | `18000` (5h) | `1500000` | `0.20` (20%) |
| `openai/codex` | `8` | `2` (6 shared, 2 P0) | `4000` | `18000` (5h) | `2500000` | `0.20` (20%) |
| `opencode` / `hermes` (free/cheap) | `12` | `2` (10 shared, 2 P0) | `1500` | `3600` (1h) | `5000000` | `0.15` (15%) |

```sql
INSERT OR IGNORE INTO model_policies
(model_id, display_name, max_concurrent, reserved_slots, window_seconds, window_token_budget, reserved_budget_pct, min_launch_interval_ms)
VALUES
('local/qwen4-35b-a3b', 'Local Qwen4 35B-A3B', 4, 1, 3600, 2000000, 0.25, 2000),
('anthropic/claude-opus-4-6', 'Claude Opus 4.6', 6, 1, 18000, 1500000, 0.20, 5000),
('openai/codex', 'OpenAI Codex', 8, 2, 18000, 2500000, 0.20, 4000),
('hermes/default', 'Hermes Free/Cheap Pool', 12, 2, 3600, 5000000, 0.15, 1500);
```

---

## 5. Plugin Implementation Code

### 5.1 Scaffold the Plugin
```bash
room-cli plugin new usage-governor
```

### 5.2 Governance Scheduler, Admission Controller & Preemption (`src/governor.ts`)

```typescript
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';

const execFileAsync = promisify(execFile);

export interface DispatchRequest {
  projectId: string;
  machine?: 'local' | 'cloud';
  provider: string;
  modelId: string;
  priority: 0 | 1 | 2 | 3; // 0 = Director/Emergency, 1 = Interactive, 2 = Subagent, 3 = Batch
  role: 'director' | 'emergency' | 'worker' | 'loop';
  parentThreadId?: string;
  prompt: string;
}

export class UsageGovernor {
  private db: Database.Database;
  private lastLaunchByModel = new Map<string, number>();

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
  }

  /**
   * Entry point for agents, Director, Loops, or CLI to request governed thread execution.
   */
  public enqueue(req: DispatchRequest): { queueId: string; status: string } {
    const queueId = crypto.randomUUID();
    const now = Date.now();

    this.db.prepare(`
      INSERT INTO dispatch_queue 
      (queue_id, project_id, machine, provider, model_id, priority, role, parent_thread_id, prompt, enqueued_at, not_before)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      queueId,
      req.projectId,
      req.machine ?? 'local',
      req.provider,
      req.modelId,
      req.priority,
      req.role,
      req.parentThreadId ?? null,
      req.prompt,
      now,
      now
    );

    // Trigger immediate evaluation cycle
    void this.tick();
    return { queueId, status: 'queued' };
  }

  /**
   * Evaluates admission rules for each model, handles P0 preemption, and dispatches eligible tasks.
   */
  public async tick(): Promise<void> {
    const now = Date.now();
    const policies = this.db.prepare(`SELECT * FROM model_policies WHERE enabled = 1`).all() as any[];

    for (const policy of policies) {
      // 1. Check if a P0 task is waiting and needs preemption on a saturated model
      const pendingP0 = this.db.prepare(`
        SELECT * FROM dispatch_queue
        WHERE model_id = ? AND status = 'queued' AND priority = 0 AND not_before <= ?
        ORDER BY enqueued_at ASC
        LIMIT 1
      `).get(policy.model_id, now) as any;

      let activeCount = (this.db.prepare(`
        SELECT COUNT(*) as cnt FROM active_leases WHERE model_id = ? AND status = 'running'
      `).get(policy.model_id) as { cnt: number }).cnt;

      if (pendingP0 && activeCount >= policy.max_concurrent) {
        const preempted = await this.preemptLowestPriorityLease(policy.model_id);
        if (preempted) {
          activeCount -= 1;
        }
      }

      const availableTotal = policy.max_concurrent - activeCount;
      if (availableTotal <= 0) continue;

      // 2. Check minimum inter-launch pacing interval (P0 bypasses pacing delay)
      const lastLaunch = this.lastLaunchByModel.get(policy.model_id) ?? 0;
      const pacingReady = now - lastLaunch >= policy.min_launch_interval_ms;

      // 3. Calculate rolling window usage & trajectory
      const windowStart = now - policy.window_seconds * 1000;
      const usedTokens = (this.db.prepare(`
        SELECT COALESCE(SUM(tokens_used), 0) as total 
        FROM usage_ledger WHERE model_id = ? AND recorded_at >= ?
      `).get(policy.model_id, windowStart) as { total: number }).total;

      const utilizationPct = usedTokens / policy.window_token_budget;
      const standardBudgetCeiling = 1.0 - policy.reserved_budget_pct; // e.g., 0.80

      // 4. Determine max allowed priority tier right now
      let maxAllowedPriority = 3;
      if (utilizationPct >= 0.98) {
        continue; // Hard stop: entire budget exhausted
      } else if (utilizationPct >= standardBudgetCeiling) {
        maxAllowedPriority = 0; // Only Director / Emergency can draw from reserved 20%
      } else if (utilizationPct >= 0.70) {
        maxAllowedPriority = 1; // Pause P2 subagents and P3 batch loops to flatten trajectory
      } else if (utilizationPct >= 0.55) {
        maxAllowedPriority = 2; // Pause P3 batch loops
      }

      // 5. Enforce reserved concurrency slots for P0
      if (availableTotal <= policy.reserved_slots) {
        maxAllowedPriority = 0;
      }

      // 6. If pacing window has not elapsed, only allow P0 to bypass pacing
      if (!pacingReady) {
        maxAllowedPriority = 0;
      }

      // 7. Fetch highest-priority eligible task
      const nextTask = this.db.prepare(`
        SELECT * FROM dispatch_queue
        WHERE model_id = ? AND status = 'queued' AND priority <= ? AND not_before <= ?
        ORDER BY priority ASC, enqueued_at ASC
        LIMIT 1
      `).get(policy.model_id, maxAllowedPriority, now) as any;

      if (!nextTask) continue;

      await this.dispatchTask(nextTask, policy);
    }
  }

  /**
   * Preempts the newest P3 (or P2) running thread to free a slot for a P0 Director/Emergency task,
   * then re-queues the preempted work at the front of its priority tier.
   */
  private async preemptLowestPriorityLease(modelId: string): Promise<boolean> {
    const victim = this.db.prepare(`
      SELECT * FROM active_leases
      WHERE model_id = ? AND status = 'running' AND priority >= 2
      ORDER BY priority DESC, acquired_at DESC
      LIMIT 1
    `).get(modelId) as any;

    if (!victim) return false;

    try {
      await execFileAsync('room-cli', ['thread', 'stop', victim.thread_id]);
    } catch {
      // Thread may have already exited; continue releasing lease
    }

    const now = Date.now();
    this.db.prepare(`
      UPDATE active_leases SET status = 'preempted', heartbeat_at = ? WHERE lease_id = ?
    `).run(now, victim.lease_id);

    // Re-enqueue preempted task with original enqueued_at priority timestamp
    this.db.prepare(`
      INSERT INTO dispatch_queue
      (queue_id, project_id, machine, provider, model_id, priority, role, parent_thread_id, prompt, enqueued_at, not_before)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      victim.project_id,
      victim.machine,
      victim.provider,
      victim.model_id,
      victim.priority,
      victim.role,
      victim.parent_thread_id,
      `[RESUMED AFTER P0 PREEMPTION - Previous Thread: ${victim.thread_id}] ${victim.prompt}`,
      victim.acquired_at,
      now + 5000
    );

    return true;
  }

  private async dispatchTask(task: any, policy: any): Promise<void> {
    const now = Date.now();
    this.lastLaunchByModel.set(policy.model_id, now);

    // Mark dispatched optimistically
    this.db.prepare(`UPDATE dispatch_queue SET status = 'dispatched' WHERE queue_id = ?`).run(task.queue_id);

    try {
      const args = [
        'thread', 'spawn',
        '--project', task.project_id,
        '--machine', task.machine,
        '--provider', task.provider,
        '--model', task.model_id,
        '--request-id', task.queue_id,
        '--prompt', task.prompt,
        '--json'
      ];
      if (task.parent_thread_id) {
        args.push('--parent', task.parent_thread_id);
      }

      const { stdout } = await execFileAsync('room-cli', args);
      const spawned = JSON.parse(stdout);
      const threadId = spawned.id || spawned.thread_id;

      this.db.prepare(`
        INSERT INTO active_leases
        (lease_id, thread_id, model_id, priority, role, project_id, machine, provider, prompt, parent_thread_id, acquired_at, heartbeat_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        crypto.randomUUID(),
        threadId,
        task.model_id,
        task.priority,
        task.role,
        task.project_id,
        task.machine,
        task.provider,
        task.prompt,
        task.parent_thread_id ?? null,
        now,
        now
      );
    } catch (err: any) {
      // On rate limit (429) or spawn error, re-queue with exponential backoff
      const backoffMs = err?.message?.includes('429') ? 60_000 : 15_000;
      this.db.prepare(`
        UPDATE dispatch_queue SET status = 'queued', not_before = ? WHERE queue_id = ?
      `).run(Date.now() + backoffMs, task.queue_id);
    }
  }
}
```

### 5.3 Lease Reconciler & Telemetry Sync (`src/reconciler.ts`)

Run this reconciler every 5 seconds inside the plugin lifecycle loop alongside `governor.tick()` to release leases when threads complete/stop and record token usage into `usage_ledger`.

```typescript
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';

const execFileAsync = promisify(execFile);

export async function reconcileLeases(db: Database.Database): Promise<void> {
  const activeLeases = db.prepare(`SELECT * FROM active_leases WHERE status = 'running'`).all() as any[];
  if (activeLeases.length === 0) return;

  // Query live thread states from Cloudroom backend
  const { stdout } = await execFileAsync('room-cli', ['thread', 'list', '--json']);
  const threads: any[] = JSON.parse(stdout);
  const threadMap = new Map(threads.map((t) => [t.id, t]));

  const now = Date.now();

  for (const lease of activeLeases) {
    const live = threadMap.get(lease.thread_id);

    // Release lease if thread completed, stopped, archived, or disappeared
    if (!live || ['idle', 'stopped', 'completed', 'archived'].includes(live.status)) {
      db.prepare(`UPDATE active_leases SET status = 'released', heartbeat_at = ? WHERE lease_id = ?`)
        .run(now, lease.lease_id);
    } else {
      db.prepare(`UPDATE active_leases SET heartbeat_at = ? WHERE lease_id = ?`)
        .run(now, lease.lease_id);
    }

    // Record incremental token delta into usage_ledger if exposed on thread metadata
    const currentTokens = live?.usage?.total_tokens ?? 0;
    const delta = currentTokens - (lease.estimated_tokens ?? 0);
    if (delta > 0) {
      db.prepare(`
        INSERT INTO usage_ledger (model_id, thread_id, role, tokens_used, recorded_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(lease.model_id, lease.thread_id, lease.role, delta, now);

      db.prepare(`UPDATE active_leases SET estimated_tokens = ? WHERE lease_id = ?`)
        .run(currentTokens, lease.lease_id);
    }
  }
}
```

### 5.4 Plugin Daemon Entrypoint (`src/index.ts`)

```typescript
import path from 'node:path';
import fs from 'node:fs';
import { UsageGovernor } from './governor.js';
import { reconcileLeases } from './reconciler.js';

const STATE_DIR = process.env.CLOUDROOM_PLUGIN_STATE_DIR || path.join(process.cwd(), '.state');
fs.mkdirSync(STATE_DIR, { recursive: true });

const DB_PATH = path.join(STATE_DIR, 'governance.db');
const governor = new UsageGovernor(DB_PATH);

// Background control loop: reconcile active leases & evaluate dispatch queue every 5 seconds
setInterval(async () => {
  try {
    await reconcileLeases((governor as any).db);
    await governor.tick();
  } catch (err) {
    console.error('[usage-governor] Control loop error:', err);
  }
}, 5000);
```

---

## 6. Agent Skill Definition (`skills/usage-governor/SKILL.md`)

Install this skill file so the Director, subagents, and automated Loops route all thread creation through `room-cli governor enqueue` instead of spawning threads directly.

```markdown
---
name: usage-governor
description: Governed thread dispatcher enforcing concurrency caps, rate-limit pacing, and priority quota reservation.
---

# Model Usage Governance

Never call `room-cli thread spawn` directly for worker, subagent, or batch tasks. Always enqueue through `room-cli governor enqueue` so concurrency and rate-limit budgets are respected.

## Priority Tiers
- `--priority 0 --role director` (or `emergency`): Reserved 20% quota & dedicated concurrency slot. Bypasses pacing and preempts P2/P3 tasks on saturated local models.
- `--priority 1 --role worker`: Interactive user tasks (uses shared 80% budget).
- `--priority 2 --role worker`: Subagent fan-out tasks (automatically paused when rolling usage > 70%).
- `--priority 3 --role loop`: Background automations (paused when rolling usage > 55%).

## Usage
```bash
room-cli governor enqueue \
  --project "$PROJECT_ID" \
  --provider claude \
  --model anthropic/claude-opus-4-6 \
  --priority 2 \
  --role worker \
  --parent-self \
  --prompt "Implement unit tests for auth middleware"
```
```

---

## 7. Agent Implementation Checklist

1. Run `room-cli plugin new usage-governor` to generate the base plugin directory.
2. Initialize `governance.db` with the SQLite schema in **Section 3** and seed `model_policies` from **Section 4**.
3. Implement `src/governor.ts`, `src/reconciler.ts`, and `src/index.ts` from **Section 5**.
4. Expose CLI subcommands (`room-cli governor enqueue`, `room-cli governor status`, `room-cli governor policy set`) wired to `UsageGovernor`.
5. Register `skills/usage-governor/SKILL.md` (**Section 6**) in the plugin manifest so the Director and worker agents automatically route dispatches through the governor.
6. Verify behavior by enqueuing 6 concurrent tasks against `local/qwen4-35b-a3b` (4x P2 + 2x P0) and confirming that max 4 threads run concurrently, 1 slot remains reserved for P0, and P0 preempts P2/P3 when all 4 slots are occupied.
