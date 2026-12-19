// Shared QwickApps plugin UI, kept in step with Wall-E (qwickapps/cloudroom-cleaner) until both move to a shared package.
// A reusable Ask panel for Cloudroom plugins: a button that floats over the plugin's page, and a
// side panel (an overlay on a mid-size panel, a sheet on a phone-sized one) with the conversation. It
// knows nothing of the plugin: the plugin passes how to send a message, what to suggest, and how to
// draw anything extra under an answer (Optimus draws a proposed change there). Styles are in
// ask-dock.css, themed by CSS variables (--ask-*), so another plugin (Wall-E) can use it as is.
//
// Nothing here is positioned against the browser window: the panel sits in a layer the plugin puts in
// its own layout, sized by --ask-view-h (the visible height of the plugin's panel) and --ask-panel-w
// (its width), which the plugin sets on an ancestor.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';

export interface AskTurn {
  role: 'you' | 'assistant';
  text: string;
}

export interface AskMessage<X = unknown> {
  role: 'you' | 'assistant';
  text: string;
  /** Plugin data drawn under an answer by renderExtra (a proposed change, a link…). */
  extra?: X;
  /** A quieter line under the answer (e.g. that the model couldn't be reached). */
  note?: string | null;
  error?: boolean;
}

/**
 * How the panel shows: docked beside the page, an overlay over its right side, or a sheet from the
 * bottom (modal, with a backdrop) on a phone-sized panel.
 */
export type AskLayout = 'docked' | 'overlay' | 'sheet';

export interface AskDockProps<X> {
  /** "Ask Optimus" */
  title: string;
  /** One line under the title. */
  subtitle?: string;
  /** Send a message; resolves to the answer. */
  send: (text: string, history: AskTurn[]) => Promise<{ text: string; extra?: X; note?: string | null }>;
  /** Suggestions for an empty conversation (and under it). */
  prompts: string[];
  /** Where the conversation is kept for the session. */
  storageKey: string;
  /** Draws the extra part of an answer; update lets it replace that part (e.g. after Apply). */
  renderExtra?: (extra: X, update: (next: X) => void) => ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * A message to send (from a suggested question elsewhere on the page). Sent once the panel is open
   * and not busy; one that arrives while an answer is coming waits for it.
   */
  pending?: string | null;
  onPendingSent?: () => void;
  /** Text to put in the box without sending it (e.g. from a link); the person sends it. */
  prefill?: string | null;
  onPrefilled?: () => void;
  /** What the page shows now, shown as a chip above the box, e.g. "Thread: Docs cleanup". */
  contextLabel?: string | null;
  placeholder?: string;
  layout?: AskLayout;
  /**
   * ⌘K / Ctrl+K and Esc work only while focus is inside this element (the plugin's own page). Leave
   * it out where the panel sits inside someone else's page, such as Cloudroom's settings: there only
   * Esc inside the panel closes it.
   */
  shortcutScope?: RefObject<HTMLElement | null>;
}

function load<X>(key: string): AskMessage<X>[] {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
    return raw ? (JSON.parse(raw) as AskMessage<X>[]).slice(-40) : [];
  } catch {
    return [];
  }
}

export function SparkIcon({ size = 18 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l1.8 4.9L19 9.7l-5.2 1.8L12 16.4l-1.8-4.9L5 9.7l5.2-1.8z" />
      <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" />
    </svg>
  );
}

/**
 * The floating button that opens the panel, in a layer that sticks to the bottom of the plugin's
 * panel (not the window). `shortcut` adds the ⌘K hint where that shortcut works.
 */
