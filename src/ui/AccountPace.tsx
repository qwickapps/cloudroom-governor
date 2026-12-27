import { useState } from 'react';
import type { GovernorSettings } from '../core/settings.js';
import { providerLabel } from '../core/labels.js';
import { ErrorNote, Pill, useGov } from './shared.js';

export function AccountPace({ accounts, settings, reload }: { accounts: { id: string; name: string }[]; settings: GovernorSettings; reload: () => void }) {
  return <section className="op-stack" aria-labelledby="op-account-pace"><h2 className="op-h2" id="op-account-pace">Pacing each account</h2><p className="op-small">Only background work is limited here. Your requests are unaffected.</p><div className="op-account-pace">{accounts.map((account) => <PaceCard key={account.id} account={account} settings={settings} reload={reload} />)}</div></section>;
}
function PaceCard({ account, settings, reload }: { account: { id: string; name: string }; settings: GovernorSettings; reload: () => void }) {
  const rpc = useGov();
  const value = settings.account_pace[account.id];
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const ahead = value?.ahead ?? !settings.pace_line_enabled;
  const keep = value?.keep_pct ?? settings.pace_reserve_pct;
  const update = async (next: { ahead: boolean; keep_pct: number } | null) => {
    setBusy(true); setError(null); setSaved(false);
    try {
      // Merge the most recent settings so edits to another account are preserved.
      const current = (await rpc.call('settings.get', null)).settings as GovernorSettings;
      const entries = { ...current.account_pace };
      if (next) entries[account.id] = next; else delete entries[account.id];
      const r = await rpc.call('settings.update', { account_pace: entries });
      if (!r.ok) throw new Error(r.error ?? 'Try again');
      setSaved(true); setDraft(null); reload();
    } catch (e) { setError(`Not saved: ${e instanceof Error ? e.message : String(e)}`); }
    finally { setBusy(false); }
  };
  return <section className="op-card op-pace-card" aria-label={`${account.name} pace`}>
    <div className="op-between"><h3 className="op-h3">{account.name || providerLabel(account.id)}</h3><Pill tone={value ? 'quiet' : 'accent'}>{value ? 'Custom' : 'Default'}</Pill></div>
    {!value ? <><p className="op-small">Leave this on Default to keep today’s settings.</p><strong>Background work {ahead ? 'may run ahead of' : 'follows'} the daily pace.</strong><p>{keep}% of each limit reserved for emergencies.</p></> : <>
      <div className="op-pace-control"><span id={`pace-ahead-${account.id}`}>Background work may run ahead of the daily pace</span><button type="button" className="op-pace-toggle" role="switch" aria-labelledby={`pace-ahead-${account.id}`} aria-checked={ahead} disabled={busy} onClick={() => void update({ ahead: !ahead, keep_pct: keep })} /></div>
      <label className="op-pace-control"><span>Keep this much of each limit for emergencies (%)</span><input className="op-input" type="number" min={0} max={50} step={1} value={draft ?? keep} disabled={busy} onChange={(e) => setDraft(e.target.value)} onBlur={() => {
        if (draft === null || Number(draft) === keep) return;
        const n = Number(draft);
        if (!draft.trim() || !Number.isInteger(n) || n < 0 || n > 50) { setError('Not saved: Enter a whole number from 0 to 50.'); return; }
        void update({ ahead, keep_pct: n });
      }} /></label><p className="op-small">Applies to both the 5-hour and weekly limits.</p>
    </>}
    <ErrorNote error={error} />
    <div className="op-pace-card-foot"><span className="op-preset-saved" role="status">{busy ? 'Saving…' : saved ? 'Saved' : ''}</span><button type="button" className="op-btn" disabled={busy} onClick={() => void update(value ? null : { ahead, keep_pct: keep })}>{value ? 'Restore default' : `Customize ${account.name}`}</button></div>
  </section>;
}
