import { useRealtime, useRpc } from '@cloudroom-dev/plugin-sdk/app';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { rpcContract } from '../../server.js';
import type { GovernorSettings } from '../core/settings.js';
import type { ModelPolicy } from '../core/types.js';

type FieldType = 'text' | 'opt' | 'int' | 'pct';
const POLICY_FIELDS: [keyof ModelPolicy, string, FieldType, string?][] = [
  ['display_name', 'Name', 'text'],
  ['provider', 'Provider', 'text', 'Provider id (claude-code, codex, opencode, acp-hermes-agent…) or *'],
  ['model_pattern', 'Model', 'text', 'Model id, a pattern like *qwen*, or * for all'],
  ['max_concurrent', 'Max running threads', 'int'],
  ['reserved_slots', 'Slots kept for P0', 'int'],
  ['min_launch_interval_ms', 'Min time between starts (ms)', 'int', 'P0 skips this'],
  ['fallbacks', 'Fallback models', 'opt', 'In order: provider or provider:model, comma separated (e.g. codex). Held agent work moves here when it can run now'],
  ['quota_provider', 'Budget from account usage of', 'opt', 'Provider id (claude-code, codex) whose 5h and weekly usage sets the budget. For an ACP lane, the account it really spends (e.g. claude-code for Hermes on Claude). Empty = token budget'],
  ['upstream', 'Runs on your own machine', 'opt', "local: a model on a machine of yours, with no account quota. Empty otherwise. An ACP lane with no account and not local is unverified: it runs only when picked and is never a fallback"],
  ['window_seconds', 'Token budget window (seconds)', 'int', '18000 = 5 h; used when there is no account usage'],
  ['window_token_budget', 'Token budget per window', 'int', 'cached input counts at the cache weight below'],
  ['reserved_budget_pct', 'Budget kept for P0', 'pct'],
  ['p3_pause_pct', 'Hold P3 at', 'pct'],
  ['p2_pause_pct', 'Hold P2 at', 'pct'],
  ['hard_stop_pct', 'Hard stop at', 'pct', 'Only P0 starts; running P2/P3 are stopped and resume later'],
];

