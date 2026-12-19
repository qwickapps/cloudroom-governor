# Hermes and the governor

Hermes runs as ACP lanes in Cloudroom (`acp-hermes-*`). Two things keep its spend inside the
same budgets as everything else, so the fleet has one owner of model choice.

## 1. Hermes threads (option A)

Give a Hermes thread a preset (`spawn --preset`, `thread-preset`, or `default_preset`). The
governor then picks its model per turn from the preset, like any thread, and moves it with
`threads.update` at a turn boundary. Keep Hermes's own fallback off (`fallback_providers: []`,
as hermes-sdlc's `setup-roles.py` already sets it), so nothing else switches models.

Tell the governor which account each Hermes lane spends, or it is unverified (it runs only where
it was picked and is never a fallback): a policy for the Claude models with
`quota_provider claude-code`, one for the Codex models with `quota_provider codex`, and the Qwen
models by a policy for them with `upstream local` (or mark their source local under *Model sources* in Settings).

## 2. Child calls (option C)

A Hermes role's paid child call never passes Cloudroom's checkpoint, so it asks first:

```bash
# Before the call: exit code 0 and JSON with an id, or 75 and JSON with the reason and retryAt.
room-cli usage-governor reserve --pool claude-code --minutes 5 --holder hermes:coder
# After it, whatever happened:
room-cli usage-governor release <id>
```

`--pool` is the account as `room-cli usage-governor pools` lists it. A reservation that is never
released lapses after twice its minutes. On 75, the role waits until `retryAt` or uses a local
model; it does not pick another paid model itself. If the governor can't be reached, paid child
calls wait and local ones run.

This replaces role-guard's `pacing.py` for paid models. Changing hermes-sdlc to call it is a
separate change in that repository.
