// Ask: a question or a change in your own words. A model reads the governor's state now and
// answers, and when you asked for a change it proposes operations. A proposed change is forecast
// and saved; nothing applies until you press Apply on the page.

import { decide, ChangeError, validateOps, type ChangeRecord } from './changes.js';
import { resolveThreads, type FoundThread, type Resolution, type SeenThread } from './find.js';
import type { GovernorCore } from './governor.js';
import { machineNames, nameMachines, poolWords } from './machines.js';
import { usePct, windowWords } from './quota.js';
import { explain, pools } from './insight.js';
import { laneLabel, PRIORITY_NAMES, SETTING_LABELS } from './labels.js';
import { listPolicies } from './policies.js';
import { getPreset, listPresets } from './presets.js';
import { snapshot } from './stats.js';
import type { GovernorSettings } from './settings.js';
import { listSources, sourceLabel } from './upstreams.js';

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** Cloudroom's text-only completion: one prompt, one JSON answer. */
export type Complete = (args: { prompt: string; outputSchema: { [k: string]: Json }; model?: string; reasoningEffort?: 'low' | 'medium' | 'high' | 'none' | 'xhigh'; timeoutMs?: number }) => Promise<{ [k: string]: Json }>;

export interface AskTurn {
  role: 'you' | 'optimus';
  text: string;
}

export interface AskAnswer {
  reply: string;
  /** The change it proposed, saved and forecast, waiting for Apply. */
  change: ChangeRecord | null;
  /** A thread the answer is about, for the page to link. */
  threadId: string | null;
  /** Set when the model couldn't be reached and a simpler answer was given. */
  fallback: string | null;
  /** When a name fits several threads: the ones to pick from (never guessed). */
  choices?: { threadId: string; title: string; detail: string }[];
  /** Archived threads that also fit the name: said, never offered. */
  archived?: string[];
  /** For each thread the proposed change touches: its actual model, its settings now and what was asked. */
  targets?: ThreadTarget[];
}

/** The threads Ask can see and what the person pointed at. */
export interface AskThreads {
  visible: SeenThread[];
  archived: SeenThread[];
  /** The thread on screen, if any: a hint that wins only a tie between threads of the same name. */
  selected?: string | null;
  /** The thread the person picked when Ask asked which one. */
  picked?: string | null;
}

/** One thread a change is for: what it runs on, its settings now, and what the change asks. */
export interface ThreadTarget {
  threadId: string;
  title: string;
  actual: { model: string | null; permissionMode: string | null; state: string };
  configured: { priority: string | null; preset: string | null; pinned: boolean };
  requested: { priority: string | null; preset: string | null };
  /** What the person should know before applying, in plain words. */
  warnings: string[];
}

/** A thread's record for Ask: state, actual model and permission, priority, preset and whether its model was picked by hand. */
export function threadRecord(core: GovernorCore, t: SeenThread) {
  const c = core.db.prepare(`SELECT priority, preset, pinned, provider, model, title FROM thread_class WHERE thread_id = ?`).get(t.id) as
    | { priority: number; preset: string | null; pinned: number; provider: string | null; model: string | null; title: string | null }
    | undefined;
  const leased = !!core.db.prepare(`SELECT 1 FROM leases WHERE thread_id = ?`).get(t.id);
  const waiting = !!core.db.prepare(`SELECT 1 FROM waiters WHERE thread_id = ?`).get(t.id);
  const state = waiting ? 'waiting' : leased || t.status === 'active' || t.status === 'starting' ? 'running' : t.status === 'error' ? 'failed' : 'idle';
  const provider = t.providerId ?? c?.provider ?? null;
  const model = t.model ?? c?.model ?? null;
  return {
    id: t.id,
    title: t.title ?? c?.title ?? 'untitled',
    state,
    model: provider ? (model ? `${provider}:${model}` : provider) : null,
    permissionMode: core.threadPermissionMode(t.id),
    priority: c ? PRIORITY_NAMES[c.priority as 0] : null,
    preset: c?.preset ? (getPreset(core.db, c.preset)?.name ?? c.preset) : null,
    pinned: c?.pinned === 1,
  };
}

function recordLine(r: ReturnType<typeof threadRecord>): string {
  return `- ${r.id} "${r.title}": ${r.state}${r.model ? `, runs on ${r.model}` : ''}${r.permissionMode ? ` in ${r.permissionMode} permission` : ''}, priority ${r.priority ?? 'not set yet'}, preset ${r.preset ?? 'none'}${r.pinned ? ', model picked by hand' : ''}`;
}

