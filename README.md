# Optimus: the Cloudroom usage governor

![Optimus: keep every agent busy without hitting your usage limits](assets/banner.png)

A Cloudroom plugin that keeps each model's thread count, launch rate and usage under control,
paces every provider account so it lasts until it resets, moves held agent work to other models
that have room, and always leaves room for P0 work. It installs from Cloudroom's Plugins page and adds
an **Optimus** page: an overview, why each thread waits, Ask, presets, settings, history with
undo, and live logs.

Every message that starts a turn passes through Cloudroom's dispatch checkpoint, and the
governor answers it: start now, or wait (with the reason on the message's queued card). No
agent has to cooperate. A provider no policy covers gets one of its own, added by itself, so
every agent, the Director included, is governed.

It is a start gate, not a spending cap: a turn that is already running is not cut short, except
that at a hard stop running P2 and P3 threads are stopped and asked to carry on later, and a turn
that has stalled (no progress for 10 minutes) is stopped and queued again.

## What it does

| | |
|---|---|
| **Concurrency** | `max_concurrent` threads per model policy, of which `reserved_slots` are kept for P0. |
| **Tiers** | P0 Director/emergency, P1 interactive, P2 subagents, P3 loops and automations. |
| **Account usage** | Every provider account's usage windows (5h, weekly, model-only…), read in one call. A policy for one provider uses that account by itself when it reports usage (or the one named in `quota_provider`). Readings out of range or with a reset further out than the window's own length allows are refused, never guessed. Without a reading, a rolling token budget. |
| **Pace line** | From the fleet's route_lead: day N of a weekly window may use N/7 of it, hour N of a 5-hour window N/5, less a 10-point reserve. P2/P3 need 3 points of slack below the line, after a forecast of what running turns will still use; when they have none they wait, and start again by themselves when the next step opens. P1 may use the line and the reserve; P0 up to the hard stop. |
| **Start rate** | `min_launch_interval_ms` between non-P0 starts, stretched up to 4x as slack shrinks. |
| **Daily caps** | P2/P3 stop for the day once an account used 14 points of its weekly window today, and an agent thread once it used 6. |
| **Machines** | Usage is read for each machine threads run on; the same account (by email) on two machines is one account, others are kept apart. A missing or stale reading never stops running work. |
| **Projection** | If a window would be used up before it resets at the current pace, P3 is held; at 125%, P2 too. |
| **Lanes** | Held agent work moves to a policy's `fallbacks` (e.g. Claude Code → Codex) when that lane is eligible, through `threads.update` at a turn boundary, and goes home once home has been eligible for 2 checks and 30 minutes have passed. A thread whose model someone picked (at spawn or by switching it), or a message a person sent, is never moved. |
| **Director** | Governed like everything else: rather than spend a lane's reserve it moves to a lane with room; it uses the reserve only when no lane can take it, and waits when the account is used up. |
| **Hard limits** | P3 pauses at 55%, P2 at 70%, all non-P0 at `1 - reserved_budget_pct` on windows with no pace line and on token budgets; at the hard stop (98% of any window) only P0 starts and running P2/P3 threads are stopped and resume later. |
| **Preemption** | A P0 that finds every slot taken stops the newest P2/P3 thread and takes its slot once it has actually stopped; the stopped thread is then asked to carry on and waits for a slot. P1 is never stopped. |
| **Coverage** | A thread counts against every policy that matches it (e.g. the Hermes provider cap and the Qwen model cap). Each ready provider, and each provider a thread ran on, that no policy covers gets an `auto-<provider>` policy (4 slots). |
| **Rate limits** | A turn that fails on a provider rate limit holds the whole policy until the provider's reset time. |
| **Recovery** | A turn that fails on the network, the provider or an app restart is queued to run again after a backoff (30 s, doubling, at most 3 retries), through the same checkpoint, so it waits for budget and can move lanes. A rate-limited turn comes back when the limit lifts; a full context is compacted first (one retry). A thread that does not start is retried after 2 and then 10 minutes, the second time on another model of its preset. A sign-out, a gone model or an empty monthly quota closes that model until it works again or resets, and a subagent's parent is told once about what Optimus can't fix. Failures a retry can't fix (a prompt too big, billing, bad request), a policy past 12 retries in an hour, and a turn that began before the machine last booted are left for a person, with an event. Your own (P1) threads are left for you unless you allow them. A running turn that makes no progress for 10 minutes (no new items, output or token use, or Cloudroom's own idle watchdog fired) is stopped and queued again through the checkpoint, restating the thread's goal, at most twice per thread in 24 hours; past that, or when it can't be stopped, it is left for a person with a `stall_escalated` event. A turn waiting on your answer, background work or its machine is not stalled, and one with a tool call or command still running gets up to an hour. The Director is always watched: each of its stalls also shows as `director_stalled`. |
| **Outages** | 3 network or provider failures in a row on one provider (all within 10 minutes of the first) mark it down for 5 minutes: its agent work moves to a fallback lane, or waits instead of failing there, and nothing moves onto it. After the pause one turn at a time tries it while the rest wait or move; that try failing sends it back down for twice as long (up to an hour), a turn that ends normally clears it. A message you send is never held for this. Health is per provider, not per model or machine. |
| **The page** | Overview, Threads, Machines (what each Cloudroom machine can run), Presets, Settings, History and Logs. Overview (one sentence on what's running and waiting, each account's week and 5-hour window with use, forecast and pace line, changes waiting for your OK, threads waiting now), Threads (why a thread runs where it does, and what you can do: wait, use another model this time, start now as Urgent, change its preset or priority), Presets, Settings, History and Logs, with Ask Optimus as a panel beside every page and a QwickApps footer with the version. Follows Cloudroom's light or dark theme and fits a phone. |
| **Ask** | A panel on every page (floating button or Cmd/Ctrl+K). A question or a change in your own words, answered by one call to a cheap model you choose (`ask_model`). Optimus decides and applies the change itself and records it in History with Undo; only deleting a lane or a preset waits for your OK. Agents can `ask` and `propose` too, on the same terms. |
| **History and undo** | Every change, from the page, Ask, the terminal or an agent, is logged with who made it and what undoes it. Undo puts things back as they were. |
| **Logs** | Every event, filtered by kind, thread, lane, time and words, paged, and live. |
| **Settings** | The accounts found, where each model source is spent (OpenCode's free models, Anthropic, a custom endpoint…, asked once per source, not per harness), how hard to use each account (Careful, Balanced, Use it all), what to keep back for urgent threads; every lane and setting under Advanced. |
| **Pools** | Every lane on one account shares its budget: Claude Code and a Hermes lane that declares the Claude account (`quota_provider`) see each other's starts. Each start reserves its forecast turn on its account until the turn ends, and a restart keeps the reservations. `upstream: local` marks a model on your own machine. An ACP lane whose account is unknown runs only where it was picked and is never a fallback. |
| **Explain and simulate** | `explain <thread>` says why a thread runs or waits and where it could move; `simulate --change <json>` shows what a change would start, hold or stop, without applying it. |
| **Presets** | Super Smart, Smart, Average and Lightweight (examples to edit): an ordered list of models with an effort and needs. A thread with a preset runs on the first of its models with room, never steps down unless the preset says so, and a model someone picked always wins. Priority is separate. |
| **Hermes** | The governor picks the model of Hermes threads with a preset; Hermes child calls take budget with `reserve` and `release` (docs/HERMES.md). |
| **CLI** | `room-cli usage-governor status|pools|explain|simulate|ask|logs|changes|propose|undo|preset|thread-preset|models|model tag|reserve|release|policy|settings|priority|spawn|cleanup`. |

How a thread's tier is chosen, first match wins:

1. `priority` in the thread's usage-governor plugin metadata (P0 only with `trust_metadata_p0`).
2. Started by a plugin in `p0_origin_plugins` (default `director`): P0.
3. Started by a plugin in `p3_origin_plugins` (default `automations`): P3.
4. Has a parent thread: `subagent_priority` (default P2).
5. Anything else: `default_priority` (default P1).

A message typed in the composer always counts as at least P1. You can change any thread's tier on
the Threads page or with `room-cli usage-governor priority`.

Policies a new install starts with (edit them to match your plans):

| id | provider / model | slots (P0) | budget | pacing |
|---|---|---|---|---|
| `claude-code` | `claude-code` / any, falls back to `codex` | 6 (1) | account usage (fallback 1.5M per 5 h) | 5 s |
| `codex` | `codex` / any, falls back to `claude-code` | 8 (2) | account usage (fallback 2.5M per 5 h) | 4 s |

Every other provider Cloudroom has (a harness such as OpenCode or Hermes, a local model server)
gets a policy of its own the first time Optimus sees it, so nothing runs ungoverned. Settings asks
where each harness's models are spent (an account, your own machine, a free tier or an API key).

Policy, setting and P0 changes are refused from inside a thread, so agents can't raise their own
tier or loosen limits by accident; you make them from the Optimus page or a terminal.

## Does it work?

`test/replay` runs a week of fleet work (six agent leads on Claude Code, two loops on Codex, the
Director, a person) through the real governor against accounts with 5-hour and weekly windows,
where demand is about four times what Claude Code can carry:

| | work done | lost | refused | Claude week | Codex week | Director's longest wait |
|---|---|---|---|---|---|---|
| no governor | 3986 | 181 | 13615 | full on day 4 | full on day 6.5 | 3 days |
| slots and hard stop (0.2) | 2686 | 0 | 0 | 83% | 52% | 5 min |
| adaptive pacing | 3646 | 0 | 0 | 89% at reset | 87% at reset | 5 min |
| pacing + a local lane | 9082 | 0 | 0 | 89% | 87% | 5 min |

Work is 5-minute steps of finished turns. With pacing no window ever reaches its limit, and the
leads (P2) get twice the work they get with no governor, where the loops flood Codex and Claude
is shut for three days. See [docs/TESTING.md](docs/TESTING.md).

## Docs

- [docs/INSTALL.md](docs/INSTALL.md): install, first setup, live check, uninstall
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how it works, data, and what's assumed about Cloudroom
- [docs/TESTING.md](docs/TESTING.md): unit, plugin, page and live tests
- [docs/DEVIATIONS.md](docs/DEVIATIONS.md): where this differs from the spec, and why
- [docs/SPEC.md](docs/SPEC.md): the original spec

## Develop

Node 22.12 or later.

```bash
npm ci
npm run typecheck
npm run lint
npm test
```

---

## Install, support and licence

Install Optimus from Cloudroom's **Plugins** page, or add `https://github.com/qwickapps/cloudroom-governor`
there ([docs/INSTALL.md](docs/INSTALL.md) has the steps and a first-setup checklist). Questions and bugs go to
[GitHub issues](https://github.com/qwickapps/cloudroom-governor/issues); [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
explains how it decides, and [CHANGELOG.md](CHANGELOG.md) lists what changed.

Optimus is made by [QwickApps](https://qwickapps.com) and licensed under the
[PolyForm Shield License 1.0.0](LICENSE-POLYFORM-SHIELD.txt): use it and change it for any purpose that does not
compete with Optimus. © 2026 QwickApps · Raajkumar Enterprises, LLC.
