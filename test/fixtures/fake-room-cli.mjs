#!/usr/bin/env node
// Stand-in for Cloudroom's room-cli, used by the e2e tests and CI.
// State lives in $FAKE_ROOM_STATE (JSON). Implements the subset the governor calls:
//   --version | thread --help | thread spawn --help
//   thread spawn --project P --provider X --model M --title T --prompt S [--parent ID] [--json]
//   thread list [--json] | thread stop ID
// Test-only controls:
//   fake set-status ID STATUS | fake set-tokens ID N | fake complete-all [STATUS] | fake dump
// Behaviour switches (env): FAKE_ROOM_FAIL_SPAWN=429|error, FAKE_ROOM_SPAWN_DELAY_MS=N
import fs from 'node:fs';

const statePath = process.env.FAKE_ROOM_STATE;
if (!statePath) {
  console.error('FAKE_ROOM_STATE is not set');
  process.exit(64);
}

function load() {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return { seq: 0, threads: [], log: [], peak: { total: 0, byModel: {} } };
  }
}
function save(s) {
  const tmp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, statePath);
}
// Simple lock so concurrent invocations don't lose writes.
function withLock(fn) {
  const lock = `${statePath}.lock`;
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      if (Date.now() - start > 10_000) fs.rmSync(lock, { recursive: true, force: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    const s = load();
    const r = fn(s);
    save(s);
    return r;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
const RUNNING = new Set(['running', 'starting', 'active']);

function flags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) out[k] = true;
      else {
        out[k] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

const [cmd, sub, ...rest] = process.argv.slice(2);

if (cmd === '--version') {
  console.log('room-cli 0.0.0-fake');
  process.exit(0);
}

if (cmd === 'thread' && (sub === '--help' || sub === undefined)) {
  console.log('Usage: room-cli thread <spawn|list|tell|output|wait|stop>');
  process.exit(0);
}

if (cmd === 'thread' && sub === 'spawn') {
  const f = flags(rest);
  if (f.help) {
    console.log('Usage: room-cli thread spawn --project ID --provider P --model M --title T --prompt TEXT [--parent ID] [--parent-self] [--json]');
    process.exit(0);
  }
  for (const req of ['project', 'provider', 'model', 'prompt']) {
    if (typeof f[req] !== 'string') {
      console.error(`error: --${req} is required`);
      process.exit(2);
    }
  }
  const delay = Number(process.env.FAKE_ROOM_SPAWN_DELAY_MS || 0);
  if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  if (process.env.FAKE_ROOM_FAIL_SPAWN === '429') {
    console.error('error: provider returned 429 Too Many Requests');
    process.exit(1);
  }
  if (process.env.FAKE_ROOM_FAIL_SPAWN === 'error') {
    console.error('error: harness crashed');
    process.exit(1);
  }
  const thread = withLock((s) => {
    s.seq += 1;
    const t = {
      id: `thr_${String(s.seq).padStart(4, '0')}`,
      status: 'running',
      title: f.title ?? null,
      project: f.project,
      provider: f.provider,
      model: f.model,
      parent: typeof f.parent === 'string' ? f.parent : null,
      prompt: f.prompt,
      usage: { total_tokens: 0 },
      spawned_at: Date.now(),
    };
    s.threads.push(t);
    s.log.push({ at: Date.now(), op: 'spawn', id: t.id, model: t.model });
    const running = s.threads.filter((x) => RUNNING.has(x.status));
    const onModel = running.filter((x) => x.model === t.model).length;
    s.peak.total = Math.max(s.peak.total, running.length);
    s.peak.byModel[t.model] = Math.max(s.peak.byModel[t.model] ?? 0, onModel);
    return t;
  });
  if (f.json) console.log(JSON.stringify({ id: thread.id, status: thread.status, title: thread.title }));
  else console.log(`Started thread ${thread.id}`);
  process.exit(0);
}

if (cmd === 'thread' && sub === 'list') {
  const f = flags(rest);
  const s = load();
  const view = s.threads.map(({ id, status, title, model, usage }) => ({ id, status, title, model, usage }));
  if (f.json) console.log(JSON.stringify(view));
  else for (const t of view) console.log(`${t.id}  ${t.status}  ${t.title ?? ''}`);
  process.exit(0);
}

if (cmd === 'thread' && sub === 'stop') {
  const id = rest[0];
  const ok = withLock((s) => {
    const t = s.threads.find((x) => x.id === id);
    if (!t) return false;
    t.status = 'stopped';
    s.log.push({ at: Date.now(), op: 'stop', id });
    return true;
  });
  if (!ok) {
    console.error(`error: no thread ${id}`);
    process.exit(1);
  }
  console.log(`Stopped ${id}`);
  process.exit(0);
}

if (cmd === 'fake') {
  if (sub === 'set-status') {
    withLock((s) => {
      const t = s.threads.find((x) => x.id === rest[0]);
      if (t) t.status = rest[1];
    });
  } else if (sub === 'set-tokens') {
    withLock((s) => {
      const t = s.threads.find((x) => x.id === rest[0]);
      if (t) t.usage.total_tokens = Number(rest[1]);
    });
  } else if (sub === 'complete-all') {
    withLock((s) => {
      for (const t of s.threads) if (RUNNING.has(t.status)) t.status = rest[0] ?? 'completed';
    });
  } else if (sub === 'dump') {
    console.log(JSON.stringify(load()));
  }
  process.exit(0);
}

console.error(`fake room-cli: unsupported command: ${process.argv.slice(2).join(' ')}`);
process.exit(2);
