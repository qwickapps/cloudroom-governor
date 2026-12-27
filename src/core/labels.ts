// Plain-language names for settings and policy fields, shared by the page and the change log.
import type { GovernorSettings } from './settings.js';
import type { ModelPolicy, Priority } from './types.js';

export type FieldType = 'text' | 'opt' | 'int' | 'pct';
export const POLICY_FIELDS: [keyof ModelPolicy, string, FieldType, string?][] = [
  ['display_name', 'Name', 'text'],
  ['provider', 'Provider', 'text', 'Provider id (claude-code, codex, opencode, acp-hermes-agent…) or *'],
  ['model_pattern', 'Model', 'text', 'Model id, a pattern like *qwen*, or * for all'],
  ['max_concurrent', 'Max running threads', 'int'],
  ['reserved_slots', 'Slots kept for P0', 'int'],
  ['min_launch_interval_ms', 'Min time between starts (ms)', 'int', 'P0 skips this'],
  ['fallbacks', 'Fallback models', 'opt', 'In order: provider or provider:model, comma separated (e.g. codex). Held agent work moves here when it can run now'],
  [
    'quota_provider',
    'Budget from account usage of',
    'opt',
    'Provider id (claude-code, codex) whose 5h and weekly usage sets the budget. For an ACP lane, the account it really spends (e.g. claude-code for Hermes on Claude). Empty = token budget',
  ],
  [
    'upstream',
    'Runs on your own machine',
    'opt',
    'local: a model on a machine of yours, with no account quota. Empty otherwise. An ACP lane with no account and not local is unverified: it runs only when picked and is never a fallback',
  ],
  ['window_seconds', 'Token budget window (seconds)', 'int', '18000 = 5 h; used when there is no account usage'],
  ['window_token_budget', 'Token budget per window', 'int', 'cached input counts at the cache weight below'],
  ['reserved_budget_pct', 'Budget kept for P0', 'pct'],
  ['p3_pause_pct', 'Hold P3 at', 'pct'],
  ['p2_pause_pct', 'Hold P2 at', 'pct'],
  ['hard_stop_pct', 'Hard stop at', 'pct', 'Only P0 starts; running P2/P3 are stopped and resume later'],
];

export const NEW_POLICY: Partial<ModelPolicy> = {
  provider: '*',
  model_pattern: '*',
  max_concurrent: 4,
  reserved_slots: 1,
  min_launch_interval_ms: 3000,
  window_seconds: 18000,
  window_token_budget: 1_000_000,
  reserved_budget_pct: 0.2,
  p3_pause_pct: 0.55,
  p2_pause_pct: 0.7,
  hard_stop_pct: 0.98,
  quota_provider: null,
  upstream: null,
  fallbacks: '',
  enabled: 1,
};

