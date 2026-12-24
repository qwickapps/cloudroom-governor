import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { blankDraft, coarseEnvironment, destinationFor, findSecrets, renderFull, renderMarkdown, renderTitle, withoutEnvironment, type DestinationConfig, type FeedbackDraft, type FeedbackKind } from './draft.js';
import { ScreenshotEditor } from './ScreenshotEditor.js';
import './feedback.css';

export interface FeedbackWidgetProps extends DestinationConfig {
  pluginName: string;
  version: string;
  /** Replaceable for tests and hosts: how a prefilled page is opened (default: a new tab, no opener). */
  openUrl?: (url: string) => void;
  copy?: (text: string) => Promise<void> | void;
  save?: (name: string, data: string | Blob) => void;
  userAgent?: string;
  buttonLabel?: string;
}

const defaults = {
  openUrl: (url: string) => void window.open(url, '_blank', 'noopener,noreferrer'),
  copy: (text: string) => navigator.clipboard.writeText(text),
  save: (name: string, data: string | Blob) => {
    const a = document.createElement('a');
    const href = URL.createObjectURL(typeof data === 'string' ? new Blob([data], { type: 'text/markdown' }) : data);
    a.href = href;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  },
};

/**
 * A feedback button and dialog. Nothing is collected or sent by itself: the user writes the report, sees and may edit the exact text, and
 * then opens a prefilled page (or an email draft for private details) or copies or downloads it. There is no network call in here.
 */
