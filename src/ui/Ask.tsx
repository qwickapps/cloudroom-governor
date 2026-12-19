import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AskAnswer, AskTurn } from '../core/ask.js';
import type { ChangeRecord } from '../core/changes.js';
import type { StatusSnapshot } from '../core/stats.js';
import { ChangeCard } from './ChangeCard.js';
import { Card, ErrorNote, useGov, useLive, type Go } from './shared.js';

interface Msg {
  role: 'you' | 'optimus';
  text: string;
  change?: ChangeRecord | null;
  fallback?: string | null;
  threadId?: string | null;
  error?: boolean;
}

const KEY = 'optimus.ask.v1';

function loadMsgs(): Msg[] {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(KEY) : null;
    return raw ? (JSON.parse(raw) as Msg[]).slice(-30) : [];
  } catch {
    return [];
  }
}

export function Ask({ go, initial }: { go: Go; initial: string | null }) {
  const rpc = useGov();
  const [msgs, setMsgs] = useState<Msg[]>(loadMsgs);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const sentInitial = useRef<string | null>(null);
  const status = useLive(async () => (await rpc.call('status', null)) as StatusSnapshot, [rpc], 30_000);
  const others = useLive(async () => (await rpc.call('changes.list', { status: ['proposed'], limit: 10 })) as { changes: ChangeRecord[] }, [rpc]);

  useEffect(() => {
    try {
      sessionStorage.setItem(KEY, JSON.stringify(msgs.slice(-30)));
    } catch {
      // private mode
    }
    end.current?.scrollIntoView?.({ block: 'end', behavior: 'smooth' });
  }, [msgs]);

  const send = async (q: string) => {
    const question = q.trim();
    if (!question || busy) return;
    const history: AskTurn[] = msgs.filter((m) => !m.error).map((m) => ({ role: m.role, text: m.text.slice(0, 2000) }));
    setMsgs((m) => [...m, { role: 'you', text: question }]);
    setText('');
    setBusy(true);
    try {
      const a = (await rpc.call('ask', { text: question, history: history.slice(-8) })) as AskAnswer;
      setMsgs((m) => [...m, { role: 'optimus', text: a.reply, change: a.change, fallback: a.fallback, threadId: a.threadId }]);
      if (a.change) others.reload();
    } catch (err) {
      setMsgs((m) => [...m, { role: 'optimus', text: `I couldn't answer that: ${err instanceof Error ? err.message : String(err)}`, error: true }]);
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  };

  useEffect(() => {
    if (initial && sentInitial.current !== initial) {
      sentInitial.current = initial;
      void send(initial);
      go('ask');
    }
  }, [initial]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(text);
  };

  const snap = status.data;
  const waiting = snap?.waiting[0];
  const prompts = [
    waiting ? `Why is ${waiting.title ?? 'the first waiting thread'} waiting?` : 'Why would a thread wait right now?',
    'Which account is closest to its limit, and when does it reset?',
    'Keep background work off Claude until the week resets.',
    'Let Lightweight work try the local model first.',
    'Be more careful with Claude this week.',
    'What changed most recently, and can I undo it?',
  ];
  const fromOthers = (others.data?.changes ?? []).filter((c) => !msgs.some((m) => m.change?.id === c.id));

  return (
    <main className="op-main" data-testid="optimus-ask">
      <div className="op-ask-layout">
        <Card className="op-stack-lg" label="op-ask-h">
          <div className="op-between">
            <h1 id="op-ask-h" className="op-h1-sm">
              Ask
            </h1>
            {msgs.length > 0 && (
              <button type="button" className="op-link" onClick={() => setMsgs([])}>
                Start over
              </button>
            )}
          </div>
          {msgs.length === 0 && (
            <p className="op-lead">
              Ask why a thread waits, or describe a change in your own words. Optimus checks it against this week's accounts and shows what it would do. Nothing changes until you press Apply.
            </p>
          )}
          <div className="op-stack-lg" aria-live="polite">
            {msgs.map((m, i) =>
              m.role === 'you' ? (
                <div key={i} className="op-msg-you">
                  {m.text}
                </div>
              ) : (
                <div key={i} className="op-msg-op">
                  <p className={m.error ? 'op-tone-bad' : undefined}>{m.text}</p>
                  {m.fallback && <p className="op-muted">{m.fallback}</p>}
                  {m.threadId && (
                    <button type="button" className="op-link" style={{ alignSelf: 'flex-start' }} onClick={() => go(`threads/${encodeURIComponent(m.threadId!)}`)}>
                      Open this thread's explanation
                    </button>
                  )}
                  {m.change && (
                    <>
                      <p className="op-small">Here's a change that does that. I forecast it on the accounts and threads as they are now.</p>
                      <ChangeCard
                        change={m.change}
                        onDone={(c) => setMsgs((all) => all.map((x, j) => (j === i ? { ...x, change: c } : x)))}
                        onAdjust={() => {
                          setText(`Instead: `);
                          input.current?.focus();
                        }}
                      />
                    </>
                  )}
                </div>
              ),
            )}
            {busy && (
              <div className="op-msg-op" aria-label="Optimus is thinking">
                <span className="op-typing">
                  <span />
                  <span />
                  <span />
                </span>
              </div>
            )}
            <div ref={end} />
          </div>
          <form className="op-composer" onSubmit={submit}>
            <label htmlFor="op-msg" className="op-hide-sm" style={{ position: 'absolute', left: -9999 }}>
              Message Optimus
            </label>
            <textarea
              id="op-msg"
              ref={input}
              rows={1}
              className="op-textarea op-grow"
              value={text}
              placeholder="Ask why, or describe a change in your own words"
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send(text);
                }
              }}
            />
            <button type="submit" className="op-btn op-btn-primary" disabled={busy || !text.trim()}>
              Send
            </button>
          </form>
        </Card>

        <aside className="op-stack-lg">
          <Card className="op-stack" label="op-try-h">
            <h2 id="op-try-h" className="op-h3">
              Things you can ask
            </h2>
            {prompts.map((p) => (
              <button key={p} type="button" className="op-chip" disabled={busy} onClick={() => void send(p)}>
                {p}
              </button>
            ))}
          </Card>
          {fromOthers.length > 0 && (
            <Card className="op-stack" label="op-oth-h">
              <h2 id="op-oth-h" className="op-h3">
                Also waiting for your OK
              </h2>
              {fromOthers.map((c) => (
                <div key={c.id} className="op-stack">
                  <p className="op-strong">{c.title}</p>
                  <ChangeCard change={c} onDone={() => others.reload()} />
                </div>
              ))}
            </Card>
          )}
          <Card className="op-stack">
            <h2 className="op-h3">Also in any thread</h2>
            <p className="op-small">Cloudroom agents can ask the same questions and propose changes with the Optimus commands. A change from an agent waits here, and on the overview, for your OK.</p>
          </Card>
          <ErrorNote error={others.error} />
        </aside>
      </div>
    </main>
  );
}
