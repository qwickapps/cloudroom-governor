# Changelog

## Unreleased

Recovery from failed turns.

- A turn that fails on the network, the provider or an app restart is retried by itself with
  `threads.retry` after a backoff (30 s, doubling, ±20% jitter, at most 3 retries). The retry
  goes through the checkpoint, so it waits for budget and can move to a fallback lane.
- A rate-limited turn is retried once the provider's limit lifts (it used to stay failed).
- A full context window is compacted, then retried once.
- Left for a person, with a `recovery_escalated` event: failures a retry can't fix (auth,
  billing, bad request ...), a turn past its retry cap, a policy past 12 retries in an hour, a
  turn that began before the machine last booted, and a retry that can't be queued.
- A person's own (P1) threads are not retried unless `recovery_retry_interactive` is on.
- Settings: `recovery_enabled`, `recovery_max_attempts`, `recovery_backoff_ms`,
  `recovery_backoff_max_ms`, `recovery_storm_limit`, `recovery_retry_interactive`.
- Provider outages: 3 network or provider failures in a row on one provider (connection failed,
  stream cut, overloaded, or HTTP 5xx/408; not output-limit or internal errors), all within 10
  minutes of the first, mark it down for 5 minutes. Its agent work moves to a fallback lane or
  waits rather than failing there, and no work moves onto it. After the pause one turn at a time
  tries it while other agent work keeps waiting (about 30 s at a time) or moves; that try failing
  doubles the pause (up to an hour), a normal turn clears it. Long after a pause, failures count
  from scratch. A person's own message is never held. Health is per provider, not per model or
  machine. Settings: `outage_failures`, `outage_window_ms`, `outage_cooldown_ms`,
  `outage_cooldown_max_ms` (at least `outage_cooldown_ms`).

Stalled turns and the Director.

- A running turn with no progress for 10 minutes (no new items, output or token use), or one
  Cloudroom's idle watchdog fired on with nothing since, is stopped and queued again with
  `threads.retry` through the checkpoint, its reason restating the thread's goal. If Cloudroom
  won't queue it, the thread is sent a message to carry on instead.
- A turn waiting on a person's answer, background agents or commands, or its machine is not
  counted as stalled.
- At most 2 restarts per thread in 24 hours, and retries and restarts share the hourly storm
  limit per policy. Past them, or when the turn can't be stopped twice, a `stall_escalated` event
  and the turn is left for a person.
- The Director is always watched and restarted (P1 threads only with
  `recovery_retry_interactive`); each of its stalls also gets a `director_stalled` event.

Recovery replay.

- A replay suite for recovery (`test/replay/recovery-replay.test.ts`, with `RecoveryWorld` in
  `sim.ts`): a blip storm on 20 threads with repeated `turn.failed` events, a provider outage and
  its recovery, stalled turns among quiet ones that are working, recovery paths that meet (a
  restart and Cloudroom's own idle stop, a person's stop, a rate limit), and a seeded mixed day.
  After every step it checks slots against caps, leases against running turns, the breaker, single
  retries, the storm limit, and events against `recovery_attempts`.
- Fix: a failed turn's retry now counts stall restarts, as well as retries, against the hourly
  storm limit (the replay found the two together could pass it). Its escalation reads
  "N retries and restarts on ... in the last hour".
- A turn stopped on purpose (`manual-stop`) is no longer retried as a failure.
- The stalled turn's slot is freed at the stop, so its restart goes through admission and gets a
  lease and stall check of its own; the stopped turn's late idle no longer frees the restarted
  turn's slot.
- A turn with a tool call or command still open (an `item/started` with no `item/completed`) is
  waiting on it: it counts as stalled only after `stall_open_item_ms` (60 min).
- The restart names the stalled turn's own request (`turnRequestId`, from its
  `client/turn/requested` event) and records the turn Cloudroom queued; without one, Cloudroom
  picks and the attempt says so.
- Cloudroom's watchdog only counts when it fired after the newest progress the governor saw.
- Cloudroom's own idle stop (`provider-turn-idle`) is not retried when the governor restarted
  that thread's stall in the last 5 minutes; otherwise it is retried as a `stall` failure.
- A stall left `pending` for 5 minutes is handled again; a person's own stalled thread gets a
  `stall_left` event.
- Settings: `stall_enabled`, `stall_after_ms`, `stall_max_restarts`, `stall_open_item_ms`. Stalls
  are recorded in `recovery_attempts` (no migration).

## 0.4.0 (unreleased)

Pools and reservations: one budget per upstream account, whatever lane its work comes through.

- Every lane on an account draws on one pool: a start through Claude Code and one through a
  Hermes lane that declares the Claude account (`quota_provider`) see each other's forecast.
- Reservations: admitting a start reserves its slots and its forecast turn on every account pool
  it draws on, in the same step. The reservation shrinks as the turn runs (never below a quarter
  of a turn), is released when the turn ends, fails or is stopped, is kept across restarts, and a
  stray one is cleared on the next check. This replaces the per-lane "running / 2 + 1" forecast.
- `upstream`: `local` marks a policy for a model on a machine of yours (the seeded `local-qwen`
  is marked on upgrade). An ACP lane with neither an account nor `local` is unverified: it runs
  where it was picked, is never a fallback target, and shows "account unknown" on the dashboard.
  The seeded `hermes` policy is unverified until you set its account or mark it local.