/** A plain sentence about one thread, from its record. */
function recordWords(r: ReturnType<typeof threadRecord>): string {
  const how = [r.model ? `It runs on ${r.model}${r.permissionMode ? ` in ${r.permissionMode} permission` : ''}` : null, r.priority ? `${r.priority} priority` : 'no priority yet', r.preset ? `preset ${r.preset}` : `no preset${r.pinned ? ' (its model was picked by hand)' : ''}`].filter(Boolean);
  return `"${r.title}" is ${r.state}. ${how.join(', ')}.`;
}

/** The question back when a name fits several threads. */
function whichOne(core: GovernorCore, res: Extract<Resolution, { kind: 'ambiguous' }>, visible: SeenThread[]): AskAnswer {
  const choices = res.candidates.map((f: FoundThread) => {
    const r = threadRecord(core, visible.find((t) => t.id === f.id)!);
    return { threadId: f.id, title: f.title, detail: [r.state, r.model, r.priority ? `${r.priority} priority` : null, r.preset ? `preset ${r.preset}` : null].filter(Boolean).join(' · ') };
  });
  return {
    reply: `I found ${choices.length} threads with a name like "${res.phrase}" among the ${res.searched} you can see. Which one?${res.archived.length ? ` (Also matched, but archived so not offered: ${res.archived.join(', ')}.)` : ''}`,
    change: null,
    threadId: null,
    fallback: null,
    choices,
    archived: res.archived,
  };
}

export const ASK_SCHEMA: { [k: string]: Json } = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'threadId', 'change'],
  properties: {
    reply: { type: 'string', description: 'Your answer in plain, friendly words, 1 to 4 short sentences. No jargon, no ids.' },
    threadId: { type: ['string', 'null'], description: 'The id of the one thread the question is about, if any.' },
    change: {
      type: ['object', 'null'],
      description: 'Only when the person asked for a change. Null for a question.',
      additionalProperties: false,
      required: ['title', 'tradeoff', 'ops'],
      properties: {
        title: { type: 'string', description: 'The change in a few plain words.' },
        tradeoff: { type: 'string', description: 'One sentence on what it costs or who waits longer.' },
        ops: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'json'],
            properties: {
              kind: { type: 'string', enum: ['settings', 'policy', 'policyDelete', 'preset', 'presetDelete', 'threadPriority', 'threadPreset', 'threadMove', 'source'] },
              json: { type: 'string', description: 'The operation fields as a JSON object string (see the operations list).' },
            },
          },
        },
      },
    },
  },
};

const OPS_HELP = `Operations (json is the object without "kind"):
- settings: {"patch": {"<setting key>": value}}
- policy: {"input": {"id": "<lane id>", ...fields to change}}  (fields: max_concurrent, reserved_slots, reserved_budget_pct 0..1, p2_pause_pct 0..1, p3_pause_pct 0..1, hard_stop_pct 0..1, fallbacks "provider:model, ...", quota_provider, upstream "local"|null, enabled 0|1, display_name)
- policyDelete: {"id": "<lane id>"}
- preset: {"input": {"id": "<preset id>", "name"?, "description"?, "lanes"?: "provider:model, provider:model" best first, "effort"?: "low"|"medium"|"high"|null, "needs"?: "vision, long_context", "step_down"?: "<preset id>"|null}}
- presetDelete: {"id": "<preset id>"}
- threadPriority: {"threadId": "<id>", "priority": 0|1|2|3, "reason": "<why>"}  (0 Urgent, 1 Normal, 2 Background, 3 Low)
- threadPreset: {"threadId": "<id>", "preset": "<preset id>"|null}
- threadMove: {"threadId": "<id>", "provider": "<provider>", "model": "<model>"}  (moves its next start to that model and keeps it there until it is given a preset or another model)
- source: {"id": "<source id>", "sourceKind": "account"|"local"|"free"|"api"|"unknown", "quota_provider": "claude-code"|"codex"|null}  (where a source's models are spent, for every harness that uses it)
"How hard to use each account" is the setting pace_reserve_pct: 25 Careful (ends near 75%), 10 Balanced (ends near 90%), 2 Use it all (ends near 98%).`;

const pctText = (x: number | null | undefined) => (x === null || x === undefined ? 'unknown' : `${Math.round(x * 100)}%`);

