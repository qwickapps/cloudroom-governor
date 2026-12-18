# How it works

```
            message to a thread
                    │
     Cloudroom ── message.dispatch checkpoint ──► server.ts hook ──► GovernorCore.decide
                    │                                                    │
        proceed ◄───┴─── wait { reason, sendAt } ◄──────────────────────┘
                    │
     thread.idle / failed / archived / deleted, turn.failed, message.cancelled
                    │
                    ▼
            GovernorCore: release slot, resume a preempted thread, rate-limit hold
                    │
                    └──► bb.experimental_hooks.recheck('message.dispatch')  (held messages are asked again)

     background service "control-loop" (every tick_interval_ms): GovernorCore.tick
       - reads account usage windows (bb.sdk.system.usageLimits) every quota_poll_ms
       - frees slots of threads that ended without an event (after missing_grace_ms)
       - reads token usage (thread/tokenUsage/updated events) into the rolling ledger
       - frees a preempted thread's slot only once it has stopped; asks again after preempt_timeout_ms
       - retries resume messages that failed to send
       - at a policy's hard stop, stops its running P2/P3 threads (they resume later)
       - drops held entries Cloudroom stopped asking about; rechecks while anything waits

     Pages (app.tsx): navPanel "governor" (Dashboard | Settings) + a settings section
       └── useRpc → rpc contract in server.ts → snapshot / policies / settings / setPriority
       └── useRealtime("changed") → refresh
```

## Code

| File | What |
|---|---|
| `server.ts` | Plugin entry: storage, migrations and seeds, the checkpoint hook, lifecycle events, control loop, rpc contract, `room-cli usage-governor` commands. `sdkPort` adapts `bb.sdk` to the core. |
| `app.tsx` | Page registration. |
| `src/core/admission.ts` | The admission rule (pure). |
| `src/core/classify.ts` | Picks a thread's tier. |
| `src/core/governor.ts` | `GovernorCore`: decide, preempt, release, resume, rate-limit holds, tick. Talks to Cloudroom only through `CloudroomPort`. |
| `src/core/policies.ts`, `settings.ts` | Validation and storage. |
| `src/core/quota.ts` | Account usage windows: storage, staleness, pace forecast. |
| `src/core/stats.ts` | The dashboard snapshot, including providers no policy covers. |
| `src/core/schema.ts` | Append-only migrations and seed policies. |
| `src/ui/*` | Dashboard and settings pages. |

## Decisions in `decide`

1. A message joining a running turn proceeds.
2. Match policies: every enabled policy whose provider and model match. The thread counts against
   all of them; the most specific is the one it is shown under. No policy: proceed.
3. Tier: from `thread_class` if seen before, else `classify`. A composer message counts as at least P1.
4. The thread already holds a running slot: proceed.
5. Run the admission rule for each matched policy. If every one lets this tier start, and no
   better held thread (lower tier number, or same tier held longer) could start instead, take a
   slot in each, record the thread's token counter as its baseline, and proceed.
6. A P0 short only of slots (no rate-limit hold): in each full policy, if a stop is already in
   flight for it, wait; otherwise stop the newest running P2/P3 thread there and wait. The stopped
   thread keeps its slot (status `preempting`) until it has actually stopped, so the count never
   goes over `max_concurrent`; if it hasn't stopped after `preempt_timeout_ms` it is asked again.
7. Otherwise wait, with the first blocking policy's reason and, when every block is a timer
   (pacing, rate-limit hold), a `sendAt`.

A held message is not lost: Cloudroom keeps it queued and asks again on `recheck` or at `sendAt`.

## Budget

- **Account usage** (policies with `quota_provider`): the provider account's usage windows from
  `bb.sdk.system.usageLimits({ providerId })`, read every `quota_poll_ms`. Utilization is the
  highest window's used percent, so the stricter of 5h and weekly wins. Usage from outside
  governed threads counts, because it is the account's own figure.
