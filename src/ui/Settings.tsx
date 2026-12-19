import { useRealtime, useRpc } from '@cloudroom-dev/plugin-sdk/app';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { rpcContract } from '../../server.js';
import type { GovernorSettings } from '../core/settings.js';
import type { ModelPolicy } from '../core/types.js';
import { NEW_POLICY, POLICY_FIELDS, SETTING_LABELS, type FieldType } from '../core/labels.js';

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
    void rpc.call('policies.list', null).then((p) => setPolicies(p.policies as ModelPolicy[])).catch(() => undefined);
  });

  if (loadError) return <div className="op-error">Couldn't load settings: {loadError}</div>;
  if (!policies || !settings) return <div className="op-muted">Loading…</div>;
  return (
    <div className="op-stack-lg" data-testid="governor-settings">
      <section>
        <h2 className="op-h3">Model policies</h2>
        <p className="op-small" style={{ marginBottom: 12 }}>
          Each thread start is matched to the most specific policy by provider and model. Threads no policy matches run without limits. Changes apply to the next
          start; nothing running is stopped.
        </p>
        <div className="op-stack">
          {policies.map((p) => (
            <details key={p.id} className="op-card op-card-tight" data-policy={p.id}>
              <summary className="op-small" style={{ cursor: 'pointer' }}>
                <span className="op-strong">{p.display_name}</span>{' '}
                <span className="op-muted">
                  {p.provider}/{p.model_pattern} · {p.max_concurrent} slots ({p.reserved_slots} for P0) · {p.window_token_budget.toLocaleString()} tokens per{' '}
                  {Math.round(p.window_seconds / 360) / 10} h{p.enabled ? '' : ' · disabled'}
                </span>
              </summary>
              <PolicyForm policy={p} onSaved={load} />
            </details>
          ))}
          <details className="op-card op-card-tight" style={{ borderStyle: 'dashed' }} data-policy="new">
            <summary className="op-strong" style={{ cursor: 'pointer' }}>Add a policy</summary>
            <PolicyForm policy={NEW_POLICY} isNew onSaved={load} />
          </details>
        </div>
      </section>
      <section>
        <h2 className="op-h3">Global settings</h2>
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
    <form onSubmit={(e) => void submit(e)} className="op-stack" style={{ marginTop: 12 }} data-form={isNew ? 'new-policy' : `policy-${policy.id}`}>
      <div className="op-formgrid">
        {isNew && <Field label="Policy id" hint="lowercase, e.g. local-qwen" name="id" defaultValue="" type="text" required />}
        {POLICY_FIELDS.map(([k, label, type, hint]) => {
          const v = policy[k];
          const value = type === 'pct' && typeof v === 'number' ? Math.round(v * 1000) / 10 : v ?? '';
          return <Field key={k} name={k} label={type === 'pct' ? `${label} (%)` : label} hint={hint} type={type} defaultValue={String(value)} required={type !== 'opt' && (k !== 'display_name' || !isNew)} />;
        })}
        <label className="op-inline">
          <input type="checkbox" name="enabled" defaultChecked={policy.enabled !== 0} />
          Enabled
        </label>
      </div>
      <div className="op-inline">
        <button type="submit" className="op-btn op-btn-primary op-btn-sm">
          {isNew ? 'Add policy' : 'Save'}
        </button>
        {!isNew && (
          <button type="button" onClick={() => void remove()} className="op-btn op-btn-sm op-btn-danger">
            Delete
          </button>
        )}
        {msg && <span className={`op-small ${msg.ok ? 'op-tone-ok' : 'op-tone-bad'}`} role="status">{msg.text}</span>}
      </div>
    </form>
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
      <div className="op-formgrid">
        {(Object.keys(SETTING_LABELS) as (keyof GovernorSettings)[]).map((k) => {
          const v = settings[k];
          const [label, hint] = SETTING_LABELS[k];
          if (typeof v === 'boolean')
            return (
              <label key={k} className="op-inline">
                <input type="checkbox" name={k} defaultChecked={v} />
                {label}
              </label>
            );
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
            </label>
          );
        })}
      </div>
      <div className="op-inline">
        <button type="submit" className="op-btn op-btn-primary op-btn-sm">
          Save settings
        </button>
        {msg && <span className={`op-small ${msg.ok ? 'op-tone-ok' : 'op-tone-bad'}`} role="status">{msg.text}</span>}
      </div>
    </form>
  );
}
