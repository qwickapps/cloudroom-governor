# Testing

`npm test` runs everything below in about two seconds. CI runs typecheck, lint and tests on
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

## Plugin (`test/plugin`)

Loads `server.ts` into the SDK's fake plugin host (`@cloudroom-dev/plugin-sdk/testing`) with the
real `bb.sdk` adapter, and drives it the way Cloudroom would: dispatch hook contexts, thread
events, the background service, rpc calls and `room-cli` commands. Includes the spec 7.6 scenario
end to end through the checkpoint, a reload keeping state, fail-open behaviour, account usage read
through `bb.sdk.system.usageLimits`, cached-token weighting, and refusing P0/policy/setting changes
from inside a thread.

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
