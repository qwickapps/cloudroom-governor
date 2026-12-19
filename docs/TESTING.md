# Testing

`npm test` runs everything below in about a minute (the replay is most of it). CI runs typecheck, lint and tests on
Node 22 and 24 (Linux) and Node 22 (macOS).

## Core (`test/core`)

The scheduling logic against an in-memory SQLite database, a fake clock and a fake Cloudroom
port (`test/helpers.ts`):

- `admission.test.ts`: the admission rule (shared vs reserved slots, budget tiers, hard stop,
  provider hold, pacing).
- `classify-policies-settings.test.ts`: tier rules, policy matching and validation, seeding,
  settings.
- `governor.test.ts`: `decide`, fairness between held threads, rate limits, budget reserve, the
  control loop (quiet idles, vanished threads, token deltas, a preempted thread that won't stop,
  stale holds), lifecycle events, and the **spec 7.6 scenario**.
- `review-fixes.test.ts`: the repros from the PR #1 review, each asserting the fix: token
  baselines, cache weighting, counter restarts, model switches, failed stops and resumes,
  multi-policy counting, ungoverned providers, hand-set tiers, hard stop, rate-limit resets,
  account usage windows and pace, stale/unreadable usage, and the upgrade migration. It also
  covers the forecast taken from the fleet's usage gate: sample thinning, EWMA, the projection
  latch, the pace floor, level hysteresis (the 69/71 flapping sequence), drop confirmation, and
  pace never loosening a limit.

- `adaptive.test.ts`: the fleet's pacing inside the queue: the stepped pace line for weekly
  and 5-hour windows (a held P2 gets `sendAt` at the next step and starts on its retry), the
  start rate slowing near the line, refused readings, binding a policy to its account by itself,
  the account and per-thread daily caps, moving held work to a fallback lane and back home
  (return checks, dwell, never moving a picked model or a person's message, not moving for a
  full queue, a failed switch), the Director moving off a lane's reserve, using it only when no
  lane can take it and waiting when a window is used up, the operator hold, and policies added
  for uncovered providers (Raaj's acp-antigravity, acp-opencode, acp-opencode-review and
  acp-opencode-rupa list), including not adding back one you deleted.

- `review-0.3.test.ts`: the regressions from the review of 0.3.0: a spawn-time pin lasting the
  thread's life, a hand switch (to a third model, or another model of the same provider) never
  undone by ticks or later messages, a Hermes thread held on the Qwen cap not holding a Hermes
  thread on another model while order among threads that can start is kept (P0 to P3, oldest
  first, also under a secondary policy), a missing or stale reading never stopping running work
  (and a real hard-stop reading still stopping it, and recovery without a hand), direct and
  Hermes use of one account held and released by the same reading, used-up accounts never
  holding or charging another (directly or through Hermes), and machines on different or the
  same account.

- `concurrency.test.ts`: starts arriving together never both pass a cap (a cap of 1, a
  secondary cap of 1, and ten starts on a cap of 3).

- `pools.test.ts` (0.4.0): one pool per upstream account: a direct start takes forecast budget
  from a Hermes lane on the same account and not from another account; two starts at once on
  two lanes of one account never both pass, nor do ten; a turn that ends releases its
  reservation; a restart (a new core on the same database) keeps the pool as full; a stray
  reservation is cleared; a running turn's reservation shrinks to a quarter of a turn. Unverified
  ACP lanes run where picked and are never a fallback, while a lane on a local model is; the pool
  registry lists each account with its lanes and keeps another sign-in apart; `explain` on a held
  thread; `simulate` reports what a change would start, hold or stop and leaves the policies,
  settings and event log as they were; an invalid change is refused; and the upgrade from 0.3
  marks only the seeded local Qwen policy local.

- `stall.test.ts`: stalled turns: no reading before a minute and at most one a minute, the
  stall threshold and `stall_after_ms`, a new progress event or token growth starting the clock
  again (also with an event clock behind ours), Cloudroom's idle watchdog (and one from an
  earlier turn or with progress after it ignored), a turn waiting on a person or background work,
  the setting off, the stop and the restart with the goal restated, one restart per turn, the
  per-thread cap over 24 hours and then `stall_escalated`, detection only with a cap of 0, the
  storm guard, a failed stop asked again and escalated when it fails twice, the message fallback
  and its failure, a thread gone or finished before the stop, unreadable events, a thread being
  preempted, the Director (restarted with `director_stalled`, while a person's thread is left
  with `stall_left`) and a stop not retried as a failure. The slot: freed at the stop, the
  restart admitted with a new lease and stall check whether it dispatches before or after the
  stopped turn's idle, which never frees the new lease. Long steps: an open tool call or command
  waits up to `stall_open_item_ms`, the watchdog ignored meanwhile. The stalled turn's request id
  passed to the retry and recorded, with the fallbacks. A stale watchdog, Cloudroom's own idle
  stop after a governor restart (not retried) and on its own (retried as a stall), and a stall
  left pending.

