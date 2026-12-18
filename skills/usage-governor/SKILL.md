---
name: usage-governor
description: Start worker, subagent and loop threads through the usage governor so per-model concurrency caps, launch pacing and the P0 reserve are respected. Use whenever you would run `room-cli thread spawn` for anything other than a P0 director or emergency task you must start this second.
---

# Model usage governance

Don't call `room-cli thread spawn` directly for worker, subagent or batch work. Queue it with
`cloudroom-governor enqueue`; the governor starts it when the model has a free slot and budget.

## Pick a tier

| Priority | Role | Use for | Rules |
| --- | --- | --- | --- |
| `0` | `director` or `emergency` | Director work, incidents | Skips pacing, uses the reserved slots and the reserved budget, and may preempt P2/P3 threads on a full model. Only these two roles may use P0. |
| `1` | `worker` | Work a person is waiting on | Shared slots and the shared budget. |
| `2` | `worker` | Subagent fan-out | Paused when the model's rolling usage passes its P2 pause point (default 70%). May be preempted by P0. |
| `3` | `loop` | Scheduled automations, batch | Paused past the P3 pause point (default 55%). Preempted first. |

## Queue a thread

```bash
cloudroom-governor enqueue \
  --project "$ROOM_PROJECT_ID" \
  --model local/qwen4-35b-a3b \
  --priority 2 \
  --role worker \
  --title "auth middleware tests" \
  --parent-self \
  --prompt "Implement unit tests for auth middleware"
```

- `--model` is the governor's model id (see `cloudroom-governor policy list`), not necessarily the
  value room-cli gets; the policy maps it.
- `--provider` is optional; the policy has a default.
- `--parent-self` reads `ROOM_THREAD_ID`; pass `--parent THREAD_ID` if that isn't set.
- Long prompts: `--prompt-file path.md`.
- Add `--json` to get `{"queueId": ..., "position": ...}`.

The command returns as soon as the task is queued. To wait for results, use Cloudroom's normal
tools once the thread exists (`room-cli thread list`, `room-cli thread wait --children`).

## Check capacity before fanning out

```bash
cloudroom-governor status            # slots, queue depth and budget per model
cloudroom-governor status --json
```

If a model shows `P2/P3 paused` or `shared slots full`, queue anyway (the work waits its turn) or
pick a model with room. Don't retry in a loop.

## Cancel

```bash
cloudroom-governor cancel QUEUE_ID
```

## If you were preempted

A thread stopped for a P0 is queued again with a prompt that starts
`[RESUMED AFTER P0 PREEMPTION - previous thread <id>]`. Check the previous thread's output and
branch before redoing work.
