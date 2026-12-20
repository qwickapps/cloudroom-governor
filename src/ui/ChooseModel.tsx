import { useEffect, useId, useRef, useState } from 'react';
import type { ModelChoice } from '../core/insight.js';
import { modelLabel, providerLabel } from '../core/labels.js';
import { useDialogContainment } from './dialog.js';
import { ErrorNote, useGov } from './shared.js';

/** At most this many models of each group are drawn; search narrows the rest. */
const SHOWN = 30;

type Read = { error: string | null; choices: ModelChoice[]; unread: { provider: string; why: string }[] };

const keyOf = (c: { provider: string; model: string }) => `${c.provider}\u0000${c.model}`;
const words = (c: ModelChoice) => `${providerLabel(c.provider)} ${modelLabel(c.model)} ${c.provider} ${c.model}`.toLowerCase();

/**
 * Choose model for a waiting thread: the models on its own machine in a bounded, searchable
 * dialog, the ones it could start on now first, the others with why not. Reading and browsing
 * change nothing; only "Use this model" does, and the server checks the choice again first.
 */
export function ChooseModel({ threadId, onDone }: { threadId: string; onDone: (message: string) => void }) {
  const rpc = useGov();
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<Read | null>(null);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();

  const close = () => {
    dialog.current?.close();
    setOpen(false);
    setRead(null);
    setQuery('');
    setPicked(null);
    setError(null);
    trigger.current?.focus();
  };
  const contain = useDialogContainment(dialog, open, close, busy);

  useEffect(() => {
    const d = dialog.current;
    if (!open || !d || d.open) return;
    d.showModal();
    search.current?.focus();
    let live = true;
    void (async () => {
      try {
        const r = (await rpc.call('threads.modelChoices', { threadId })) as Read;
        if (live) setRead(r);
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      live = false;
    };
  }, [open, rpc, threadId]);

  async function use() {
    const choice = read?.choices.find((c) => keyOf(c) === picked);
    if (!choice) return;
    setBusy(true);
    setError(null);
    try {
      const r = (await rpc.call('threads.chooseModel', { threadId, provider: choice.provider, model: choice.model })) as { ok: boolean; error: string | null };
      if (!r.ok) {
        setError(r.error ?? "Couldn't use that model.");
        // Checked again and refused: show the list as it is now.
        setRead((await rpc.call('threads.modelChoices', { threadId })) as Read);
        setPicked(null);
        return;
      }
      close();
      onDone(`Moved to ${providerLabel(choice.provider)} ${modelLabel(choice.model)}. It starts there when Cloudroom sends its next message, and stays there. This shows in History.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const q = query.trim().toLowerCase();
  const match = (read?.choices ?? []).filter((c) => !q || words(c).includes(q));
  const can = match.filter((c) => c.ok);
  const cannot = match.filter((c) => !c.ok);
  const more = (n: number) => (n > SHOWN ? <p className="op-small op-muted">{`Showing ${SHOWN} of ${n}. Search to narrow the list.`}</p> : null);

  return (
    <>
      <button ref={trigger} type="button" className="op-btn" onClick={() => setOpen(true)}>
        Choose model…
      </button>
      <dialog ref={dialog} className="op-dialog op-choose" aria-labelledby={`${id}-h`} aria-describedby={`${id}-d`} onKeyDown={contain.onKeyDown} onCancel={contain.onCancel}>
        {open && (
          <div className="op-stack">
            <h2 id={`${id}-h`} className="op-h2">
              Choose a model
            </h2>
            <p id={`${id}-d`} className="op-small op-muted">
              Models on this thread’s machine. Nothing changes until you choose one and press Use this model.
            </p>
            <label className="op-label" htmlFor={`${id}-q`}>
              Search models
            </label>
            <input ref={search} id={`${id}-q`} type="search" className="op-input" value={query} onChange={(e) => setQuery(e.target.value)} autoComplete="off" />
            <ErrorNote error={error ?? read?.error ?? null} />
            {!read && !error ? (
              <p className="op-muted" role="status">
                Reading this thread’s machine…
              </p>
            ) : read && !read.error ? (
              <div className="op-choose-list">
                <fieldset className="op-choose-group">
                  <legend className="op-h3">{`Can start now (${can.length})`}</legend>
                  {can.length === 0 ? (
                    <p className="op-small op-muted">{q ? 'None match.' : 'No other model on this machine has room for it now.'}</p>
                  ) : (
                    <ul>
                      {can.slice(0, SHOWN).map((c) => (
                        <li key={keyOf(c)}>
                          <label className="op-choose-row">
                            <input type="radio" name={`${id}-pick`} checked={picked === keyOf(c)} onChange={() => setPicked(keyOf(c))} />
                            <span>
                              {providerLabel(c.provider)} · {modelLabel(c.model)} <span className="op-small op-muted">({c.model})</span>
                            </span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                  {more(can.length)}
                </fieldset>
                <fieldset className="op-choose-group">
                  <legend className="op-h3">{`Can’t use now (${cannot.length + read.unread.length})`}</legend>
                  <ul>
                    {cannot.slice(0, SHOWN).map((c) => (
                      <li key={keyOf(c)} className="op-choose-row">
                        <span>
                          {providerLabel(c.provider)} · {modelLabel(c.model)} <span className="op-small op-muted">({c.model})</span>
                          <span className="op-small op-muted">: {c.why}</span>
                        </span>
                      </li>
                    ))}
                    {!q &&
                      read.unread.map((u) => (
                        <li key={`unread-${u.provider}`} className="op-choose-row">
                          <span>
                            {providerLabel(u.provider)}
                            <span className="op-small op-muted">: {u.why}</span>
                          </span>
                        </li>
                      ))}
                  </ul>
                  {more(cannot.length)}
                </fieldset>
              </div>
            ) : null}
            <div className="op-inline">
              <button type="button" className="op-btn" disabled={busy} onClick={close}>
                Cancel
              </button>
              <button type="button" className="op-btn op-btn-primary" disabled={busy || !picked} onClick={() => void use()}>
                {busy ? 'Checking…' : 'Use this model'}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </>
  );
}
