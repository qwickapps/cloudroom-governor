Optimus sits in front of every thread start in Cloudroom. It spreads work across your provider accounts so each one lasts until it resets, keeps slots free for the Director and emergency work, and moves waiting work to a model with room. No agent has to opt in.

## What you get

- **An account view that reads at a glance.** Each account's week and 5-hour window, with use so far, a forecast and the pace line (day N of the week may use about N/7 of it).
- **Pacing that holds the right work.** Background loops wait first, then subagents, then everything but urgent work. Held work starts again by itself when its account has room.
- **Moves to a model with room.** Held agent work moves to another model (for example Claude Code to Codex) and comes back later. A model you picked yourself is never changed.
- **Model sources.** Optimus works out which account each model is spent on, including models reached through ACP harnesses, local models and free models, so one account's limit never stops the rest.
- **Ask Optimus on every page.** A side panel that answers questions about your accounts and threads, and turns plain requests into changes. Each change waits for your OK and shows its forecast first.
- **Presets and priority.** Four tiers from urgent to low, and presets that pick a lane by what the work needs.
- **History with Undo, and live logs** with filters and paging.

## How it works

Optimus answers Cloudroom's dispatch checkpoint, so it decides when a turn may start. It never cuts short a running turn except at a hard stop. A waiting message shows its reason on its queued card. Usage comes from each provider's own 5-hour and weekly readings where the provider reports them, and from a rolling token budget otherwise. If Optimus itself fails, the message goes ahead.

## Requirements

Cloudroom with plugin SDK 0.6 or later. The Ask panel uses a model of your choice through Cloudroom, which counts against that model's account. Optimus calls no outside service of its own.

## Settings

Open the Optimus page in the sidebar and choose Settings, or the Optimus section in Cloudroom's settings.

## For agents

- `room-cli usage-governor status [--json]`: slots, held threads and usage per account.
- `room-cli usage-governor ask "…"`: ask Optimus a question.
- `room-cli usage-governor propose …` and `undo <id>`: suggest a change, or take one back.
- `room-cli usage-governor logs`, `changes` and `sources`: read the record.
- `room-cli usage-governor priority <thread|self> <0-3>`: change a thread's tier.
- `room-cli usage-governor spawn --provider … --priority … --prompt …`: start a thread at a chosen tier.

## About

Optimus is made by QwickApps, which builds AI-first software with human governance. It is licensed under PolyForm Shield 1.0.0: free to use for anything that does not compete with QwickApps. Its terms of use and privacy policy come with it: Terms and Privacy, in the footer of every Optimus page. Questions? Contact us at https://qwickapps.com/pages/contact
