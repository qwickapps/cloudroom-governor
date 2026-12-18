# Architecture

## Processes

- **Daemon** (`cloudroom-governor daemon`) runs the control loop and serves the web UI and API on
  `127.0.0.1:39890`.
- **CLI** (`cloudroom-governor enqueue|status|policy|...`) is used by agents and people. It writes
  to the same SQLite database directly. After `enqueue` it POSTs `/api/tick` to the daemon so the
  task can start without waiting for the next loop pass. If no daemon answers, the task waits.

Both open `governance.db` in WAL mode with a 5 s busy timeout. Every multi-row change is a
transaction.

## Control loop

Every `tick_interval_ms` (default 5000). The next pass is scheduled only after the previous one
finishes.

1. **Reconcile** (`src/reconciler.ts`): run `room-cli thread list --json` and, for each lease that
   is `running` (or `preempted` with usage not yet final):
   - record `totalTokens - tokens_seen` into `usage_ledger`;
   - release the lease if the thread's status is in `terminal_statuses`;
   - if the thread is missing from the list, release it once it has been missing for
     `missing_grace_ms`.
   If room-cli fails, nothing is released and the error shows on the dashboard.
2. **Tick** (`src/governor.ts`), serialized: for each enabled policy, repeat until nothing is
   admissible:
   1. Load: active leases (`starting` + `running`), how many are P0, window utilization, and ms
      since the last launch.
   2. `admit()` (`src/admission.ts`, a pure function) answers two questions: can a P0 start, and
      what is the least important tier that may start now (or none)?
   3. Take the best queued task that fits (priority, then enqueue time, then resumed-first), whose
      `not_before` has passed.
   4. If none fits, but a P0 is waiting, the model is full, and the budget is below the hard stop:
      preempt one lease and loop again.
   5. Dispatch: in one transaction, mark the queue row `dispatching`, insert a `starting` lease and
      stamp `model_state.last_launch_at`. Then call `room-cli thread spawn`. On success the lease
      becomes `running` with its thread id. On failure the lease is deleted and the task goes back
      to `queued` with exponential backoff, or `failed` after `max_spawn_attempts`.
3. **Prune** hourly (ledger beyond the longest window, events and finished rows beyond
   `retention_days`).

On startup the daemon lists threads once and recovers leases left in `starting` by a crash:
matched by the `[gov:xxxxxxxx]` title tag, or re-queued.

## Admission rule

For one model with `max` slots, `reserved` P0 slots, utilization `u` and policy thresholds:

```
if u >= hard_stop_pct:          nothing starts (P0 included)
P0 may start   ⇔ active < max
non-P0 may start ⇔ active < max
                 and (active - activeP0) < max - reserved        # shared slots
                 and u < 1 - reserved_budget_pct                 # shared budget
                 and ms_since_last_launch >= min_launch_interval_ms
least important tier allowed:
                 P3 if u < p3_pause_pct, P2 if u < p2_pause_pct, else P1
```

Preemption picks the lease with the highest priority number (P3 before P2), newest first, among
those at or above `preemptible_min_priority`. It runs `room-cli thread stop`, marks the lease
`preempted`, and re-queues the task. The re-queued task keeps its original enqueue time, has
`not_before = now + resume_delay_ms`, and gets a one-time
`[RESUMED AFTER P0 PREEMPTION - previous thread <id>]` prefix.

## Data model

| Table | Purpose |
| --- | --- |
| `model_policies` | One row per model: caps, reserve, pacing, window, budget, tier thresholds, provider and `--model` mapping. CHECK constraints keep values sane. |
| `model_state` | `last_launch_at` per model, used for pacing |
| `dispatch_queue` | Requests: `queued → dispatching → dispatched`, or `cancelled` / `failed`. Has `attempts`, `last_error`, `not_before` and `resumed_from_thread`. |
| `active_leases` | One per started thread: `starting → running → released`, or `preempted`. `tokens_seen`, `missing_since` and `usage_final` serve the reconciler. |
| `usage_ledger` | Token deltas with timestamps. Window utilization is `SUM(tokens) WHERE recorded_at >= now - window`. |
| `governor_events` | Enqueued, dispatched, spawn_failed, gave_up, preempted, released, cancelled, recovered, and policy and settings changes. Feeds the dashboard's activity table and 24 h counts. |
| `settings` | Global knobs as JSON values (see `src/settings.ts` for the list and defaults) |

Migrations are numbered in `src/db.ts` and tracked in `schema_version`.

## Web UI

`src/web/server.ts` is a plain `node:http` server; the pages are static HTML with inline scripts
that call the JSON API. Protections, since it controls thread starts:

- binds to `127.0.0.1` by default;
- rejects requests whose `Host` isn't localhost (blocks DNS rebinding);
- writes must be `Content-Type: application/json`, which a cross-site form can't send without a
  preflight that this server never approves;
- optional bearer token via `GOVERNOR_API_TOKEN`;
- the pages send a strict Content-Security-Policy and `frame-ancestors 'none'`.
