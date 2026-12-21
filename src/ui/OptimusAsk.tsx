import { createContext, useCallback, useContext, useMemo, type RefObject } from 'react';
import type { AskAnswer } from '../core/ask.js';
import type { ChangeRecord } from '../core/changes.js';
import type { StatusSnapshot } from '../core/stats.js';
import { AskDock, type AskLayout, type AskTurn } from './ask/AskDock.js';
import { ChangeCard } from './ChangeCard.js';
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
  contextLabel: string | null;
  snap: StatusSnapshot | null;
  layout: AskLayout;
  /** Where ⌘K and Esc work; left out inside Cloudroom's settings page. */
  shortcutScope?: RefObject<HTMLElement | null>;
}) {
  const rpc = useGov();
  const send = useCallback(
    async (text: string, history: AskTurn[]) => {
      const a = (await rpc.call('ask', {
        text,
        history: history.map((h) => ({ role: h.role === 'you' ? ('you' as const) : ('optimus' as const), text: h.text })),
        ...(looking ? { looking } : {}),
        ...(machineId ? { machineId } : {}),
      })) as AskAnswer;
      const extra: Extra | undefined = a.change || a.threadId ? { change: a.change, threadId: a.threadId } : undefined;
      return { text: a.reply, extra, note: a.fallback };
    },
    [rpc, looking, machineId],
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
          {x.threadId && (
            <button type="button" className="op-link" style={{ alignSelf: 'flex-start', fontSize: 13 }} onClick={() => go(`threads/${encodeURIComponent(x.threadId!)}`)}>
              Open this thread's explanation
            </button>
          )}
          {x.change && <ChangeCard change={x.change} compact={false} onDone={(c) => update({ ...x, change: c })} />}
        </>
      )}
    />
  );
}
