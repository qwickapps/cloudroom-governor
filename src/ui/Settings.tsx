import { useRealtime, useRpc } from '@cloudroom-dev/plugin-sdk/app';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { rpcContract } from '../../server.js';
import type { GovernorSettings } from '../core/settings.js';
import type { ModelPolicy } from '../core/types.js';
import { laneLabel, NEW_POLICY, POLICY_FIELDS, providerLabel, SETTING_LABELS, type FieldType } from '../core/labels.js';

export function SettingsView() {
  const rpc = useRpc<typeof rpcContract>();
  const [policies, setPolicies] = useState<ModelPolicy[] | null>(null);
  const [settings, setSettings] = useState<GovernorSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [p, s] = await Promise.all([rpc.call('policies.list', null), rpc.call('settings.get', null)]);
      setPolicies(p.policies as ModelPolicy[]);
      setSettings(s.settings as GovernorSettings);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [rpc]);
  useEffect(() => void load(), [load]);
  useRealtime('changed', () => {
    // Policies only change through this page or the CLI; refetch the list but keep open forms.
    void rpc
      .call('policies.list', null)
      .then((p) => setPolicies(p.policies as ModelPolicy[]))
      .catch(() => undefined);
  });

  if (loadError) return <div className="op-error">Couldn't load settings: {loadError}</div>;
  if (!policies || !settings) return <div className="op-muted">Loading…</div>;
  return (
    <div className="op-stack-lg" data-testid="governor-settings">
      <section className="op-stack">
        <div className="op-stack" style={{ gap: 4 }}>
          <h2 className="op-h2">Lanes</h2>
          <p className="op-small">
            A lane covers a provider and its models. Each start counts against every lane that covers it. Changes apply from the next start; nothing running is stopped.
          </p>
        </div>
        <div className="op-lane-cards">
          {policies.map((p) => (
            <details key={p.id} className="op-card op-card-tight op-lane-card" data-policy={p.id}>
              <summary>
                <span className="op-lane-card-head">
                  <span className="op-strong">{p.display_name}</span>
                  {!p.enabled && <span className="op-pill">Off</span>}
                </span>
                <span className="op-lane-card-meta">
                  <span className="op-pill">{laneLabel({ provider: p.provider, model: p.model_pattern === '*' ? null : p.model_pattern })}</span>
                  <span className="op-muted">
                    {p.max_concurrent} slots, {p.reserved_slots} kept for urgent ·{' '}
                    {p.quota_provider ? `${providerLabel(p.quota_provider)} account` : p.upstream === 'local' ? 'your machine' : 'its own token budget'}
                  </span>
                </span>
              </summary>
              <PolicyForm policy={p} onSaved={load} />
            </details>
          ))}
          <details className="op-card op-card-tight op-lane-card op-lane-card-new" data-policy="new">
            <summary>
              <span className="op-strong">+ Add a lane</span>
            </summary>
            <PolicyForm policy={NEW_POLICY} isNew onSaved={load} />
          </details>
        </div>
      </section>
      <section className="op-stack">
        <div className="op-stack" style={{ gap: 4 }}>
          <h2 className="op-h2">Everything else</h2>
          <p className="op-small">Grouped by what it changes. Most people never need these.</p>
        </div>
        <GlobalForm settings={settings} onSaved={setSettings} />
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
      body[k] =
        type === 'text' ? raw : type === 'opt' ? (raw === '' ? (k === 'fallbacks' ? '' : (null as unknown as string)) : raw) : type === 'pct' ? Number(raw) / 100 : Number(raw);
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
    <form onSubmit={(e) => void submit(e)} className="op-stack" style={{ marginTop: 12 }} data-form={isNew ? 'new-policy' : `policy-${policy.id}`}>
      {isNew && (
        <div className="op-formgrid">
          <Field label="Lane id" hint="lowercase, e.g. local-qwen" name="id" defaultValue="" type="text" required />
        </div>
      )}
      {POLICY_GROUPS.map(([title, keys]) => (
        <fieldset key={title} className="op-fieldset">
          <legend>{title}</legend>
          <div className="op-formgrid">
            {POLICY_FIELDS.filter(([k]) => keys.includes(k)).map(([k, label, type, hint]) => {
              const v = policy[k];
              const value = type === 'pct' && typeof v === 'number' ? Math.round(v * 1000) / 10 : (v ?? '');
              return (
                <Field
                  key={k}
                  name={k}
                  label={type === 'pct' ? `${label} (%)` : label}
                  hint={hint}
                  type={type}
                  defaultValue={String(value)}
                  required={type !== 'opt' && (k !== 'display_name' || !isNew)}
                />
              );
            })}
          </div>
        </fieldset>
      ))}
      <Switch name="enabled" label="Lane is on" defaultChecked={policy.enabled !== 0} />
      <div className="op-inline">
        <button type="submit" className="op-btn op-btn-primary op-btn-sm">
          {isNew ? 'Add lane' : 'Save'}
        </button>
        {!isNew && (
          <button type="button" onClick={() => void remove()} className="op-btn op-btn-sm op-btn-danger">
            Delete
          </button>
        )}
        {msg && (
          <span className={`op-small ${msg.ok ? 'op-tone-ok' : 'op-tone-bad'}`} role="status">
            {msg.text}
          </span>
        )}
      </div>
    </form>
  );
}

