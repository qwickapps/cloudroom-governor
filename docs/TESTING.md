# Testing

| Layer | Command | What it covers | room-cli |
| --- | --- | --- | --- |
| Unit | `npm test` | admission rule, scheduler, preemption, backoff, crash recovery, reconciler, room-cli parsing, policies, settings, stats, HTTP API, daemon loop, and the spec 7.6 scenario on a fake clock | in-process `FakeRoomCli` (`test/helpers.ts`) |
| End to end | `npm run test:e2e` | the built CLI and daemon as real processes: the spec 7.6 scenario with live sampling, CLI commands, token accounting, 429 backoff, crash recovery, API token, and the dashboard and settings pages driven in jsdom | `test/fixtures/fake-room-cli.mjs` |
| Live validation | `npm run validate:live -- --project P --provider X --model M` | spec 7.6 against a real Cloudroom | your `room-cli` |

## The fake room-cli

`test/fixtures/fake-room-cli.mjs` is an executable stand-in for `room-cli`, with its state in
`$FAKE_ROOM_STATE`. It implements `--version`, `thread spawn` (and `--help`), `thread list`,
`thread stop` and `thread --help`, with the documented flags and the assumed ones. It also
records peak concurrency per model.

- Switches: `FAKE_ROOM_FAIL_SPAWN=429|error`, `FAKE_ROOM_SPAWN_DELAY_MS=N`.
- Test controls: `fake set-status ID STATUS`, `fake set-tokens ID N`, `fake complete-all`, `fake dump`.

Point the governor at it with `GOVERNOR_ROOM_CLI=/path/to/fake-room-cli.mjs`. That is also a quick
way to try the dashboard without Cloudroom:

```bash
export GOVERNOR_STATE_DIR=$(mktemp -d) GOVERNOR_ROOM_CLI=$PWD/test/fixtures/fake-room-cli.mjs FAKE_ROOM_STATE=$(mktemp)
node dist/cli/main.js daemon &
for i in 1 2 3 4; do node dist/cli/main.js enqueue --project demo --model local/qwen4-35b-a3b --priority 2 --role worker --prompt "task $i"; done
node dist/cli/main.js enqueue --project demo --model local/qwen4-35b-a3b --priority 0 --role director --prompt "urgent"
open http://127.0.0.1:39890/dashboard
```

## Spec 7.6 scenario

Three tests cover it:

- `test/unit/scenario-spec7.test.ts` checks the exact order of events with a fake clock: 3 P2 start
  and the 4th waits; P0-a takes the reserved slot; P0-b preempts the newest P2 (`p2-2`), which is
  re-queued ahead of `p2-3`; the queue then drains with a peak of 4 and never more than 3 P2.
- `test/e2e/spec7-scenario.e2e.test.ts` does the same through real processes. A sampler polls
  `/api/status` every 40 ms and fails the test on any sample with more than 4 running or more
  than 3 P2.
- `test/e2e/validate-live.e2e.test.ts` runs `scripts/validate-live.mjs` against the fake, so the
  live script is tested in CI before anyone runs it against Cloudroom.

## CI

`.github/workflows/ci.yml` runs on every push to main and every pull request: Node 22 and 24
on Ubuntu, and Node 22 on macOS. It runs lint, typecheck, unit tests, build, e2e tests, then the
live-validation script against the fake room-cli, then packs the npm tarball as a build artifact.

`.github/workflows/live-validation.yml` is manual (workflow_dispatch). It runs on a self-hosted
runner with the label you give (default `cloudroom`) on the Cloudroom machine, and runs the live
validation with the project, provider and model you enter.
