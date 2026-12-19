import { describe, expect, it } from 'vitest';
import { Heartbeat, heartbeatHealth, heartbeatUrlError, redact, type HeartbeatFetch, type HeartbeatOptions } from '../../src/core/heartbeat.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const TOKEN = 'kumaSecretToken42';
const URL_OK = `https://kuma.example/api/push/${TOKEN}`;

type Call = { url: URL; signal: AbortSignal };

/** A fetch that records each ping and answers with `answer` (default: Kuma's 200 {"ok":true}). */
function fakeFetch(answer: (call: Call) => Promise<{ ok: boolean; status: number; text?: () => Promise<string> }> = async () => ({ ok: true, status: 200, text: async () => '{"ok":true}' })) {
  const calls: Call[] = [];
  const fetch: HeartbeatFetch = (url, init) => {
    const call = { url: new URL(url), signal: init.signal };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

function heartbeat(over: Partial<HeartbeatOptions> & { urlValue?: string } = {}) {
  const ctx = setup();
  const logs: string[] = [];
  const { calls, fetch } = fakeFetch();
  let url = over.urlValue ?? URL_OK;
  const hb = new Heartbeat({
    db: ctx.db,
    clock: ctx.clock,
    url: () => url,
    fetch,
    log: (_level, m) => logs.push(m),
    event: (kind, f) => ctx.core.event(kind, f),
    ...over,
  });
  const events = () => ctx.db.prepare(`SELECT kind, detail FROM governor_events ORDER BY id`).all() as { kind: string; detail: string | null }[];
  return { ...ctx, hb, calls, logs, events, setUrl: (u: string) => (url = u) };
}

describe('heartbeat URL', () => {
  it('accepts https or empty, and refuses anything else with a clear message', () => {
    expect(heartbeatUrlError('')).toBeNull();
    expect(heartbeatUrlError(URL_OK)).toBeNull();
    expect(heartbeatUrlError(`${URL_OK}?status=up&msg=OK&ping=`)).toBeNull();
    expect(heartbeatUrlError(`http://kuma.example/api/push/${TOKEN}`)).toMatch(/https/);
    expect(heartbeatUrlError('kuma.example/api/push/x')).toMatch(/https/);
    expect(heartbeatUrlError(`https://kuma.example/${'x'.repeat(2001)}`)).toMatch(/2000/);
  });

  it('redacts the URL and its token from a text', () => {
    const out = redact(`request to ${URL_OK}?status=up failed; token ${TOKEN}`, URL_OK);
    expect(out).not.toContain(TOKEN);
    expect(out).toContain('[redacted]');
    expect(redact('plain failure', '')).toBe('plain failure');
  });
});

describe('heartbeat pings', () => {
  it('is off with no URL: nothing is sent', async () => {
    const { hb, calls, setUrl } = heartbeat();
    setUrl('');
    expect(await hb.beat()).toBeNull();
    expect(calls).toHaveLength(0);
    expect(hb.view()).toMatchObject({ configured: false, lastSent: null, lastError: null });
  });

  it('sends status=up with a msg and the loop lag, at most once per interval', async () => {
    const { hb, calls, clock, db } = heartbeat();
    hb.passStarted();
    expect(await hb.beat()).toEqual({ status: 'up', ok: true });
    expect(calls).toHaveLength(1);
    const u = calls[0]!.url;
    expect(u.origin + u.pathname).toBe(URL_OK);
    expect(u.searchParams.get('status')).toBe('up');
    expect(u.searchParams.get('msg')).toBe('ok: 0 running, 0 held');
    expect(u.searchParams.get('ping')).toBe('0');

    clock.advance(30_000);
    expect(await hb.beat()).toBeNull();
    clock.advance(30_000);
    expect(await hb.beat()).toEqual({ status: 'up', ok: true });
    expect(calls).toHaveLength(2);

    updateSettings(db, { heartbeat_interval_ms: 300_000 });
    clock.advance(120_000);
    expect(await hb.beat()).toBeNull();
    clock.advance(180_000);
    expect(await hb.beat()).not.toBeNull();
    expect(calls).toHaveLength(3);
    expect(hb.view()).toMatchObject({ configured: true, intervalMs: 300_000, lastSent: { status: 'up', httpStatus: 200 }, lastError: null, failing: false });
  });

  it('replaces the status Kuma puts in a copied push URL', async () => {
    const { hb, calls } = heartbeat({ urlValue: `${URL_OK}?status=up&msg=OK&ping=` });
    await hb.beat();
    expect(calls[0]!.url.searchParams.getAll('status')).toEqual(['up']);
    expect(calls[0]!.url.searchParams.get('msg')).toMatch(/^ok:/);
  });

  it('pings again at once after the URL changes', async () => {
    const { hb, calls, setUrl } = heartbeat();
    await hb.beat();
    setUrl('https://other.example/api/push/anotherToken9');
    hb.reset();
    await hb.beat();
    expect(calls.map((c) => c.url.host)).toEqual(['kuma.example', 'other.example']);
  });
});

describe('up or down', () => {
  it('says down when the control loop fell far behind, and reports the lag as ping', async () => {
    const { hb, calls, clock } = heartbeat();
    hb.passStarted();
    clock.advance(5000 + 40_000);
    hb.passStarted(); // 40 s late: under the 60 s limit
    await hb.beat();
    expect(calls[0]!.url.searchParams.get('status')).toBe('up');
    expect(calls[0]!.url.searchParams.get('ping')).toBe('40000');

    clock.advance(5000 + 95_000);
    hb.passStarted();
    await hb.beat();
    expect(calls[1]!.url.searchParams.get('status')).toBe('down');
    expect(calls[1]!.url.searchParams.get('msg')).toBe('control loop 95 s behind');
    expect(calls[1]!.url.searchParams.get('ping')).toBe('95000');

    // The lag is counted since the last ping only.
    clock.advance(60_000);
    hb.passStarted();
    await hb.beat();
    expect(calls[2]!.url.searchParams.get('status')).toBe('up');
    expect(calls[2]!.url.searchParams.get('ping')).toBe('55000');
  });

  it('says down after 3 failed passes in a row, up again after one that works', () => {
    const { db, clock } = heartbeat();
    const s = getSettings(db);
    expect(heartbeatHealth(db, clock.now(), s, { lagMs: 0, failedPasses: 2 }).status).toBe('up');
    const v = heartbeatHealth(db, clock.now(), s, { lagMs: 0, failedPasses: 3 });
    expect(v).toMatchObject({ status: 'down', msg: 'control loop failed 3 passes in a row' });
  });

  it('counts failed passes from passEnded', async () => {
    const { hb, calls } = heartbeat();
    hb.passEnded(false);
    hb.passEnded(false);
    hb.passEnded(false);
    await hb.beat();
    expect(calls[0]!.url.searchParams.get('status')).toBe('down');
    expect(calls[0]!.url.searchParams.get('msg')).toMatch(/failed 3 passes/);
  });

  it('says down when a P0 turn has had no token use for an hour', async () => {
    const { core, db, clock, cloud } = heartbeat();
    expect(await core.decide(input('boss', { originPluginId: 'director' }))).toEqual({ action: 'proceed' });
    expect(core.lease('boss')?.priority).toBe(0);
    const s = getSettings(db);
    clock.advance(59 * 60_000);
    expect(heartbeatHealth(db, clock.now(), s, { lagMs: 0, failedPasses: 0 })).toMatchObject({ status: 'up', msg: 'ok: 1 running, 0 held' });
    clock.advance(60_000);
    expect(heartbeatHealth(db, clock.now(), s, { lagMs: 0, failedPasses: 0 })).toMatchObject({ status: 'down', msg: '1 P0 thread with no token use for 60 min' });

    // New token use counts as activity.
    cloud.tokens.set('boss', 5000);
    await core.readTokens('boss');
    expect(heartbeatHealth(db, clock.now(), s, { lagMs: 0, failedPasses: 0 }).status).toBe('up');
  });

  it('does not count a P2 thread that is quiet, only P0', async () => {
    const { core, db, clock } = heartbeat();
    await core.decide(input('worker', { parentThreadId: 'lead' }));
    clock.advance(3 * 3_600_000);
    expect(heartbeatHealth(db, clock.now(), getSettings(db), { lagMs: 0, failedPasses: 0 }).status).toBe('up');
  });

  it('says down when recovery_storm_limit turns were left for a person in the last hour', async () => {
    const { core, db, clock } = heartbeat();
    updateSettings(db, { recovery_storm_limit: 3 });
    const s = getSettings(db);
    core.event('recovery_escalated', { thread_id: 'old', detail: 'x' });
    clock.advance(3_600_000 + 1);
    core.event('recovery_escalated', { thread_id: 'a', detail: 'x' });
    core.event('recovery_escalated', { thread_id: 'b', detail: 'x' });
    expect(heartbeatHealth(db, clock.now(), s, { lagMs: 0, failedPasses: 0 }).status).toBe('up');
    core.event('recovery_escalated', { thread_id: 'c', detail: 'x' });
    const v = heartbeatHealth(db, clock.now(), s, { lagMs: 120_000, failedPasses: 0 });
    expect(v.status).toBe('down');
    expect(v.reasons).toEqual(['control loop 120 s behind', '3 failed turns left for a person in the last hour']);
    expect(v.msg).toBe('control loop 120 s behind; 3 failed turns left for a person in the last hour');
  });
});

describe('failures', () => {
  it('records a timeout, never throws, and does not retry before the next interval', async () => {
    const ctx = setup();
    const logs: string[] = [];
    const { calls, fetch } = fakeFetch(
      (call) => new Promise((_, reject) => call.signal.addEventListener('abort', () => reject(new Error(`aborted ${URL_OK}`)))),
    );
    const hb = new Heartbeat({ db: ctx.db, clock: ctx.clock, url: () => URL_OK, fetch, timeoutMs: 20, log: (_l, m) => logs.push(m), event: (k, f) => ctx.core.event(k, f) });
    expect(await hb.beat()).toEqual({ status: 'up', ok: false });
    expect(hb.view()).toMatchObject({ failing: true, lastSent: null, lastError: { error: 'timed out after 20 ms', httpStatus: null } });
    expect(await hb.beat()).toBeNull();
    expect(calls).toHaveLength(1);
    ctx.clock.advance(60_000);
    await hb.beat();
    expect(calls).toHaveLength(2);
    // The failure is recorded once while it lasts.
    const failed = ctx.db.prepare(`SELECT detail FROM governor_events WHERE kind = 'heartbeat_failed'`).all() as { detail: string }[];
    expect(failed).toHaveLength(1);
    expect(logs.filter((l) => /heartbeat failed/.test(l))).toHaveLength(1);
  });

  it('keeps one ping in flight at most', async () => {
    const ctx = setup();
    let release: () => void = () => undefined;
    const { calls, fetch } = fakeFetch(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true, status: 200 });
        }),
    );
    const hb = new Heartbeat({ db: ctx.db, clock: ctx.clock, url: () => URL_OK, fetch });
    const first = hb.beat();
    ctx.clock.advance(120_000);
    expect(await hb.beat()).toBeNull();
    release();
    expect(await first).toEqual({ status: 'up', ok: true });
    expect(calls).toHaveLength(1);
  });

  it('records network errors, HTTP errors and a Kuma refusal without the URL, then recovers', async () => {
    const { hb, clock, logs, events, db } = heartbeat({
      fetch: (() => {
        let n = 0;
        return async (url: string) => {
          n++;
          if (n === 1) throw Object.assign(new Error(`fetch failed for ${url}`), { cause: new Error(`connect ECONNREFUSED (${TOKEN})`) });
          if (n === 2) throw 'not an Error';
          if (n === 3) return { ok: false, status: 404, text: async () => '{"ok":false,"msg":"Monitor not found or not active."}' };
          if (n === 4) return { ok: true, status: 200, text: async () => '{"ok":false,"msg":"Monitor not found or not active."}' };
          return { ok: true, status: 200, text: async () => '{"ok":true}' };
        };
      })(),
    });
    const step = async () => {
      const r = await hb.beat();
      clock.advance(60_000);
      return { r, view: hb.view() };
    };
    let s = await step();
    expect(s.r).toEqual({ status: 'up', ok: false });
    expect(s.view.lastError!.error).toMatch(/fetch failed for \[redacted\].*ECONNREFUSED \(\[redacted\]\)/);
    s = await step();
    expect(s.view.lastError!.error).toBe('not an Error');
    s = await step();
    expect(s.view.lastError).toMatchObject({ error: 'HTTP 404: Monitor not found or not active.', httpStatus: 404 });
    s = await step();
    expect(s.view.lastError).toMatchObject({ error: 'refused: Monitor not found or not active.', httpStatus: 200 });
    expect(s.view.failing).toBe(true);
    s = await step();
    expect(s.r).toEqual({ status: 'up', ok: true });
    expect(s.view).toMatchObject({ failing: false, lastSent: { status: 'up', httpStatus: 200 } });

    // Nothing the governor keeps or logs holds the URL or its token.
    const everything = JSON.stringify({ logs, events: events(), view: hb.view(), settings: getSettings(db) });
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain('api/push');
    expect(events().filter((e) => e.kind === 'heartbeat_failed')).toHaveLength(1);
  });

  it('turns a throwing fetch into a recorded error', async () => {
    const { hb } = heartbeat({
      fetch: () => {
        throw new Error('fetch is broken');
      },
    });
    await expect(hb.beat()).resolves.toEqual({ status: 'up', ok: false });
    expect(hb.view().lastError!.error).toBe('fetch is broken');
  });

  it('refuses a plain http URL: nothing is sent, one event without the URL', async () => {
    const { hb, calls, events, logs, clock } = heartbeat({ urlValue: `http://kuma.example/api/push/${TOKEN}` });
    expect(await hb.beat()).toBeNull();
    clock.advance(120_000);
    expect(await hb.beat()).toBeNull();
    expect(calls).toHaveLength(0);
    const rejected = events().filter((e) => e.kind === 'heartbeat_rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.detail).toMatch(/https/);
    expect(JSON.stringify({ logs, events: events(), view: hb.view() })).not.toContain(TOKEN);
    expect(hb.view()).toMatchObject({ configured: true, failing: true, lastSent: null });
  });
});