- **Model-only windows**: a window that limits one model (Claude's "7d fable", for example)
  counts only for a policy whose model pattern is aimed at that model, so a full Fable window
  holds a `*fable*` policy and not every Claude Code thread. It still shows on the dashboard.
- **In-flight reservation**: each thread a policy started since the last account reading adds
  `inflight_reserve` (2 points) to its utilization, because the reading can't show that work
  yet. This keeps a burst of starts between two readings from overshooting a threshold.
- **Readings**: a reading that falls by more than `drop_confirm_points` within the same window is
  held back until three readings in a row agree (within a point); a new window (later reset time)
  is accepted at once. Only accepted readings feed the budget and the pace.
- **Pace** (from the fleet's `paid_usage.py` gate): per window, an EWMA (`pace_alpha`) of the
  per-minute rate over consecutive samples within the lookback (`pace_lookback_ms`, or 12x that
  for windows resetting more than a day out), after thinning samples closer than lookback/6 so a
  one-point step can't read as a huge rate. Projected use at the reset = used + rate x time left.
  A latch holds P3 at a projection of `pace_p3_at_pct` (100%), and P2 too at `pace_p2_at_pct`
  (125%), once the window is at least `pace_floor` used. A hold lifts only after
  `pace_release_reads` (3) readings in a row below 90% of its threshold, and at once when a new
  window starts (a later reset time). Pace is advisory pressure:
  it only ever holds P3 and P2 and never loosens a limit.
- **Hysteresis**: each account-usage policy keeps a budget level (P3 held, P2 held, P0 only, hard
  stop). It rises at once and falls only after `level_resume_reads` (2) readings in a row more than
  `level_resume_gap` (5 points) below the level's threshold, so usage hovering at a threshold
  doesn't flap.
- **Stale or unreadable**: a failed read keeps the last good reading until it is `quota_stale_ms`
  old. After that, or before any good reading, the policy uses its token budget, and the
  dashboard and `status` say so and why.
- **Token budget**: growth of the thread's cumulative counter since its baseline, charged to
  every policy it counts against. Cached input counts at `cache_read_weight`. A counter that
  restarts lower counts from zero again.
- **Thresholds** apply to whichever utilization is in use: P3 at `p3_pause_pct`, P2 at
  `p2_pause_pct`, all non-P0 at `1 - reserved_budget_pct`, and at `hard_stop_pct` only P0 starts
  and running P2/P3 threads are stopped (with `stop_at_hard_stop`).

## Scope: a start gate

The governor decides when a turn may start. It does not cut short a running turn, apart from
stopping P2/P3 threads at a hard stop or for a P0. A P0 is never held by a budget, only by slots
and provider rate-limit holds. Cloudroom's checkpoint can only let a message proceed, wait or be
rejected, so the governor cannot move a P0 to another model when its own is full; it waits, and
the reason shows on its card and the dashboard.

## Who can change what

Policies, settings, P0 and other threads' tiers can be changed from the Usage governor page, or
with `room-cli usage-governor` from a terminal. From inside a thread these commands are refused,
and a thread may only lower its own tier. Cloudroom tells the plugin which thread a command runs
in; on a single-user install the app, a terminal and an agent share the same sign-in, so an agent
that runs room-cli without its thread id would not be caught. It is a guard against agents doing
it by accident or on a prompt, not a security boundary.

## Data (plugin SQLite via `bb.storage`)

`policies`, `model_state` (last launch, provider hold), `thread_class` (tier per thread; a
hand-set tier is never pruned), `leases` (slots held) and `lease_policies` (every policy a lease
counts against), `waiters` (held messages), `resume_pending`, `thread_tokens` (counter baseline
per thread), `usage_ledger` (token deltas per policy), `quota_samples` and `quota_state` (account
usage readings), `governor_events`, `governor_settings`. Events and the ledger are pruned after
`retention_days`.

## What's assumed about Cloudroom

Checked against the open-source Cloudroom repository and its plugin SDK 0.6.59 (types and the
fake host in `@cloudroom-dev/plugin-sdk/testing`), not against a running install:

- The `message.dispatch` hook is called for every message that would start a turn, with
  `attempt: 'start-turn'`, and for messages joining a running turn with `'join-turn'`.
- A `wait` decision keeps the message queued, shows `reason` on its card, and Cloudroom asks
  again on `recheck('message.dispatch')` or at `sendAt`.
- `thread.idle` fires when a turn ends, including after `threads.stop`.
- A thread's plugin metadata set at `threads.spawn` is readable when its first message is
  dispatched. If it isn't, the thread falls back to the default tier rules.
- `thread/tokenUsage/updated` events carry cumulative `tokenUsage.total.totalTokens`, and the
  cached part of it as `cachedInputTokens` and/or `cacheReadInputTokens` (the larger is used, so
  the same tokens are never subtracted twice).
- `bb.sdk.system.usageLimits({ providerId })` returns that provider's account windows with
  `usedPercent` and `resetsAt` for the account this host uses (Claude Code and Codex report them).
- `turn.failed` carries `errorInfo.category === 'rate-limit'` and `rateLimits.windows[]` with
  `status` and `resetsAtMs`.
- Director threads have `originPluginId: 'director'` and Automations threads `'automations'`.

The live check (`scripts/validate-live.mjs`) exercises all of these on a real install.
