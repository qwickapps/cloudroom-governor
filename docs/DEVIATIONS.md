# Deviations from the spec

The spec ([SPEC.md](SPEC.md)) was the starting point. This page lists every place the
implementation differs from it and why. Each fix has a test, named in brackets.

## Bugs fixed in the sample code

### Scheduler (`src/governor.ts`, `src/admission.ts`)

1. **The reserve stayed closed even while a P0 held it.** The spec shut out non-P0 work whenever
   free slots were at or below `reserved_slots`. With 1 P0 and 2 P2 running on a 4-slot model,
   the last slot is a shared one, but the spec still refused it to P2. The reserve is now counted
   against non-P0 leases: non-P0 work may start while `non-P0 running < max_concurrent - reserved_slots`.
   This is the "3 shared, 1 P0" reading of Section 4.
   *[admission: lets non-P0 work use a shared slot while a P0 holds the reserve]*
2. **Slots could be admitted twice.** `enqueue` fired `void this.tick()` while the control loop
   also ticked, and a lease was only written after `room-cli thread spawn` returned. Two
   overlapping ticks could both see the same free slot. Now ticks are serialized, and a
   `starting` lease is written before the spawn call, so it counts while the spawn is running.
   *[serializes overlapping ticks…, counts a lease while spawn is in flight]*
3. **Pacing state lived in memory.** `lastLaunchByModel` reset on restart and wasn't shared
   between the CLI and the daemon. It is now in the `model_state` table.
   *[pacing survives a new governor instance]*
4. **One dispatch per model per tick.** Two P0s arriving together waited a full tick apart, even
   though P0 skips pacing. The scheduler now loops within a tick until nothing else is admissible.
   *[lets several P0 tasks start in one pass]*
5. **Preemption could happen for nothing.** The spec preempted before checking the budget, so at
   the hard stop it stopped a P2 and then dispatched nothing. Preemption now happens only when the
   waiting P0 would actually be admitted. *[does not preempt when the budget is at the hard stop]*
6. **Preempted work lost its place and its prompt grew.** The re-queued task used the lease's
   `acquired_at` instead of the original enqueue time. Each preemption also added another
   `[RESUMED…]` prefix. Leases now keep `enqueued_at`. The prefix is added once, and ties within a
   tier go to the resumed task. *[stops the newest P2…, does not stack the resume prefix…]*
7. **The "exponential backoff" was fixed.** It was a flat 15 s or 60 s and retried forever. It now
   doubles per attempt (separate bases for 429s and other errors), is capped, and marks the task
   `failed` after `max_spawn_attempts`. *[backs off exponentially and gives up…]*
8. **The spawn could be lost on a crash.** A task marked `dispatched` before the spawn returned
   was lost if the process died. Every spawned thread's title now carries a `[gov:xxxxxxxx]` tag.
   On startup, a `starting` lease is matched to a live thread by that tag, or re-queued if none
   matches. *[matches a starting lease to a live thread…; e2e: recovers a spawn that was in flight]*
9. **Enqueue didn't validate.** An unknown model failed only at the foreign key, and any role
   could claim P0. Requests are now validated, and P0 is limited to `director` and `emergency`.

### Reconciler (`src/reconciler.ts`)

10. **`estimated_tokens` did two jobs.** It was named an estimate but used as "cumulative tokens
    already recorded". It is now `tokens_seen`. A counter that goes backwards resets the baseline
    instead of recording nothing forever. *[resets the baseline when a counter goes backwards]*
11. **Preempted threads' tokens were never counted.** The reconciler only looked at `running`
    leases. Preempted leases are now reconciled until their thread is gone (`usage_final`).
    *[keeps counting tokens a preempted thread used before it stopped]*
12. **A blip in `thread list` released everything.** A thread missing from one listing was released
    at once. Missing threads now get `missing_grace_ms` (default 30 s). Plain-text `thread list`
    output is an error, not "no threads". *[releases a vanished thread only after the grace period;
    throws on text it cannot read]*

### Daemon (`src/daemon.ts`)

13. **Overlapping loop passes.** `setInterval` with an async body overlapped when room-cli was
    slow. Passes are now chained with `setTimeout` after each finishes.
14. **One failure stopped scheduling.** A failing `thread list` threw before `tick()`, so nothing
    queued could start. The scheduler now runs even when reconcile fails, and the error shows on
    the dashboard. *[keeps scheduling when room-cli list fails]*

## Design changes

- **CLI is `cloudroom-governor …`, not `room-cli governor …`.** Cloudroom's public docs describe
  no way for a plugin to add `room-cli` subcommands. The governor ships its own binary. If
  Cloudroom's plugin system can register one, `room-cli governor` can point at it; the arguments
  are the same.
- **A daemon with its own web UI.** The spec's `src/index.ts` was only a loop. Raaj also asked for
  a settings view and a stats dashboard, and Cloudroom documents no plugin UI surface. So the
  daemon serves both on `127.0.0.1`, with a JSON API (docs/API.md).
- **Schema additions:** `provider` and `cli_model` on policies (map the governor's model id to
  room-cli's `--provider` and `--model`), per-tier pause thresholds and a hard stop per policy, SQL
  `CHECK` constraints, `model_state`, `governor_events`, `settings`, and the queue and lease
  columns above.
- **Tier thresholds are per policy.** The spec hard-coded 55%, 70% and 98% for every model. They
  are now columns with those defaults, validated so that P3 ≤ P2 ≤ shared ceiling ≤ hard stop.
- **Seed data**: the four spec policies, with a `provider` each (qwen → `opencode`, opus →
  `claude`, codex → `codex`, hermes → `hermes`). Seeding happens once, so a deleted seed policy
  stays deleted.
- **`--parent-self`** reads `ROOM_THREAD_ID` (assumed), because the daemon, not the agent, runs
  the spawn.
- **Housekeeping:** ledger rows older than the longest window, events and finished rows older than
  `retention_days` are pruned hourly.

## Assumptions about room-cli

Checked against cloudroom.dev/docs (subagents, local threads and automations pages, Dec 18 2026).

| Used by the governor | Status | If your room-cli differs |
| --- | --- | --- |
| `thread spawn --project --provider --model --title --prompt` | documented | — |
| `thread list` | documented | — |
| `$ROOM_PROJECT_ID` default for `--project` | documented | — |
| `--json` on spawn and list | **assumed** | `settings set use_json_flag false`. Spawn output is then parsed for `id: X` or `thread X`; list needs JSON, so check `doctor` |
| `--parent ID` on spawn | **assumed** | `settings set parent_flag <flag>` or `""` |
| local/cloud machine flag | **assumed**, off by default | `settings set machine_flag --machine` |
| `thread stop ID` | **assumed**; the UI has Stop | `settings set stop_args '["thread","interrupt","{id}"]'` (needed only for preemption) |
| `thread list --json` fields: `id`/`thread_id`, `status`/`state`, `title`/`name`, `usage.total_tokens` (or `input_tokens + output_tokens`, `tokens.total`, `total_tokens`) | **assumed** | If no token field exists, budgets don't fill; feed usage with `cloudroom-governor usage record` |
| Statuses that free a slot: `idle stopped completed done archived failed error cancelled` | **assumed** | `settings set terminal_statuses ...` |
| `$ROOM_THREAD_ID` for `--parent-self` | **assumed** | pass `--parent THREAD_ID` |
| `CLOUDROOM_PLUGIN_STATE_DIR` | from the spec; not in public docs | `GOVERNOR_STATE_DIR` |

`cloudroom-governor doctor` checks each of these against the installed room-cli.
