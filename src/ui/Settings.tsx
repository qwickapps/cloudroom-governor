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