const NEW_POLICY: Partial<ModelPolicy> = {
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

const SETTING_LABELS: Record<keyof GovernorSettings, [string, string?]> = {
  tick_interval_ms: ['Check every (ms)', 'How often slots are reconciled and held threads re-asked'],
  missing_grace_ms: ['Free a vanished thread after (ms)'],
  preemption_enabled: ['Let P0 stop lower-tier threads on a full model'],
  preemptible_min_priority: ['Lowest tier P0 may stop', '2 = P2 and P3, 3 = P3 only'],
  preempt_timeout_ms: ['Ask a stopping thread again after (ms)', 'its slot stays counted until it has stopped'],
  resume_after_preemption: ['Ask a stopped thread to carry on afterwards'],
  resume_message: ['Message sent to a stopped thread'],
  p0_origin_plugins: ['Plugins whose threads are P0', 'comma separated plugin ids'],
  p3_origin_plugins: ['Plugins whose threads are P3', 'comma separated plugin ids'],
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
  pace_reserve_pct: ['Points of each window kept back from the pace line', 'for P0 and you, until the window ends'],
  min_slack_pct: ['P2/P3 need this many points of slack below the pace line'],
  account_day_cap_pct: ['Most P2/P3 work may use of an account per day (points)'],
  thread_day_cap_pct: ['Most one P2/P3 thread may use of an account per day (points)'],
  reroute_enabled: ['Move held work to a policy\'s fallback models', 'only messages from agents, never a model you picked'],
  return_ticks: ['Move back home after this many checks with home eligible'],
  return_tick_gap_ms: ['…counting at most one check per (ms)'],
  min_dwell_ms: ['…and not before this long on the fallback (ms)'],
  hold_new_work: ['Hold all new non-P0 work', 'running turns finish; held work starts when you turn this off'],
  auto_policies: ['Add a policy by itself for each provider nothing covers'],
  auto_max_concurrent: ['Slots for an automatically added policy'],
  turn_estimate_ms: ['Expected length of a turn until some are seen', 'ms; used to forecast what running work will still use'],
  pace_line_enabled: ['Hold P2/P3 to each window\'s pace line', 'day N of a week allows N/7 of it, less the reserve; starts slow down near the line'],
  p0_stop_pct: ['Account usage at which even P0 waits', '0 to 1; the provider would refuse it past this'],
  recovery_enabled: ['Try failed turns again by themselves', 'network, provider and app-restart failures; each retry still waits for budget'],
  recovery_max_attempts: ['Most retries of one turn'],
  recovery_backoff_ms: ['Wait before the first retry (ms)', 'doubles for each further retry'],
  recovery_backoff_max_ms: ['Longest wait between retries (ms)'],
  recovery_storm_limit: ['Most retries per policy in an hour', 'past this, failures are left for you'],
  recovery_retry_interactive: ['Also retry your own (P1) threads', 'off: you see the failure and decide'],
  heartbeat_interval_ms: ['Heartbeat every (ms)', 'how often the Uptime Kuma push URL below is pinged; set the monitor to at least twice this'],
};

export function SettingsView() {
  const rpc = useRpc<typeof rpcContract>();
  const [policies, setPolicies] = useState<ModelPolicy[] | null>(null);
  const [settings, setSettings] = useState<GovernorSettings | null>(null);
  const [heartbeatUrlSet, setHeartbeatUrlSet] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [p, s] = await Promise.all([rpc.call('policies.list', null), rpc.call('settings.get', null)]);
      setPolicies(p.policies as ModelPolicy[]);
      setSettings(s.settings as GovernorSettings);
      setHeartbeatUrlSet(s.heartbeatUrlSet);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [rpc]);
  useEffect(() => void load(), [load]);
  useRealtime('changed', () => {
    // Policies only change through this page or the CLI; refetch the list but keep open forms.
    void rpc.call('policies.list', null).then((p) => setPolicies(p.policies as ModelPolicy[])).catch(() => undefined);
  });

  if (loadError) return <div className="p-5 text-sm text-destructive">Couldn't load settings: {loadError}</div>;
  if (!policies || !settings) return <div className="p-5 text-sm text-muted-foreground">Loading…</div>;
  return (
    <div className="flex flex-col gap-4 p-5" data-testid="governor-settings">
      <section>
        <h2 className="text-sm font-semibold text-foreground">Model policies</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Each thread start is matched to the most specific policy by provider and model. Threads no policy matches run without limits. Changes apply to the next
          start; nothing running is stopped.
        </p>
        <div className="flex flex-col gap-2">
          {policies.map((p) => (
            <details key={p.id} className="rounded-lg border border-border bg-card p-3" data-policy={p.id}>
              <summary className="cursor-pointer text-sm">
                <span className="font-semibold text-foreground">{p.display_name}</span>{' '}
                <span className="text-xs text-muted-foreground">
                  {p.provider}/{p.model_pattern} · {p.max_concurrent} slots ({p.reserved_slots} for P0) · {p.window_token_budget.toLocaleString()} tokens per{' '}
                  {Math.round(p.window_seconds / 360) / 10} h{p.enabled ? '' : ' · disabled'}
                </span>
              </summary>
              <PolicyForm policy={p} onSaved={load} />
            </details>
          ))}
          <details className="rounded-lg border border-dashed border-border p-3" data-policy="new">
            <summary className="cursor-pointer text-sm font-semibold text-foreground">Add a policy</summary>
            <PolicyForm policy={NEW_POLICY} isNew onSaved={load} />
          </details>
        </div>
      </section>
      <section>
        <h2 className="text-sm font-semibold text-foreground">Global settings</h2>
        <GlobalForm settings={settings} onSaved={setSettings} />
        <HeartbeatUrlForm isSet={heartbeatUrlSet} onSaved={setHeartbeatUrlSet} />
      </section>
    </div>
  );
}

function PolicyForm({ policy, isNew, onSaved }: { policy: Partial<ModelPolicy>; isNew?: boolean; onSaved: () => Promise<void> }) {
  const rpc = useRpc<typeof rpcContract>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const body: Record<string, string | number> = {};
    for (const [k, , type] of POLICY_FIELDS) {
      const raw = String(form.get(k) ?? '').trim();
      body[k] = type === 'text' ? raw : type === 'opt' ? (raw === '' ? (k === 'fallbacks' ? '' : (null as unknown as string)) : raw) : type === 'pct' ? Number(raw) / 100 : Number(raw);
    }
    body.enabled = form.get('enabled') ? 1 : 0;
    const id = isNew ? String(form.get('id') ?? '').trim() : policy.id!;
    const r = await rpc.call('policies.upsert', { ...body, id } as Parameters<typeof rpc.call<'policies.upsert'>>[1]);
    setMsg(r.ok ? { ok: true, text: 'Saved' } : { ok: false, text: r.error ?? 'Not saved' });
    if (r.ok) await onSaved();
  }

  async function remove() {
    if (!window.confirm(`Delete the ${policy.display_name} policy?`)) return;
    const r = await rpc.call('policies.delete', { id: policy.id! });
    if (r.ok) await onSaved();
    else setMsg({ ok: false, text: r.error ?? 'Not deleted' });
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="mt-3" data-form={isNew ? 'new-policy' : `policy-${policy.id}`}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {isNew && <Field label="Policy id" hint="lowercase, e.g. local-qwen" name="id" defaultValue="" type="text" required />}
        {POLICY_FIELDS.map(([k, label, type, hint]) => {
          const v = policy[k];
          const value = type === 'pct' && typeof v === 'number' ? Math.round(v * 1000) / 10 : v ?? '';
          return <Field key={k} name={k} label={type === 'pct' ? `${label} (%)` : label} hint={hint} type={type} defaultValue={String(value)} required={type !== 'opt' && (k !== 'display_name' || !isNew)} />;
        })}
        <label className="flex items-center gap-2 text-sm text-foreground">
          <input type="checkbox" name="enabled" defaultChecked={policy.enabled !== 0} />
          Enabled
        </label>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button type="submit" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground">
          {isNew ? 'Add policy' : 'Save'}
        </button>
        {!isNew && (
          <button type="button" onClick={() => void remove()} className="rounded-md border border-border px-3 py-1.5 text-sm text-destructive">
            Delete
          </button>
        )}
        {msg && <span className={`text-xs ${msg.ok ? 'text-emerald-600' : 'text-destructive'}`} role="status">{msg.text}</span>}
      </div>
    </form>
  );
}