/** The governor's state now, in the words the model reads. */
export function context(core: GovernorCore, visible: SeenThread[] = []): string {
  const snap = snapshot(core);
  const s = core.settings();
  const lines: string[] = [];
  lines.push(`Time now: ${new Date(core.clock.now()).toISOString()}`);
  lines.push('', 'Accounts and lanes:');
  for (const p of snap.policies) {
    const q = p.quota;
    const now = core.clock.now();
    const wins = q?.windows.map((w) => `${windowWords(q, w, now)}${w.resetsAt && !w.noUseRecorded ? `, resets ${new Date(w.resetsAt).toISOString()}` : ''}`).join('; ');
    lines.push(
      `- lane ${p.policy.id} "${p.policy.display_name}" (${laneLabel({ provider: p.policy.provider, model: p.policy.model_pattern })}): ${p.poolKind}, ${p.active} running of ${p.policy.max_concurrent} (shared slots ${p.sharedBusy} of ${p.policy.max_concurrent - p.policy.reserved_slots} busy, ${p.openSlots} open to non-urgent work, ${p.urgentOnlySlots} free only for Urgent), ${p.waitingByPriority.reduce((a, b) => a + b, 0)} waiting, use ${q?.state === 'ok' ? (q.measured ? usePct(p.utilization) : 'not measured') : `${usePct(p.utilization)} of its token budget`}${wins ? ` (${wins})` : ''}${p.pace && q?.measured ? `, ${p.pace.slack >= 0 ? `${p.pace.slack.toFixed(1)} points under` : `${(-p.pace.slack).toFixed(1)} points over`} the ${p.pace.label} pace line` : ''}${p.holdReason ? `, holding: ${p.holdReason}` : ''}, kept for urgent ${pctText(p.policy.reserved_budget_pct)}, fallbacks "${p.policy.fallbacks}"`,
    );
  }
  lines.push('', 'Pools (what each lane spends):');
  for (const pool of pools(core)) lines.push(`- ${poolWords(pool.key, core.machines)}: ${pool.note}; lanes ${pool.lanes.map((l) => l.id).join(', ')}; ${pool.running} running${pool.hosts.some((h) => h !== '') ? `; read on ${machineNames(pool.hosts, core.machines)}` : ''}`);
  lines.push('', 'Model sources (where harness models are spent; a harness like OpenCode or Hermes is only a route):');
  for (const u of listSources(core.db)) lines.push(`- ${u.source.id} "${sourceLabel(u.source.id)}": ${u.source.kind}${u.source.quota_provider ? ` (${u.source.quota_provider} account)` : ''}; used through ${u.routes.map((r) => r.provider).join(', ') || 'nothing yet'}`);
  lines.push('', 'Presets (lanes best first):');
  for (const p of listPresets(core.db)) lines.push(`- ${p.id} "${p.name}": ${p.lanes}${p.effort ? `, effort ${p.effort}` : ''}${p.needs ? `, needs ${p.needs}` : ''}${p.step_down ? `, may step down to ${p.step_down}` : ''}. ${p.description}`);
  lines.push('', 'Threads running now:');
  for (const t of snap.running.slice(0, 40)) lines.push(`- ${t.thread_id} "${t.title ?? 'untitled'}": ${PRIORITY_NAMES[t.priority as 0]}, lane ${t.policy_id}${t.preset ? `, preset ${t.preset}` : ''}`);
  if (!snap.running.length) lines.push('- none');
  lines.push('', 'Threads waiting now (with why):');
  for (const t of snap.waiting.slice(0, 30)) {
    let why = t.reason ?? '';
    try {
      why = explain(core, t.thread_id).summary;
    } catch {
      // keep the stored reason
    }
    lines.push(`- ${t.thread_id} "${t.title ?? 'untitled'}": ${PRIORITY_NAMES[t.priority as 0]}${t.preset ? `, preset ${t.preset}` : ''}. ${why}`);
  }
  if (!snap.waiting.length) lines.push('- none');
  // Idle threads are threads too: a name the person uses may be one of these.
  const busy = new Set([...snap.running, ...snap.waiting].map((t) => t.thread_id));
  const rest = visible.filter((t) => !busy.has(t.id));
  if (rest.length) {
    lines.push('', `Other threads you can see (${rest.length}, idle or not held by Optimus${rest.length > 200 ? '; the 200 newest' : ''}):`);
    for (const t of rest.slice(0, 200)) lines.push(recordLine(threadRecord(core, t)));
  }
  lines.push('', 'Settings (key = value: meaning):');
  for (const [k, v] of Object.entries(s)) {
    const label = SETTING_LABELS[k as keyof GovernorSettings]?.[0];
    if (label && typeof v !== 'object') lines.push(`- ${k} = ${JSON.stringify(v)}: ${label}`);
  }
  lines.push('', `Lanes on file: ${listPolicies(core.db).map((p) => p.id).join(', ')}`);
  return lines.join('\n');
}