const POLICY_GROUPS: [string, (keyof ModelPolicy)[]][] = [
  ['What it covers', ['display_name', 'provider', 'model_pattern', 'fallbacks']],
  ['Slots and pace', ['max_concurrent', 'reserved_slots', 'min_launch_interval_ms']],
  ['Budget', ['quota_provider', 'upstream', 'window_seconds', 'window_token_budget', 'reserved_budget_pct']],
  ['When to hold work', ['p3_pause_pct', 'p2_pause_pct', 'hard_stop_pct']],
];

const SETTING_GROUPS: [string, (keyof GovernorSettings)[]][] = [
  [
    'Pacing each account',
    ['pace_line_enabled', 'pace_reserve_pct', 'min_slack_pct', 'account_day_cap_pct', 'thread_day_cap_pct', 'turn_estimate_ms', 'inflight_reserve', 'hold_new_work', 'p0_stop_pct', 'use_resets', 'reset_use_at_pct', 'reset_use_within_ms', 'room_guard'],
  ],
  ['Who goes first', ['default_priority', 'subagent_priority', 'composer_priority', 'p0_origin_plugins', 'p3_origin_plugins', 'tier_metadata_plugins', 'trust_metadata_p0', 'default_preset']],
  ['Urgent work and stopping', ['preemption_enabled', 'preemptible_min_priority', 'preempt_timeout_ms', 'resume_after_preemption', 'resume_message', 'stop_at_hard_stop']],
  ['Moving work to other models', ['reroute_enabled', 'spread_lanes', 'return_ticks', 'return_tick_gap_ms', 'min_dwell_ms']],
  ['Failed turns', ['recovery_enabled', 'recovery_max_attempts', 'recovery_backoff_ms', 'recovery_backoff_max_ms', 'recovery_storm_limit', 'recovery_retry_interactive']],
  ['Stalled turns', ['stall_enabled', 'stall_after_ms', 'stall_open_item_ms', 'stall_max_restarts']],
  ['Provider outages', ['outage_failures', 'outage_window_ms', 'outage_cooldown_ms', 'outage_cooldown_max_ms']],
  [
    'Reading account usage',
    [
      'quota_poll_ms',
      'quota_stale_ms',
      'pace_lookback_ms',
      'pace_alpha',
      'pace_p3_at_pct',
      'pace_p2_at_pct',
      'pace_release_reads',
      'pace_floor',
      'level_resume_reads',
      'level_resume_gap',
      'drop_confirm_points',
      'cache_read_weight',
    ],
  ],
  ['New lanes and Ask', ['auto_policies', 'auto_max_concurrent', 'ask_model']],
];

