import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { blankDraft, coarseEnvironment, destinationFor, findSecrets, renderMarkdown, renderTitle, renderFull, type FeedbackDraft, type FeedbackKind } from '../vendor/shared-plugin/feedback/draft.js';
import { ScreenshotEditor } from '../vendor/shared-plugin/feedback/ScreenshotEditor.js';
import '../vendor/shared-plugin/feedback/feedback.css';
import { FEEDBACK } from '../feedback-config.js';
import { RELEASE } from '../release.js';
import { canCapture, captureTab, describeElement, pickElement, prepareShot, privateRects, type Rect } from './feedback/capture.js';
import { getFeedbackContext, onFeedbackContext } from './feedback/context.js';
import { buildDetails, detailsBlock, type EnvFacts } from './feedback/details.js';
import './feedback.css';

export interface FloatingFeedbackProps {
  /** Replaceable for tests: how a prefilled page is opened (default: a new tab, no opener), copied, saved, and how a picture of the tab is taken. */
  openUrl?: (url: string) => void;
  copy?: (text: string) => Promise<void> | void;
  save?: (name: string, data: string | Blob) => void;
  capture?: () => Promise<Blob | null>;
  /** Replaceable so a test can say how the page looks without a layout engine. */
  pageSize?: () => { width: number; height: number };
  userAgent?: string;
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

const layoutOf = () => ((document.querySelector('.op') as HTMLElement | null)?.dataset.layout ?? 'desktop');
const themeOf = (): 'light' | 'dark' => (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

/**
 * The feedback button that floats over every Optimus page, and its form. The form fills in what is safe about where the person is (the view, the
 * filters that are on, the version, the browser, counts) and each line can be left out. A picture of the page, or of one element, is optional:
 * it is taken only when asked, goes to the editor to be covered and outlined, and can be removed or cancelled. Thread names and contents are
 * covered by default. Nothing leaves until the person has read the exact text, sees where it goes, and chooses to open it; there is no network
 * call in here, and a picture is never uploaded.
 */
export function FloatingFeedback(p: FloatingFeedbackProps) {
  const openUrl = p.openUrl ?? defaults.openUrl;
  const copy = p.copy ?? defaults.copy;
  const save = p.save ?? defaults.save;
  const capture = p.capture ?? captureTab;
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const uid = useId();
  const id = (n: string) => `${uid}-${n}`;
  const ctx = useSyncExternalStore(onFeedbackContext, getFeedbackContext);
  const ua = p.userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent);
  const env = useMemo(() => ({ plugin: 'Optimus', version: RELEASE.version, ...coarseEnvironment(ua) }), [ua]);
  const [draft, setDraft] = useState<FeedbackDraft>(() => ({ ...blankDraft(env), includeEnvironment: false }));
  const [open, setOpen] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [element, setElement] = useState<{ text: string; rect: Rect } | null>(null);
  const [shot, setShot] = useState<File | null>(null);
  const [coverPrivate, setCoverPrivate] = useState(true);
  const [busy, setBusy] = useState<'pick' | 'capture' | null>(null);
  const [edited, setEdited] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const page = () => (p.pageSize ? p.pageSize() : { width: window.innerWidth, height: window.innerHeight });

  // The details are read when the form opens and again whenever the page's own facts change, so they describe the page the person came from.
  const facts: EnvFacts = { version: RELEASE.version, ...(env.browser ? { browser: env.browser } : {}), ...(env.system ? { system: env.system } : {}), layout: open ? layoutOf() : 'desktop', viewport: size, theme: themeOf() };
  const items = buildDetails(ctx, facts, element?.text ?? null);
  const generated = renderMarkdown(draft).trimEnd() + '\n' + (detailsBlock(items, left) ? '\n' + detailsBlock(items, left) : '');
  const body = edited ?? generated;
  const dest = destinationFor(draft, body, { repo: FEEDBACK.repo, labels: FEEDBACK.labels, ...(FEEDBACK.privateContact ? { privateContact: FEEDBACK.privateContact } : {}) });
  const secrets = findSecrets(`${renderTitle(draft)}\n${body}`);
  const full = renderFull(draft, body);
  const set = (patch: Partial<FeedbackDraft>) => { setDraft((d) => ({ ...d, ...patch })); setReviewed(false); };
  const where = dest.url ? (() => { try { const u = new URL(dest.url!); return `${u.host}${u.pathname}`; } catch { return dest.url!; } })() : dest.kind === 'private' ? 'a private email draft' : 'nowhere (copy or download only)';

  const show = () => {
    setSize(page());
    setOpen(true);
    if (!dialog.current?.open) dialog.current?.showModal();
  };
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    const onClose = () => { setOpen(false); if (!busy) trigger.current?.focus(); };
    d.addEventListener('close', onClose);
    return () => d.removeEventListener('close', onClose);
  }, [busy]);
  // The page can ask for the form from anywhere (a key or a link), as a custom event.
  useEffect(() => {
    const on = () => show();
    window.addEventListener('optimus:feedback', on);
    return () => window.removeEventListener('optimus:feedback', on);
  }, []);

  const toggleDetail = (key: string, on: boolean) => {
    setLeft((l) => { const n = new Set(l); if (on) n.delete(key); else n.add(key); return n; });
    setReviewed(false);
    setEdited(null); // the text is rebuilt from the fields; a hand edit would have kept a line the person just left out
  };

  const takeShot = async (crop: Rect | null) => {
    const pg = page();
    const png = await capture();
    if (!png) { setSaid('This browser (or the page that holds Optimus) does not allow a picture of the page. You can describe it above, or choose a picture file instead.'); return; }
    const rects = coverPrivate ? privateRects() : [];
    const out = (await prepareShot(png, { crop, cover: rects, outline: crop, page: pg }).catch(() => null)) ?? png;
    setShot(new File([out], 'optimus-capture.png', { type: 'image/png' }));
    setSaid(coverPrivate ? 'Picture taken. Thread names and contents are covered. Check it below, cover anything else, or remove it.' : 'Picture taken. Check it below, cover anything private, or remove it.');
  };
  const pointAndCapture = async () => {
    dialog.current?.close();
    setBusy('pick');
    const el = await pickElement();
    await new Promise((r) => setTimeout(r, 60)); // after the key that ended the pointing has finished: it must not close the form we open now
    if (!el) { setBusy(null); show(); setSaid('Pointing cancelled. Nothing was captured.'); return; }
    const r = el.getBoundingClientRect();
    const picked = { text: describeElement(el), rect: { x: r.left, y: r.top, w: r.width, h: r.height } };
    setElement(picked);
    setBusy('capture');
    // The form stays closed for the picture so it is not in it.
    if (canCapture() || p.capture) await takeShot(picked.rect);
    else setSaid('This browser does not allow a picture of the page. The element is named in the details (no text); you can also choose a picture file.');
    setBusy(null);
    show();
  };
  const wholeTab = async () => {
    dialog.current?.close();
    setBusy('capture');
    await takeShot(null);
    setBusy(null);
    show();
  };

  const submit = draft.summary.trim().length > 0;
  return (
    <>
      <button ref={trigger} type="button" className="op-fab" aria-label="Send feedback: report a bug or suggest a feature" aria-haspopup="dialog" hidden={!!busy} onClick={show}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
        <span className="op-fab-text">Feedback</span>
      </button>
      <dialog ref={dialog} className="qa-fb-dialog op-fb-dialog" aria-labelledby={id('title')}>
        <form method="dialog" className="qa-fb-form" onSubmit={(e) => e.preventDefault()}>
          <h2 id={id('title')} className="qa-fb-title">Send feedback about Optimus</h2>
          <p className="qa-fb-hint">Nothing is sent while you write. You check the exact text, then choose. Pictures stay on your computer; the details below are filled in for you and each can be left out.</p>
          <fieldset className="qa-fb-kind">
            <legend>What is it?</legend>
            {(['bug', 'feature'] as FeedbackKind[]).map((k) => (
              <label key={k}><input type="radio" name={id('kind')} checked={draft.kind === k} onChange={() => set({ kind: k })} /> {k === 'bug' ? 'A bug' : 'A feature idea'}</label>
            ))}
          </fieldset>
          <label className="qa-fb-field">Title<input value={draft.title} onChange={(e) => set({ title: e.target.value })} /></label>
          <label className="qa-fb-field">{draft.kind === 'bug' ? 'What happened?' : 'What would help?'}
            <textarea rows={3} value={draft.summary} onChange={(e) => set({ summary: e.target.value })} /></label>
          {draft.kind === 'bug' ? (
            <label className="qa-fb-field">Steps to see it<textarea rows={2} value={draft.steps ?? ''} onChange={(e) => set({ steps: e.target.value })} /></label>
          ) : null}

          <fieldset className="op-fb-details">
            <legend>Details filled in for you</legend>
            {items.map((i) => (
              <label key={i.id} className="qa-fb-check">
                <input type="checkbox" checked={!left.has(i.id)} onChange={(e) => toggleDetail(i.id, e.target.checked)} />
                <span><strong>{i.label}:</strong> {i.text}</span>
              </label>
            ))}
          </fieldset>

          <fieldset className="op-fb-capture">
            <legend>Show us (optional)</legend>
            <div className="qa-fb-actions">
              <button type="button" className="qa-fb-btn" onClick={pointAndCapture}>Point at an element</button>
              <button type="button" className="qa-fb-btn" onClick={wholeTab}>Capture this page</button>
            </div>
            <label className="qa-fb-check"><input type="checkbox" checked={coverPrivate} onChange={(e) => setCoverPrivate(e.target.checked)} /> Cover thread names and contents in a picture automatically</label>
            {!canCapture() && !p.capture ? <p className="qa-fb-note">This browser cannot take a picture of the page for you. Choose a picture file instead:</p> : <p className="qa-fb-note">Or choose a picture file:</p>}
            <input type="file" accept="image/*" aria-label="Choose a picture file" onChange={(e) => { const f = e.target.files?.[0] ?? null; setShot(f); setSaid(f ? 'Picture chosen. Cover anything private below.' : ''); }} />
            {shot ? (
              <div className="op-fb-shot">
                <ScreenshotEditor file={shot} onSave={(png, name) => { save(name, png); setSaid(`Saved ${name} on your computer. Attach it yourself; it is never uploaded from here.`); }} />
                <button type="button" className="qa-fb-btn" onClick={() => { setShot(null); setElement(null); setSaid('Picture removed.'); }}>Remove the picture</button>
              </div>
            ) : null}
          </fieldset>

          <p className="qa-fb-note">Title as sent: <strong>{renderTitle(draft)}</strong></p>
          <label className="qa-fb-field">Exactly what will be sent (you can edit it)
            <textarea rows={9} value={body} onChange={(e) => { setEdited(e.target.value); setReviewed(false); }} /></label>
          {edited !== null && edited !== generated ? <button type="button" className="qa-fb-btn" onClick={() => { setEdited(null); setReviewed(false); }}>Rebuild this text from the fields above</button> : null}
          {secrets.length ? <div role="alert" className="qa-fb-warn">This looks like it contains: {[...new Set(secrets.map((s) => s.kind))].join(', ')}. Remove it from the text before you send it.</div> : null}
          <p className="qa-fb-note op-fb-dest"><strong>Where it goes:</strong> {where}. {dest.note}{dest.truncated ? ' The text was cut to fit the link: Copy or Download give the full text.' : ''}</p>
          <label className="qa-fb-check"><input type="checkbox" checked={reviewed} disabled={!submit || secrets.length > 0} onChange={(e) => setReviewed(e.target.checked)} /> I have read the text above and it may go to {where}</label>
          <div className="qa-fb-actions">
            {dest.url ? (
              <button type="button" className="qa-fb-btn qa-fb-btn-primary" disabled={!reviewed} onClick={() => { openUrl(dest.url!); setSaid(dest.kind === 'github' ? 'Opened in a new tab. GitHub has received the title and text in the link; it is public only when you press Submit there.' : 'Opened your email draft.'); }}>
                {dest.kind === 'github' ? 'Open prefilled GitHub issue' : 'Open email draft'}
              </button>
            ) : null}
            <button type="button" className="qa-fb-btn" onClick={async () => { try { await copy(full); setSaid('Copied the text.'); } catch { setSaid('Copying was blocked: select the text above and copy it yourself.'); } }}>Copy text</button>
            <button type="button" className="qa-fb-btn" onClick={() => { save('feedback-optimus.md', full); setSaid('Downloaded the text.'); }}>Download text</button>
            <button type="button" className="qa-fb-btn" onClick={() => dialog.current?.close()}>Close</button>
          </div>
          <p role="status" aria-live="polite" className="qa-fb-status">{said}</p>
        </form>
      </dialog>
    </>
  );
}