export function FeedbackWidget(p: FeedbackWidgetProps) {
  const openUrl = p.openUrl ?? defaults.openUrl;
  const copy = p.copy ?? defaults.copy;
  const save = p.save ?? defaults.save;
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const uid = useId();
  const env = useMemo(() => ({ plugin: p.pluginName, version: p.version, ...coarseEnvironment(p.userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent)) }), [p.pluginName, p.version, p.userAgent]);
  const [draft, setDraft] = useState<FeedbackDraft>(() => blankDraft(env));
  const generated = renderMarkdown(draft);
  const [edited, setEdited] = useState<string | null>(null);
  const [shot, setShot] = useState<File | null>(null);
  // A message belongs to the text and destination it was about: editing, or switching to a private report, takes it away. A saved screenshot (key null) stays.
  const [said, setSaid] = useState<{ text: string; key: string | null }>({ text: '', key: null });
  const body = edited ?? generated;
  const dest = destinationFor(draft, body, { ...(p.repo ? { repo: p.repo } : {}), ...(p.privateContact ? { privateContact: p.privateContact } : {}), ...(p.labels ? { labels: p.labels } : {}) });
  const secrets = findSecrets(`${renderTitle(draft)}\n${body}`);
  const full = renderFull(draft, body);
  const stateKey = `${dest.kind}\n${dest.url ?? ''}\n${full}`;
  const setStatus = (text: string, key: string | null = stateKey) => setSaid({ text, key });
  const status = said.key === null || said.key === stateKey ? said.text : '';
  // A message about text that has since changed goes for good: undoing the edit does not bring it back.
  useEffect(() => setSaid((s) => (s.key === null || s.key === stateKey ? s : { text: '', key: null })), [stateKey]);
  const set = (patch: Partial<FeedbackDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const id = (n: string) => `${uid}-${n}`;

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    const onClose = () => trigger.current?.focus();
    d.addEventListener('close', onClose);
    return () => d.removeEventListener('close', onClose);
  }, []);

  return (
    <>
      <button ref={trigger} type="button" className="qa-fb-open" onClick={() => dialog.current?.showModal()}>
        {p.buttonLabel ?? 'Send feedback'}
      </button>
      <dialog ref={dialog} className="qa-fb-dialog" aria-labelledby={id('title')}>
        <form method="dialog" className="qa-fb-form" onSubmit={(e) => e.preventDefault()}>
          <h2 id={id('title')} className="qa-fb-title">
            Send feedback about {p.pluginName}
          </h2>
          <p className="qa-fb-hint">Nothing is sent while you write. You check the exact text below, then choose: opening the GitHub page sends it to GitHub in the link; Copy and Download send nothing.</p>
          <fieldset className="qa-fb-kind">
            <legend>What is it?</legend>
            {(['bug', 'feature'] as FeedbackKind[]).map((k) => (
              <label key={k}>
                <input type="radio" name={id('kind')} checked={draft.kind === k} onChange={() => set({ kind: k })} /> {k === 'bug' ? 'A bug' : 'A feature idea'}
              </label>
            ))}
          </fieldset>
          <label className="qa-fb-field">
            Title
            <input value={draft.title} onChange={(e) => set({ title: e.target.value })} />
          </label>
          <label className="qa-fb-field">
            {draft.kind === 'bug' ? 'What happened?' : 'What would help?'}
            <textarea rows={3} value={draft.summary} onChange={(e) => set({ summary: e.target.value })} />
          </label>
          {draft.kind === 'bug' ? (
            <>
              <label className="qa-fb-field">
                Steps to see it
                <textarea rows={3} value={draft.steps ?? ''} onChange={(e) => set({ steps: e.target.value })} />
              </label>
              <label className="qa-fb-field">
                What did you expect?
                <input value={draft.expected ?? ''} onChange={(e) => set({ expected: e.target.value })} />
              </label>
              <label className="qa-fb-field">
                What happened instead?
                <input value={draft.actual ?? ''} onChange={(e) => set({ actual: e.target.value })} />
              </label>
            </>
          ) : null}
          <label className="qa-fb-check">
            <input type="checkbox" checked={draft.includeEnvironment} onChange={(e) => { set({ includeEnvironment: e.target.checked }); if (!e.target.checked && edited !== null) setEdited(withoutEnvironment(edited, draft.environment)); }} /> Include the plugin version, browser and system names (shown in the text below)
          </label>
          <label className="qa-fb-check">
            <input type="checkbox" checked={draft.sensitive} onChange={(e) => set({ sensitive: e.target.checked })} /> This contains private details (it will not be offered for a public issue)
          </label>
          <p className="qa-fb-note">Title (the issue title or email subject): <strong>{renderTitle(draft)}</strong></p>
          <label className="qa-fb-field">
            Exactly what will be sent (you can edit it)
            <textarea rows={10} value={body} onChange={(e) => setEdited(e.target.value)} />
          </label>
          {edited !== null && edited !== generated ? (
            <button type="button" className="qa-fb-btn" onClick={() => setEdited(null)}>
              Rebuild this text from the fields above
            </button>
          ) : null}
          {secrets.length ? (
            <div role="alert" className="qa-fb-warn">
              This looks like it contains: {[...new Set(secrets.map((s) => s.kind))].join(', ')}. Remove it from the text before you send it.
            </div>
          ) : null}
          <div className="qa-fb-field">
            <label>
              A screenshot (optional, you choose the file)
              <input type="file" accept="image/*" onChange={(e) => setShot(e.target.files?.[0] ?? null)} />
            </label>
            {shot ? <ScreenshotEditor file={shot} onSave={(png, name) => { save(name, png); setStatus(`Saved ${name} on your computer. Attach it yourself; it is never uploaded from here.`, null); }} /> : null}
          </div>
          <p className="qa-fb-note">{dest.note}{dest.truncated ? ' The text was cut to fit the link: Copy or Download give the full text.' : ''}</p>
          <div className="qa-fb-actions">
            {dest.url ? (
              <button type="button" className="qa-fb-btn qa-fb-btn-primary" onClick={() => { openUrl(dest.url!); setStatus(dest.kind === 'github' ? 'Opened in a new tab. GitHub has received the title and text in the link. It is posted publicly only when you press Submit there.' : 'Opened your email program. Nothing is sent until you send it.'); }}>
                {dest.kind === 'github' ? 'Open prefilled GitHub issue' : 'Open email draft'}
              </button>
            ) : null}
            <button type="button" className="qa-fb-btn" onClick={async () => { try { await copy(full); setStatus('Copied the text.'); } catch { setStatus('Copying was blocked: select the text above and copy it.'); } }}>
              Copy text
            </button>
            <button type="button" className="qa-fb-btn" onClick={() => { save(`feedback-${p.pluginName.toLowerCase().replace(/\W+/g, '-')}.md`, full); setStatus('Downloaded the text.'); }}>
              Download text
            </button>
            <button type="button" className="qa-fb-btn" onClick={() => dialog.current?.close()}>
              Close
            </button>
          </div>
          <p role="status" aria-live="polite" className="qa-fb-status">{status}</p>
        </form>
      </dialog>
    </>
  );
}
