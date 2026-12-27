import { BrandFooter, ProductHeader } from './brand/Brand.js';
import type { LegalDoc } from './brand/brand-info.js';
import { OPTIMUS, OptimusMark } from './product.js';
import { useState } from 'react';
import type { ChangeOp } from '../core/changes.js';
import type { PoolInfo } from '../core/insight.js';
import { laneLabel, providerLabel } from '../core/labels.js';
import type { GovernorSettings } from '../core/settings.js';
import type { ModelPolicy } from '../core/types.js';
import { poolName } from './ChangeCard.js';
import { machineNames } from '../core/machines.js';
import { at, usedPct } from './format.js';
import { Card, ErrorNote, Loading, Pill, useDetails, useGov, useLive, useMachineRefs } from './shared.js';
import type { MachineRef } from '../core/machines.js';
import { SettingsView } from './Settings.js';
import { AccountPace } from './AccountPace.js';
import { Models } from './Models.js';
import { PaidKeys } from './PaidKeys.js';

const TARGETS = [
  { name: 'Careful', reserve: 25, ends: 75 },
  { name: 'Balanced', reserve: 10, ends: 90 },
  { name: 'Use it all', reserve: 2, ends: 98 },
];
const URGENT = [
  { label: 'None', v: 0 },
  { label: '10% of each account', v: 0.1 },
  { label: '20% of each account', v: 0.2 },
];

