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

- `presets.test.ts` (0.5.0): seeded presets and validation; catalogs, needs and tags; the
  resolver moving a thread onto its preset at its effort, onto an earlier model with room, past a
  model on the same short account in the preset's order, never stepping down unless allowed,
  keeping a pick, going back to the first model after the return checks, resolving a person's
  message, running where it is when no preset model can be used, and the default preset;
  priority and preset changed independently with the reason kept; `explain` listing a preset's
  models; and reservations from outside a thread (granted, refused with the reason, released,
  lapsing, and never taking the last room together with a thread start).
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

### Recovery replay (`recovery-replay.test.ts`)

`RecoveryWorld` in `sim.ts` plays Cloudroom for recovery, in 30-second steps through the real
`GovernorCore`. Each thread's turns make progress, end, fail (with a category, an HTTP status or a
rate limit's reset), get stuck, or sit quiet for a reason (an open command, a question for a
person, background agents). Its queue sends a message (new work, a retry, a restart, a carry-on
message) through `decide` at its `sendAt`, and asks a held one again at the `sendAt` it was given
or on a recheck. A failure arrives as `turnFailed` then `threadEnded`, optionally more than once.
A stop ends the turn at once and its idle (and its `turn.failed`: `manual-stop`, or
`provider-turn-idle` when Cloudroom's watchdog stopped it too) reaches the plugin a step later,
after a queued restart was already dispatched. Cloudroom's own idle watchdog can stop a quiet
turn by itself.

After every step it checks: no policy has more slots taken than its cap; every running turn
holds exactly one lease and no lease is left without a running turn (a thread being preempted
aside); no agent turn starts on a provider held as down or beside another turn's one try; no
failed request is retried twice; retries and restarts per policy stay within the storm limit in
any hour; and `retry_scheduled`, `recovery_escalated`, `stall_restarted`, `stall_escalated`,
`stall_left` and `director_stalled` events match their `recovery_attempts` rows (and the retries
Cloudroom was asked for). At the end no attempt is left `pending` or `stop_failed`.

- **A network blip storm.** 20 subagents on local Qwen fail with `connection-failed` in two blips
  an hour apart, each `turn.failed` delivered three times (twice at once, once a step later). Each
  request is handled once; 12 retries per blip (the storm limit) and the rest escalated, and the
  limit opens again after the hour; backoffs within 30 s ±20% (doubling per retry) and jittered
  apart; the provider marked down in each blip (the pause doubling when its try fails), no retry
  run while it is down, and every thread not escalated working again afterwards.
- **A provider outage, then recovery.** Claude Code fails for 8 minutes: three failures trip the
  breaker; movable subagents move to Codex and keep working, then return home; pinned ones wait;
  a person's message goes through while it is down (its failure left for them); after each pause
  exactly one agent turn tries it while the other is told so; the try failing doubles the pause,
  a try that works clears it (`provider_up`); held work then resumes one start per step.
- **Stalled turns.** Among a long command, a question waiting on a person, background agents and
  a slow but steady turn (none stopped), a turn stuck every time is restarted twice and then left
  running with `stall_escalated`, and after a day (the 24-hour window) restarted again; a turn
  stuck once is restarted and finishes; the Director is restarted with `director_stalled`; a
  person's own stuck thread is left with `stall_left`. Each restart is dispatched before the
  stopped turn's idle, admitted with a new lease, and that late idle frees nothing.
- **Recovery paths that meet.** Cloudroom's own idle stop of a turn the governor is restarting is
  not retried again; on its own it is retried once as a stall; a person's stop is never retried;
  a rate-limited failure's retry is due when the limit lifts, and no turn starts on that provider
  until then (held, not moved, for pinned threads).
- **A mixed day.** A seeded random mix on 20 threads over 10 hours (transient and outage failures,
  rate limits, full contexts, unfixable and unknown failures, stalls, long commands and waits,
  two Claude Code outages, people stopping turns and asking again), checked by the invariants.
  It found that a failed turn's retry counted only earlier retries against the storm limit, not
  stall restarts, so the two together could pass it; they now share it.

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

Renders the Optimus page with the SDK's app harness (jsdom), backed by a real plugin
backend in the fake host, so the pages and the rpc contract are tested together: the overview's
headline, account windows and local slots, realtime refresh, sending a question to Ask; why a
thread waits and changing its priority, then undoing it; a proposed change from Ask (with a fake
model) applied and undone from History, and Ask's answer when the model fails; editing a preset;
how hard to use each account; logs filtered by kind and new events added live; and the advanced
lane and settings forms. For #19 they also cover the seven destinations and one header Ask on
each, the machine catalog (offline machines never asked, unreadable lists never absent, no raw
error detail, one shared cached read), reserved versus open slots, folded families and search,
the Archive and Delete dialogs (names, Cancel focus, Escape, focus return, server safeguards),
presets per machine, and Ask about a machine. `test/core/machines.test.ts`,
`test/core/lane-open.test.ts` and `test/core/routing-scope.test.ts` cover the availability rule,
honest room, and that a thread is only ever placed on its own machine's models.
`test/core/changes.test.ts` covers the change log, undo, proposals,
forecasts, the log query and Ask without the pages.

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
- `repoint.test.ts`: a harness removed from Cloudroom: presets and fallbacks moved to the sibling
  harness offering the same model, as one undoable change, once; a harness that is only not ready
  left alone; a removed harness with no replacement named as removed; no move to a non-sibling or
  between two equal siblings.
- `migrations.test.ts`: migrations run twice without change, a deleted seed preset isn't
  re-seeded, and, migrating as Cloudroom does (each statement's hash recorded by index), every
  installed build in `test/fixtures/shipped-migrations.json` upgrades with its data kept, while an
  edited shipped statement is refused. Append to that fixture when a build ships; never edit it.
- `test/plugin/branding.test.tsx`: store listing rules, package contents, the footer's links and
  version.
- `test/plugin/brand-licence.test.tsx`: the PolyForm Shield 1.0.0 licence agrees across
  `package.json`, `LICENSE`, `LICENSE-POLYFORM-SHIELD.txt` (the unmodified PolyForm Shield 1.0.0 text plus a Required Notice),
  the in-app Terms and the docs; the QwickApps icon is the genuine one, with 3:1 contrast on its
  tile in both themes.
