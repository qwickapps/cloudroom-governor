#!/usr/bin/env node
// Live validation of spec Section 7 step 6 against a real Cloudroom (or the fake room-cli in CI).
//
// What it does, in its own state directory so the installed governor's data is untouched:
//   1. runs `cloudroom-governor doctor` and stops if a required room-cli feature is missing;
//   2. adds a validation policy (4 slots, 1 reserved for P0) that maps to your real model;
//   3. starts a governor daemon on a free port;
//   4. queues 4x P2 with a tiny prompt, checks 3 run and the 4th waits for the reserved slot;
//   5. queues 2x P0, checks the first takes the reserved slot and the second preempts a P2;
//   6. samples /api/status throughout: never more than 4 running, never more than 3 P2;
//   7. stops every thread it started and the daemon, then prints PASS or FAIL.
//
// Usage:
//   node scripts/validate-live.mjs --project PROJECT_ID --provider opencode --model qwen4-35b-a3b \
//     [--keep-state] [--timeout-s 180]
// The threads it starts get prompts asking them to reply OK and stop, so they cost very little.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(root, 'dist', 'cli', 'main.js');
if (!fs.existsSync(CLI)) {
  console.error('dist/ is missing: run `npm run build` first');
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    project: { type: 'string' },
    provider: { type: 'string', default: 'opencode' },
    model: { type: 'string', default: 'local/qwen4-35b-a3b' },
    'keep-state': { type: 'boolean' },
    'timeout-s': { type: 'string', default: '180' },
    'skip-doctor': { type: 'boolean' },
  },
});
const project = values.project ?? process.env.ROOM_PROJECT_ID;
if (!project) {
  console.error('--project (or ROOM_PROJECT_ID) is required');
  process.exit(2);
}
const timeoutMs = Number(values['timeout-s']) * 1000;
const POLICY = 'validate/spec7';
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'governor-validate-'));
const env = { ...process.env, GOVERNOR_STATE_DIR: stateDir, GOVERNOR_PORT: '1' };
delete env.GOVERNOR_DB;
delete env.GOVERNOR_API_TOKEN;

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return ok;
};
const cli = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
  if (r.status !== 0 && r.status !== 1) throw new Error(`cloudroom-governor ${args.join(' ')} failed: ${r.stderr}`);
  return r;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let daemon = null;
let base = '';
const startedThreads = new Set();

