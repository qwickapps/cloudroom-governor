# HTTP API

Served by `cloudroom-governor daemon` on `http://127.0.0.1:39890` (`GOVERNOR_PORT`, `GOVERNOR_HOST`).
All bodies are JSON. Writes (POST and PUT) need `Content-Type: application/json`. When
`GOVERNOR_API_TOKEN` is set, every `/api/*` call needs `Authorization: Bearer <token>`.

| Method and path | Body | Returns |
| --- | --- | --- |
| `GET /dashboard`, `GET /settings` | | HTML pages |
| `GET /healthz` | | `{ ok, daemon: { startedAt, lastLoopAt, lastLoopMs, lastError, lastErrorAt, loops, roomCliReachable } }` |
| `GET /api/status` | | Full snapshot (below) plus `daemon` |
| `GET /api/policies` | | `{ policies: ModelPolicy[] }` |
| `PUT /api/policies/:modelId` | any policy fields | `{ policy }`, or 400 with the validation errors. Creates the policy if it's new. URL-encode the id (`local%2Fqwen4-35b-a3b`). |
| `DELETE /api/policies/:modelId` | | `{ deleted }`, or 409 while the model has queued or running work |
| `GET /api/settings` | | `{ settings, defaults }` |
| `PUT /api/settings` | any settings fields | `{ settings }`, or 400 |
| `POST /api/enqueue` | `{ projectId, modelId, priority, role, prompt, provider?, machine?, title?, parentThreadId? }` | 202 `{ queueId, status, position }` |
| `POST /api/queue/:queueId/cancel` | `{}` | `{ cancelled }`, or 404 if it isn't queued |
| `POST /api/tick` | `{}` | Runs reconcile and one scheduling pass now: `{ reconcile, tick }` |

## Status snapshot

```jsonc
{
  "generatedAt": 1766093400000,
  "totals": { "active": 4, "queued": 2, "dispatches24h": 7, "preemptions24h": 1, "failures24h": 0 },
  "models": [{
    "policy": { "model_id": "local/qwen4-35b-a3b", "max_concurrent": 4, "reserved_slots": 1, ... },
    "active": 4,
    "activeByPriority": [2, 0, 2, 0],      // P0..P3
    "sharedCap": 3,
    "queuedByPriority": [0, 0, 2, 0],
    "oldestQueuedMs": 12000,
    "windowTokens": 500000,
    "utilization": 0.25,
    "burnRatePerHour": 2000000,            // last 15 min × 4
    "projectedExhaustionMs": 2628000,      // until the hard stop at the current burn rate
    "holdReason": "all 4 slots in use",    // null when admitting
    "preemptions24h": 1, "dispatches24h": 7, "failures24h": 0,
    "usageSeries": [{ "at": 1766089800000, "tokens": 0 }, ...]   // ~24 buckets across the window
  }],
  "leases": [{ "thread_id": "...", "model_id": "...", "priority": 0, "role": "director", "title": "[gov:1a2b3c4d] ...", "acquired_at": 0, "tokens_seen": 0, "status": "running", ... }],
  "queue":  [{ "queue_id": "...", "priority": 2, "not_before": 0, "attempts": 0, "last_error": null, "resumed_from_thread": "...", ... }],
  "recentEvents": [{ "at": 0, "kind": "preempted", "model_id": "...", "thread_id": "...", "detail": null }],
  "daemon": { ... }
}
```
