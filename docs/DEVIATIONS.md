# Deviations from the spec

The spec ([SPEC.md](SPEC.md)) was the starting point. This page lists where the implementation
differs from it and why. Tests that cover a point are named in brackets.

## The big one: a native Cloudroom plugin, not a queue beside it

The spec has agents call `room-cli governor enqueue …` and a daemon that spawns threads from a
queue. Cloudroom's plugin SDK (open source, 0.6.x) offers something better: a
`message.dispatch` checkpoint that every message passes through before a turn starts. The
governor answers that checkpoint, so:

- **Every thread start is governed**, including threads people start in the app, subagents the
  agent spawns itself and Automations runs. The spec only governed work that went through
  `enqueue`.
- **No queue of prompts.** A held message stays in Cloudroom's own queue, shows the reason on its
  card, and the user can still send it now or cancel it there.
- **No daemon or own web server.** The control loop is a plugin background service, the dashboard
  and settings are pages inside Cloudroom, and the CLI is `room-cli usage-governor …`.
- **Install is from the Plugins page.**

Because of this, `enqueue`, `cancel`, spawn retries and crash recovery of in-flight spawns are
gone: Cloudroom owns the message. `room-cli usage-governor spawn` remains for starting a thread
at a chosen tier.

## Bugs fixed in the spec's scheduling logic

1. **The P0 reserve stayed closed even while a P0 held it.** The spec refused non-P0 work
   whenever free slots were at or below `reserved_slots`. With 1 P0 and 2 P2 running on a 4-slot
   model the last slot is a shared one, but the spec still refused it. The reserve is now counted
   against non-P0 threads only: non-P0 work may start while `non-P0 running < max - reserved`.
   *[admission: does not count running P0 threads against the shared slots]*
2. **Preemption could happen for nothing.** The spec preempted before checking the budget, so at
   the hard stop it stopped a P2 and then started nothing. Preemption now happens only when the P0
   could actually start. *[admission: stops everything at the hard stop…]*
3. **A preempted slot could be taken by someone else.** The spec released the victim's lease at
   once, so any waiting thread could grab the slot before the P0. The slot now stays counted
   (`preempting`) until the stopped thread is idle, and goes to the P0.
   *[spec 7.6: the waiting P2 never takes the freed slot ahead of the P0]*
4. **One P0 could stop several threads.** Re-asking while a stop was in flight preempted again.
   A stop in flight for a P0 is now remembered. *[spec 7.6: asking again while the stop is in
   flight does not stop another thread]*
5. **Pacing state lived in memory**, reset on restart. It is now in `model_state`.
6. **Held work lost its place.** Ties within a tier now go to the thread held longest, and a
   thread that a better one is waiting behind is held. *[starts held threads in tier order, then
   oldest first]*
7. **Token counts did two jobs.** `estimated_tokens` was used as "cumulative tokens already
   recorded". It is now `tokens_seen`; only increases are recorded.
8. **A blip released everything.** A thread missing from one check was released at once. Missing
   or newly idle threads now get `missing_grace_ms` (default 30 s). *[tick: frees the slot of a
   thread that no longer exists]*
9. **A preempted thread that never stops** would hold its slot forever. After
   `preempt_timeout_ms` the slot is freed and the thread is asked to resume later. *[gives up on a
   preempted thread that will not stop]*
10. **Any role could claim P0.** A P0 from thread metadata now counts only with
    `trust_metadata_p0`, because any agent can write metadata. Director and emergency are the only
    P0 roles. *[classify: honours metadata tiers but not a self-declared P0 unless trusted]*

## Other design changes

- **Tier from where the thread came from.** Director threads are P0, Automations threads P3,
  subagents P2, everything else P1; a composer message is at least P1. All configurable.
- **Provider rate limits** hold the policy until the provider's reset time (from `turn.failed`).
- **Tier thresholds are per policy** (spec: fixed 55%, 70%, 98%), validated so that
  P3 ≤ P2 ≤ shared ceiling ≤ hard stop.
- **Policies match by provider and model pattern**, most specific first, instead of one model id.
  Seeds: `local-qwen` (any provider, `*qwen*`), `claude-code`, `codex`, `hermes`
  (`acp-hermes-agent`).
- **Fail open.** If the governor errors while deciding, the message proceeds and the error is
  logged. A bug in the governor must not stall the fleet.
- **Housekeeping.** Ledger rows older than the longest window, and events and thread records older
  than `retention_days`, are pruned hourly.

## Review of 0.2.0 (PR #1)

Fixed after Raaj's review; each has a test in `test/core/review-fixes.test.ts` or the plugin tests.

1. Lifetime token usage was charged to the window on first sight (and after pruning). A baseline
   is now taken at admission; the 0.2.0 ledger is cleared on upgrade.
2. The budget was raw tokens. It now comes from the account's 5h and weekly usage when the
   provider reports it, with a pace forecast; token budgets weight cached input.
3. A failed resume was lost. It is now kept and retried until sent.
4. A failed stop freed the slot after a timeout, letting one more thread run. The slot now stays
   counted until the thread has stopped; the stop is asked again.
5. Any agent could make itself P0 or change policies through the CLI. Refused from a thread now.
6. Providers with no policy ran unlimited, silently, and a Qwen model under the Hermes agent
   skipped the Qwen cap. Threads now count against every matching policy, and uncovered providers
   are listed.
7. Hand-set tiers expired with retention. They no longer do.
8. A restarted counter lost usage, and usage after a model switch went to the old policy.
9. The hard stop held P0 and did nothing about running work. Now only P0 starts at the hard stop
   and running P2/P3 threads are stopped and resume later.
10. Rate-limit holds took the first window's reset. They now use the blocked window's (the latest
    of several).

What the plugin assumes about Cloudroom's behaviour is listed in
[ARCHITECTURE.md](ARCHITECTURE.md#whats-assumed-about-cloudroom).
