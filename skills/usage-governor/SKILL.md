---
name: usage-governor
description: How the usage governor holds, paces and moves threads, and the `room-cli usage-governor` commands to check capacity, change a thread's tier, or start a thread at a chosen tier. Use when a message is held by the usage governor, when your thread was moved to another model, before starting many subagents, or when asked about model capacity, account usage or token budgets.
---

# Optimus (usage governor)

Every message that starts a turn passes through the usage governor. It decides per model
whether the thread may start now. You do not need to ask it for permission; just start threads
as usual. A held message shows "Optimus: <reason>" on its queued card and starts on its
own when a slot frees or the account's pace line opens.

Each provider account is paced through its week (and each 5-hour window through its hours): day
N may use about N/7 of the week. When an account is at its line, your thread may be moved to
another model that has room (for example Claude Code to Codex) before its next turn, and moved
back later. Carry on as before; the thread's history comes with it. A model you or the user
picked for a message is never changed.

## Tiers

- **P0**: Director and emergency work. Can use the slots kept for P0 and can stop a P2 or P3
  thread to get a slot.
- **P1**: threads a person started or typed into. Never stopped by the governor.
- **P2**: subagents (threads with a parent).
- **P3**: loops and automations. Paused first when a budget fills.

A thread's tier is set the first time the governor sees it. A message typed in the composer
counts as at least P1.

## Commands

```bash
room-cli usage-governor status            # slots, held threads, budget per model
room-cli usage-governor status --json
room-cli usage-governor explain self      # why this thread waits, and where it could run
room-cli usage-governor preset list       # presets and the models each allows
room-cli usage-governor thread-preset self lightweight   # let the governor pick a lighter model
room-cli usage-governor pools             # each account and the lanes that draw on it
room-cli usage-governor simulate --change '{"policies":[{"id":"codex","max_concurrent":10}]}'
                                          # what a change would do; nothing is applied
room-cli usage-governor ask "why is the billing review waiting?"   # ask Optimus in plain words
room-cli usage-governor logs --thread self --group waits,moves      # what happened to this thread
room-cli usage-governor propose --title "Docs work on the local model first" \
  --ops '[{"kind":"preset","input":{"id":"lightweight","lanes":"<harness>:<local model>, claude-code:claude-haiku-5-5"}}]' \
  --why "Saves Claude's week; docs threads may wait a little when the local model is busy"
                                          # a change that waits on the Optimus page for the user's OK
room-cli usage-governor changes --status proposed                   # changes waiting for the OK
room-cli usage-governor sources           # where each harness model is spent (account, local, free, api)
room-cli usage-governor priority self 3   # mark this thread as background loop work
room-cli usage-governor spawn --preset smart --priority 2 --prompt "…"  # picks a lane with room or gives a retry time without creating a thread
room-cli usage-governor spawn --provider opencode --model <model> --priority 2 \
  --parent-self --title "Worker 1" --prompt "…"
```

A preset says how capable your model must be; priority says who goes first. They are separate.
If the user or your parent picked your model, it is never changed. From inside a thread you can
move yourself to a less capable preset, not a more capable one.

`priority` takes effect from the thread's next start. From inside a thread you can only lower
your own tier (a higher number). P0, other threads' tiers, policies and settings are for the user,
from the Optimus page or a terminal; those commands are refused from a thread.

## Good practice

- Check `status` before fanning out many subagents on one model. If the shared slots are full,
  start fewer and reuse threads.
- Mark long-running or repetitive work as P3 so it yields to everything else.
- If your thread was stopped and asked to carry on, continue from where you were; nothing was
  lost.
- Do not change policies or settings unless the user asked you to. To show the user what a
  change would do first, run `simulate`; it applies nothing.
- When you think a change would help, `propose` it with a plain title and one sentence on the
  trade-off. It is forecast and waits on the Optimus page; only the user applies it, and every
  applied change can be undone from History. `ask` with a request in words also only proposes.

Per-account pacing (CLI only):
`room-cli usage-governor settings set account_pace '{"codex":{"ahead":true,"keep_pct":20},"claude-code":{"ahead":false,"keep_pct":10}}'`
lets Codex run ahead of its pace line while keeping 20% of every window for emergencies;
Claude follows its line with a 10% reserve. `keep_pct` must be a whole number from 0 to 50.
`settings get account_pace` and `changes` describe these choices in plain words.
Set `account_pace` to `{}` to restore global pacing for every account. Entries replace the whole map.

Conversation size: starts and model moves check the whole conversation plus the new input
(estimated at one token per four characters). Models too small are skipped without cutting
or compacting text. Pi's `qwickapps/macstudio/qwen4` prompt limit is 131000 tokens; other
limits use model listings or known family limits. Unknown limits are learned from refusals.
A fitting model that is busy waits with its reset time, or a check time when release is unknown.
If every allowed model is too small, the parent hears once to start a fresh helper with a short
brief. `logs --find context_give_up` finds these give-ups; their event timestamps support daily
counts. Refusal sizes are internal numeric facts in existing storage, not extra settings.
