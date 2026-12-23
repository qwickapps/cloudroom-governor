import { useState } from 'react';
import type { ChangeOp } from '../core/changes.js';
import type { KeyReading, KeyStatus, PaidKey } from '../core/keys.js';
import type { Route } from '../core/routes.js';
import { Card, ErrorNote, Loading, Pill, useGov, useLive } from './shared.js';

interface KeyRow {
  key: PaidKey;
  reading: KeyReading | null;
  status: KeyStatus;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const utc = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
const mins = (ms: number) => (ms < 90_000 ? 'just now' : `${Math.round(ms / 60_000)} min ago`);
const num = (v: string): number | null => (v.trim() === '' ? null : Number(v));

const slotWords = (slot: string) => `Optimus's setting "Paid key secret ${slot.replace('paid_key_secret_', '')}"`;

/** Whether the numbers behind a cap are the provider's measurement or Optimus's estimate. */
export function basisWords(s: KeyStatus): string {
  return s.origin === 'provider' ? 'measured by the provider' : s.origin === 'estimate' ? 'estimated by Optimus' : 'not measured';
}

/** Where a key's numbers come from, and how old they are, in plain words. */
export function sourceWords(s: KeyStatus): string {
  if (s.origin === 'none') return 'No reading yet';
  const from = s.origin === 'provider' ? "From the provider's key endpoint" : "Optimus's own estimate (tokens × your price), not the provider's number";
  return `${from} · read ${mins(s.ageMs ?? 0)}${s.fresh ? '' : ' · too old to trust'}`;
}

/**
 * Paid keys and project routes. The caps are the owner's; Optimus checks them when a message
 * starts (admission). It cannot stop a turn already running: only the provider enforces its own limit.
 */
export function PaidKeys({ onSet }: { onSet: (title: string, ops: ChangeOp[], done: string) => void }) {
  const rpc = useGov();
  const keys = useLive(async () => (await rpc.call('keys.list', null)) as { keys: KeyRow[] }, [rpc], 30_000);
  const routes = useLive(async () => ((await rpc.call('routes.list', null)) as { routes: Route[] }).routes, [rpc], 30_000);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const rows = keys.data?.keys ?? [];

  const refresh = async (id: string) => {
    setRefreshing(id);
    try {
      const r = (await rpc.call('keys.refresh', { id })) as { ok: boolean; error: string | null };
      setNote(r.ok ? (r.error ? `Couldn't read it: ${r.error}` : 'Read just now.') : (r.error ?? "Couldn't read it."));
      keys.reload();
    } catch {
      setNote("Couldn't read it.");
    } finally {
      setRefreshing(null);
    }
  };

  return (
    <Card className="op-stack" label="op-keys-h">
      <div className="op-stack" style={{ gap: 6 }}>
        <h2 id="op-keys-h" className="op-h2">
          Paid keys and project routes
        </h2>
        <p className="op-small">
          A paid key gets daily, weekly and monthly USD caps that you choose. Optimus checks them whenever a message starts on a lane that key pays for, with or without a route. While a turn runs on the key, Optimus holds
          the key's turn reserve for it, and a finished turn counts at once, not at the next read. With no turn reserve set, nothing is held back, so turns started together can pass a cap together. It cannot stop a turn that is
          already running: only the provider enforces its own limit.
        </p>
      </div>
      <ErrorNote error={keys.error} />
      {!keys.data && <Loading lines={3} />}
      {keys.data && rows.length === 0 && <p className="op-empty">No paid keys yet. Add one to cap what a pay-per-use key may spend.</p>}
      <div>
        {rows.map(({ key, status }) => (
          <div key={key.id} className="op-list-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }} data-testid={`key-${key.id}`}>
            <div className="op-grow" style={{ minWidth: 260 }}>
              <div className="op-h3">
                {key.label} <Pill tone={status.admits ? 'ok' : 'warn'}>{status.admits ? 'Can start work' : 'Held'}</Pill>
              </div>
              <div className="op-small">
                Your mapping: this key pays for {key.source}
                {key.project ? ` · only in project ${key.project}` : ' · in every project'}
                {key.machine ? ` · only on machine ${key.machine}` : ' · on every machine'}
              </div>
              <div className="op-muted">
                {key.reader === 'openrouter'
                  ? `Optimus reads this key's own usage with the inference key you put in ${key.secret_slot ? slotWords(key.secret_slot) : 'a secret setting (none named yet)'}. It cannot see which key a harness really uses: the mapping above is yours.`
                  : key.reader === 'estimate'
                    ? `No usage endpoint: Optimus adds up tokens at ${key.price_per_mtok_usd === null ? 'a price you set' : `$${key.price_per_mtok_usd} per million tokens`}. It cannot see which key a harness really uses: the mapping above is yours.`
                    : 'Its spend is not read, so it never counts as budget that permits.'}
              </div>
              <ul className="op-small" aria-label={`Caps of ${key.label}`} style={{ margin: '4px 0', paddingInlineStart: 18 }}>
                {status.caps.map((c) => (
                  <li key={c.window}>
                    {c.window[0]!.toUpperCase() + c.window.slice(1)}: {c.used === null ? 'spend not reported' : `${usd(c.used)} of ${usd(c.cap)} used · ${usd(Math.max(0, c.remaining ?? 0))} left`} · resets {utc(c.resetsAt)} · Optimus checks this cap · {basisWords(status)}
                  </li>
                ))}
                {status.provider && (
                  <li>
                    The provider's own limit: {status.provider.remaining !== null ? `${usd(status.provider.remaining)} left` : 'set'}
                    {status.provider.reset ? ` (${status.provider.reset})` : ''}
                    {status.provider.effectiveRemaining !== null ? ` · budget that blocks first: ${usd(status.provider.effectiveRemaining)} left` : ''} · the provider enforces this one
                  </li>
                )}
              </ul>
              <div className="op-muted">{sourceWords(status)}</div>
              {status.reserveUsd > 0 && (
                <div className="op-muted">
                  {status.inflight} running · {usd(status.reserveUsd)} held back for them and the next turn
                </div>
              )}
              {status.reason && <div role="status">Why: {status.reason}</div>}
              {status.tightest && status.admits && (
                <div className="op-muted">
                  Tightest: {status.tightest.by === 'provider' ? "the provider's limit" : `the ${status.tightest.by} cap`}, {usd(status.tightest.remaining)} left
                </div>
              )}
            </div>
            <div className="op-inline">
              {key.reader === 'openrouter' && (
                <button type="button" className="op-btn op-btn-sm" disabled={refreshing === key.id} onClick={() => void refresh(key.id)} aria-label={`Read now: ${key.label}`}>
                  {refreshing === key.id ? 'Reading…' : 'Read now'}
                </button>
              )}
              <button type="button" className="op-btn op-btn-sm" aria-label={`Remove ${key.label}`} onClick={() => onSet(`Remove the paid key ${key.label}`, [{ kind: 'paidKeyDelete', id: key.id }], `${key.label} was removed.`)}>
                Remove
              </button>
            </div>
          </div>
        ))}
      </div>
      {note && <p role="status" className="op-small">{note}</p>}
      <KeyForm onSet={onSet} />
      <h3 className="op-h3">Project routes</h3>
      <ErrorNote error={routes.error} />
      {routes.data && routes.data.length === 0 && <p className="op-empty">No routes. Work follows its presets and lanes.</p>}
      <div>
        {(routes.data ?? []).map((r) => (
          <div key={r.id} className="op-list-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }} data-testid={`route-${r.id}`}>
            <div className="op-grow" style={{ minWidth: 260 }}>
              <div className="op-h3">
                {r.label} {r.exclusive && <Pill tone="quiet">Only these lanes</Pill>} {!r.enabled && <Pill tone="quiet">Off</Pill>}
              </div>
              <div className="op-small">
                {r.project ? `Project ${r.project}` : 'Every project'}
                {r.preset ? ` · preset ${r.preset}` : ''}
              </div>
              <ol className="op-small" aria-label={`Steps of ${r.label}`} style={{ margin: '4px 0', paddingInlineStart: 18 }}>
                {r.steps.map((s) => (
                  <li key={s.pos}>
                    {s.label}
                    {s.kind === 'last-resort' ? ' (last resort)' : s.kind === 'emergency-only' ? ' (explicitly urgent work only)' : ''}: {[s.provider, s.model, s.machine ? `on ${s.machine}` : null, s.key_id ? `key ${s.key_id}` : null, s.account ? `only as ${s.account}` : null].filter(Boolean).join(' · ')}
                  </li>
                ))}
              </ol>
              {r.exclusive && <div className="op-muted">Nothing outside these steps runs this work, even when they are used up.</div>}
            </div>
            <button type="button" className="op-btn op-btn-sm" aria-label={`Remove ${r.label}`} onClick={() => onSet(`Remove the route ${r.label}`, [{ kind: 'routeDelete', id: r.id }], `${r.label} was removed.`)}>
              Remove
            </button>
          </div>
        ))}
      </div>
      <RouteForm onSet={onSet} />
    </Card>
  );
}

function KeyForm({ onSet }: { onSet: (title: string, ops: ChangeOp[], done: string) => void }) {
  const [f, setF] = useState({ id: '', label: '', source: '', daily: '', weekly: '', monthly: '', reserve: '', reader: 'openrouter', slot: 'paid_key_secret_1', price: '', project: '', machine: '' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const field = (label: string, k: keyof typeof f, props: Record<string, string> = {}) => (
    <label className="op-field">
      <span className="op-small">{label}</span>
      <input className="op-input" value={f[k]} onChange={set(k)} {...props} />
    </label>
  );
  return (
    <details className="op-details">
      <summary>Add a paid key</summary>
      <div className="op-stack" style={{ gap: 8, marginTop: 8 }}>
        {field('Key id (lowercase letters, digits, dashes)', 'id')}
        {field('Name', 'label')}
        {field('Model source it pays for (for example openrouter)', 'source')}
        {field('Daily cap (USD, empty for none)', 'daily', { inputMode: 'decimal' })}
        {field('Weekly cap (USD, empty for none)', 'weekly', { inputMode: 'decimal' })}
        {field('Monthly cap (USD, empty for none)', 'monthly', { inputMode: 'decimal' })}
        {field('Held back per running turn (USD, empty for none)', 'reserve', { inputMode: 'decimal' })}
        <label className="op-field">
          <span className="op-small">Where its spend is read from</span>
          <select className="op-select" value={f.reader} onChange={set('reader')}>
            <option value="openrouter">OpenRouter's key endpoint (needs the key in an Optimus secret setting)</option>
            <option value="estimate">Optimus's estimate from tokens (needs a price)</option>
            <option value="none">Not read (never counts as budget that permits)</option>
          </select>
        </label>
        {f.reader === 'openrouter' && (
          <label className="op-field">
            <span className="op-small">Which Optimus secret setting holds the inference key itself (the exact key your harness uses)</span>
            <select className="op-select" value={f.slot} onChange={set('slot')}>
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={`paid_key_secret_${n}`}>{`Paid key secret ${n}`}</option>
              ))}
            </select>
          </label>
        )}
        {f.reader === 'estimate' && field('Price (USD per million tokens)', 'price', { inputMode: 'decimal' })}
        {field('Only this project (optional)', 'project')}
        {field('Only this machine (optional)', 'machine')}
        <div>
          <button
            type="button"
            className="op-btn op-btn-primary"
            onClick={() =>
              onSet(
                `Add the paid key ${f.label || f.id}`,
                [
                  {
                    kind: 'paidKey',
                    input: {
                      id: f.id.trim(),
                      label: f.label.trim() || f.id.trim(),
                      source: f.source.trim(),
                      daily_usd: num(f.daily),
                      weekly_usd: num(f.weekly),
                      monthly_usd: num(f.monthly),
                      turn_reserve_usd: num(f.reserve),
                      reader: f.reader as PaidKey['reader'],
                      secret_slot: f.reader === 'openrouter' ? f.slot : null,
                      price_per_mtok_usd: f.reader === 'estimate' ? num(f.price) : null,
                      project: f.project.trim() || null,
                      machine: f.machine.trim() || null,
                    },
                  },
                ],
                `${f.label || f.id} was saved.`,
              )
            }
          >
            Save key
          </button>
        </div>
      </div>
    </details>
  );
}

