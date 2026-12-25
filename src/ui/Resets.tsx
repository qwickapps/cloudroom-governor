import { markUseful } from './star.js';
import { useState } from 'react';
import { providerLabel } from '../core/labels.js';
import type { ResetRow } from '../core/stats.js';
import { at, inTime } from './format.js';
import { Card, ErrorNote, Pill, useGov } from './shared.js';

const STATE: Record<ResetRow['state'], { text: string; tone: 'ok' | 'warn' | 'accent' | 'quiet' }> = {
  push: { text: 'Using quota fully', tone: 'accent' },
  use_now: { text: 'Use it now', tone: 'warn' },
  used: { text: 'Used', tone: 'ok' },
  expired: { text: 'Expired', tone: 'quiet' },
  off: { text: 'Paced as usual', tone: 'quiet' },
};

/** A datetime-local value for a time, in this browser's time zone. */
function localInput(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Usage resets: one an account's provider granted (such as Claude's free reset). While one is
 * available, Optimus doesn't pace that account, and says when to use the reset.
 */
export function UsageResets({ resets, accounts, onChange }: { resets: ResetRow[]; accounts: string[]; onChange: () => void }) {
  const rpc = useGov();
  const [adding, setAdding] = useState(false);
  const [account, setAccount] = useState(accounts[0] ?? '');
  const [expires, setExpires] = useState(() => localInput(Date.now() + 6 * 3_600_000));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!resets.length && !accounts.length) return null;

  const run = async (key: string, method: 'resets.add' | 'resets.used' | 'resets.remove', input: unknown) => {
    setBusy(key);
    setError(null);
    try {
      const r = (await rpc.call(method, input as never)) as { ok: boolean; error: string | null };
      if (!r.ok) setError(r.error);
      else {
        if (method === 'resets.add') setAdding(false);
        if (method === 'resets.used') markUseful();
        onChange();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card label="op-resets-h" className="op-stack">
      <div className="op-between">
        <h2 id="op-resets-h" className="op-h2">
          Usage resets
        </h2>
        {!adding && accounts.length > 0 && (
          <button type="button" className="op-btn op-btn-sm" onClick={() => setAdding(true)}>
            Add a reset
          </button>
        )}
      </div>
      {!resets.length && !adding && (
        <p className="op-muted">
          If your provider gives you a usage reset, add it here. Until you use it, Optimus lets work use your quota fully instead of pacing it, and tells you when to use the reset.
        </p>
      )}
      {resets.map((r) => {
        const st = STATE[r.state];
        const open = r.state === 'push' || r.state === 'use_now';
        return (
          <div key={r.id} className={`op-reset${r.state === 'use_now' ? ' op-reset-now' : ''}`}>
            <div className="op-between" style={{ alignItems: 'flex-start', gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <div className="op-h3">{providerLabel(r.account)} reset</div>
                <div className="op-muted op-small">
                  {r.usedAt !== null ? `Used ${at(r.usedAt)}` : r.state === 'expired' ? `Expired ${at(r.expiresAt)}` : `Expires ${at(r.expiresAt)}, ${inTime(r.expiresAt)}`}
                  {r.note ? ` · ${r.note}` : ''}
                </div>
              </div>
              <Pill tone={st.tone}>{st.text}</Pill>
            </div>
            <p className="op-small" style={{ margin: '6px 0 0' }}>
              {r.why.charAt(0).toUpperCase() + r.why.slice(1)}.
            </p>
            {open && (
              <p className="op-small" style={{ margin: '4px 0 0' }}>
                {r.automatic ? 'Optimus uses the reset itself when the time comes.' : `Optimus can't use it for you. ${r.howTo}`}
              </p>
            )}
            {open && (
              <div className="op-inline" style={{ marginTop: 8, gap: 8 }}>
                <button
                  type="button"
                  className={`op-btn op-btn-sm${r.state === 'use_now' ? ' op-btn-primary' : ''}`}
                  disabled={!!busy}
                  onClick={() => void run(`used-${r.id}`, 'resets.used', { id: r.id })}
                >
                  {busy === `used-${r.id}` ? 'Saving…' : 'I used it'}
                </button>
                <button type="button" className="op-btn op-btn-sm" disabled={!!busy} onClick={() => void run(`rm-${r.id}`, 'resets.remove', { id: r.id })}>
                  Remove
                </button>
              </div>
            )}
          </div>
        );
      })}
      {adding && (
        <form
          className="op-stack"
          onSubmit={(ev) => {
            ev.preventDefault();
            const t = new Date(expires).getTime();
            if (!account || !Number.isFinite(t)) return setError('Pick the account and when the reset expires.');
            void run('add', 'resets.add', { account, expiresAt: t, note: null });
          }}
        >
          <div className="op-inline" style={{ alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
            <label className="op-field">
              <span className="op-muted">Account</span>
              <select className="op-select" value={account} onChange={(ev) => setAccount(ev.target.value)}>
                {accounts.map((a) => (
                  <option key={a} value={a}>
                    {providerLabel(a)}
                  </option>
                ))}
              </select>
            </label>
            <label className="op-field">
              <span className="op-muted">Expires (your time)</span>
              <input className="op-input" type="datetime-local" value={expires} onChange={(ev) => setExpires(ev.target.value)} />
            </label>
          </div>
          <div className="op-inline" style={{ gap: 8 }}>
            <button type="submit" className="op-btn op-btn-primary op-btn-sm" disabled={!!busy}>
              {busy === 'add' ? 'Adding…' : 'Add reset'}
            </button>
            <button type="button" className="op-btn op-btn-sm" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}