export const SETTING_LABELS: Record<keyof GovernorSettings, [string, string?]> = {
  tick_interval_ms: ['Check every (ms)', 'How often slots are reconciled and held threads re-asked'],
  missing_grace_ms: ['Free a vanished thread after (ms)'],
  preemption_enabled: ['Let P0 stop lower-tier threads on a full model'],
  preemptible_min_priority: ['Lowest tier P0 may stop', '2 = P2 and P3, 3 = P3 only'],
  preempt_timeout_ms: ['Ask a stopping thread again after (ms)', 'its slot stays counted until it has stopped'],
  resume_after_preemption: ['Ask a stopped thread to carry on afterwards'],
  resume_message: ['Message sent to a stopped thread'],
  p0_origin_plugins: ['Plugins whose threads are P0', 'comma separated plugin ids'],
  p3_origin_plugins: ['Plugins whose threads are P3', 'comma separated plugin ids'],
  tier_metadata_plugins: ['Plugins whose metadata sets the tier and preset of threads they start', 'comma separated plugin ids; priority 1 or 2 only'],
  subagent_priority: ['Tier for subagents (threads with a parent)'],
  default_priority: ['Tier for other threads'],
  composer_priority: ['A message you send from the app is at least tier'],
  trust_metadata_p0: ['Allow P0 from thread metadata', 'any agent can write metadata'],
  rate_limit_hold_ms: ['Hold after a rate limit with no reset time (ms)'],
  waiter_stale_ms: ['Forget a held thread not re-asked for (ms)'],
  retention_days: ['Keep history for (days)'],
  quota_poll_ms: ['Read account usage every (ms)'],
  quota_stale_ms: ['Account usage older than this is not used (ms)', 'the token budget is used instead'],
  pace_lookback_ms: ['Work out the usage pace over (ms)'],
  cache_read_weight: ['Weight of cached input in token budgets', '0 = not counted, 1 = counted fully'],
  stop_at_hard_stop: ['At a hard stop, stop running P2/P3 threads', 'they are asked to carry on later'],
  pace_alpha: ['Pace smoothing (0 to 1)', 'weight of the newest step in the usage rate'],
  pace_p3_at_pct: ['Hold P3 when use at reset is projected at (%)'],
  pace_p2_at_pct: ['Hold P2 too when projected at (%)'],
  pace_release_reads: ['Lift a pace hold after this many readings under 90% of it'],
  pace_floor: ['Ignore the pace until the window is this used (0 to 1)'],
  level_resume_reads: ['Drop a budget level after this many readings below it'],
  level_resume_gap: ['…and this far below its threshold (0 to 1)'],
  drop_confirm_points: ['Believe a drop of more than this many points after 3 matching readings'],
  inflight_reserve: ['Account usage reserved per thread started since the last reading (0 to 1)', '0.02 = 2 points each'],
  account_pace: ['Pace and emergency reserve per account'],
  pace_reserve_pct: ['Points of each window kept back from the pace line', 'for P0 and you, until the window ends'],
  use_resets: ['Use quota fully while a usage reset is available', 'pacing stops for that account until the reset is used or expires'],
  room_guard: ['Wait for room on a busy machine', 'new agent work waits while a machine is short of memory or CPU; nothing running is stopped'],
  usage_resets: ['Usage resets you have', 'one per account, with its expiry'],
  reset_use_at_pct: ['Ask for the reset when a window is this full', '0.9 is 90%'],
  reset_use_within_ms: ['...or when it expires within this long'],
  min_slack_pct: ['P2/P3 need this many points of slack below the pace line'],
  account_day_cap_pct: ['Most P2/P3 work may use of an account per day (points)'],
  thread_day_cap_pct: ['Most one P2/P3 thread may use of an account per day (points)'],
  reroute_enabled: ["Move held work to a policy's fallback models", 'only messages from agents, never a model you picked'],
  spread_lanes: ['Also move held agent work to these models', 'provider:model, comma separated; a local model goes first; each is checked on the thread’s machine'],
  return_ticks: ['Move back home after this many checks with home eligible'],
  return_tick_gap_ms: ['…counting at most one check per (ms)'],
  min_dwell_ms: ['…and not before this long on the fallback (ms)'],
  hold_new_work: ['Hold all new non-P0 work', 'running turns finish; held work starts when you turn this off'],
  auto_policies: ['Add a policy by itself for each provider nothing covers'],
  auto_max_concurrent: ['Slots for an automatically added policy'],
  turn_estimate_ms: ['Expected length of a turn until some are seen', 'ms; used to forecast what running work will still use'],
  pace_line_enabled: ["Hold P2/P3 to each window's pace line", 'day N of a week allows N/7 of it, less the reserve; starts slow down near the line'],
  p0_stop_pct: ['Account usage at which even P0 waits', '0 to 1; the provider would refuse it past this'],
  ask_model: ['Model Ask uses', "provider/model, like claude-code/claude-haiku-5-5. Empty: Cloudroom's own inference model. A cheap model is enough"],
  default_preset: ['Preset for new threads', 'A preset id (super-smart, smart, average, lightweight), or empty: a new thread keeps the model it was given'],
  recovery_enabled: ['Try failed turns again by themselves', 'network, provider and app-restart failures; each retry still waits for budget'],
  recovery_max_attempts: ['Most retries of one turn'],
  recovery_backoff_ms: ['Wait before the first retry (ms)', 'doubles for each further retry'],
  recovery_backoff_max_ms: ['Longest wait between retries (ms)'],
  recovery_storm_limit: ['Most retries per policy in an hour', 'past this, failures are left for you'],
  recovery_retry_interactive: ['Also retry your own (P1) threads', 'off: you see the failure and decide'],
  outage_failures: ['Mark a provider down after this many failures in a row', 'network and provider errors; its agent work moves to fallbacks or waits'],
  outage_window_ms: ['…all within this long of the first (ms)', 'after a pause, a failure this soon sends it back down'],
  outage_cooldown_ms: ['Avoid a down provider for (ms)', 'then one turn tries it; doubles each time that try fails'],
  outage_cooldown_max_ms: ['Longest a provider is avoided in one go (ms)', 'at least the pause above'],
  stall_enabled: ['Restart turns that stop making progress', 'stopped, then resumed through the same checkpoint; the Director always, your own (P1) threads only if retried above'],
  stall_after_ms: ['A turn is stalled after this long with no progress (ms)', "no new items, output or token use; Cloudroom's own idle watchdog counts too"],
  stall_max_restarts: ['Stall restarts per thread in 24 hours', 'then one move and restart if possible, or a parent alert. Zero only detects stalls'],
  stall_open_item_ms: ['While a tool call or command is still running, stalled only after (ms)', 'long builds and test runs are quiet without being stuck'],
};