function prompt(core: GovernorCore, text: string, history: AskTurn[], looking: string | null, machine: string | null, visible: SeenThread[] = [], named: string[] = []): string {
  return `You are Optimus, the usage governor for a person's fleet of AI coding agents in Cloudroom. You decide when each agent thread may start, on which model, so their Claude, Codex and local model accounts last the week. Answer the person's message from the state below.

Rules:
- Answer only from the state below. If it doesn't say, say you can't tell.
- For a question, answer it and set change to null.
- For a request to change how you work, propose the smallest change that does it, as operations. Optimus applies it at once and records it in History, where it can be undone; only a change that deletes a lane or a preset waits for the person. Never change a thread's model if they pinned it unless they asked.
- Never invent thread ids, lane ids or preset ids; use the ones below.
- A thread the person names is found for you under "Threads the person named"; use that id. Never say a thread does not exist: say which threads you can see instead.
- When the person asks for a thread's priority and its preset together, put both operations in ONE change.
- Write plainly: no ids, no setting keys, no percent signs beyond what helps. Name models like "Claude Sonnet" or "the local model".

${OPS_HELP}

State now:
${context(core, visible)}
${named.length ? `\nThreads the person named (found by Optimus among the ${visible.length} they can see; use these ids):\n${named.join('\n')}\n` : ''}

${looking ? `The person is looking at: ${looking}. "This", "it" or "this thread" likely means that.\n\n` : ''}${machine ? `The machine they ask about, from Cloudroom's own catalog: ${machine}\n\n` : ''}Conversation so far:
${history
  .slice(-6)
  .map((h) => `${h.role === 'you' ? 'Person' : 'Optimus'}: ${h.text}`)
  .join('\n') || '(none)'}

Person: ${text}`;
}

/** A plain answer from the state alone, when the model can't be reached. */
function fallbackAnswer(core: GovernorCore, text: string, machine: string | null = null): { reply: string; threadId: string | null } {
  // A question about a machine answers from that machine's catalog.
  if (machine && /\b(models?|machines?|available|availability)\b/i.test(text)) return { reply: machine, threadId: null };
  const snap = snapshot(core);
  const words = text.toLowerCase();
  const hit = [...snap.waiting, ...snap.running].find((t) => t.title && words.includes(t.title.toLowerCase().slice(0, 24)));
  if (hit) {
    try {
      return { reply: explain(core, hit.thread_id).summary, threadId: hit.thread_id };
    } catch {
      // fall through
    }
  }
  if (/\bwait|held|waiting|stuck\b/.test(words) && snap.waiting.length) {
    const t = snap.waiting[0]!;
    return { reply: `${snap.waiting.length} thread${snap.waiting.length === 1 ? ' is' : 's are'} waiting. The first, "${t.title ?? 'untitled'}": ${explain(core, t.thread_id).summary}`, threadId: t.thread_id };
  }
  return { reply: `${snap.totals.running} threads are running and ${snap.totals.waiting} waiting.`, threadId: null };
}

export async function ask(
  core: GovernorCore,
  complete: Complete | null,
  text: string,
  history: AskTurn[] = [],
  who: { by: 'you' | 'agent'; threadId?: string | null } = { by: 'you' },
  looking: string | null = null,
  machine: string | null = null,
  threads: AskThreads | null = null,
): Promise<AskAnswer> {
  const s = core.settings();
  // Find the threads the message names, among every thread the person can see (idle ones too),
  // before any model reads it: a name that fits several is asked about, never guessed.
  const visible = threads?.visible ?? [];
  const res = threads ? resolveThreads(text, visible, threads.archived, { picked: threads.picked, selected: threads.selected }) : ({ kind: 'none', searched: 0 } as Resolution);
  if (res.kind === 'ambiguous') return whichOne(core, res, visible);
  const found = res.kind === 'found' ? res.threads.map((f) => threadRecord(core, visible.find((t) => t.id === f.id)!)) : [];
  const named = found.map(recordLine);
  if (!complete) {
    const f = found.length ? { reply: found.map(recordWords).join(' '), threadId: found[0]!.id } : fallbackAnswer(core, text, machine);
    return { ...f, change: null, fallback: 'Ask needs Cloudroom 0.6.50 or later to reach a model.' };
  }
  let out: { [k: string]: Json };
  try {
    out = await complete({ prompt: prompt(core, text, history, looking, machine, visible, named), outputSchema: ASK_SCHEMA, model: s.ask_model || undefined, reasoningEffort: 'low', timeoutMs: 60_000 });
  } catch (err) {
    const f = found.length ? { reply: found.map(recordWords).join(' '), threadId: found[0]!.id } : fallbackAnswer(core, text, machine);
    return { ...f, change: null, fallback: `The model for Ask couldn't answer (${err instanceof Error ? err.message : String(err)}), so this answer comes from the governor alone.` };
  }
  // A machine is named in the reply, even if the model echoed an id.
  const reply = typeof out.reply === 'string' && out.reply.trim() ? nameMachines(out.reply.trim(), core.machines) : 'I have no answer for that.';
  const threadId = typeof out.threadId === 'string' && out.threadId ? out.threadId : null;
  const raw = out.change as { title?: Json; tradeoff?: Json; ops?: Json } | null | undefined;
  if (!raw || !Array.isArray(raw.ops) || !raw.ops.length) return { reply, change: null, threadId, fallback: null };
  try {
    const ops = raw.ops.map((o) => {
      const op = o as { kind?: Json; json?: Json };
      const fields = typeof op.json === 'string' ? (JSON.parse(op.json) as Record<string, unknown>) : {};
      return { ...fields, kind: op.kind };
    });
    // What each thread has now and what is asked, read before the change applies.
    const targets = targetsOf(core, { ops: validateOps(core, ops as never) } as ChangeRecord, visible);
    const change = await decide(core, {
      title: typeof raw.title === 'string' && raw.title ? raw.title : text.slice(0, 120),
      ops: ops as never,
      who: who.by,
      source: who.by === 'agent' ? 'an agent' : 'Ask',
      threadId: who.threadId ?? null,
      note: typeof raw.tradeoff === 'string' ? raw.tradeoff : null,
    });
    return { reply, change, threadId, fallback: null, targets };
  } catch (err) {
    const why = err instanceof ChangeError || err instanceof SyntaxError ? err.message : String(err);
    return { reply: `${reply} I couldn't turn that into a change I can check (${why}). Could you say it another way?`, change: null, threadId, fallback: null };
  }
}