- Read-only views: `pools` (each account and the lanes on it), `explain <thread>` (why it runs or
  waits, what it counts against, where it could move) and `simulate --change <json>` (what a
  settings or policy change would start, hold or stop, applied in a transaction that is always
  rolled back). Each is a CLI command and an rpc for the pages to come.
- Held messages store when they are asked again, for `explain`.

## 0.3.0 (unreleased)

Adaptive pacing from the fleet's lane router, inside the governor's queue.

- Every provider account's usage windows are read in one call; a policy for one provider uses
  its account by itself when it reports usage. Readings out of range, or resetting more than 8
  days out, are refused.
- Pace line per window (day N of a week allows N/7, hour N of a 5-hour window N/5, less a
  10-point reserve). P2/P3 need 3 points of slack after a forecast of what running work will
  still use; held work gets `sendAt` at the step that opens and starts again by itself. P1 may
  use the line and the reserve. Starts slow down up to 4x as slack shrinks. The fixed 55/70/80%
  thresholds now apply only to token budgets and windows of unknown length.
- Daily caps: 14 points of an account's week per day for P2/P3, 6 per agent thread.
- Lanes: a policy's `fallbacks` (seeded Claude Code ↔ Codex). Held agent work moves to the
  eligible lane with the most slack per day, with `threads.update` at a turn boundary, and goes
  home after 2 checks and 30 minutes. Picked models and messages a person sent are never moved.
- The Director is governed: it moves rather than spend a lane's reserve, and waits when a window
  is used up (`p0_stop_pct`).
- Policies added by themselves for ready providers nothing covers (`auto-<provider>`).
- Operator switches: `hold_new_work`, `pace_line_enabled`, `reroute_enabled`, `auto_policies`.
- Rate-limit hold without a reset time: 30 minutes (was 1).
- Dashboard and `status` show the pace line, today's use, moved threads and automatic policies.
- Replay tests: a week of fleet work with no governor, 0.2's limits, and adaptive pacing.

Fixes from the review of 719a111:

- A picked provider or model (a spawn-time pick included) pins the thread for its whole life.
- A thread switched by hand after a move keeps that choice; the old home is forgotten.
- A held thread holds up only threads that count against the same policy, and only when it
  could start itself; order among threads that can start is unchanged, also under secondary
  policies.
- A missing or stale usage reading never stops running work or moves it; new work follows the
  token budget, and the state shows on cards, the dashboard and in events.
- Usage is read per machine; accounts are told apart by their email. Daily caps count only the
  weekly window.
- Decisions run one at a time, so starts arriving together can't both pass a cap.

## 0.2.1 (unreleased)

Fixes from the review of PR #1.

- Token budgets charge only usage after a thread is first admitted (a baseline is taken at
  admission); earlier, lifetime usage was charged at once. The ledger written by 0.2.0 is cleared
  on upgrade. Cached input counts at `cache_read_weight` (default 0.1). A counter that restarts
  counts from zero again; after a model switch usage goes to the new policy.
- Budgets come from the provider account's 5h and weekly usage (`quota_provider`, read with
  `bb.sdk.system.usageLimits`), so usage outside governed threads counts. The stricter window
  wins. A pace forecast holds P3, then P2, when a window would be used up before it resets.
  Unreadable or stale account usage falls back to the token budget, shown on the dashboard.
- A preempted thread keeps its slot until it has actually stopped; the stop is asked again,
  never timed out into an extra running thread. A resume that fails to send is retried.
- At the hard stop only P0 starts, and running P2/P3 threads are stopped and resume later.
- A thread counts against every matching policy; providers no policy covers are listed.
- Rate-limit holds use the blocked window's reset (the latest, if several).
- Hand-set tiers no longer expire.
- Pace forecast and recovery adopted from the fleet's usage gate: thinned EWMA projection to the
  reset, a projection latch (hold at 100%, release after 3 readings under 90%), budget-level
  hysteresis, and big drops within a window believed only after 3 matching readings. A new
  window clears the pace hold.
- Model-only usage windows (e.g. "7d fable") count only for policies aimed at that model.
- Threads started since the last account reading reserve 2 points each (`inflight_reserve`).
- P0, policy and setting changes are refused from inside a thread.

## 0.2.0 (unreleased)

Rebuilt as a native Cloudroom plugin (`room-plugin-usage-governor`), installed from the Plugins page.

- Governs every thread start through Cloudroom's `message.dispatch` checkpoint: per-model
  concurrency caps with slots kept for P0, launch pacing, rolling-window budget tiers, P0
  preemption of P2/P3 with automatic resume, and provider rate-limit holds.
- Tiers from where a thread came from (Director P0, Automations P3, subagents P2, others P1),
  thread metadata, or set by hand.
- Usage governor page inside Cloudroom: dashboard (slots, budgets, burn rate, running and held
  threads, events) and settings (policies and global options).
- `room-cli usage-governor status|policy|settings|priority|spawn|cleanup`.
- Agent skill and plugin overview.
- Core, plugin (SDK fake host) and page tests, including the spec 7.6 scenario; a live check
  script for a real install.

## 0.1.0

Standalone daemon, CLI and local web UI driving `room-cli`. Replaced by 0.2.0.
