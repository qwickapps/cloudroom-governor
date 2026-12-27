import { useEffect, useId, useRef, useState } from 'react';
import { historyUpTo, type Changelog, type ChangelogEntry, type HighlightKind } from './changelog.js';
import { browserStorage, dismiss, toShow, type StorageAdapter } from './state.js';
import './whats-new.css';

const KIND_LABEL: Record<HighlightKind, string> = { new: 'New', improved: 'Improved', fixed: 'Fixed', changed: 'Changed' };

export interface WhatsNewProps {
  /** The plugin's id (the key dismissals are stored under). */
  pluginId: string;
  pluginName: string;
  /** The installed version. */
  version: string;
  changelog: Changelog;
  /** Full release notes, linked once beneath the history list. */
  changelogUrl?: string;
  /** Who is looking. Omit it when the plugin has no user identity: the dismissal is then kept on this browser only and the button says so. */
  userKey?: string;
  storage?: StorageAdapter;
}

function Entry({ entry, current, showVersion = true, compact = false }: { entry: ChangelogEntry; current?: boolean; showVersion?: boolean; compact?: boolean }) {
  return (
    <div className="qa-wn-entry">
      <h4 className="qa-wn-version">
        {showVersion ? entry.version : null}
        {current ? <span className="qa-wn-current"> · installed</span> : null}
        <span className="qa-wn-date">{showVersion ? ' · ' : ''}{entry.date}</span>
      </h4>
      <ul className="qa-wn-list">
        {entry.highlights.map((h, i) => (
          <li key={i}>
            <div className="qa-wn-head" title={h.title}>
              {compact ? null : <><span className={`qa-wn-kind qa-wn-kind-${h.kind}`}>{KIND_LABEL[h.kind]}</span>{' '}</>}<strong>{h.title}</strong>
            </div>
            {!compact && h.body ? <p className="qa-wn-body">{h.body}</p> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What's New for a plugin's landing page: this version's highlights until the user dismisses them; the history stays one click away. */
export function WhatsNew({ pluginId, pluginName, version, changelog, changelogUrl, userKey, storage }: WhatsNewProps) {
  const store = useRef(storage ?? browserStorage()).current;
  const scope = { pluginId, ...(userKey !== undefined ? { userKey } : {}) };
  const [, setTick] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const headingId = useId();
  const historyId = useId();
  const reopen = useRef<HTMLButtonElement>(null);
  const focusReopen = useRef(false);
  const entry = toShow(store, scope, changelog, version);
  const known = changelog.entries.some((e) => e.version === version);
  useEffect(() => {
    if (focusReopen.current && !entry) {
      focusReopen.current = false;
      reopen.current?.focus();
    }
  });
  if (!known) return null;
  const history = historyUpTo(changelog, version).filter((e) => !entry || e.version !== entry.version);
  return (
    <div className="qa-wn">
      {entry ? (
        <section className="qa-wn-card" aria-labelledby={headingId}>
          <h3 id={headingId} className="qa-wn-title">
            What&rsquo;s new in {pluginName} {entry.version}
          </h3>
          <Entry entry={entry} showVersion={false} />
          <div className="qa-wn-actions">
            <button
              type="button"
              className="qa-wn-btn qa-wn-btn-primary"
              title={userKey === undefined ? 'Hides this on this browser only. It comes back after an upgrade.' : 'Hides this for you until the next upgrade.'}
              onClick={() => {
                dismiss(store, scope, version);
                focusReopen.current = true;
                setTick((n) => n + 1);
              }}
            >
              {userKey === undefined ? 'Hide on this browser' : 'Got it'}
            </button>
          </div>
        </section>
      ) : null}
      <button ref={reopen} type="button" className="qa-wn-link" aria-expanded={historyOpen} aria-controls={historyId} onClick={() => setHistoryOpen((v) => !v)}>
        What&rsquo;s new{entry ? '' : ` in ${version}`} and earlier versions
      </button>
      {historyOpen ? (
        <section id={historyId} className="qa-wn-history" aria-label={`${pluginName} release history`}>
          {history.map((e) => (
            <Entry key={e.version} entry={e} current={e.version === version} compact={e.version !== version} />
          ))}
          {changelogUrl ? <a className="qa-wn-link" href={changelogUrl} target="_blank" rel="noopener noreferrer">Full changelog on GitHub</a> : null}
        </section>
      ) : null}
    </div>
  );
}
