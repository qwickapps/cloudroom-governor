# Changelog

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
