# Cloudroom usage governor

A Cloudroom plugin that keeps each model's thread count, launch rate and token budget under
control, and always leaves room for P0 work. It installs from Cloudroom's Plugins page and adds
a **Usage governor** page with a dashboard and settings.

Every message that starts a turn passes through Cloudroom's dispatch checkpoint, and the
governor answers it: start now, or wait (with the reason on the message's queued card). No
agent has to cooperate, and threads no policy matches run as before (the dashboard lists them).

It is a start gate, not a spending cap: a turn that is already running is not cut short, except
that at a hard stop running P2 and P3 threads are stopped and asked to carry on later.

## What it does

| | |
|---|---|
| **Concurrency** | `max_concurrent` threads per model policy, of which `reserved_slots` are kept for P0. |
| **Tiers** | P0 Director/emergency, P1 interactive, P2 subagents, P3 loops and automations. |
| **Pacing** | `min_launch_interval_ms` between non-P0 starts on one policy. |
| **Budget** | From the provider account's own usage windows (5h, weekly…) when the provider reports them (`quota_provider`, seeded for Claude Code and Codex); the stricter window wins. Otherwise a rolling token budget, with cached input weighted by `cache_read_weight`. P3 pauses at 55%, P2 at 70%, all non-P0 at `1 - reserved_budget_pct`; at the hard stop (98%) only P0 starts and running P2/P3 threads are stopped and resume later. |
| **Pace** | If a usage window would be used up before it resets at the current pace, P3 is held; if well before (in under half the time left), P2 too. |
| **Preemption** | A P0 that finds every slot taken stops the newest P2/P3 thread and takes its slot once it has actually stopped; the stopped thread is then asked to carry on and waits for a slot. P1 is never stopped. |
| **Coverage** | A thread counts against every policy that matches it (e.g. the Hermes provider cap and the Qwen model cap). Providers no policy fully covers are listed as "not governed". |
| **Rate limits** | A turn that fails on a provider rate limit holds the whole policy until the provider's reset time. |
| **Dashboard** | Slots by tier, held threads by tier, budget bar with tier markers, burn rate, time to the hard stop, usage sparkline, running/held tables (change a tier inline), recent events. |
| **Settings** | Edit, add and delete policies; global options (preemption, resume message, which plugins count as P0/P3, tick interval, retention…). |
| **CLI** | `room-cli usage-governor status|policy|settings|priority|spawn|cleanup`. |

How a thread's tier is chosen, first match wins:

1. `priority` in the thread's usage-governor plugin metadata (P0 only with `trust_metadata_p0`).
2. Started by a plugin in `p0_origin_plugins` (default `director`): P0.
3. Started by a plugin in `p3_origin_plugins` (default `automations`): P3.
4. Has a parent thread: `subagent_priority` (default P2).
5. Anything else: `default_priority` (default P1).

A message typed in the composer always counts as at least P1. You can change any thread's tier on
the dashboard or with `room-cli usage-governor priority`.

Seeded policies (from the spec, edit them to match your setup):

| id | provider / model | slots (P0) | budget | pacing |
|---|---|---|---|---|
| `local-qwen` | any / `*qwen*` | 4 (1) | 2M tokens per 1 h | 2 s |
| `claude-code` | `claude-code` / any | 6 (1) | account usage (fallback 1.5M per 5 h) | 5 s |
| `codex` | `codex` / any | 8 (2) | account usage (fallback 2.5M per 5 h) | 4 s |
| `hermes` | `acp-hermes-agent` / any | 12 (2) | 5M tokens per 1 h | 1.5 s |

Policy, setting and P0 changes are refused from inside a thread, so agents can't raise their own
tier or loosen limits by accident; you make them from the Usage governor page or a terminal.

## Install

See [docs/INSTALL.md](docs/INSTALL.md). In short: Cloudroom → Plugins → Add plugin →
`https://github.com/qwickapps/cloudroom-governor`, then approve.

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
