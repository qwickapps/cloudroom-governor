# Installing on a live Cloudroom

This is the checklist for Maestro, or whoever installs the governor on the machine that runs the
Cloudroom backend. Run every step as the same OS user that runs Cloudroom, so `room-cli` talks to
the same backend (`127.0.0.1:39886`).

Steps 1 to 4 change nothing in Cloudroom. Step 5 starts 6 short threads and stops them again.
Steps 6 to 8 make the governor live for agents.

## 1. Get the code and build

```bash
git clone https://github.com/qwickapps/cloudroom-governor.git ~/cloudroom-governor
cd ~/cloudroom-governor
npm ci            # also builds (prepare script); needs Node 22.12+ and a C toolchain only if
                  # better-sqlite3 has no prebuilt binary for your platform
npm test          # unit tests, ~2 s
npm run test:e2e  # end-to-end against the fake room-cli, ~30 s
npm link          # puts `cloudroom-governor` on PATH (or call node dist/cli/main.js)
```

## 2. Check room-cli

```bash
cloudroom-governor doctor
```

Every line should read `ok`. For each `NO`, adjust a setting, re-run `doctor`, and note the change
in the PR or in `docs/DEVIATIONS.md`:

| `NO` on | Fix |
| --- | --- |
| `spawn --json (assumed)` | `cloudroom-governor settings set use_json_flag false`. Then `doctor`'s `thread list parses` must still be `ok`. If `thread list` has no JSON mode, stop and report it: the reconciler needs structured output. |
| `spawn --parent (assumed)` | Find the parent flag in `room-cli thread spawn --help`, then `settings set parent_flag <flag>`. If there's none, `settings set parent_flag ""` |
| `thread stop (assumed)` | Find the stop or interrupt command in `room-cli thread --help`, then `settings set stop_args '["thread","<verb>","{id}"]'`. Without one, P0 can't preempt: `settings set preemption_enabled false` |
| `thread list reports token usage` | Budgets only fill from `cloudroom-governor usage record`. Note it; the caps, reserve and pacing still work. |

Also run `room-cli thread list --json | head -c 2000` once and compare the status names with
`cloudroom-governor settings get terminal_statuses`. A thread whose status is in that list frees
its slot.

## 3. Map the policies to real models

The seed policies use the spec's model ids. Point each at what room-cli actually accepts:

```bash
room-cli provider models opencode      # documented command; lists models for a provider
cloudroom-governor policy set local/qwen4-35b-a3b --provider opencode --cli-model <exact model value>
cloudroom-governor policy set anthropic/claude-opus-4-6 --provider claude --cli-model <value>
cloudroom-governor policy set openai/codex --provider codex --cli-model <value>
cloudroom-governor policy set hermes/default --provider hermes --cli-model <value>
cloudroom-governor policy list
```

Disable any you don't use (`--enabled false`), or adjust caps and budgets in the settings view later.

## 4. Start the daemon

Try it in the foreground first:

```bash
cloudroom-governor daemon
# [usage-governor] dashboard http://127.0.0.1:39890/dashboard · settings http://127.0.0.1:39890/settings
```

Open the dashboard. The header should read `room-cli ok`. Then run it as a service, either
`deploy/dev.qwickapps.cloudroom-governor.plist` (macOS launchd) or
`deploy/cloudroom-governor.service` (Linux systemd). Instructions are at the top of each file. Make
sure the service's PATH includes the folder `room-cli` is in.

Optional: `GOVERNOR_API_TOKEN=<random>` in the service environment requires a bearer token on
`/api/*`. Pages then prompt for it once per tab.

## 5. Live test (spec Section 7, step 6)

```bash
npm run validate:live -- --project <project id> --provider opencode --model <qwen model value>
```

This uses a temporary state directory and a `validate/spec7` policy (4 slots, 1 reserved), so it
doesn't touch the governor installed in step 4. Its 6 threads each get a prompt asking them to
reply "OK" and stop, but they do occupy the model while they run, so pick a quiet moment. The run:

1. queues 4 P2s, and checks that 3 run and the 4th waits while the reserved slot stays free;
2. queues 2 P0s, and checks that the first takes the reserved slot and the second preempts the newest P2;
3. samples `/api/status` every 200 ms throughout: never more than 4 running, never more than 3 P2;
4. stops every thread it started and prints `PASS: all 10 checks passed`, or which check failed.

The same run can go through GitHub Actions ("Live validation (real Cloudroom)") on a self-hosted
runner on that machine.

## 6. Install the agent skill

Copy `skills/usage-governor/SKILL.md` wherever Cloudroom loads skills for the Director and the
workers. Cloudroom's public docs don't say where that is, so check your install (Settings → Agents,
or the harness's own skills folder, such as `~/.claude/skills/usage-governor/SKILL.md` for Claude
Code). After that, agents queue work with `cloudroom-governor enqueue` instead of calling
`room-cli thread spawn` directly.

`cloudroom-plugin.json` describes what the plugin provides (daemon, CLI, UI, skill), in case your
Cloudroom build has a plugin registry that can take it. Its field names are a guess.

## 7. Watch the first hour

- On the dashboard, each card's "Holding" line says why work waits.
- `cloudroom-governor status` gives the same view in a terminal.
- Spawn failures show in recent activity with room-cli's message. After `max_spawn_attempts`
  (default 6) a task is marked failed.

## 8. Roll back

Stop the service and remove the skill file. Agents go back to calling `room-cli thread spawn`
directly. The governor never changes Cloudroom's own settings or threads, apart from the threads
it starts and, for preemption, stops. Its data is in `~/.cloudroom-governor/` (or
`$GOVERNOR_STATE_DIR`), and you can delete that folder.
