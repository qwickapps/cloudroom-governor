import { createContext, useCallback, useContext, useMemo, useRef, type RefObject } from 'react';
import type { AskAnswer, ThreadTarget } from '../core/ask.js';
import type { ChangeRecord } from '../core/changes.js';
import type { StatusSnapshot } from '../core/stats.js';
import { AskDock, type AskLayout, type AskTurn } from './ask/AskDock.js';
import { ChangeCard, type Readback } from './ChangeCard.js';
import { useGov, type Go } from './shared.js';
import { shortTitle } from '../core/labels.js';

/** How to open Ask: send the text (default), or put it in the box as a draft; and a machine it is about. */
export interface AskOptions {
  draft?: boolean;
  machineId?: string | null;
}

/** Open the Ask panel from anywhere on the page, optionally with a message to send or a draft. */
export const AskContext = createContext<(text?: string, opts?: AskOptions) => void>(() => undefined);
export const useAsk = () => useContext(AskContext);

interface Extra {
  change: ChangeRecord | null;
  threadId: string | null;
  /** The question, to ask again with the thread the person picks. */
  question?: string;
  choices?: { threadId: string; title: string; detail: string }[];
  /** The thread picked from the choices, once picked. */
  picked?: string | null;
  targets?: ThreadTarget[];
  /** What was saved, when the change applied at once. */
  readback?: Readback[];
}

/** Optimus's Ask: the reusable dock, wired to the governor, with proposed changes drawn under answers. */
export function OptimusAsk({
  go,
  open,
  onOpenChange,
  pending,
  onPendingSent,
  prefill,
  onPrefilled,
  looking,
  machineId = null,
  selectedId = null,
  contextLabel,
  snap,
  layout,
  shortcutScope,
}: {
  go: Go;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pending: string | null;
  onPendingSent: () => void;
  /** Text for the box, not sent (from a link). */
  prefill?: string | null;
  onPrefilled?: () => void;
  looking: string | null;
  /** A machine the conversation is about: Ask reads its catalog. */
  machineId?: string | null;
  /** The thread on screen, if any: a hint for a name that fits several. */
  selectedId?: string | null;
  contextLabel: string | null;
  snap: StatusSnapshot | null;
  layout: AskLayout;
  /** Where ⌘K and Esc work; left out inside Cloudroom's settings page. */
  shortcutScope?: RefObject<HTMLElement | null>;
}) {
  const rpc = useGov();
  const ask = useAsk();
  // The thread picked from "Which one?", sent with the question asked again.
  const pick = useRef<string | null>(null);
  const send = useCallback(
    async (text: string, history: AskTurn[]) => {
      const pickedId = pick.current;
      pick.current = null;
      const a = (await rpc.call('ask', {
        text,
        history: history.map((h) => ({ role: h.role === 'you' ? ('you' as const) : ('optimus' as const), text: h.text })),
        ...(looking ? { looking } : {}),
        ...(machineId ? { machineId } : {}),
        ...(selectedId ? { selectedId } : {}),
        ...(pickedId ? { pickedId } : {}),
      })) as AskAnswer;
      const extra: Extra | undefined =
        a.change || a.threadId || a.choices?.length ? { change: a.change, threadId: a.threadId, question: text, choices: a.choices, targets: a.targets, readback: (a as { readback?: Readback[] }).readback } : undefined;
      return { text: a.reply, extra, note: a.fallback };
    },
    [rpc, looking, machineId, selectedId],
  );
  const waiting = snap?.waiting[0];
  const prompts = useMemo(
    () => [
      waiting ? `Why is ${shortTitle(waiting.title, 40) ?? 'the first waiting thread'} waiting?` : 'Is anything waiting right now?',
      'Which account is closest to its limit, and when does it reset?',
      'Keep background work off Claude until the week resets.',
      'Let Lightweight work try the local model first.',
      'What changed most recently?',
    ],
    [waiting],
  );
  return (
    <AskDock<Extra>
      title="Ask Optimus"
      subtitle="Questions and changes, in your own words"
      send={send}
      prompts={prompts}
      storageKey="optimus.ask.v2"
      open={open}
      onOpenChange={onOpenChange}
      pending={pending}
      onPendingSent={onPendingSent}
      prefill={prefill}
      onPrefilled={onPrefilled}
      contextLabel={contextLabel}
      layout={layout}
      shortcutScope={shortcutScope}
      renderExtra={(x, update) => (
        <>
          {x.choices && x.choices.length > 0 && (
            <fieldset className="op-ask-choices">
              <legend className="op-small">Which thread?</legend>
              {x.choices.map((c) => (
                <button
                  key={c.threadId}
                  type="button"
                  className="op-btn op-btn-sm op-ask-choice"
                  disabled={!!x.picked}
                  aria-pressed={x.picked === c.threadId}
                  onClick={() => {
                    update({ ...x, picked: c.threadId });
                    pick.current = c.threadId;
                    ask(x.question ?? "");
                  }}
                >
                  <span className="op-strong">{c.title}</span>
                  <span className="op-muted"> · {c.detail}</span>
                </button>
              ))}
            </fieldset>
          )}
          {x.targets?.map((t) => <TargetTable key={t.threadId} t={t} />)}
          {x.threadId && (
            <button type="button" className="op-link" style={{ alignSelf: 'flex-start', fontSize: 13 }} onClick={() => go(`threads/${encodeURIComponent(x.threadId!)}`)}>
              Open this thread's explanation
            </button>
          )}
          {x.change && <ChangeCard change={x.change} compact={false} readback={x.readback} onDone={(c) => update({ ...x, change: c })} />}
        </>
      )}
    />
  );
}

/** One thread a proposed change is for: what it runs on now, its settings now, and what the change asks. */
function TargetTable({ t }: { t: ThreadTarget }) {
  const row = (label: string, now: string, asked: string | null) => (
    <tr>
      <th scope="row">{label}</th>
      <td>{now}</td>
      <td>{asked === null ? <span className="op-muted">unchanged</span> : asked}</td>
    </tr>
  );
  return (
    <div className="op-ask-target">
      <table>
        <caption className="op-small op-strong" data-redact>This change is for {t.title}</caption>
        <thead>
          <tr>
            <th scope="col">
              <span className="op-sr-only">Setting</span>
            </th>
            <th scope="col">Now</th>
            <th scope="col">Asked</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Runs on</th>
            <td colSpan={2}>
              {t.actual.model ?? 'Not known yet'}
              {t.actual.permissionMode ? ` · ${t.actual.permissionMode} permission` : ''} · {t.actual.state}
            </td>
          </tr>
          {row('Priority', t.configured.priority ?? 'Not set yet', t.requested.priority)}
          {row('Preset', t.configured.preset ?? (t.configured.pinned ? 'None (model picked by hand)' : 'None'), t.requested.preset)}
        </tbody>
      </table>
      {t.warnings.length > 0 && (
        <ul className="op-small op-ask-warnings">
          {t.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
