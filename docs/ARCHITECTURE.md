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
       - frees slots of threads that ended without an event (after missing_grace_ms)
       - reads token usage (thread/tokenUsage/updated events) into the rolling ledger
       - gives up on a preempted thread that didn't stop within preempt_timeout_ms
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
| `src/core/stats.ts` | The dashboard snapshot. |
| `src/core/schema.ts` | Append-only migrations and seed policies. |
| `src/ui/*` | Dashboard and settings pages. |

## Decisions in `decide`

1. A message joining a running turn proceeds.
2. Match a policy (most specific provider/model wins). No policy: proceed.
3. Tier: from `thread_class` if seen before, else `classify`. A composer message counts as at least P1.
4. The thread already holds a running slot: proceed.
5. Run the admission rule. If this tier may start, and no better held thread (lower tier number,
   or same tier held longer) could start instead, take a slot and proceed.
6. A P0 with no free slot, below the hard stop and with no provider hold: if a stop is already in
   flight for it, wait; otherwise stop the newest running P2/P3 thread (`preemptible_min_priority`)
   and wait until it stops. Its slot stays counted (status `preempting`) until it does, so the P0
   gets it and nothing else can jump in.
7. Otherwise wait, with the reason and, for timed holds (pacing, provider hold), a `sendAt`.

A held message is not lost: Cloudroom keeps it queued and asks again on `recheck` or at `sendAt`.

## Data (plugin SQLite via `bb.storage`)

`policies`, `model_state` (last launch, provider hold), `thread_class` (tier per thread),
`leases` (slots held), `waiters` (held messages), `resume_pending`, `thread_tokens` (last seen
counter per thread), `usage_ledger` (token deltas, rolling window), `governor_events`,
`governor_settings`. Events and the ledger are pruned after `retention_days`.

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
- `thread/tokenUsage/updated` events carry `tokenUsage.total.totalTokens` cumulatively.
- `turn.failed` carries `errorInfo.category === 'rate-limit'` and `rateLimits.windows[].resetsAtMs`.
- Director threads have `originPluginId: 'director'` and Automations threads `'automations'`.

The live check (`scripts/validate-live.mjs`) exercises all of these on a real install.