export function AskLauncher({
  label,
  onOpen,
  hidden,
  shortcut = false,
  compact = false,
}: {
  label: string;
  onOpen: () => void;
  hidden?: boolean;
  shortcut?: boolean;
  /** A round button with the label for screen readers only (a phone-sized panel). */
  compact?: boolean;
}) {
  if (hidden) return null;
  return (
    <div className="ask-fab-layer">
      <button type="button" className={`ask-fab${compact ? ' ask-fab-compact' : ''}`} onClick={onOpen} aria-label={label} title={shortcut ? `${label} (⌘K)` : label}>
        <SparkIcon />
        <span>{label}</span>
      </button>
    </div>
  );
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function AskDock<X>(props: AskDockProps<X>) {
  const {
    title,
    subtitle,
    send,
    prompts,
    storageKey,
    renderExtra,
    open,
    onOpenChange,
    pending,
    onPendingSent,
    prefill,
    onPrefilled,
    contextLabel,
    placeholder,
    layout = 'docked',
    shortcutScope,
  } = props;
  const [msgs, setMsgs] = useState<AskMessage<X>[]>(() => load<X>(storageKey));
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const modal = layout === 'sheet';

  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(msgs.slice(-40)));
    } catch {
      // private mode
    }
    end.current?.scrollIntoView?.({ block: 'end' });
  }, [msgs, storageKey]);

  // ⌘K / Ctrl+K toggles and Esc closes, only while focus is inside the plugin's own page.
  useEffect(() => {
    if (!shortcutScope) return;
    const key = (e: KeyboardEvent) => {
      const scope = shortcutScope.current;
      const active = document.activeElement;
      if (!scope || !active || !scope.contains(active)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenChange(!open);
      } else if (e.key === 'Escape' && open) onOpenChange(false);
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [open, onOpenChange, shortcutScope]);

  // Focus moves into the panel when it opens, and back to where it was when it closes.
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const t = setTimeout(() => input.current?.focus(), 0);
    return () => {
      clearTimeout(t);
      const active = document.activeElement;
      const lost = !active || active === document.body || !active.isConnected || (panel.current?.contains(active) ?? false);
      if (lost && opener?.isConnected) opener.focus();
    };
  }, [open]);

  const ask = useCallback(
    async (q: string) => {
      const question = q.trim();
      if (!question || busy) return;
      const history: AskTurn[] = msgs.filter((m) => !m.error).map((m) => ({ role: m.role, text: m.text.slice(0, 2000) }));
      setMsgs((m) => [...m, { role: 'you', text: question }]);
      setText('');
      setBusy(true);
      try {
        const a = await send(question, history.slice(-8));
        setMsgs((m) => [...m, { role: 'assistant', text: a.text, extra: a.extra, note: a.note ?? null }]);
      } catch (err) {
        setMsgs((m) => [...m, { role: 'assistant', text: `I couldn't answer that: ${err instanceof Error ? err.message : String(err)}`, error: true }]);
      } finally {
        setBusy(false);
        input.current?.focus();
      }
    },
    [busy, msgs, send],
  );

  // A suggested question: sent once when the panel is open and free. One that comes while an answer
  // is on its way waits (the plugin keeps it pending). The guard is cleared when the plugin clears
  // the question, so the same question can be asked again later.
  const sentPending = useRef<string | null>(null);
  useEffect(() => {
    if (!pending) {
      sentPending.current = null;
      return;
    }
    if (!open || busy || sentPending.current === pending) return;
    sentPending.current = pending;
    void ask(pending);
    onPendingSent?.();
  }, [open, pending, busy, ask, onPendingSent]);

  // Text from a link goes in the box; the person reads it and sends it.
  useEffect(() => {
    if (!open || !prefill) return;
    setText(prefill);
    onPrefilled?.();
    setTimeout(() => input.current?.focus(), 0);
  }, [open, prefill, onPrefilled]);

  const onPanelKey = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onOpenChange(false);
      return;
    }
    // A sheet keeps Tab inside itself while it is open.
    if (modal && e.key === 'Tab' && panel.current) {
      const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (!items.length) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  if (!open) return null;
  return (
    <div className="ask-layer" data-ask-layout={layout}>
      {modal && <div className="ask-backdrop" aria-hidden="true" data-testid="ask-backdrop" onClick={() => onOpenChange(false)} />}
      <aside ref={panel} className="ask-dock" role={modal ? 'dialog' : 'complementary'} aria-modal={modal ? true : undefined} aria-label={title} onKeyDown={onPanelKey}>
        <header className="ask-head">
          <span className="ask-head-icon">
            <SparkIcon />
          </span>
          <div className="ask-head-text">
            <div className="ask-title">{title}</div>
            {subtitle && <div className="ask-sub">{subtitle}</div>}
          </div>
          {msgs.length > 0 && (
            <button type="button" className="ask-icon-btn" onClick={() => setMsgs([])} title="Start over" aria-label="Start over">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                <path d="M3 3v5h5" />
              </svg>
            </button>
          )}
          <button type="button" className="ask-icon-btn" onClick={() => onOpenChange(false)} aria-label={`Close ${title}`}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>

        <div className="ask-body" aria-live="polite">
          {msgs.length === 0 && (
            <div className="ask-empty">
              <p>Ask why something happened, or say what you want changed. Nothing changes until you apply it.</p>
              <div className="ask-prompts">
                {prompts.map((p) => (
                  <button key={p} type="button" className="ask-prompt" disabled={busy} onClick={() => void ask(p)}>
                    {p}
                  </button>
                ))}
              </div>
            </div>
          )}
          {msgs.map((m, i) =>
            m.role === 'you' ? (
              <div key={i} className="ask-you">
                {m.text}
              </div>
            ) : (
              <div key={i} className={`ask-bot${m.error ? ' ask-error' : ''}`}>
                <p>{m.text}</p>
                {m.note && <p className="ask-note">{m.note}</p>}
                {m.extra !== undefined && m.extra !== null && renderExtra?.(m.extra, (next) => setMsgs((all) => all.map((x, j) => (j === i ? { ...x, extra: next } : x))))}
              </div>
            ),
          )}
          {busy && (
            <div className="ask-bot" aria-label="Thinking">
              <span className="ask-typing">
                <span />
                <span />
                <span />
              </span>
            </div>
          )}
          <div ref={end} />
        </div>

        <form
          className="ask-foot"
          onSubmit={(e) => {
            e.preventDefault();
            void ask(text);
          }}
        >
          {contextLabel && <div className="ask-context">Looking at: {contextLabel}</div>}
          <div className="ask-box">
            <textarea
              ref={input}
              rows={2}
              aria-label={`Message ${title.replace(/^Ask /, '')}`}
              value={text}
              placeholder={placeholder ?? 'Ask why, or describe a change in your own words'}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void ask(text);
                }
              }}
            />
            <button type="submit" className="ask-send" disabled={busy || !text.trim()} aria-label="Send">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
