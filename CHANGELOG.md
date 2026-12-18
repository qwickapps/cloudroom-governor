# Changelog

## 0.1.0 (unreleased)

First version, built from the usage-governor spec (docs/SPEC.md).

- Scheduler with per-model concurrency caps, reserved P0 slots, launch pacing, rolling-window
  budget tiers (P3 at 55%, P2 at 70%, shared pool ceiling, hard stop at 98%) and P0 preemption
  of P2/P3.
- Reconciler that releases finished threads and records token deltas from `room-cli thread list`.
- Daemon with a non-overlapping control loop, crash recovery, and hourly pruning.
- `cloudroom-governor` CLI: enqueue, status, cancel, policy, settings, usage, tick, doctor, init.
- Web UI on 127.0.0.1: live dashboard and settings view, plus a JSON API.
- Agent skill (`skills/usage-governor/SKILL.md`), launchd and systemd templates.
- Unit, end-to-end and live-validation tests; CI on Node 22/24 and macOS.
- Fixes to the spec's sample code: see docs/DEVIATIONS.md.
