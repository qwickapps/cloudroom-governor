import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { GovernorDaemon } from '../../src/daemon.js';
import { snapshot } from '../../src/stats.js';
import { createServer, listen } from '../../src/web/server.js';
import { harness, QWEN } from '../helpers.js';

describe('snapshot', () => {
  it('reports slots, queue depth, budget use, holds and 24h counts per model', async () => {
    const h = harness();
    for (let i = 0; i < 5; i++) h.gov.enqueue(h.req({ priority: 2 }));
    for (let i = 0; i < 3; i++) {
      await h.gov.tick();
      h.clock.advance(2000);
    }
    h.gov.enqueue(h.req({ priority: 0 }));
    h.gov.enqueue(h.req({ priority: 0 }));
    await h.gov.tick();
    h.gov.recordUsage(QWEN, 't1', 'worker', 500_000);
    const s = snapshot(h.gov);
    const m = s.models.find((x) => x.policy.model_id === QWEN)!;
    expect(m.active).toBe(4);
    expect(m.activeByPriority).toEqual([2, 0, 2, 0]);
    expect(m.sharedCap).toBe(3);
    expect(m.queuedByPriority).toEqual([0, 0, 3, 0]);
    expect(m.windowTokens).toBe(500_000);
    expect(m.utilization).toBe(0.25);
    expect(m.burnRatePerHour).toBe(2_000_000);
    expect(m.projectedExhaustionMs).toBe(Math.round(((1_960_000 - 500_000) / 2_000_000) * 3_600_000));
    expect(m.holdReason).toMatch(/all 4 slots/);
    expect(m).toMatchObject({ preemptions24h: 1, dispatches24h: 5, failures24h: 0 });
    expect(m.usageSeries.reduce((a, b) => a + b.tokens, 0)).toBe(500_000);
    expect(s.totals).toMatchObject({ active: 4, queued: 3, preemptions24h: 1 });
    expect(s.leases).toHaveLength(4);
    expect(s.queue).toHaveLength(3);
    expect(s.recentEvents[0]!.kind).toBe('dispatched');
    const disabled = s.models.find((x) => x.policy.model_id === 'openai/codex')!;
    expect(disabled.holdReason).toBe('policy disabled');
  });
});