async function api(p, init = {}) {
  const r = await fetch(base + p, { ...init, headers: init.body ? { 'Content-Type': 'application/json' } : {} });
  const body = await r.json();
  if (!r.ok) throw new Error(`${p}: ${r.status} ${body.error ?? ''}`);
  return body;
}
async function waitFor(what, fn, ms = timeoutMs) {
  const start = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
const qwen = (s) => s.models.find((m) => m.policy.model_id === POLICY);

async function main() {
  console.log(`state: ${stateDir}`);
  cli(['init']);
  if (!values['skip-doctor']) {
    const doc = cli(['doctor']);
    process.stdout.write(`${doc.stdout.trimEnd().replace(/^/gm, '  doctor: ')}\n`);
    const required = /^NO\s+(.*runs|spawn --(project|provider|model|prompt)|thread list parses)/m;
    if (!check('room-cli has the documented commands', !required.test(doc.stdout))) return;
    check('room-cli can stop threads (needed for preemption)', !/^NO\s+thread \w+ \(assumed\)/m.test(doc.stdout), 'see docs/INSTALL.md if not');
  }
  cli(['settings', 'set', 'tick_interval_ms', '1000']);
  cli(['settings', 'set', 'missing_grace_ms', '10000']);
  cli(['settings', 'set', 'resume_delay_ms', '120000']); // keep the resumed task out of the way
  // A thread that answers "OK" goes idle within seconds. Count idle threads as still holding
  // their slot during the run, so the check measures the governor and not how fast the model is.
  cli(['settings', 'set', 'terminal_statuses', 'stopped,completed,done,archived,failed,error,cancelled']);
  const pol = cli(['policy', 'set', POLICY, '--display-name', 'Spec 7 validation', '--provider', values.provider, '--cli-model', values.model,
    '--max-concurrent', '4', '--reserved-slots', '1', '--min-launch-interval-ms', '2000', '--window-seconds', '3600', '--window-token-budget', '100000000']);
  if (!check('validation policy created', pol.status === 0, pol.stderr.trim())) return;

  daemon = spawn(process.execPath, [CLI, 'daemon', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  daemon.stdout.on('data', (d) => (log += d));
  daemon.stderr.on('data', (d) => (log += d));
  const port = await waitFor('daemon start', async () => Number(/127\.0\.0\.1:(\d+)\/dashboard/.exec(log)?.[1]) || null, 20_000);
  base = `http://127.0.0.1:${port}`;
  console.log(`daemon: ${base}/dashboard`);

  const violations = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const s = await api('/api/status').catch(() => null);
      const m = s && qwen(s);
      if (m) {
        if (m.active > 4) violations.push(`active=${m.active}`);
        if (m.activeByPriority[2] > 3) violations.push(`P2=${m.activeByPriority[2]}`);
        for (const l of s.leases) if (l.thread_id && l.model_id === POLICY) startedThreads.add(l.thread_id);
      }
      await sleep(200);
    }
  })();

  const prompt = (n) => `Governor validation task ${n}. Reply with the single word OK and stop. Do not run tools or edit files.`;
  for (let i = 0; i < 4; i++) {
    cli(['enqueue', '--project', project, '--model', POLICY, '--priority', '2', '--role', 'worker', '--title', `validate p2-${i}`, '--prompt', prompt(`p2-${i}`)]);
  }
  await waitFor('3 P2 running', async () => qwen(await api('/api/status')).activeByPriority[2] === 3);
  await sleep(4000); // more than two pacing intervals
  let s = await api('/api/status');
  let m = qwen(s);
  check('3 P2 run in the shared slots', m.activeByPriority[2] === 3, `running ${m.activeByPriority.join('/')}`);
  check('4th P2 waits; reserved slot stays free', m.active === 3 && m.queuedByPriority[2] === 1, m.holdReason ?? '');

  for (const name of ['a', 'b']) {
    cli(['enqueue', '--project', project, '--model', POLICY, '--priority', '0', '--role', 'director', '--title', `validate p0-${name}`, '--prompt', prompt(`p0-${name}`)]);
  }
  s = await waitFor('2 P0 running', async () => {
    const st = await api('/api/status');
    return qwen(st).activeByPriority[0] === 2 ? st : null;
  });
  m = qwen(s);
  check('both P0 started', m.activeByPriority[0] === 2);
  check('never more than 4 running', m.active <= 4, `running ${m.active}`);
  const preempt = s.recentEvents.find((e) => e.kind === 'preempted' && e.model_id === POLICY);
  check('second P0 preempted a P2', !!preempt, preempt ? `stopped ${preempt.thread_id}${preempt.detail ? `; ${preempt.detail}` : ''}` : 'no preemption');
  check('preempted work re-queued', s.queue.some((q) => q.resumed_from_thread), '');

  await sleep(3000);
  sampling = false;
  await sampler;
  check('caps held on every sample', violations.length === 0, violations.slice(0, 5).join(', '));
}

async function cleanup() {
  if (base) {
    try {
      const s = await api('/api/status');
      for (const l of s.leases) if (l.thread_id && l.model_id === POLICY) startedThreads.add(l.thread_id);
      for (const q of s.queue) if (q.model_id === POLICY) await api(`/api/queue/${q.queue_id}/cancel`, { method: 'POST', body: '{}' }).catch(() => undefined);
      for (const e of s.recentEvents) if (e.thread_id && e.model_id === POLICY) startedThreads.add(e.thread_id);
    } catch {
      // daemon gone
    }
  }
  daemon?.kill('SIGTERM');
  const settings = JSON.parse(cli(['settings', 'get']).stdout);
  const bin = process.env.GOVERNOR_ROOM_CLI || settings.room_cli_bin;
  for (const id of startedThreads) {
    const args = settings.stop_args.map((a) => a.replaceAll('{id}', id));
    spawnSync(bin, args, { env, encoding: 'utf8' });
  }
  if (startedThreads.size) console.log(`stopped ${startedThreads.size} validation threads: ${[...startedThreads].join(' ')}`);
  if (!values['keep-state']) fs.rmSync(stateDir, { recursive: true, force: true });
}

try {
  await main();
} catch (err) {
  check('validation run', false, err instanceof Error ? err.message : String(err));
} finally {
  await cleanup();
}
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\nFAIL: ${failed.length} of ${results.length} checks failed` : `\nPASS: all ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