/** Priority names on the page. P0 is the urgent tier with the reserve; most of your threads are Normal. */
export const PRIORITY_NAMES: Record<Priority, string> = { 0: 'Urgent', 1: 'Normal', 2: 'Background', 3: 'Low' };

export const PRIORITY_HELP: Record<Priority, string> = {
  0: 'Starts first and may use the reserve. Director and emergency work.',
  1: 'Your own threads and anything you start from the app.',
  2: 'Subagents and work agents start for themselves. Paced first.',
  3: 'Automations and loops. The first to wait.',
};

const PROVIDER_NAMES: Record<string, string> = {
  'acp-gh-copilot': 'GitHub Copilot',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
};

const BRANDS: Record<string, string> = { opencode: 'OpenCode', openai: 'OpenAI', openrouter: 'OpenRouter', lmstudio: 'LM Studio', deepseek: 'DeepSeek', xai: 'xAI' };

/** A provider id in plain words: claude-code is Claude Code, acp-hermes-agent is Hermes agent. */
export function providerLabel(provider: string): string {
  if (PROVIDER_NAMES[provider]) return PROVIDER_NAMES[provider];
  const base = provider.replace(/^acp-/, '').replace(/[-_]+/g, ' ').trim();
  if (!base) return provider;
  // Brand names keep their own spelling: acp-opencode-review is "OpenCode review".
  const [first = '', ...rest] = base.split(' ');
  const brand = BRANDS[first.toLowerCase()] ?? first.charAt(0).toUpperCase() + first.slice(1);
  return [brand, ...rest].join(' ');
}

/** A model id in plain words: claude-sonnet-5-5 is Claude Sonnet 5.5, custom:qwen4-think:default_model is Qwen4 think. */
export function modelLabel(model: string): string {
  const parts = model.split(':').filter((x) => x && x !== 'custom' && x !== 'default_model' && x !== 'default');
  // opencode/flint-v1.1-free is "Flint V1.1 Free": the source is shown apart.
  const core = (parts[0] ?? model).split('/').pop() || model;
  const words = core
    .replace(/(\d)-(\d)/g, '$1.$2')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => (/^gpt$/i.test(w) ? 'GPT' : /^[a-z]/.test(w) ? w.charAt(0).toUpperCase() + w.slice(1) : w));
  return words.join(' ') || model;
}

/** A lane in plain words: the model, and where it runs. */
export function laneLabel(l: { provider: string; model: string | null }): string {
  if (!l.model || l.model === '*') return providerLabel(l.provider);
  return `${modelLabel(l.model)} (${providerLabel(l.provider)})`;
}

/**
 * A thread's title kept short for lists and headings. Cloudroom titles a thread with its first
 * message, which can be a paragraph: this keeps its first sentence (or line) in plain words,
 * without markdown, links or a greeting, and cuts it at a word near `max` characters.
 */
export function shortTitle(title: string | null | undefined, max = 64): string | null {
  if (!title) return null;
  const plain = title
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    // Emphasis markers only, so thread_class and src/**/*.ts keep their underscores and stars.
    .replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/(^|[\s(])([*_])(?=\S)([^\n*_]*?\S)\2(?=[\s).,!?:;]|$)/gm, '$1$3')
    .replace(/^[\s#>*-]+/gm, '');
  let line = plain.split(/\n+/).map((l) => l.trim()).find(Boolean) ?? '';
  line = line.replace(/^(hey|hi|hello)\b[^,.!]{0,20}[,.!]\s*/i, '');
  // The first sentence end that isn't an abbreviation such as "e.g." or "etc.".
  let sentence: string | null = null;
  for (const m of line.matchAll(/[.!?](?=\s|$)/g)) {
    const upto = line.slice(0, m.index + 1);
    if (/\b(e\.g|i\.e|etc|vs|cf|approx|incl)\.$/i.test(upto)) continue;
    sentence = upto;
    break;
  }
  let s = (sentence && sentence.length >= 12 ? sentence : line).replace(/\s+/g, ' ').trim();
  s = s.replace(/[.:;,]+$/, '');
  if (s.length > max) {
    const cut = s.slice(0, max + 1);
    const space = cut.lastIndexOf(' ');
    s = (space > max * 0.6 ? cut.slice(0, space) : s.slice(0, max)).replace(/[\s,;:.-]+$/, '') + '…';
  }
  if (s) s = s[0]!.toUpperCase() + s.slice(1);
  return s || null;
}