/** A checkbox drawn as a switch; it posts "on" like any checkbox. */
function Switch({ name, label, hint, defaultChecked }: { name: string; label: string; hint?: string; defaultChecked: boolean }) {
  return (
    <label className="op-switch-row">
      <input type="checkbox" name={name} defaultChecked={defaultChecked} className="op-switch" />
      <span>
        <span className="op-switch-label">{label}</span>
        {hint && <span className="op-hint">{hint}</span>}
      </span>
    </label>
  );
}

function Field({ name, label, hint, type, defaultValue, required }: { name: string; label: string; hint?: string; type: FieldType; defaultValue: string; required?: boolean }) {
  return (
    <label className="op-field op-muted">
      {label}
      <input
        name={name}
        defaultValue={defaultValue}
        required={required}
        type={type === 'text' || type === 'opt' ? 'text' : 'number'}
        step={type === 'pct' ? '0.1' : '1'}
        min={type === 'text' || type === 'opt' ? undefined : 0}
        className="op-input"
      />
      {hint && <span className="op-hint">{hint}</span>}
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
      if (k === 'account_pace') continue; // CLI-only until the account settings design is approved.
      if (typeof v === 'boolean') out[k] = form.get(k) === 'on';
      else if (typeof v === 'number') out[k] = Number(form.get(k));
      else if (Array.isArray(v))
        out[k] = String(form.get(k) ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      else out[k] = String(form.get(k) ?? '');
    }
    const changed = Object.fromEntries(Object.entries(out).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify((settings as unknown as Record<string, unknown>)[k])));
    if (!Object.keys(changed).length) {
      setMsg({ ok: true, text: 'Nothing changed' });
      return;
    }
    const r = await rpc.call('settings.update', changed as Parameters<typeof rpc.call<'settings.update'>>[1]);
    setMsg(r.ok ? { ok: true, text: 'Saved' } : { ok: false, text: r.error ?? 'Not saved' });
    if (r.ok) onSaved(r.settings as GovernorSettings);
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="op-stack" data-form="global-settings">
      {[
        ...SETTING_GROUPS,
        ['Everything else', (Object.keys(SETTING_LABELS) as (keyof GovernorSettings)[]).filter((k) => k !== 'account_pace' && k !== 'usage_resets' && !SETTING_GROUPS.some(([, ks]) => ks.includes(k)))] as [
          string,
          (keyof GovernorSettings)[],
        ],
      ]
        .filter(([, keys]) => keys.length)
        .map(([title, keys], i) => (
          <details key={title} className="op-card op-card-tight op-details op-group" open={i === 0}>
            <summary>{title}</summary>
            <div className="op-formgrid" style={{ marginTop: 14 }}>
              {keys.map((k) => {
                const v = settings[k];
                const [label, hint] = SETTING_LABELS[k];
                if (typeof v === 'boolean') return <Switch key={k} name={k} label={label} hint={hint} defaultChecked={v} />;
                return (
                  <label key={k} className={`op-field op-muted ${k === 'resume_message' ? 'op-span-all' : ''}`}>
                    {label}
                    <input
                      name={k}
                      defaultValue={Array.isArray(v) ? v.join(', ') : String(v)}
                      type={typeof v === 'number' ? 'number' : 'text'}
                      step={typeof v === 'number' ? 'any' : undefined}
                      className="op-input"
                    />
                    {hint && <span className="op-hint">{hint}</span>}
                    {typeof v === 'number' && /_ms$/.test(k) && v >= 1000 && <span className="op-hint">now {msWords(v)}</span>}
                  </label>
                );
              })}
            </div>
          </details>
        ))}
      <div className="op-inline">
        <button type="submit" className="op-btn op-btn-primary op-btn-sm">
          Save settings
        </button>
        {msg && (
          <span className={`op-small ${msg.ok ? 'op-tone-ok' : 'op-tone-bad'}`} role="status">
            {msg.text}
          </span>
        )}
      </div>
    </form>
  );
}

function msWords(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round((ms / 3_600_000) * 10) / 10} h`;
}
