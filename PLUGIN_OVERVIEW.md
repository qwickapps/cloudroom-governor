Keep each model's thread count, launch rate and usage under control, pace every provider account so it lasts until it resets, and keep work moving on other models when one account is at its limit. Every thread start passes through the governor, so no agent, the Director included, has to opt in.

## What you get

- A cap on concurrent threads per model, with slots kept free for P0 (Director and emergency) work.
- Four tiers: P0 director/emergency, P1 interactive, P2 subagents, P3 loops and automations.
- Pacing between launches on the same model.
- A budget per model from the provider account's own 5h and weekly usage where it is reported, otherwise a rolling token budget. P3 pauses first, then P2, then all non-P0 work; at the hard stop only P0 starts.
- A pace line for each account window (day N of the week may use about N/7 of it), with a forecast of running work: background work waits when an account is at its line and starts again by itself when the line opens. Starts slow down as an account nears its line.
- Daily caps per account and per agent thread.
- Held agent work moves to another model with room (for example Claude Code to Codex) and back home later. A model you picked is never changed.
- The Director is governed too: it moves to a model with room rather than spend the reserve.
- Providers no policy covers get a policy by themselves.
- A pace forecast that holds P3, then P2, when a usage window would run out before it resets.
- When a P0 thread finds every slot taken, the newest P2 or P3 thread is stopped and asked to carry on once a slot frees.
- A hold on the whole model after a provider rate limit, until the provider's reset time.
- An overview of each account's week and 5-hour window, with use, forecast and pace line, and what is running and waiting.
- Why each thread waits, and what you can do about it.
- Ask: questions and changes in your own words; a change waits for your OK with its forecast.
- Presets, settings, a history of every change with Undo, and live logs with filters and paging.

## How it works

The plugin answers Cloudroom's message dispatch checkpoint, so it decides when a turn may start; it does not cut short a running turn except at a hard stop. A message that starts a turn either proceeds or waits, and a waiting message shows the reason on its queued card. The plugin asks Cloudroom to re-check held messages whenever a slot frees. Providers no policy covers get one added automatically, unless you turn that off. If the governor itself fails, the message proceeds.

## Settings

Open the Optimus page and choose Settings, or the Optimus section in Cloudroom's settings.

## CLI

- `room-cli usage-governor status [--json]`: slots, held threads and budget use per model.
- `room-cli usage-governor policy list|show|set|delete`: manage model policies.
- `room-cli usage-governor settings get|set`: global settings.
- `room-cli usage-governor priority <thread|self> <0-3>`: change a thread's tier from its next start.
- `room-cli usage-governor spawn --provider … --priority … --prompt …`: start a thread at a chosen tier.
- `room-cli usage-governor cleanup --tag …`: stop and archive threads started with `spawn --tag`.