/** One step per line: kind | name | provider | model | machine | key | account. Empty parts are skipped; kind is normal, last-resort or emergency-only. */
export function parseSteps(text: string) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [kind, label, provider, model, machine, key, account] = line.split('|').map((x) => x.trim());
      return { kind: (kind || 'normal') as 'normal' | 'last-resort' | 'emergency-only', label: label || undefined, provider: provider || null, model: model || null, machine: machine || null, key_id: key || null, account: account || null };
    });
}

function RouteForm({ onSet }: { onSet: (title: string, ops: ChangeOp[], done: string) => void }) {
  const [f, setF] = useState({ id: '', label: '', project: '', preset: '', exclusive: true, steps: '' });
  return (
    <details className="op-details">
      <summary>Add a project route</summary>
      <div className="op-stack" style={{ gap: 8, marginTop: 8 }}>
        {(
          [
            ['Route id', 'id'],
            ['Name', 'label'],
            ['Project (empty for every project)', 'project'],
            ['Preset (optional)', 'preset'],
          ] as const
        ).map(([label, k]) => (
          <label key={k} className="op-field">
            <span className="op-small">{label}</span>
            <input className="op-input" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
          </label>
        ))}
        <label className="op-field">
          <span className="op-small">Steps, best first, one per line: kind | name | provider | model | machine | key | account (kind is normal, last-resort or emergency-only; account is the identity the step must run as)</span>
          <textarea className="op-input" rows={5} value={f.steps} onChange={(e) => setF({ ...f, steps: e.target.value })} />
        </label>
        <label className="op-inline">
          <input type="checkbox" checked={f.exclusive} onChange={(e) => setF({ ...f, exclusive: e.target.checked })} />
          <span>Only these lanes: nothing else runs this work, even when the steps are used up</span>
        </label>
        <div>
          <button
            type="button"
            className="op-btn op-btn-primary"
            onClick={() =>
              onSet(
                `Add the route ${f.label || f.id}`,
                [{ kind: 'route', input: { id: f.id.trim(), label: f.label.trim() || f.id.trim(), project: f.project.trim() || null, preset: f.preset.trim() || null, exclusive: f.exclusive, steps: parseSteps(f.steps) } }],
                `${f.label || f.id} was saved.`,
              )
            }
          >
            Save route
          </button>
        </div>
      </div>
    </details>
  );
}
