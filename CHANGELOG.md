# Changelog

## 0.2.0 (unreleased)

Rebuilt as a native Cloudroom plugin (`room-plugin-usage-governor`), installed from the Plugins page.

- Governs every thread start through Cloudroom's `message.dispatch` checkpoint: per-model
  concurrency caps with slots kept for P0, launch pacing, rolling-window budget tiers, P0
  preemption of P2/P3 with automatic resume, and provider rate-limit holds.
- Tiers from where a thread came from (Director P0, Automations P3, subagents P2, others P1),
  thread metadata, or set by hand.
- Usage governor page inside Cloudroom: dashboard (slots, budgets, burn rate, running and held
  threads, events) and settings (policies and global options).
- `room-cli usage-governor status|policy|settings|priority|spawn|cleanup`.
- Agent skill and plugin overview.
- Core, plugin (SDK fake host) and page tests, including the spec 7.6 scenario; a live check
  script for a real install.

## 0.1.0

Standalone daemon, CLI and local web UI driving `room-cli`. Replaced by 0.2.0.