describe('web server', () => {
  let server: http.Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  async function start(opts: Parameters<typeof createServer>[1] = {}) {
    const h = harness();
    server = createServer(h.gov, opts);
    const port = await listen(server, 0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    const call = (path: string, init: RequestInit = {}) =>
      fetch(base + path, { ...init, headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) } });
    return { h, base, call };
  }

  it('serves the dashboard and settings pages', async () => {
    const { call } = await start();
    const d = await call('/dashboard');
    expect(d.status).toBe(200);
    expect(d.headers.get('content-security-policy')).toMatch(/frame-ancestors 'none'/);
    expect(await d.text()).toMatch(/<title>Usage governor · Dashboard<\/title>/);
    const s = await call('/settings');
    expect(await s.text()).toMatch(/Model policies/);
    const root = await call('/', { redirect: 'manual' });
    expect(root.status).toBe(302);
    expect((await call('/nope')).status).toBe(404);
  });

  it('returns status JSON', async () => {
    const { h, call } = await start();
    h.gov.enqueue(h.req({ priority: 1 }));
    const body = (await (await call('/api/status')).json()) as { totals: { queued: number }; models: unknown[]; daemon: unknown };
    expect(body.totals.queued).toBe(1);
    expect(body.models).toHaveLength(4);
    expect(body.daemon).toBeNull();
  });

  it('edits, creates and deletes policies, with validation', async () => {
    const { h, call } = await start();
    const put = (id: string, body: object) => call(`/api/policies/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) });
    const ok = await put(QWEN, { max_concurrent: 6, reserved_slots: 2 });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { policy: { max_concurrent: number } }).policy.max_concurrent).toBe(6);
    const bad = await put(QWEN, { reserved_slots: 99 });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/reserved_slots cannot exceed/);
    expect((await put('new/model', { display_name: 'New', provider: 'codex', window_token_budget: 1000 })).status).toBe(200);
    expect((await call('/api/policies/new%2Fmodel', { method: 'DELETE' })).status).toBe(200);
    h.gov.enqueue(h.req({ priority: 1 }));
    expect((await call(`/api/policies/${encodeURIComponent(QWEN)}`, { method: 'DELETE' })).status).toBe(409);
    const kinds = (h.db.prepare(`SELECT kind FROM governor_events WHERE kind LIKE 'policy%' ORDER BY id`).all() as { kind: string }[]).map((e) => e.kind);
    expect(kinds).toEqual(['policy_updated', 'policy_updated', 'policy_deleted']);
  });

  it('reads and writes global settings', async () => {
    const { call } = await start();
    const r = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ tick_interval_ms: 1000, preemption_enabled: false }) });
    expect(r.status).toBe(200);
    const g = (await (await call('/api/settings')).json()) as { settings: { tick_interval_ms: number; preemption_enabled: boolean } };
    expect(g.settings).toMatchObject({ tick_interval_ms: 1000, preemption_enabled: false });
    expect((await call('/api/settings', { method: 'PUT', body: JSON.stringify({ tick_interval_ms: 'fast' }) })).status).toBe(400);
  });

  it('enqueues, ticks and cancels through the API', async () => {
    const { h, call } = await start();
    const e = await call('/api/enqueue', { method: 'POST', body: JSON.stringify({ projectId: 'p', modelId: QWEN, priority: 2, role: 'worker', prompt: 'hi' }) });
    expect(e.status).toBe(202);
    const { queueId } = (await e.json()) as { queueId: string };
    const second = (await (await call('/api/enqueue', { method: 'POST', body: JSON.stringify({ projectId: 'p', modelId: QWEN, priority: 2, role: 'worker', prompt: 'two' }) })).json()) as { queueId: string };
    await new Promise((r) => setTimeout(r, 20));
    expect(h.room.spawnCalls.map((c) => c.prompt)).toEqual(['hi']);
    expect(queueId).toBeTruthy();
    expect((await call(`/api/queue/${second.queueId}/cancel`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect((await call(`/api/queue/${second.queueId}/cancel`, { method: 'POST', body: '{}' })).status).toBe(404);
    const bad = await call('/api/enqueue', { method: 'POST', body: JSON.stringify({ projectId: 'p', modelId: QWEN, priority: 0, role: 'worker', prompt: 'x' }) });
    expect(bad.status).toBe(400);
    const t = await call('/api/tick', { method: 'POST', body: '{}' });
    expect(t.status).toBe(200);
  });

  it('blocks foreign hosts, non-JSON writes, bad bodies and missing tokens', async () => {
    const { base, call } = await start({ apiToken: 'sekret' });
    const auth = { Authorization: 'Bearer sekret' };
    expect((await call('/api/status')).status).toBe(401);
    expect((await call('/api/status', { headers: auth })).status).toBe(200);
    // Pages stay viewable without the token; the API calls from them prompt for it.
    expect((await call('/dashboard')).status).toBe(200);
    const form = await fetch(`${base}/api/settings`, { method: 'PUT', body: 'tick_interval_ms=1', headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(form.status).toBe(415);
    expect((await call('/api/settings', { method: 'PUT', body: '[1]', headers: auth })).status).toBe(400);
    const http = await import('node:http');
    const status = await new Promise<number>((resolve) => {
      const u = new URL(`${base}/api/status`);
      http.get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { Host: 'evil.example:80', ...auth } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
    });
    expect(status).toBe(403);
  });

  it('reports daemon health when a daemon is attached', async () => {
    const h = harness();
    const daemon = new GovernorDaemon(h.gov);
    await daemon.runOnce();
    server = createServer(h.gov, { daemon });
    const port = await listen(server, 0, '127.0.0.1');
    const body = (await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()) as { ok: boolean; daemon: { loops: number; roomCliReachable: boolean } };
    expect(body).toMatchObject({ ok: true, daemon: { loops: 1, roomCliReachable: true } });
  });
});

describe('daemon', () => {
  it('keeps scheduling when room-cli list fails, and records the error', async () => {
    const h = harness();
    h.gov.enqueue(h.req({ priority: 1 }));
    await h.gov.tick();
    h.room.listFails = true;
    h.gov.enqueue(h.req({ priority: 1 }));
    h.clock.advance(2000);
    const daemon = new GovernorDaemon(h.gov);
    const r = await daemon.runOnce();
    expect(r.reconcile).toBeNull();
    expect(r.tick.dispatched).toHaveLength(1);
    expect(daemon.health).toMatchObject({ roomCliReachable: false, loops: 1 });
    expect(daemon.health.lastError).toMatch(/reconcile: backend unreachable/);
  });

  it('start() recovers orphans and runs the loop until stopped', async () => {
    const h = harness();
    const daemon = new GovernorDaemon(h.gov);
    const { updateSettings } = await import('../../src/settings.js');
    updateSettings(h.db, { tick_interval_ms: 250 });
    h.gov.enqueue(h.req({ priority: 1 }));
    await daemon.start();
    await new Promise((r) => setTimeout(r, 400));
    daemon.stop();
    expect(daemon.health.loops).toBeGreaterThanOrEqual(2);
    expect(h.room.spawnCalls).toHaveLength(1);
  });
});