/**
 * For each thread a change sets the priority or preset of: its actual model and permission, its
 * settings now, what the change asks, and what to know first (a preset ends a model picked by hand;
 * no model of the preset can take it; the priority is already that).
 */
export function targetsOf(core: GovernorCore, change: ChangeRecord, visible: SeenThread[] = []): ThreadTarget[] {
  const ops = change.ops as { kind: string; threadId?: string; priority?: number; preset?: string | null }[];
  const ids = [...new Set(ops.filter((o) => (o.kind === 'threadPriority' || o.kind === 'threadPreset') && o.threadId).map((o) => o.threadId!))];
  return ids.map((id) => {
    const seen = visible.find((t) => t.id === id) ?? { id, title: null };
    const r = threadRecord(core, seen);
    const pr = ops.find((o) => o.kind === 'threadPriority' && o.threadId === id);
    const ps = ops.find((o) => o.kind === 'threadPreset' && o.threadId === id);
    const preset = ps?.preset ? getPreset(core.db, ps.preset) : null;
    const requested = { priority: pr && typeof pr.priority === 'number' ? PRIORITY_NAMES[pr.priority as 0] : null, preset: ps ? (preset?.name ?? ps.preset ?? 'none') : null };
    const warnings: string[] = [];
    if (requested.priority && requested.priority === r.priority) warnings.push(`Its priority is already ${r.priority}: that part changes nothing.`);
    if (preset) {
      if (r.pinned) warnings.push(`A preset ends the model picked by hand: at its next start Optimus picks from ${preset.name}'s models instead of ${r.model ?? 'its model'}.`);
      else if (!r.preset && r.model) warnings.push(`With a preset, Optimus may move it off ${r.model} at its next start.`);
      const c = core.db.prepare(`SELECT provider, model, host_id FROM thread_class WHERE thread_id = ?`).get(id) as { provider: string | null; model: string | null; host_id: string | null } | undefined;
      const lanes = core.presetCandidates(preset, c?.host_id ?? null, undefined, c?.provider ? { provider: c.provider, model: c.model } : null, r.permissionMode).filter((x) => !x.stepDown);
      const first = lanes.find((x) => x.usable);
      if (first) warnings.push(`Its next start would be on ${laneLabel(first.lane)}${r.permissionMode ? `, which takes ${r.permissionMode} permission` : ''}.`);
      else if (lanes.length) warnings.push(`None of ${preset.name}'s models can take it now: ${lanes[0]!.why ?? 'not usable'}.`);
    }
    return {
      threadId: id,
      title: r.title,
      actual: { model: r.model, permissionMode: r.permissionMode, state: r.state },
      configured: { priority: r.priority, preset: r.preset, pinned: r.pinned },
      requested,
      warnings,
    };
  });
}
