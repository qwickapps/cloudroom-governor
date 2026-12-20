import { useEffect, useRef, useState } from 'react';
import { shortTitle } from '../core/labels.js';
import { ErrorNote, useGov } from './shared.js';

type Action = 'archive' | 'delete';

/**
 * Archive (secondary) and Delete (danger) for one thread, fixed by its id. Each asks Cloudroom for
 * the thread's whole family first and confirms in a modal dialog that names the thread and every
 * descendant. The server checks the family again before acting (threads.archive / threads.delete).
 */
export function ThreadActions({
  threadId,
  name,
  titles,
  onRemoved,
}: {
  threadId: string;
  name: string;
  /** Titles of the threads this page lists, to name descendants; the rest are counted. */
  titles: Map<string, string | null>;
  onRemoved: (message: string) => void;
}) {
  const rpc = useGov();
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{ action: Action; descendantIds: string[] } | null>(null);
  const triggers = { archive: useRef<HTMLButtonElement>(null), delete: useRef<HTMLButtonElement>(null) };
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  // The button to give focus back to, once it is enabled again (it is disabled while busy).
  const refocus = useRef<Action | null>(null);

  useEffect(() => {
    const d = dialog.current;
    if (!confirmation || !d || d.open) return;
    d.showModal();
    // showModal focuses the first focusable element (the descendant list when there is one);
    // React's autoFocus ran while the dialog was still closed. Cancel goes first.
    cancelButton.current?.focus();
  }, [confirmation]);

  useEffect(() => {
    if (busy || !refocus.current) return;
    triggers[refocus.current].current?.focus();
    refocus.current = null;
  });

  // Back to the button that opened it: explicitly, as native restore can't focus a disabled button.
  const close = (action: Action) => {
    dialog.current?.close();
    setConfirmation(null);
    refocus.current = action;
    triggers[action].current?.focus();
  };

  async function prepare(action: Action) {
    setBusy(action);
    setError(null);
    try {
      const descendantIds = (await rpc.call('threads.descendants', { threadId })) as string[];
      setConfirmation({ action, descendantIds });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function confirm() {
    if (!confirmation) return;
    const { action, descendantIds } = confirmation;
    setBusy(action);
    setError(null);
    try {
      if (action === 'archive') {
        const r = (await rpc.call('threads.archive', { threadId, descendantIds })) as { archivedThreadIds: string[]; keptLiveThreadIds?: string[] };
        const kept = r.keptLiveThreadIds?.length ?? 0;
        const message = `Archived ${r.archivedThreadIds.length} thread(s).${kept ? ` Cloudroom kept ${kept} live.` : ''}`;
        if (!r.archivedThreadIds.includes(threadId)) throw new Error(`Cloudroom kept this thread live. ${message}`);
        dialog.current?.close();
        setConfirmation(null);
        onRemoved(message);
      } else {
        await rpc.call('threads.delete', { threadId, confirmed: true, descendantIds });
        dialog.current?.close();
        setConfirmation(null);
        onRemoved('Thread deleted.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      close(action);
    } finally {
      setBusy(null);
    }
  }

  const c = confirmation;
  const named = c ? c.descendantIds.filter((id) => titles.has(id)) : [];
  const unlisted = c ? c.descendantIds.length - named.length : 0;
  const family = !!c && c.descendantIds.length > 0;
  const verb = c?.action === 'delete' ? 'Delete' : 'Archive';
  return (
    <>
      <div className="op-options">
        <button ref={triggers.archive} type="button" className="op-btn" disabled={!!busy} onClick={() => void prepare('archive')}>
          Archive thread
        </button>
        <button ref={triggers.delete} type="button" className="op-btn op-btn-danger" disabled={!!busy} onClick={() => void prepare('delete')}>
          Delete thread
        </button>
      </div>
      <ErrorNote error={error} />
      <dialog
        ref={dialog}
        className="op-dialog"
        aria-labelledby="op-confirm-h"
        aria-describedby="op-confirm-d"
        onKeyDown={(e) => {
          // Escape is ours: Cloudroom listens for it above the plugin and would leave the page.
          // Stop it here (as AskDock does), keep the browser from closing the dialog itself, and
          // close it ourselves, never while the action runs.
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          if (c && !busy) close(c.action);
        }}
        onCancel={(e) => {
          // Any other close request (such as a back gesture): the same rule.
          e.preventDefault();
          if (c && !busy) close(c.action);
        }}
      >
        {c && (
          <div className="op-stack">
            <h2 id="op-confirm-h" className="op-h2">
              {verb} {name}?
            </h2>
            <div id="op-confirm-d" className="op-stack">
              <p>{family ? `This also ${c.action === 'delete' ? 'deletes' : 'archives'} ${c.descendantIds.length} descendant thread${c.descendantIds.length === 1 ? '' : 's'}:` : 'Only this thread is affected.'}</p>
              {named.length > 0 && (
                <ul className="op-confirm-list" aria-label="Descendant threads affected" tabIndex={0}>
                  {named.map((id) => (
                    <li key={id}>{shortTitle(titles.get(id) ?? null) ?? 'Untitled thread'}</li>
                  ))}
                </ul>
              )}
              {unlisted > 0 && (
                <p>
                  {named.length ? 'And' : 'That is'} {unlisted} {unlisted === 1 ? 'thread' : 'threads'} not shown in this list (hidden or archived).
                </p>
              )}
              <p className="op-muted">
                {c.action === 'archive'
                  ? 'Cloudroom keeps live threads open. Archiving the last thread in a managed worktree can remove its folder.'
                  : 'Deleting is permanent. It cannot be undone from History.'}
              </p>
            </div>
            <div className="op-inline">
              <button ref={cancelButton} type="button" className="op-btn" disabled={!!busy} onClick={() => close(c.action)}>
                Cancel
              </button>
              <button type="button" className={c.action === 'delete' ? 'op-btn op-btn-danger-fill' : 'op-btn op-btn-primary'} disabled={!!busy} onClick={() => void confirm()}>
                {busy ? `${verb === 'Delete' ? 'Deleting' : 'Archiving'}…` : `${verb} thread${family ? ' family' : ''}`}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </>
  );
}
