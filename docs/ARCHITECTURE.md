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
       - lists ready providers (bb.sdk.system.providerStates) and adds a policy for each one
         nothing covers (auto_policies), every quota_poll_ms
       - reads every account's usage windows (bb.sdk.system.usageLimits(), and once per machine a
         thread runs on) every
         quota_poll_ms; learns each window's use per running thread; splits the rise of each
         account's weekly window among the threads that used it (daily caps)
       - counts, for each thread moved to another lane, checks in a row its home lane is eligible
       - frees slots of threads that ended without an event (after missing_grace_ms)
       - reads token usage (thread/tokenUsage/updated events) into the rolling ledger
       - frees a preempted thread's slot only once it has stopped; asks again after preempt_timeout_ms
       - retries resume messages that failed to send
       - at a policy's hard stop, stops its running P2/P3 threads (they resume later)
       - drops held entries Cloudroom stopped asking about; rechecks while anything waits

     Pages (app.tsx): navPanel "governor" (Overview | Threads | Machines | Presets | Settings | History | Logs, with the Ask panel beside every page) + a settings section
       └── useRpc → rpc contract in server.ts → snapshot / policies / settings / setPriority
       └── useRealtime("changed") → refresh
```

## Code

| File | What |
|---|---|
| `server.ts` | Plugin entry: storage, migrations and seeds, the checkpoint hook, lifecycle events, control loop, rpc contract, `room-cli usage-governor` commands. `sdkPort` adapts `bb.sdk` to the core. |
| `app.tsx` | Page registration. |
| `src/core/admission.ts` | The admission rule (pure): holds and their kinds. |
| `src/core/pace.ts` | The stepped pace line and the start-rate factor (from route_lead). |
| `src/core/classify.ts` | Picks a thread's tier. |
| `src/core/governor.ts` | `GovernorCore`: decide, preempt, release, resume, rate-limit holds, tick, pools and reservations. Talks to Cloudroom only through `CloudroomPort`. |
| `src/core/insight.ts` | Read-only views: the pool registry, `explain` and `simulate`. |
| `src/core/presets.ts` | Presets, model catalogs and tags, and whether a lane fits a preset's needs. |
| `src/core/machines.ts` | Each Cloudroom machine's catalog (`machines.catalog`, read only, cached a minute) and whether a lane is available, absent or unknown on one machine. |
| `src/core/policies.ts`, `settings.ts` | Validation and storage. |
| `src/core/recovery.ts` | Failed turns: what kind of failure, whether to retry, and the backoff (pure). |
| `src/core/quota.ts` | Account usage windows: reading checks, storage, staleness, projection, pace line per window, daily burn. |
| `src/core/stats.ts` | The status snapshot the pages read, including providers no policy covers. |
| `src/core/changes.ts` | The change log: operations (settings, lanes, presets, a thread's priority, preset or model), applied in one transaction with their inverse recorded for Undo; `decide` applies a change at once unless it deletes a lane or preset, which waits as a proposal; `settlePending` resolves proposals left from before. Every change from the page goes through it. |
| `src/core/ask.ts` | Ask: the governor's state as text, one JSON completion from Cloudroom (`experimental_aiServices.complete`, model `ask_model`), and a requested change decided and applied through `decide`. Without a model it answers from the state alone. |
| `src/core/logs.ts` | The log query: filters by group, thread, lane, time and words; pages back by id; `after` for the live view. Each new event is published on the `event` realtime channel. |
| `src/core/labels.ts` | Plain names for settings, lane fields, priorities, providers and models. |
| `src/core/hostload.ts` | Room on a machine: memory, swap and load per CPU, judged with a gap between short of room and room again. The governor reads the server's own machine every 30 s (`hostPressure` on the port) and holds new agent work there while it is short; History and the log record each hold and release. |
| `src/core/upstreams.ts` | Model sources. A harness (ACP provider) is a route; each model it runs is spent from a source read from the model id (`opencode/x-free` → `opencode-free`, `anthropic/…` → `anthropic`, `custom:qwen4-think:…` → `custom:qwen4-think`, no prefix → the harness's own provider). Each source is an account (with the provider whose usage is read), local, free, api or unknown. `GovernorCore.policiesFor` adds an account source's own policy to a harness lane's policies, so the account's budget and pace cover it; `laneKind` takes the source's kind. A harness's catch-all lane is a route, not a pool. |
| `src/core/schema.ts` | Append-only migrations and seed policies. |
| `src/ui/*`, `app.css` | The Optimus pages. Styles are scoped under `.op` and follow the host's light or dark background. |
| `src/ui/ask/` | The reusable Ask panel (AskDock, AskLauncher) and its styles. `src/ui/OptimusAsk.tsx` wires it to Optimus. |
| `src/ui/brand/`, `src/ui/product.tsx`, `src/version.ts` | Reusable QwickApps brand pieces (mark, product header, footer) and Optimus's product info. |
| `assets/`, `scripts/make-banner.py` | Icon, store tiles and banner. See docs/MARKETPLACE.md. |

## Decisions in `decide`

1. A message joining a running turn proceeds.
2. Match policies: every enabled policy whose provider and model match. The thread counts against
   all of them; the most specific is the one it is shown under. No policy: proceed.
3. Tier: from `thread_class` if seen before, else `classify`. A composer message counts as at least P1.
4. The thread already holds a running slot: proceed.
5. Agent work (not a message a person sent): if the thread used its daily share of an account
   (`thread_day_cap_pct`), note it. If the provider and model weren't picked for this message,
   ask the lane router (below) whether to move the thread; if it moves, wait a second and its
   retry arrives on the new lane. A capped thread that can't move waits until the day ends.
6. Run the admission rule for each matched policy. If every one lets this tier start, and no
   better held thread (lower tier number, or same tier held longer) that counts against the same
   policy (as its main or any other matching policy) could start right now under every policy it
   counts against, take a
   slot in each, record the thread's token counter as its baseline, and proceed.
7. A P0 short only of slots (no rate-limit hold): in each full policy, if a stop is already in
   flight for it, wait; otherwise stop the newest running P2/P3 thread there and wait. The stopped
   thread keeps its slot (status `preempting`) until it has actually stopped, so the count never
   goes over `max_concurrent`; if it hasn't stopped after `preempt_timeout_ms` it is asked again.
8. Otherwise wait, with the first blocking policy's reason and, when every block is a timer
   (pacing, rate-limit hold, the pace line's next step, the end of the day, the reset of a used-up
   window), a `sendAt`: Cloudroom asks again then, so held work starts again by itself.

## The admission rule

In order: a provider rate-limit hold stops everything; a window at `p0_stop_pct` (99%) stops
everything until it resets; at the hard stop (98% of any window) only P0 starts; then P0 needs a
free slot. For other tiers: the operator hold (`hold_new_work`), shared slots, the fixed
thresholds (on token budgets and windows with no pace line), the account's daily cap (P2/P3),
the pace line (P2/P3 need `min_slack_pct` of slack; P1 may use the line and the reserve), the
projection hold, and the launch interval times the start-rate factor. Each hold has a kind, so
the lane router can tell a lane with no budget (rate limit, used up, hard stop, budget, pace,
daily cap) from a queue (slots, launch interval), which is never a reason to move.

## Pace line and forecast

From the fleet's `route_lead.py`. Each account window with a known length (from its label: 5h,
7d, weekly…) has a stepped line: steps are days for windows of two days or more, hours
otherwise; step N allows N/steps x (100 - `pace_reserve_pct`). Slack is the allowance less what
is used, less a forecast of what work already running will still use: the window's learned use
per running thread per minute x (what the account's reservations still hold + the policy's
learned turn length for the start being decided). See Pools and reservations. The learned rate comes from the rise between two readings over the
threads that ran meanwhile; the turn length from the leases the governor has released
(`turn_estimate_ms` until it has seen some). The tightest window decides. When P2/P3 have less
than `min_slack_pct`, they wait until the step whose allowance is above the current use opens
(`sendAt`). The start interval is stretched linearly from 1x at 3x the min slack to 4x at the
min slack. With the pace line on, the fixed thresholds (55/70/80%) no longer apply to windows
that have a line: on day 6 of a week the line allows 77%, and a fixed 70% would starve it.

## Pools and reservations

A pool is what a lane's work is spent from. Each enabled policy has one kind, per machine:

- **account**: its account is read (its `quota_provider`, or its own provider when that reports
  usage). Its pool is the account: `claude-code`, `claude-code:<email>` for another sign-in on a
  machine, `claude-code@<host>` for a machine not read yet. Every lane on that account, native or
  ACP, shares it.
- **local**: `upstream` is `local`: a machine of yours with no quota, limited by its slots.
- **tokens**: its own token budget.
- **unverified**: an ACP lane (`acp-*`) with no account and not local. Cloudroom doesn't tell a
  plugin which account an ACP runtime spends, so its use may come out of an account that is
  already short. It runs where it was picked and is never a fallback target. A lane is
  unverified only when every policy that covers it is (a Hermes lane on a Qwen model is covered
  by `local-qwen`, so it is local).

When a start is admitted, its slots (leases on every matching policy) and a reservation on every
account pool it draws on are written in one step, inside the serialized decision. A reservation
is a turn: what is left of it is the turn length less the time it has run, never less than a
quarter of a turn. The forecast for a window is its learned per-thread rate x (what every
reservation on the pool still holds + one turn for the start being decided), so a start through
any lane sees the others. Starts since the last reading also add `inflight_reserve` each to the
utilization, pool-wide. Reservations are released with the lease, stored in SQLite (a restart
keeps them), and any left without a lease are cleared on the next tick.

## Presets and the resolver

A preset (`presets` table) is an ordered list of lanes, an optional reasoning effort, needs, and
an optional preset it may step down to. A thread gets one from its metadata (`preset`), from
`default_preset`, or with `thread-preset`; giving one clears an earlier pin, because it hands the
choice of model to the governor. Priority is untouched by any of this.

Each lane of a preset is usable when its provider is ready, its account is known (not an
unverified ACP lane), it is in its provider's catalog when that has been read, and the catalog
or your tags show every need (`vision`; `long_context` is a context window of 200k or more; any
other need must be a tag). Catalogs come from `bb.sdk.providers.models` on every provider sync
(`model_caps`).

On a start, when the thread is not pinned, the resolver (`routePreset`) runs before admission:

1. On a lane the preset doesn't list: move to its first usable lane with room (else its first usable lane, to wait there).
2. Held for budget (pace line, used-up window, day cap): move to the next usable lane of the same preset with room, in order; then to the step-down preset's lanes only if the preset names one. Otherwise it waits with the reason.
3. On a later lane it was moved to: back to the first once that has had room for `return_ticks` checks and `min_dwell_ms`. On a later lane it was not moved to (a new thread): to the earliest lane with room.

A move is `threads.update` at a turn boundary with the preset's `reasoningLevel`; the message is
held a second and starts on the new lane. With no usable lane in the preset, nothing is moved.
Threads without a preset keep the 0.3 behaviour (agent work moves to its policy's fallbacks).

## Reservations outside threads

`reserve` judges a request like a start at its tier on every enabled policy that reads the
account (budget, pace line, day cap; slots aside), in the same serialized queue as thread starts,
and writes a reservation with a holder and an expiry (twice its length). `release` deletes it;
the tick drops expired ones. Hermes uses this for child calls, which never pass Cloudroom's
checkpoint.

## Explain and simulate

`explain(thread)` reads what is stored (tier, lane, pin, held reason and `send_at`) and runs the
admission rule for each policy the thread counts against, without writing. `simulate(change)`
applies a settings or policy change inside a SQLite transaction, takes the same snapshot as
before (each pool's pace slack, whether each held thread would start, which running P2/P3 a hard
stop would stop), and always rolls back. Both work with no AI involved.

## Daily caps

Each reading's rise in an account's weekly window (its longest window of two days or more;
accounts without one have no daily cap) counts toward today (a day step of the
weekly window, so a day ends when the line steps up). Past `account_day_cap_pct` (14 points),
P2/P3 wait for tomorrow. The rise is also split among the threads that used the account since
the last reading, in proportion to the tokens each was charged (equally when none were); an
agent thread past `thread_day_cap_pct` (6 points) moves to another lane or waits for tomorrow.

## Lanes

A policy's `fallbacks` lists other lanes (`provider` or `provider:model`). A lane is eligible
when every policy that would govern it admits the thread's tier on budget alone (slots and the
launch interval ignored), the provider is ready, and the thread is under its daily share of
that account. P0 is judged as P1, so it only moves to a lane with budget beyond its reserve.
An unverified lane is never a target (its home lane is always allowed back).
The router moves a thread when its lane holds it for lack of budget, when it is past its daily
share, or when it is P0 on a lane down to its reserve. It picks the eligible lane with the most
slack per day to the reset of its tightest window, then lanes with no account limit, in the
order listed. A thread away from home goes back once home has been eligible for `return_ticks`
checks at least `return_tick_gap_ms` apart and it has been away `min_dwell_ms`. Moves use
`threads.update` with `idleSessionOnly`, at a turn boundary, so a running turn is never cut.
A move asked for by hand (Choose model, or a `threadMove` change) pins the thread too; undoing it
puts back the pin and home it had, and giving the thread a preset unpins it.
Never moved: a thread whose provider or model was picked, for its whole life (a message with
`executionSources` explicit, including the first one at spawn, pins the thread), a thread
switched by hand (one the governor moved that arrives on a lane it didn't pick, including
another model of the same provider: that choice replaces the stored lane state and pins it), or
a message a person sent (`initiator` user, or the composer). A hold from a budget that fell back
to tokens because account usage can't be read is not a reason to move.

## The Director

The Director is P0 and governed like any thread: it counts against its policies, takes a slot,
and is charged for its tokens. It moves to another lane rather than spend its lane's reserve,
uses the reserve only when no lane can take it, and waits, like everything else, when a window
is used up (`p0_stop_pct`) or the provider is rate limited.

## Policies added by themselves

Every `quota_poll_ms`, providers the host reports ready, and providers a thread ran on, that no
policy covers for every model get `auto-<provider>`: `auto_max_concurrent` slots, one kept for
P0, a 20M-token 5-hour budget until the provider reports account usage. Each provider gets one
once: a policy you delete is not added again. Turn `auto_policies` off to stop this.

Decisions run one at a time: checking every matching policy and taking its slots is one step,
even when a decision waits on Cloudroom in between (a lane switch, a stop for preemption), so
starts arriving together can never both pass a cap.

A held message is not lost: Cloudroom keeps it queued and asks again on `recheck` or at `sendAt`.

## Budget

- **Account usage**: every account's usage windows, read every `quota_poll_ms` from Cloudroom's
  own usage store (the Provider Usage plugin's `getUsage` with `force: false`, through
  `bb.sdk.plugins.callRpc`; see `src/core/cloudroom-usage.ts`). That store asks the provider on
  Cloudroom's schedule (Claude every 15 to 45 min and after turns) and keeps the last good
  reading through a pause, so Optimus adds no asks of its own. Only when the store is off or
  doesn't list the machine or provider does Optimus ask through `bb.sdk.system.usageLimits()`.
  Because the store hands back the same reading until it reads again, pace and spend are worked
  out over the time since the account's reading last changed. A policy uses `quota_provider` when set, else its provider's account
  when the policy names one exact provider and that provider reports usage. The highest window
  sets the hard stop, so the stricter of 5h and weekly wins. Usage from outside governed threads
  counts, because it is the account's own figure. A window whose percent is not a finite number
  in 0..100, or whose reset is not in the next 8 days, is dropped; a reading with no usable
  window counts as unavailable.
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
  old. After that, or before any good reading, the budget is degraded: new work follows the
  policy's token budget (its thresholds and hard stop hold new starts), nothing running is
  stopped, nothing moves lanes for it, and the dashboard, `status`, the held card and an event
  say so. A real reading at the hard stop still stops P2/P3. When readings return, the account
  budget takes over again by itself.
- **Machines and accounts**: usage is read for the server's own machine and for each machine a
  thread runs on (`usageLimits({ hostId })`, the thread's host from the checkpoint). An account
  is a provider and the account it is signed in to, by its email: the same email on two machines
  is one account; different emails, or machines whose email isn't reported, are kept apart. A
  thread is held by its own machine's account; a machine not read yet follows the token budget
  until the next read (it is read on the next tick).
- **The same account through another provider**: the governor can't see which account an
  agent runtime such as Hermes uses for a Claude model. Say so with a policy for that runtime and
  model naming the account, e.g. `acp-hermes-agent` / `*claude*` with `quota_provider`
  `claude-code`; its threads are then held and released by the same reading as Claude Code's.
  Without one, Hermes runs on its own budget and is never held or charged by another account.
- **Token budget**: growth of the thread's cumulative counter since its baseline, charged to
  every policy it counts against. Cached input counts at `cache_read_weight`. A counter that
  restarts lower counts from zero again.
- **Thresholds**: P3 at `p3_pause_pct`, P2 at `p2_pause_pct`, all non-P0 at
  `1 - reserved_budget_pct`, on token budgets and on windows with no pace line (all windows when
  `pace_line_enabled` is off). At `hard_stop_pct` of any window only P0 starts and running P2/P3
  threads are stopped (with `stop_at_hard_stop`).

## Recovery from failed turns

Before a start, a fresh provider list from the thread's computer can rule out its harness.
Optimus holds the start, names computers where the harness is ready and tells the parent once.
A missing list or one at least `quota_stale_ms` old cannot block a start on that basis.

On `turn.failed`, after a rate limit has held its policies, `GovernorCore.turnFailed` classifies
the failure (`src/core/recovery.ts`) from Cloudroom's `errorInfo.category`, else its HTTP status,
and from `interruptionReason` / `turnStartedBeforeBoot`:

| Kind | Categories | What happens |
|---|---|---|
| missing | ACP launch failed with `spawn ... ENOENT` | close that harness on that computer, move an established thread or ask the parent to start elsewhere |
| start | ACP exited with `database is locked`, start timeout | retry after 2 and 10 minutes, using another eligible harness for the second retry when possible |
| transient | `connection-failed`, `stream-disconnected`, `overloaded`, `internal`, `max-output-tokens`, HTTP 5xx and 408 | retried |
| restart | the app restarted mid-turn | retried, unless the turn began before the machine last booted (then left for a person) |
| stall | Cloudroom stopped an idle turn (`provider-turn-idle`) | retried, unless the governor restarted that thread's stall in the last 5 minutes |
| rate-limit | `rate-limit`, HTTP 429 | retried once the provider's limit lifts |
| context | `context-window-exceeded` | compacted (`threads.compact`), then one retry |
| fatal | `unauthorized`, `billing`, `policy`, `bad-request`, `sandbox`, `budget-exceeded`, `max-turns`, `too-many-failed-attempts`, ... | left for a person |
| unknown | anything else, or nothing reported | one retry |

A retry is `threads.retry` by the failed request's id with a `sendAt` after the backoff
(`recovery_backoff_ms`, doubling per retry up to `recovery_backoff_max_ms`, ±20% jitter). Cloudroom
keeps it queued, then dispatches it through `message.dispatch`, so the governor admits, paces and
moves it like any start: recovery has no limiter of its own. Cloudroom continues a turn whose
input the provider already took rather than re-sending it.

Guards: each failed request is handled once (`recovery_attempts`, keyed by request id); a turn gets
at most `recovery_max_attempts` retries (Cloudroom's `attemptNumber` counts the whole chain);
a policy past `recovery_storm_limit` retries and stall restarts in an hour sends further failures to a person; a
thread that is gone or already running again is left alone; P1 threads (a person's own) are only
retried with `recovery_retry_interactive`. Everything not retried gets a `recovery_escalated`
event. The Director is P0 and is retried like other agent work.

A turn stopped on purpose (`interruptionReason: 'manual-stop'`: a person, a preemption or a stall
restart) is not retried, whoever stopped it decides what comes next.

The control loop also checks unarchived children in `error`. It uses last activity time,
falling back to the update time, and ignores failures from before startup or over 24 hours
old. Reloading the same version preserves the cutoff. After ten minutes without a move, queued retry or parent alert it tells the parent
once. This check never restarts the child. Recovery moves check the project route and paid
key for the concrete destination and record the thread's new model after a successful switch.

### Provider outages

A failure that says the provider or the network is unreachable or overloaded also counts against
the thread's provider (`provider_health`): the categories `connection-failed`,
`stream-disconnected` and `overloaded`, or with no category an HTTP 5xx or 408. A reply cut at its
output limit (`max-output-tokens`) or an `internal` error is about that request and is retried
without counting. After `outage_failures` in a row, all within `outage_window_ms` of the first,
the provider is down for `outage_cooldown_ms`: a `provider_down` event; lanes on it are not
eligible (`laneCapacity`); agent work on it moves to an eligible fallback lane (the router's usual
move, with the reason "`provider` is down"), and otherwise waits with a `sendAt` at the end of the
pause rather than failing there. A message a person sent is never held for this, P0 agent work is.

When the pause ends the provider is half-open, a single trial: the first turn that starts on it
(or the first thread moved onto it) is its one try (`trial_thread`). While that try runs, other
agent work on the provider waits with a short `sendAt` (30 s ±20% jitter) or moves to a fallback,
and `laneCapacity` reports the lane not eligible to everyone but the trial's thread, so moved
threads don't come back at once. The try failing marks it down again for twice as long (up to
`outage_cooldown_max_ms`); a turn on it that ends normally clears it (`provider_up`). A try that
never reports back frees the provider for another try after `outage_cooldown_ms`, or at once when
its thread is deleted. A failure counts as a failed try only if it is the trial's own, or comes
within `outage_window_ms` (or the last pause, if longer) of the end of the pause; with no failure
that long after a pause, the earlier outage lapses and failures are counted from scratch.

Known limitation: health is kept per provider id only. Every model and every machine behind a
provider id share one count and one pause, so a single model or a single machine that keeps
failing (a local model on one host, say) marks the whole provider down for every model and host,
and failures on different models add up.

Not covered: the governor or Cloudroom itself stopping.

## Stalled turns

A turn that hangs never fails, so `turn.failed` never comes. The control loop
(`GovernorCore.checkStalls`, helpers in `src/core/stall.ts`) watches every running governed turn
(a lease in `running`, the thread `active`; a thread being stopped for a P0 or a hard stop is
left alone):

- **Progress.** At most once a minute per turn it reads the thread's newest progress event
  (`threads.events.list`, newest first, limited to items starting and finishing, streamed output
  and reasoning, tool, background and delegation progress, `turn/*`, `thread/tokenUsage/updated`,
  `thread/contextWindowUsage/updated`, `thread/compacted`). The first read trusts the event's
  `createdAt` (never later than now); after that a new `seq` means progress since the last read,
  whatever the event's clock says. Token growth seen by the loop counts too.
- **Stalled** when there was no progress for `stall_after_ms` (10 min) since the turn started or
  last moved, or when Cloudroom's own idle watchdog (`system/provider-turn-watchdog`) fired during
  this turn, after the newest progress the governor knows of (a watchdog older than progress the
  loop saw, such as token growth, is stale), and no progress came after the last activity it had
  seen (its `lastActivityEventSequence`).
- **Long steps.** A tool call or command can be quiet for a long time (a build, a test run)
  without being stuck. So the check also reads the thread's newest `item/started` event and the
  `item/completed` events after it (`afterSeq`): when none completes that item (same `item.id`),
  the step is still open and the turn is waiting on it. Then only `stall_open_item_ms` (60 min) of
  quiet counts as a stall (never less than `stall_after_ms`), and Cloudroom's watchdog alone does
  not. The model's own items (`agentMessage`, `reasoning`, `plan`, `planSteps`, and
  `userMessage`) are not steps: an open one never stretches the limit.
- **Waiting is not stalled.** Before acting, it reads the thread (`threads.get`) and its pending
  interactions (`threads.interactions.list`): a question or approval waiting for a person,
  background agents, commands or workflows (`activeBackgroundAgentCount`,
  `activeBackgroundCommandCount`, `activeWorkflowCount`), or a machine reconnecting or being set
  up (`runtime.displayStatus`) starts the clock again instead.
- **Restart.** It reads the thread's status again (a turn that ended by itself is left alone) and
  the stalled turn's request id (the newest `client/turn/requested` event that isn't a `steer`,
  which joins a running turn), stops the turn (`threads.stop`), then queues it again with
  `threads.retry({ turnRequestId, sendAt: now })`. The response's `turnRequestId` (the turn
  Cloudroom queued, which may be the start of a retry chain) is recorded in the attempt's
  `detail`. When the request id can't be read, the retry goes without one (Cloudroom picks the
  thread's latest turn) and the attempt and its event say so.
- **The slot.** Right after a successful stop the turn's lease is released (its run time is not
  learned as a turn length), before the retry is queued. So the restart goes through
  `message.dispatch` and admission like any start: it waits for a slot and budget, gets a lease of
  its own with a new start time, and so a new stall check, which the per-thread cap and the
  escalations apply to. The stopped turn still ends with its own `thread.idle` (or
  `thread.failed`), and Cloudroom may dispatch the restart before the plugin handles that event.
  The governor remembers each such stop (in memory, for 5 minutes): the first idle or error after
  it, when the thread already holds a lease taken at or after the stop, is the stopped turn's and
  leaves that lease alone; when it holds none (the idle came first) there is nothing to free.
  Archiving or deleting the thread frees its lease as always. After a plugin restart the memory
  is gone, and a late idle could free the restarted turn's slot early; the control loop's own
  status reading frees and re-reads as before. Its reason restates the
  thread's goal when it has one (the newest `thread/goal/updated` event whose status isn't
  `complete`): `Usage governor: restart 1 of 2 after no progress for 10 min; goal: ...`. The stop
  comes first because `threads.stop` cancels retries already queued. If Cloudroom won't queue the
  stopped turn again, the thread is sent a message to carry on (with its goal), which also goes
  through the checkpoint. A `stall_restarted` event records it.
- **Caps.** After `stall_max_restarts` (2) restarts in 24 hours, Optimus can move the thread
  once to another eligible preset model and restart it there. On the same harness a fresh
  continuation message avoids replaying the stalled model. Zero only detects stalls.
  The hourly `recovery_storm_limit` covers retries and restarts together. Two failed stops,
  an exhausted limit without a move or a failed restart trigger `stall_escalated` and a
  message to the parent.
- **Who.** P2, P3 and P0 work. A person's own (P1) thread is left for them unless
  `recovery_retry_interactive` is on, with a `stall_left` event so the dashboard shows it. The Director (role `director`, from `p0_origin_plugins` or
  trusted metadata) is always restarted, and each of its stalls also gets a `director_stalled`
  event for the dashboard.

Each stalled turn is a row in `recovery_attempts` with `failure` `stall`, keyed
`stall:<thread>:<lease start>`, so a turn is handled once; `action` is `restart`, `escalated`,
`left` or `stop_failed` (`pending` while it is being handled; one still pending after 5 minutes
was cut short and is handled again like a stop that failed), and `attempt` the restart number. Reusing the table keeps one history of
everything recovery did (and one storm guard) and needs no migration. The progress clock itself
is kept in memory; after a reload it is rebuilt from the thread's events.

Cloudroom ending an idle turn itself (`interruptionReason: 'provider-turn-idle'`) arrives as
`turn.failed`. When the governor handled a stall of that thread in the last 5 minutes, it is the
same stall (both noticed it) and is not retried again. Otherwise failure recovery retries it as a
`stall` failure (up to `recovery_max_attempts`).

## Scope: a start gate

The governor decides when a turn may start, and on which lane. It does not cut short a running
turn, apart from stopping P2/P3 threads at a hard stop or for a P0, and restarting a stalled turn. The checkpoint itself can
only let a message proceed, wait or be rejected; the governor moves a thread to another lane
with `threads.update` while the thread is idle and its message waits, and the message's retry
then runs there.

## Who can change what

Policies, settings, P0 and other threads' tiers can be changed from the Optimus page, or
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
usage readings), `quota_window_state` (per window: accepted reading, projection, latches),
`budget_levels`, `window_rates` (learned use per running thread), `quota_day_burn` and
`thread_day_burn` (daily caps), `thread_lanes` (threads moved off their home lane),
`auto_policy_seen`, `recovery_attempts` (each failed or stalled turn and what was done), `provider_health` (failures in a row, pauses and the trial turn per provider), `reservations`
(forecast turns per running thread and account pool), `host_accounts` (which account each
provider is signed in to per machine), `presets`, `model_caps` (catalogs and your tags),
`governor_events`,
`governor_settings`. Events and the ledger are pruned after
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
- `bb.sdk.plugins.callRpc({ pluginId: 'provider-usage', method: 'getUsage', input: { force: false,
  machineIds: null, providerId: null, maxAgeMs } })` returns `{ machines: [{ id, primary?,
  providers: [{ providerId, accountId?, inUse?, usage }] }] }`, windows named for display
  ("Five-hour limit", "Weekly · Fable"); Optimus maps them back to the provider check's names.
  Cloudroom's Director plugin reads usage the same way.
- `bb.sdk.system.usageLimits()` returns every provider's account windows with `usedPercent`
  and `resetsAt` (and `model` for a model-only window) for the server's own machine, and
  `usageLimits({ hostId })` the same for another machine, each with `accountEmail` when known.
- The checkpoint's `host` is the machine the thread will run on.
- `bb.sdk.system.providerStates()` lists the host's providers with `status: 'ready'`.
- `bb.sdk.threads.update({ threadId, providerId, model, idleSessionOnly: true })` switches an idle
  thread's provider and model, and a held message's retry is dispatched with the thread's new
  provider (`requestedExecution` is resolved from the thread at drain).
- `executionSources.providerId` / `.model` is `explicit` when the sender picked them, and
  `initiator` is `user` for a message a person sent.
- `turn.failed` carries `errorInfo.category === 'rate-limit'` and `rateLimits.windows[]` with
  `status` and `resetsAtMs`.
- After `turn.failed` the thread reads `error` or `idle`, not `active`; `threads.retry` with a
  `sendAt` queues the retry and dispatches it through `message.dispatch` at that time.
- Director threads have `originPluginId: 'director'` and Automations threads `'automations'`.
- A stalled turn: `threads.events.list` filtered by `types`, `order: 'desc'`, returns rows with
  `seq` and `createdAt`; `system/provider-turn-watchdog` carries `firedAt` and
  `lastActivityEventSequence`; `item/started` and `item/completed` rows carry `data.item.id`, and
  `afterSeq` lists the rows after one; `client/turn/requested` carries `data.requestId` and
  `data.target.kind`; `threads.stop` on a running turn makes it idle and cancels queued retries;
  `threads.retry` with a `turnRequestId` queues that (stopped) turn again, without one the
  thread's latest, waiting while the thread is still stopping, and answers the `turnRequestId` it
  queued. If it refuses a stopped turn, the governor sends a
  message instead. A stop by `threads.stop` is not reported as a `turn.failed`, or if it is, with
  `interruptionReason: 'manual-stop'`.

The live check (`scripts/validate-live.mjs`) exercises all of these on a real install.
