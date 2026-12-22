// Ask: a question or a change in your own words. A model reads the governor's state now and
// answers, and when you asked for a change it proposes operations. A proposed change is forecast
// and saved; nothing applies until you press Apply on the page.

import { propose, ChangeError, type ChangeRecord } from './changes.js';
import type { GovernorCore } from './governor.js';
import { machineNames, nameMachines, poolWords } from './machines.js';
import { usePct, windowWords } from './quota.js';
import { explain, pools } from './insight.js';
import { laneLabel, PRIORITY_NAMES, SETTING_LABELS } from './labels.js';
import { listPolicies } from './policies.js';
import { listPresets } from './presets.js';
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
export function context(core: GovernorCore): string {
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
  lines.push('', 'Settings (key = value: meaning):');
  for (const [k, v] of Object.entries(s)) {
    const label = SETTING_LABELS[k as keyof GovernorSettings]?.[0];
    if (label && typeof v !== 'object') lines.push(`- ${k} = ${JSON.stringify(v)}: ${label}`);
  }
  lines.push('', `Lanes on file: ${listPolicies(core.db).map((p) => p.id).join(', ')}`);
  return lines.join('\n');
}

function prompt(core: GovernorCore, text: string, history: AskTurn[], looking: string | null, machine: string | null): string {
  return `You are Optimus, the usage governor for a person's fleet of AI coding agents in Cloudroom. You decide when each agent thread may start, on which model, so their Claude, Codex and local model accounts last the week. Answer the person's message from the state below.

Rules:
- Answer only from the state below. If it doesn't say, say you can't tell.
- For a question, answer it and set change to null.
- For a request to change how you work, propose the smallest change that does it, as operations. It will be forecast and shown to the person; nothing applies until they press Apply. Never change a thread's model if they pinned it unless they asked.
- Never invent thread ids, lane ids or preset ids; use the ones below.
- Write plainly: no ids, no setting keys, no percent signs beyond what helps. Name models like "Claude Sonnet" or "the local model".

${OPS_HELP}

State now:
${context(core)}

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

export async function ask(core: GovernorCore, complete: Complete | null, text: string, history: AskTurn[] = [], who: { by: 'you' | 'agent'; threadId?: string | null } = { by: 'you' }, looking: string | null = null, machine: string | null = null): Promise<AskAnswer> {
  const s = core.settings();
  if (!complete) {
    const f = fallbackAnswer(core, text, machine);
    return { ...f, change: null, fallback: 'Ask needs Cloudroom 0.6.50 or later to reach a model.' };
  }
  let out: { [k: string]: Json };
  try {
    out = await complete({ prompt: prompt(core, text, history, looking, machine), outputSchema: ASK_SCHEMA, model: s.ask_model || undefined, reasoningEffort: 'low', timeoutMs: 60_000 });
  } catch (err) {
    const f = fallbackAnswer(core, text, machine);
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
    const change = propose(core, {
      title: typeof raw.title === 'string' && raw.title ? raw.title : text.slice(0, 120),
      ops: ops as never,
      who: who.by,
      source: who.by === 'agent' ? 'an agent' : 'Ask',
      threadId: who.threadId ?? null,
      note: typeof raw.tradeoff === 'string' ? raw.tradeoff : null,
    });
    return { reply, change, threadId, fallback: null };
  } catch (err) {
    const why = err instanceof ChangeError || err instanceof SyntaxError ? err.message : String(err);
    return { reply: `${reply} I couldn't turn that into a change I can check (${why}). Could you say it another way?`, change: null, threadId, fallback: null };
  }
}
