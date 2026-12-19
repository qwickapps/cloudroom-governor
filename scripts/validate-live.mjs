#!/usr/bin/env node
// Live check of the spec's Section 7 step 6 scenario on a real Cloudroom install.
//
//   node scripts/validate-live.mjs --project <projectId> [--provider opencode] [--model <qwen model id>] [--minutes 10]
//
// Run it on the machine where Cloudroom runs (room-cli must be on PATH), after installing the
// plugin. It starts 4 threads at P2 and then 2 at P0 on the model you name, watches the
// governor's status, then stops and archives every thread it started. Real tokens are used.
// While it runs it turns on trust_metadata_p0 so its own P0 threads count as P0, and puts the
// old value back at the end.
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    project: { type: 'string' },
    provider: { type: 'string', default: 'opencode' },
    model: { type: 'string' },
    minutes: { type: 'string', default: '10' },
    'room-cli': { type: 'string', default: process.env.ROOM_CLI ?? 'room-cli' },
  },
});
if (!args.project) {
  console.error('usage: node scripts/validate-live.mjs --project <projectId> [--provider opencode] [--model <model>] [--minutes 10]');
  process.exit(2);
}

const tag = `governor-e2e-${Date.now().toString(36)}`;
const room = (...a) => execFileSync(args['room-cli'], ['usage-governor', ...a], { encoding: 'utf8' });
const roomJson = (...a) => JSON.parse(room(...a));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prompt =
  'This is a load test for the usage governor. Write a detailed, roughly 800-word explanation of how a lighthouse lens works. Do not use tools.';

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures.push(what);
};

function spawn(priority, title) {
  const a = ['spawn', '--project', args.project, '--provider', args.provider, '--priority', String(priority), '--title', title, '--prompt', prompt, '--tag', tag, '--hidden', '--json'];
  if (args.model) a.push('--model', args.model);
  return roomJson(...a).threadId;
}

const trustBefore = roomJson('settings', 'get', 'trust_metadata_p0');
const ids = { p2: [], p0: [] };
let policyId = null;
let maxActive = 0;
let maxCap = null;
let reserved = null;
let preempted = false;
let resumed = false;
const p0SeenRunning = new Set();

try {
  room('settings', 'set', 'trust_metadata_p0', 'true');
  for (let i = 1; i <= 4; i++) ids.p2.push(spawn(2, `governor e2e P2 #${i}`));
  console.log(`started P2 threads: ${ids.p2.join(' ')}`);

  const deadline = Date.now() + Number(args.minutes) * 60_000;
  let p0Started = false;
  while (Date.now() < deadline) {
    const s = roomJson('status', '--json');
    const mine = new Set([...ids.p2, ...ids.p0]);
    const running = s.running.filter((r) => mine.has(r.thread_id));
    if (!policyId && running[0]) policyId = running[0].policy_id;
    const pol = s.policies.find((p) => p.policy.id === policyId);
    if (pol) {
      maxCap = pol.policy.max_concurrent;
      reserved = pol.policy.reserved_slots;
      maxActive = Math.max(maxActive, pol.active);
    }
    for (const r of running) if (ids.p0.includes(r.thread_id)) p0SeenRunning.add(r.thread_id);
    for (const e of s.recentEvents) {
      if (e.kind === 'preempted' && ids.p2.includes(e.thread_id)) preempted = true;
      if (e.kind === 'resumed' && ids.p2.includes(e.thread_id)) resumed = true;
    }
    const p2Running = running.filter((r) => ids.p2.includes(r.thread_id)).length;
    console.log(`${new Date().toISOString()}  policy ${policyId ?? '?'}  active ${pol?.active ?? '?'}/${maxCap ?? '?'}  ours running: P2 ${p2Running} P0 ${running.length - p2Running}  waiting ${s.waiting.filter((w) => mine.has(w.thread_id)).length}`);

    // Start the P0s once the shared slots are full of P2 work.
    if (!p0Started && pol && reserved !== null && p2Running >= maxCap - reserved) {
      ids.p0.push(spawn(0, 'governor e2e P0 #1'));
      await sleep(1000);
      ids.p0.push(spawn(0, 'governor e2e P0 #2'));
      console.log(`started P0 threads: ${ids.p0.join(' ')}`);
      p0Started = true;
    }
    if (p0Started && p0SeenRunning.size === 2 && preempted) break;
    await sleep(2000);
  }

  check(policyId !== null, `the threads matched a policy (${policyId})`);
  check(maxCap !== null && maxActive <= maxCap, `never more than ${maxCap} threads running on the policy (peak ${maxActive})`);
  check(ids.p0.length === 2, 'the P2 threads filled the shared slots, so the P0 threads were started');
  check(p0SeenRunning.size === 2, 'both P0 threads got a slot');
  check(preempted, 'a P2 thread was stopped to make room for a P0');
  if (preempted) console.log(`note  preempted thread asked to carry on: ${resumed ? 'yes' : 'not seen yet (it is sent once the stop completes)'}`);
} finally {
  try {
    room('settings', 'set', 'trust_metadata_p0', String(trustBefore));
  } catch (err) {
    console.error(`could not restore trust_metadata_p0 (was ${trustBefore}): ${err.message}`);
  }
  try {
    console.log(room('cleanup', '--tag', tag, '--project', args.project).trim());
  } catch (err) {
    console.error(`cleanup failed; run: room-cli usage-governor cleanup --tag ${tag} --project ${args.project}\n${err.message}`);
  }
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll checks passed');
process.exit(failures.length ? 1 : 0);