function Field({ name, label, hint, type, defaultValue, required }: { name: string; label: string; hint?: string; type: FieldType; defaultValue: string; required?: boolean }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <input
        name={name}
        defaultValue={defaultValue}
        required={required}
        type={type === 'text' || type === 'opt' ? 'text' : 'number'}
        step={type === 'pct' ? '0.1' : '1'}
        min={type === 'text' || type === 'opt' ? undefined : 0}
        className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
      />
      {hint && <span className="text-[11px]">{hint}</span>}
    </label>
  );
}

function GlobalForm({ settings, onSaved }: { settings: GovernorSettings; onSaved: (s: GovernorSettings) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(settings)) {
      if (typeof v === 'boolean') out[k] = form.get(k) === 'on';
      else if (typeof v === 'number') out[k] = Number(form.get(k));
      else if (Array.isArray(v))
        out[k] = String(form.get(k) ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      else out[k] = String(form.get(k) ?? '');
    }
    const r = await rpc.call('settings.update', out as Parameters<typeof rpc.call<'settings.update'>>[1]);
    setMsg(r.ok ? { ok: true, text: 'Saved' } : { ok: false, text: r.error ?? 'Not saved' });
    if (r.ok) onSaved(r.settings as GovernorSettings);
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="mt-2 rounded-lg border border-border bg-card p-3" data-form="global-settings">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {(Object.keys(SETTING_LABELS) as (keyof GovernorSettings)[]).map((k) => {
          const v = settings[k];
          const [label, hint] = SETTING_LABELS[k];
          if (typeof v === 'boolean')
            return (
              <label key={k} className="flex items-center gap-2 text-sm text-foreground">
                <input type="checkbox" name={k} defaultChecked={v} />
                {label}
              </label>
            );
          return (
            <label key={k} className={`flex flex-col gap-1 text-xs text-muted-foreground ${k === 'resume_message' ? 'sm:col-span-2 lg:col-span-3' : ''}`}>
              {label}
              <input
                name={k}
                defaultValue={Array.isArray(v) ? v.join(', ') : String(v)}
                type={typeof v === 'number' ? 'number' : 'text'}
                step={typeof v === 'number' ? 'any' : undefined}
                className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
              />
              {hint && <span className="text-[11px]">{hint}</span>}
            </label>
          );
        })}
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button type="submit" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground">
          Save settings
        </button>
        {msg && <span className={`text-xs ${msg.ok ? 'text-emerald-600' : 'text-destructive'}`} role="status">{msg.text}</span>}
      </div>
    </form>
  );
}

/**
 * The heartbeat URL is a secret: the page never receives it, only whether one is set. Typing a new
 * one replaces it; Clear turns the heartbeat off.
 */
function HeartbeatUrlForm({ isSet, onSaved }: { isSet: boolean; onSaved: (isSet: boolean) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [value, setValue] = useState('');

  async function save(url: string | null) {
    const r = await rpc.call('heartbeat.set', { url });
    setMsg(r.ok ? { ok: true, text: url ? 'Saved' : 'Cleared' } : { ok: false, text: r.error ?? 'Not saved' });
    if (r.ok) setValue('');
    onSaved(r.heartbeatUrlSet);
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save(value.trim());
      }}
      className="mt-2 rounded-lg border border-border bg-card p-3"
      data-form="heartbeat-url"
    >
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        <span>
          Heartbeat URL (Uptime Kuma push): <span className="font-semibold text-foreground" data-testid="heartbeat-url-state">{isSet ? 'set' : 'not set'}</span>
        </span>
        <input
          name="heartbeat_url"
          type="password"
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={isSet ? 'Type a new https URL to replace it' : 'https://your-kuma/api/push/…'}
          className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
        />
        <span className="text-[11px]">
          Pinged every heartbeat interval with status up or down; Kuma alerts when the pings stop or say down. https only. Kept as a secret and never shown again.
        </span>
      </label>
      <div className="mt-3 flex items-center gap-2">
        <button type="submit" className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground" disabled={value.trim() === ''}>
          Save URL
        </button>
        {isSet && (
          <button type="button" onClick={() => void save(null)} className="rounded-md border border-border px-3 py-1.5 text-sm text-destructive">
            Clear
          </button>
        )}
        {msg && <span className={`text-xs ${msg.ok ? 'text-emerald-600' : 'text-destructive'}`} role="status">{msg.text}</span>}
      </div>
    </form>
  );
}