/** The settings page. Embedded: the same page inside Cloudroom's own plugin settings. */
export function SettingsPage({ embedded = false, onLegal, onOpen }: { embedded?: boolean; onLegal?: (doc: LegalDoc) => void; onOpen?: () => void } = {}) {
  const rpc = useGov();
  const pools = useLive(async () => ((await rpc.call('pools', null)) as { pools: PoolInfo[] }).pools, [rpc], 30_000, 'settings.pools');
  const machines = useMachineRefs() ?? [];
  const settings = useLive(async () => ((await rpc.call('settings.get', null)) as { settings: GovernorSettings }).settings, [rpc], 0, 'settings');
  const policies = useLive(async () => ((await rpc.call('policies.list', null)) as { policies: ModelPolicy[] }).policies, [rpc], 0, 'policies');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [askModel, setAskModel] = useState<string | null>(null);

  const s = settings.data;
  const ps = policies.data ?? [];
  if (!s || !pools.data) return <main className="op-main">{settings.error || pools.error ? <ErrorNote error={settings.error ?? pools.error} /> : <Loading lines={6} />}</main>;

  const apply = async (title: string, ops: ChangeOp[], done: string) => {
    setError(null);
    setSaved(null);
    try {
      const r = (await rpc.call('changes.apply', { title, ops })) as { ok: boolean; error: string | null };
      if (!r.ok) setError(r.error);
      else setSaved(done);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    settings.reload();
    policies.reload();
    pools.reload();
  };

  const accountPolicies = ps.filter((p) => p.enabled && p.quota_provider);
  const urgentValues = new Set(accountPolicies.map((p) => Math.round(p.reserved_budget_pct * 100) / 100));
  const urgent = urgentValues.size === 1 ? [...urgentValues][0]! : null;
  const target = TARGETS.find((t) => t.reserve === s.pace_reserve_pct);

  const accounts = pools.data.filter((p) => p.kind !== 'unverified');
  const paceKeys = new Set([...pools.data.filter((p) => p.kind === 'account').map((p) => p.key), ...Object.keys(s.account_pace)]);
  for (const id of ['claude-code', 'codex']) if (!pools.data.some((p) => p.kind === 'account' && p.provider === id)) paceKeys.add(id);
  const accountProviders = [...new Set(['claude-code', 'codex', ...pools.data.filter((p) => p.kind === 'account' && p.provider).map((p) => p.provider!)])];

  return (
    <main className={`op-main${embedded ? ' op-main-embedded' : ''}`} data-testid="optimus-settings">
      {/* The same head as Wall-E's settings: who it is, that changes save as you make them, and a way to the full page. */}
      <div className={embedded ? 'op-card op-settings-hero' : 'op-settings-head'}>
        {embedded ? (
          <ProductHeader product={OPTIMUS} mark={<OptimusMark size={44} label="Optimus logo" />}>
            <p className="op-settings-hero-note">Overview, threads, presets, history, logs and Ask are on the Optimus page in the sidebar.</p>
          </ProductHeader>
        ) : (
          <div className="op-stack">
            <h1 className="op-h1-sm">Settings</h1>

          </div>
        )}
        <div className="op-settings-actions" hidden={!embedded && !saved}>
          <span className="op-saved" role="status">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
            {saved ?? (embedded ? 'Every change can be undone in History' : '')}
          </span>
          {embedded && onOpen && (
            <button type="button" className="op-btn" onClick={onOpen}>
              Open Optimus
            </button>
          )}
        </div>
      </div>
      <ErrorNote error={error} />

      <AccountPace settings={s} accounts={[...paceKeys].map((id) => ({ id, name: poolName(id, machines) }))} reload={settings.reload} />
      <details className="op-card op-details"><summary>Reading account usage</summary><div className="op-stack" style={{ marginTop: 16 }}>
      <Card className="op-stack" label="op-acc2-h">
        <h2 id="op-acc2-h" className="op-h2">
          Accounts
        </h2>
        {pools.data.length === 0 ? (
          <p className="op-empty">No accounts yet. They appear once a thread runs.</p>
        ) : (
          <ul className="op-acc-list" aria-labelledby="op-acc2-h">
            {accounts.map((p) => (
              <AccountRow key={p.key} p={p} machines={machines} />
            ))}
          </ul>
        )}
      </Card>

      </div></details>
      <details className="op-card op-details"><summary>Models</summary><div style={{ marginTop: 16 }}><Models /></div></details>
      <details className="op-card op-details"><summary>More settings</summary><div className="op-stack" style={{ marginTop: 16 }}>
      <Sources accountProviders={accountProviders} onSet={(title, ops, done) => void apply(title, ops, done)} />
      <PaidKeys onSet={(title, ops, done) => void apply(title, ops, done)} />
      <Card className="op-stack-lg" label="op-push-h">
        <div className="op-stack">
          <h2 id="op-push-h" className="op-h2">
            How hard to use each account
          </h2>
          <p className="op-small">Balanced aims to finish each week near the limit without running out early. Your own threads and urgent ones can still use what's kept back.</p>
        </div>
        <div className="op-seg" role="radiogroup" aria-label="Usage target">
          {TARGETS.map((t) => (
            <button
              key={t.name}
              type="button"
              role="radio"
              aria-checked={target?.reserve === t.reserve}
              onClick={() =>
                target?.reserve !== t.reserve &&
                void apply(
                  `How hard to use each account: ${t.name}`,
                  [{ kind: 'settings', patch: { pace_reserve_pct: t.reserve } }],
                  `${t.name}: each window now aims to end near ${t.ends}%.`,
                )
              }
            >
              {t.name}
              <span>Ends near {t.ends}%</span>
            </button>
          ))}
        </div>
        {!target && <p className="op-muted">Set by hand to keep {s.pace_reserve_pct} points back.</p>}
        <div className="op-inline" style={{ gap: 12 }}>
          <label htmlFor="op-reserve" className="op-label">
            Keep back for urgent threads
          </label>
          <select
            id="op-reserve"
            className="op-select"
            value={urgent === null ? 'mixed' : String(urgent)}
            disabled={accountPolicies.length === 0}
            onChange={(e) => {
              const v = Number(e.target.value);
              void apply(
                `Keep back ${URGENT.find((u) => u.v === v)?.label.toLowerCase() ?? v} for urgent threads`,
                accountPolicies.map((p) => ({ kind: 'policy' as const, input: { id: p.id, reserved_budget_pct: v } })),
                'Saved. Urgent threads can use what is kept back; nothing else can.',
              );
            }}
          >
            {urgent === null && <option value="mixed">Differs by lane</option>}
            {URGENT.map((u) => (
              <option key={u.v} value={String(u.v)}>
                {u.label}
              </option>
            ))}
          </select>
        </div>
        <label className="op-inline" style={{ gap: 10 }}>
          <input
            type="checkbox"
            checked={s.hold_new_work}
            onChange={(e) =>
              void apply(
                e.target.checked ? 'Hold all new work' : 'Stop holding new work',
                [{ kind: 'settings', patch: { hold_new_work: e.target.checked } }],
                e.target.checked ? 'Holding all new work. Running turns finish; urgent work still starts.' : 'New work starts again as usual.',
              )
            }
          />
          <span>
            <span className="op-strong">Hold all new work</span>
            <span className="op-small"> · running turns finish, urgent work still starts</span>
          </span>
        </label>
      </Card>

      <Card className="op-stack" label="op-askm-h">
        <h2 id="op-askm-h" className="op-h2">
          Ask
        </h2>
        <p className="op-small">Ask uses one model call per message. A small, cheap model is plenty. Leave it empty to use Cloudroom's own inference model.</p>
        <div className="op-inline">
          <input
            className="op-input"
            style={{ minWidth: 280 }}
            aria-label="Model Ask uses"
            placeholder="e.g. claude-code/claude-haiku-5-5"
            value={askModel ?? s.ask_model}
            onChange={(e) => setAskModel(e.target.value)}
          />
          <button
            type="button"
            className="op-btn"
            disabled={askModel === null || askModel.trim() === s.ask_model}
            onClick={() => {
              const v = (askModel ?? '').trim();
              void apply(
                `Ask uses ${v || "Cloudroom's model"}`,
                [{ kind: 'settings', patch: { ask_model: v } }],
                v ? `Ask uses ${v} now.` : "Ask uses Cloudroom's own inference model now.",
              ).then(() => setAskModel(null));
            }}
          >
            Save
          </button>
        </div>
      </Card>

      <details className="op-card op-details">
        <summary>Advanced: every lane and setting</summary>
        <div style={{ marginTop: 16 }}>
          <SettingsView />
        </div>
      </details>
      </div></details>
      {embedded && onLegal && <BrandFooter product={OPTIMUS} compact onLegal={onLegal} />}
    </main>
  );
}

interface SourceRow {
  source: { id: string; kind: 'account' | 'local' | 'free' | 'api' | 'unknown'; quota_provider: string | null };
  routes: { provider: string; models: number }[];
  models: string[];
  label: string;
}

const KIND_HELP: Record<string, string> = {
  account: 'Counts against that account, its week and its 5-hour window, whichever harness reaches it.',
  local: 'Runs on a machine of yours: no quota, limited by slots. Fine as a fallback.',
  free: 'A free tier: no budget to keep, but the provider may slow it down. Fine as a fallback.',
  api: 'Pay per use with an API key: kept to its own token budget.',
  unknown: 'Playing safe: its models run when a thread picks them, and Optimus moves no other work onto it.',
};

/**
 * Where harness models are spent. OpenCode, Hermes and other harnesses are routes that reach many
 * providers, so the question is asked once per source (OpenCode's free models, Anthropic,
 * a custom endpoint…), and the answer covers every harness and machine that uses it.
 */
function Sources({ accountProviders, onSet }: { accountProviders: string[]; onSet: (title: string, ops: ChangeOp[], done: string) => void }) {
  const rpc = useGov();
  const list = useLive(async () => ((await rpc.call('sources.list', null)) as { sources: SourceRow[] }).sources, [rpc], 60_000, 'settings.sources');
  const rows = list.data ?? [];
  const value = (r: SourceRow) => (r.source.kind === 'account' ? `account:${r.source.quota_provider ?? ''}` : r.source.kind);
  const set = (r: SourceRow, v: string) => {
    const [kind, quota] = v.split(':') as [SourceRow['source']['kind'], string | undefined];
    const words =
      kind === 'account'
        ? `your ${poolName(quota ?? '')} account`
        : kind === 'local'
          ? 'your own machine'
          : kind === 'free'
            ? 'a free tier'
            : kind === 'api'
              ? 'pay per use'
              : 'not set';
    onSet(
      `${r.label}: spent from ${words}`,
      [{ kind: 'source', id: r.source.id, sourceKind: kind, quota_provider: quota ?? null }],
      `${r.label} now counts as ${words}, for every harness that uses it.`,
    );
  };
  return (
    <Card className="op-stack" label="op-src-h">
      <div className="op-stack" style={{ gap: 6 }}>
        <h2 id="op-src-h" className="op-h2">
          Model sources
        </h2>
        <p className="op-small">
          OpenCode, Hermes, Pi and other harnesses can reach many providers. Until Optimus knows what a source costs, it plays safe: threads that pick its models still run, and
          Optimus moves no other work onto it, so nothing is spent there without someone choosing it. Say what a source is here, or tell Ask, and Optimus routes work to it too. Each
          choice holds for every harness and machine that uses that source.
        </p>
      </div>
      <ErrorNote error={list.error} />
      {!list.data && <Loading lines={3} />}
      {list.data && rows.length === 0 && <p className="op-empty">No harness models seen yet. Sources appear once a harness lists its models or runs a thread.</p>}
      <div>
        {rows.map((r) => (
          <div key={r.source.id} className="op-list-row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div className="op-grow" style={{ minWidth: 240 }}>
              <div className="op-h3">{r.label}</div>
              <div className="op-small">
                {r.routes.length ? `Through ${r.routes.map((x) => providerLabel(x.provider)).join(', ')}` : 'Not used yet'}
                {r.models.length ? ` · ${r.models.length} ${r.models.length === 1 ? 'model' : 'models'}` : ''}
              </div>
              <div className="op-muted">{KIND_HELP[r.source.kind]}</div>
            </div>
            <select className="op-select" aria-label={`Where ${r.label} is spent`} value={value(r)} onChange={(e) => set(r, e.target.value)}>
              {accountProviders.map((p) => (
                <option key={p} value={`account:${p}`}>
                  Your {poolName(p)} account
                </option>
              ))}
              <option value="local">Your own machine</option>
              <option value="free">A free tier</option>
              <option value="api">Pay per use (API key)</option>
              <option value="unknown">Not known yet (play safe)</option>
            </select>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** One account (or lane) on Settings: who it is, its use once, its reset and state; the rest under Details. */
function AccountRow({ p, machines }: { p: PoolInfo; machines: readonly MachineRef[] }) {
  const who = p.kind === 'account' ? `${poolName(p.key, machines)}${p.email && !p.key.includes(p.email) ? ` · ${p.email}` : ''}` : (p.lanes[0]?.name ?? p.key);
  const r = p.reading;
  const usage =
    p.kind === 'account'
      ? r?.utilization != null
        ? `${usedPct(r.utilization)} used`
        : r?.state === 'stale'
          ? 'Use now unknown: the reading is old'
          : r?.state === 'ok'
            ? 'No use recorded'
            : 'Usage unknown'
      : p.kind === 'local'
        ? 'Limited by slots, not by quota'
        : 'Its own token budget';
  const reset = p.kind === 'account' ? (r?.resetsAt ? `Resets ${at(r.resetsAt)}` : 'Reset time unknown') : null;
  const lines = [
    p.kind === 'account'
      ? `Used by ${p.lanes.map((l) => l.name).join(', ')}${p.lanes.length > 1 ? '. Counted once.' : '.'}`
      : p.kind === 'local'
        ? `${p.lanes.map((l) => laneLabel({ provider: l.provider, model: l.model })).join(', ')}.`
        : `${p.lanes.map((l) => l.name).join(', ')}.`,
    ...(p.kind === 'account' && p.hosts.length ? [`Read on ${machineNames(p.hosts, machines)}.`] : []),
  ];
  const details = useDetails(who, lines);
  return (
    <li className="op-pool">
      <div className="op-pool-name">
        <div className="op-h3 op-acc-who">{who}</div>
      </div>
      <div className="op-pool-bar op-small">
        <span>{usage}</span>
        {reset && <span className="op-muted"> · {reset}</span>}
      </div>
      <div className="op-pool-side">
        {p.kind === 'account' ? (
          r?.state === 'ok' ? (
            <Pill tone="ok">Read live</Pill>
          ) : r?.state === 'stale' ? (
            <Pill tone="warn">Reading is old</Pill>
          ) : (
            <Pill tone="bad">Can't read yet</Pill>
          )
        ) : p.kind === 'local' ? (
          <Pill tone="accent">No quota</Pill>
        ) : (
          <Pill>Token budget</Pill>
        )}
        {details.button}
      </div>
      {details.panel}
    </li>
  );
}