## Replay (`test/replay`)

`sim.ts` plays a week of fleet work through the real `GovernorCore` in 5-minute steps. Its
Cloudroom keeps each account's 5-hour and weekly windows (rolling and resetting on time), runs
turns, refuses work once a window is full (failing turns in flight, as a rate limit does, which
the governor hears through `rateLimited` and `threadEnded`), and switches a thread's provider
when asked. The workload: six agent leads on Claude Code that always have more work, two
automation loops on Codex, the Director every hour, and a person every four hours; demand is
about four times what the Claude Code account carries in a week. `replay.test.ts` runs it with
no governor, with the governor as it was in 0.2 (slots, tiers, fixed thresholds and the hard
stop), with adaptive pacing, with a local lane to fall back on, and with another machine using
the same Claude account, and checks:

- With no governor, Claude's week is full by day 4, thousands of turns are refused, work is cut
  off mid-turn, and the Director can't run for three days.
- With pacing, no window ever reaches its limit (the highest any reaches is under 95%), nothing
  is refused or cut off, and the Director never waits more than one check.
- The accounts are still spent: over 85% of each week by its reset (the line ends at 90%).
- More work gets done: 36% more than 0.2, twice the leads' work of no governor, and with a local
  lane more than twice the total work of no governor.
- With outside use on the account, the governor gives up some Claude work and still stays clear.

The local lane names its model (`acp-hermes-lead:qwen4-think`): a Hermes lane with no model
could run anything, so its account is unknown and it is never a fallback.

The test prints the comparison table (`npx vitest run test/replay --silent=false`).

## Plugin (`test/plugin`)

Loads `server.ts` into the SDK's fake plugin host (`@cloudroom-dev/plugin-sdk/testing`) with the
real `bb.sdk` adapter, and drives it the way Cloudroom would: dispatch hook contexts, thread
events, the background service, rpc calls and `room-cli` commands. Includes the spec 7.6 scenario
end to end through the checkpoint, a reload keeping state, fail-open behaviour, account usage read
through `bb.sdk.system.usageLimits`, cached-token weighting, and refusing P0/policy/setting changes
from inside a thread.

`delivery.test.ts` adds a queue to the fake host that does what Cloudroom's queue is documented
to do (a held message stays queued, is dispatched again on recheck or at `sendAt`, takes its
provider and model from the thread at drain unless the sender picked them, and is delivered once
on proceed) and shows that a held message, moved or not, is delivered exactly once on the
intended provider and model. This is a fixture: it has not been shown on a live install.

## Pages (`test/app`)

Renders the Usage governor page with the SDK's app harness (jsdom), backed by a real plugin
backend in the fake host, so the pages and the rpc contract are tested together: slots and the
P0 reserve, running/held tables, changing a tier, opening a thread, realtime refresh, saving and
rejecting a policy, adding and deleting one, saving global settings.

## Spec 7.6 scenario

4 P2 threads and 2 P0 threads on local Qwen (max 4, 1 kept for P0):

1. Three P2 threads start; the fourth waits (3 of 3 shared slots in use).
2. The first P0 starts in the kept slot.
3. The second P0 finds no slot, so the newest P2 is stopped.
4. When it stops, its slot goes to the P0, it is asked to carry on, and it waits.
5. Never more than 4 run. As P0 work ends, held P2s start in the order they were held, and the
   fourth slot is again kept for P0.

## Live (`scripts/validate-live.mjs`)

Runs the same scenario on a real Cloudroom install (see [INSTALL.md](INSTALL.md#live-check-optional)).
It uses `room-cli usage-governor spawn --tag` to start tagged threads, polls `status --json`, and
always runs `cleanup --tag` and restores `trust_metadata_p0` at the end. Exit code 0 means every
check passed.
