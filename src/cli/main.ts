#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { systemClock } from '../clock.js';
import { dbPath, httpHost, httpPort } from '../config.js';
import { GovernorDaemon } from '../daemon.js';
import { openDb, type DB } from '../db.js';
import { EnqueueError, errMsg, UsageGovernor } from '../governor.js';
import { coercePolicyInput, deletePolicy, getPolicy, listPolicies, PolicyError, upsertPolicy } from '../policies.js';
import { reconcileLeases } from '../reconciler.js';
import { ExecRoomCli, nodeExec } from '../room-cli.js';
import { getSettings, parseSettingValue, SettingsError, updateSettings } from '../settings.js';
import { snapshot } from '../stats.js';
import { PRIORITY_LABELS, type Priority, type Role } from '../types.js';
import { createServer, listen } from '../web/server.js';

const HELP = `cloudroom-governor: usage governor for Cloudroom agent threads

Usage: cloudroom-governor <command> [options]

Commands:
  enqueue        Queue a thread for governed dispatch
                   --model ID --priority 0-3 --role director|emergency|worker|loop
                   --prompt TEXT | --prompt-file PATH
                   [--project ID (default $ROOM_PROJECT_ID)] [--provider P] [--machine local|cloud]
                   [--title T] [--parent THREAD_ID | --parent-self] [--json]
  cancel ID      Cancel a queued task
  status         Show slots, queue depth and budget use per model   [--json]
  policy list    List model policies                                  [--json]
  policy show ID
  policy set ID  Create or update a policy: --max-concurrent N --reserved-slots N
                   --min-launch-interval-ms N --window-seconds N --window-token-budget N
                   --reserved-budget-pct F --p2-pause-pct F --p3-pause-pct F --hard-stop-pct F
                   --display-name S --provider S --cli-model S --enabled true|false
  policy delete ID
  settings get [KEY] / settings set KEY VALUE
  usage record   Feed token usage manually: --model ID --thread ID --tokens N [--role R]
  daemon         Run the control loop and the dashboard/settings web UI
                   [--port N (default $GOVERNOR_PORT or 39890)] [--host H] [--no-http]
  tick           Run one reconcile + scheduling pass and exit
  doctor         Check the installed room-cli for the commands and flags the governor uses
  init           Create the database and seed default policies

Environment: GOVERNOR_STATE_DIR / CLOUDROOM_PLUGIN_STATE_DIR, GOVERNOR_DB, GOVERNOR_ROOM_CLI,
             GOVERNOR_PORT, GOVERNOR_HOST, GOVERNOR_API_TOKEN, ROOM_PROJECT_ID, ROOM_THREAD_ID
`;

class UsageError extends Error {}

function open(): { db: DB; gov: UsageGovernor } {
  const db = openDb(dbPath());
  const gov = new UsageGovernor(db, new ExecRoomCli(() => getSettings(db)), systemClock);
  return { db, gov };
}

function out(json: boolean, data: unknown, text: () => string): void {
  process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : `${text()}\n`);
}

function parsePriority(v: string | undefined): Priority {
  if (v === undefined) throw new UsageError('--priority is required (0-3)');
  const n = Number(v.replace(/^p/i, ''));
  if (![0, 1, 2, 3].includes(n)) throw new UsageError('--priority must be 0, 1, 2 or 3');
  return n as Priority;
}

