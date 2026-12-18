# cloudroom-governor

A usage governor for [Cloudroom](https://www.cloudroom.dev/) agent threads. Agents queue work
through it instead of calling `room-cli thread spawn` directly, and it starts each thread only when
the model has a free slot and budget:

- **Per-model concurrency caps.** For example, local Qwen never runs more than 4 threads.
- **Launch pacing.** Bursts of thread starts are spread out (`min_launch_interval_ms` per model).
- **Rolling token budgets.** Lower tiers pause as a model's usage in its window rises.
- **A reserve for P0.** Director and emergency work has its own slots and budget slice, and can
  preempt P2/P3 threads when a model is full.
- **A dashboard and settings view** at `http://127.0.0.1:39890`, served by the daemon.

It implements the "usage-governor" spec (`docs/SPEC.md`), with the fixes listed in
[docs/DEVIATIONS.md](docs/DEVIATIONS.md).

## Priority tiers

| Tier | Roles | Slots | Budget | Pacing | Preemptible |
| --- | --- | --- | --- | --- | --- |
| P0 | `director`, `emergency` | any free slot, incl. reserved | up to the hard stop (98%) | skips it | no |
| P1 | `worker` | shared slots only | until the shared pool is used (e.g. 80%) | yes | no |
| P2 | `worker` | shared slots only | paused at 70% | yes | yes |
| P3 | `loop` | shared slots only | paused at 55% | yes | yes, first |

Shared slots = `max_concurrent - reserved_slots`. All thresholds are per model and editable.

## Quick start

```bash
npm ci && npm run build
node dist/cli/main.js init                 # creates ~/.cloudroom-governor/governance.db with the seed policies
node dist/cli/main.js doctor               # checks your room-cli for the commands the governor uses
node dist/cli/main.js daemon               # control loop + http://127.0.0.1:39890/dashboard
```

Queue work (this is what agents do, via `skills/usage-governor/SKILL.md`):

```bash
cloudroom-governor enqueue --project "$ROOM_PROJECT_ID" --model local/qwen4-35b-a3b \
  --priority 2 --role worker --title "auth tests" --prompt "Implement unit tests for auth middleware"
cloudroom-governor status
```

Installing it into a live Cloudroom is covered step by step in [docs/INSTALL.md](docs/INSTALL.md).

## Dashboard and settings

`cloudroom-governor daemon` serves two pages on `127.0.0.1` (port `GOVERNOR_PORT`, default 39890):

- **/dashboard** refreshes every 3 seconds. It shows running threads and queued tasks, plus starts,
  preemptions and spawn failures in the last 24 hours. Each model gets a card with:
  - its slots, drawn by tier, with the reserved P0 slots outlined;
  - queue depth per tier and the age of the oldest queued task;
  - rolling token use against the budget, with markers where each tier pauses;
  - a usage chart across the window, the burn rate, and an estimate of when it hits the hard stop;
  - why work is being held, if it is (pacing, full slots, budget tier, hard stop).

  Below the cards are tables of running threads, the queue (each task has a Cancel button) and
  recent activity.
- **/settings** edits each model policy (caps, reserve, pacing, window, budget, tier thresholds,
  provider and `--model` mapping). You can add, disable and delete policies there, and change the
  global settings: loop interval, backoff, preemption, room-cli flags and retention.

The same data is available as JSON from `/api/status`; see [docs/API.md](docs/API.md). Set
`GOVERNOR_API_TOKEN` to require a bearer token on the API.

## CLI

```
cloudroom-governor enqueue   --model ID --priority 0-3 --role R --prompt TEXT [--project] [--title] [--parent ID | --parent-self] [--json]
cloudroom-governor status    [--json]
cloudroom-governor cancel    QUEUE_ID
cloudroom-governor policy    list | show ID | set ID --max-concurrent N ... | delete ID
cloudroom-governor settings  get [KEY] | set KEY VALUE
cloudroom-governor usage     record --model ID --thread ID --tokens N
cloudroom-governor daemon    [--port N] [--host H] [--no-http]
cloudroom-governor tick      # one reconcile + scheduling pass, no daemon
cloudroom-governor doctor    # verify room-cli supports what the governor calls
cloudroom-governor init
```

## How it works

```
agents ──enqueue──► dispatch_queue ──► scheduler (per model: caps, reserve, budget tier, pacing)
                                            │ room-cli thread spawn
                                            ▼
                     active_leases ◄── reconciler (room-cli thread list: release finished
                          │                         threads, record token deltas)
                          ▼
                     usage_ledger ──► rolling window utilization ──► budget tiers
```

The daemon runs reconcile, then a scheduling pass, every `tick_interval_ms` (default 5 s). Passes
never overlap, and `enqueue` asks a running daemon to run one right away. All state is in SQLite
(WAL mode), so the CLI and the daemon can run as separate processes. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What's verified and what's assumed

Cloudroom's public docs confirm `room-cli thread spawn --project --provider --model --title --prompt`,
`thread list` and `thread tell`. They don't document a plugin API, `--json`, a parent flag,
`thread stop`, or the JSON fields for status and token usage. The governor therefore makes each
of these configurable, and `cloudroom-governor doctor` checks them against your room-cli before
install. Details are in [docs/DEVIATIONS.md](docs/DEVIATIONS.md#assumptions-about-room-cli).

## Development

```bash
npm test             # unit tests (in-process fake room-cli, fake clock)
npm run test:e2e     # build, then real CLI + daemon processes against test/fixtures/fake-room-cli.mjs
npm run lint && npm run typecheck
```

[docs/TESTING.md](docs/TESTING.md) describes each test layer, the CI workflow and the live
validation workflow.

## Layout

```
src/admission.ts     pure admission rule (slots, reserve, budget tiers, pacing)
src/governor.ts      queue, dispatch, preemption, backoff, crash recovery
src/reconciler.ts    lease release and token accounting from room-cli thread list
src/room-cli.ts      the only code that calls room-cli; output parsers
src/stats.ts         dashboard / status snapshot
src/daemon.ts        control loop
src/web/             HTTP API, dashboard.html, settings.html
src/cli/main.ts      cloudroom-governor CLI
skills/usage-governor/SKILL.md   agent skill
deploy/              launchd and systemd templates
scripts/validate-live.mjs        spec 7.6 validation against a real Cloudroom
```