/** Ask a running daemon to run a pass now, so enqueued work starts without waiting for the next tick. */
async function pokeDaemon(): Promise<boolean> {
  try {
    const token = process.env.GOVERNOR_API_TOKEN;
    const r = await fetch(`http://${httpHost()}:${httpPort()}/api/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: '{}',
      signal: AbortSignal.timeout(1500),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function cmdEnqueue(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: 'string' },
      model: { type: 'string' },
      provider: { type: 'string' },
      machine: { type: 'string' },
      priority: { type: 'string' },
      role: { type: 'string' },
      title: { type: 'string' },
      prompt: { type: 'string' },
      'prompt-file': { type: 'string' },
      parent: { type: 'string' },
      'parent-self': { type: 'boolean' },
      'no-poke': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const projectId = values.project ?? process.env.ROOM_PROJECT_ID;
  if (!projectId) throw new UsageError('--project is required (or set ROOM_PROJECT_ID)');
  if (!values.model) throw new UsageError('--model is required');
  if (!values.role) throw new UsageError('--role is required');
  const prompt = values.prompt ?? (values['prompt-file'] ? fs.readFileSync(values['prompt-file'], 'utf8') : undefined);
  if (!prompt) throw new UsageError('--prompt or --prompt-file is required');
  let parent = values.parent;
  if (values['parent-self']) {
    parent = process.env.ROOM_THREAD_ID ?? process.env.CLOUDROOM_THREAD_ID;
    if (!parent) throw new UsageError('--parent-self needs ROOM_THREAD_ID in the environment; pass --parent THREAD_ID instead');
  }
  const { db, gov } = open();
  try {
    const r = gov.enqueue({
      projectId,
      modelId: values.model,
      provider: values.provider,
      machine: values.machine as 'local' | 'cloud' | undefined,
      priority: parsePriority(values.priority),
      role: values.role as Role,
      title: values.title,
      parentThreadId: parent,
      prompt,
    });
    const poked = values['no-poke'] ? false : await pokeDaemon();
    out(!!values.json, { ...r, daemonNotified: poked }, () =>
      `queued ${r.queueId} (position ${r.position} on ${values.model})${poked ? '' : '\nnote: no governor daemon answered; it starts when `cloudroom-governor daemon` runs'}`,
    );
  } finally {
    db.close();
  }
}

function fmtTokens(n: number) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

function cmdStatus(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { json: { type: 'boolean' } } });
  const { db, gov } = open();
  try {
    const s = snapshot(gov, { eventsLimit: 20 });
    out(!!values.json, s, () => {
      const lines = [`running ${s.totals.active} · queued ${s.totals.queued} · 24h: ${s.totals.dispatches24h} started, ${s.totals.preemptions24h} preempted, ${s.totals.failures24h} failed`, ''];
      for (const m of s.models) {
        const p = m.policy;
        lines.push(
          `${p.model_id}${p.enabled ? '' : ' (disabled)'}`,
          `  slots   ${m.active}/${p.max_concurrent}  [P0 ${m.activeByPriority[0]} P1 ${m.activeByPriority[1]} P2 ${m.activeByPriority[2]} P3 ${m.activeByPriority[3]}]  shared cap ${m.sharedCap}, ${p.reserved_slots} reserved for P0`,
          `  queued  P0 ${m.queuedByPriority[0]}  P1 ${m.queuedByPriority[1]}  P2 ${m.queuedByPriority[2]}  P3 ${m.queuedByPriority[3]}`,
          `  budget  ${fmtTokens(m.windowTokens)}/${fmtTokens(p.window_token_budget)} (${(m.utilization * 100).toFixed(1)}%) in ${p.window_seconds}s window`,
          `  state   ${m.holdReason ?? 'admitting work'}`,
        );
      }
      return lines.join('\n');
    });
  } finally {
    db.close();
  }
}

const POLICY_FLAG_MAP: Record<string, string> = {
  'display-name': 'display_name',
  provider: 'provider',
  'cli-model': 'cli_model',
  'max-concurrent': 'max_concurrent',
  'reserved-slots': 'reserved_slots',
  'window-seconds': 'window_seconds',
  'window-token-budget': 'window_token_budget',
  'reserved-budget-pct': 'reserved_budget_pct',
  'min-launch-interval-ms': 'min_launch_interval_ms',
  'p2-pause-pct': 'p2_pause_pct',
  'p3-pause-pct': 'p3_pause_pct',
  'hard-stop-pct': 'hard_stop_pct',
  enabled: 'enabled',
};

function cmdPolicy(argv: string[]) {
  const [sub, id, ...rest] = argv;
  const { db, gov } = open();
  try {
    if (sub === 'list' || sub === undefined) {
      const json = argv.includes('--json');
      const ps = listPolicies(db);
      out(json, ps, () =>
        ps
          .map((p) => `${p.enabled ? ' ' : '-'} ${p.model_id.padEnd(30)} max ${p.max_concurrent} (P0 ${p.reserved_slots})  budget ${fmtTokens(p.window_token_budget)}/${p.window_seconds}s  reserve ${p.reserved_budget_pct * 100}%  pacing ${p.min_launch_interval_ms}ms`)
          .join('\n'),
      );
    } else if (sub === 'show') {
      if (!id) throw new UsageError('policy show needs a model id');
      const p = getPolicy(db, id);
      if (!p) throw new UsageError(`no policy named ${id}`);
      out(true, p, () => '');
    } else if (sub === 'set') {
      if (!id) throw new UsageError('policy set needs a model id');
      const options = Object.fromEntries(Object.keys(POLICY_FLAG_MAP).map((k) => [k, { type: 'string' as const }]));
      const { values } = parseArgs({ args: rest, options });
      const input: Record<string, unknown> = { model_id: id };
      for (const [flag, field] of Object.entries(POLICY_FLAG_MAP)) {
        const v = (values as Record<string, string | undefined>)[flag];
        if (v !== undefined) input[field] = v;
      }
      const p = upsertPolicy(db, coercePolicyInput(input), systemClock.now());
      gov.event('policy_updated', { model_id: id, detail: JSON.stringify(input).slice(0, 1000) });
      out(true, p, () => '');
    } else if (sub === 'delete') {
      if (!id) throw new UsageError('policy delete needs a model id');
      deletePolicy(db, id);
      gov.event('policy_deleted', { model_id: id });
      out(false, null, () => `deleted ${id}`);
    } else throw new UsageError(`unknown policy command ${sub}`);
  } finally {
    db.close();
  }
}

function cmdSettings(argv: string[]) {
  const [sub, key, value] = argv;
  const { db, gov } = open();
  try {
    if (sub === 'get' || sub === undefined) {
      const s = getSettings(db);
      out(true, key ? (s as unknown as Record<string, unknown>)[key] : s, () => '');
    } else if (sub === 'set') {
      if (!key || value === undefined) throw new UsageError('settings set KEY VALUE');
      const s = updateSettings(db, { [key]: parseSettingValue(key, value) });
      gov.event('settings_updated', { detail: `${key}=${value}` });
      out(true, (s as unknown as Record<string, unknown>)[key], () => '');
    } else throw new UsageError(`unknown settings command ${sub}`);
  } finally {
    db.close();
  }
}

function cmdCancel(argv: string[]) {
  const id = argv[0];
  if (!id) throw new UsageError('cancel needs a queue id');
  const { db, gov } = open();
  try {
    if (!gov.cancel(id)) throw new UsageError(`${id} is not a queued task`);
    out(false, null, () => `cancelled ${id}`);
  } finally {
    db.close();
  }
}

function cmdUsage(argv: string[]) {
  const [sub, ...rest] = argv;
  if (sub !== 'record') throw new UsageError('usage record --model ID --thread ID --tokens N');
  const { values } = parseArgs({ args: rest, options: { model: { type: 'string' }, thread: { type: 'string' }, tokens: { type: 'string' }, role: { type: 'string' } } });
  if (!values.model || !values.thread || !values.tokens) throw new UsageError('usage record --model ID --thread ID --tokens N');
  const tokens = Number(values.tokens);
  if (!(tokens > 0)) throw new UsageError('--tokens must be a positive number');
  const { db, gov } = open();
  try {
    if (!getPolicy(db, values.model)) throw new UsageError(`no policy named ${values.model}`);
    gov.recordUsage(values.model, values.thread, values.role ?? 'worker', tokens);
    out(false, null, () => `recorded ${tokens} tokens for ${values.model}`);
  } finally {
    db.close();
  }
}

async function cmdTick() {
  const { db, gov } = open();
  try {
    let reconcile = null;
    try {
      reconcile = await reconcileLeases(gov);
    } catch (err) {
      console.error(`reconcile skipped: ${errMsg(err)}`);
    }
    const tick = await gov.tick();
    out(true, { reconcile, tick }, () => '');
  } finally {
    db.close();
  }
}

async function cmdDaemon(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { port: { type: 'string' }, host: { type: 'string' }, 'no-http': { type: 'boolean' } } });
  const { db, gov } = open();
  const daemon = new GovernorDaemon(gov);
  await daemon.start();
  let server: ReturnType<typeof createServer> | null = null;
  if (!values['no-http']) {
    const host = values.host ?? httpHost();
    server = createServer(gov, { host, apiToken: process.env.GOVERNOR_API_TOKEN, daemon });
    const port = await listen(server, values.port ? Number(values.port) : httpPort(), host);
    console.log(`[usage-governor] dashboard http://${host}:${port}/dashboard · settings http://${host}:${port}/settings · db ${dbPath()}`);
  } else {
    console.log(`[usage-governor] control loop running · db ${dbPath()}`);
  }
  const shutdown = () => {
    daemon.stop();
    server?.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdDoctor() {
  const db = openDb(dbPath());
  const settings = getSettings(db);
  db.close();
  const bin = process.env.GOVERNOR_ROOM_CLI || settings.room_cli_bin;
  const run = async (args: string[]) => {
    try {
      const r = await nodeExec(bin, args, { timeoutMs: 20_000 });
      return { ok: true, text: `${r.stdout}\n${r.stderr}` };
    } catch (err) {
      return { ok: false, text: errMsg(err) + ((err as { stderr?: string }).stderr ?? '') };
    }
  };
  const checks: { name: string; ok: boolean | null; note: string }[] = [];
  const version = await run(['--version']);
  checks.push({ name: `${bin} runs`, ok: version.ok, note: version.text.trim().split('\n')[0] ?? '' });
  const spawnHelp = await run(['thread', 'spawn', '--help']);
  const threadHelp = await run(['thread', '--help']);
  const has = (text: string, flag: string) => new RegExp(`(^|[^\\w-])${flag.replace(/[-]/g, '\\-')}(?![\\w-])`, 'm').test(text);
  for (const f of ['--project', '--provider', '--model', '--title', '--prompt']) checks.push({ name: `spawn ${f} (documented)`, ok: has(spawnHelp.text, f), note: '' });
  if (settings.use_json_flag) checks.push({ name: 'spawn --json (assumed)', ok: has(spawnHelp.text, '--json'), note: 'else set use_json_flag false' });
  if (settings.parent_flag) checks.push({ name: `spawn ${settings.parent_flag} (assumed)`, ok: has(spawnHelp.text, settings.parent_flag), note: 'else set parent_flag to the right flag or ""' });
  if (settings.machine_flag) checks.push({ name: `spawn ${settings.machine_flag} (assumed)`, ok: has(spawnHelp.text, settings.machine_flag), note: '' });
  const stopVerb = settings.stop_args[1] ?? 'stop';
  checks.push({ name: `thread ${stopVerb} (assumed)`, ok: new RegExp(`\\b${stopVerb}\\b`).test(threadHelp.text), note: 'needed for P0 preemption; else set stop_args' });
  const list = await run(['thread', 'list', ...(settings.use_json_flag ? ['--json'] : [])]);
  let listNote = list.text.trim().split('\n')[0] ?? '';
  let listOk = list.ok;
  if (list.ok) {
    try {
      const { parseThreadList } = await import('../room-cli.js');
      const threads = parseThreadList(list.text);
      const withTokens = threads.filter((t) => t.totalTokens !== null).length;
      const statuses = [...new Set(threads.map((t) => t.status).filter(Boolean))];
      listNote = `${threads.length} threads parsed; ${withTokens} report token usage; statuses seen: ${statuses.join(', ') || 'none'}`;
      checks.push({ name: 'thread list reports token usage', ok: threads.length === 0 ? null : withTokens > 0, note: 'without it, feed usage with `usage record`' });
    } catch (err) {
      listOk = false;
      listNote = errMsg(err);
    }
  }
  checks.push({ name: 'thread list parses', ok: listOk, note: listNote });
  for (const c of checks) {
    const mark = c.ok === null ? '?' : c.ok ? 'ok' : 'NO';
    console.log(`${mark.padEnd(3)} ${c.name}${c.note ? `  (${c.note})` : ''}`);
  }
  process.exitCode = checks.some((c) => c.ok === false) ? 1 : 0;
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'enqueue':
      return cmdEnqueue(rest);
    case 'cancel':
      return cmdCancel(rest);
    case 'status':
      return cmdStatus(rest);
    case 'policy':
      return cmdPolicy(rest);
    case 'settings':
      return cmdSettings(rest);
    case 'usage':
      return cmdUsage(rest);
    case 'tick':
      return cmdTick();
    case 'daemon':
    case 'serve':
      return cmdDaemon(rest);
    case 'doctor':
      return cmdDoctor();
    case 'init': {
      const db = openDb(dbPath());
      console.log(`database ready at ${dbPath()} with ${listPolicies(db).length} policies`);
      db.close();
      return;
    }
    case 'priorities':
      console.log(Object.entries(PRIORITY_LABELS).map(([k, v]) => `${k}  ${v}`).join('\n'));
      return;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return;
    default:
      throw new UsageError(`unknown command ${cmd}`);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  const known = err instanceof UsageError || err instanceof EnqueueError || err instanceof PolicyError || err instanceof SettingsError;
  console.error(`cloudroom-governor: ${errMsg(err)}`);
  if (err instanceof UsageError) console.error('run `cloudroom-governor help` for usage');
  process.exitCode = known ? 2 : 1;
});
