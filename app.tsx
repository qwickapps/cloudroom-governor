import { definePluginApp, useBbNavigate, useRealtimeConnectionState, type PluginNavPanelProps } from '@cloudroom-dev/plugin-sdk/app';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import type { ChangeRecord } from './src/core/changes.js';
import type { StatusSnapshot } from './src/core/stats.js';
import { History } from './src/ui/History.js';
import { Logs } from './src/ui/Logs.js';
import './app.css';
import { AskLauncher } from './src/ui/ask/AskDock.js';
import './src/ui/ask/ask-dock.css';
import { BrandFooter } from './src/ui/brand/Brand.js';
import './src/ui/brand/brand.css';
import { AskContext, OptimusAsk, type AskOptions } from './src/ui/OptimusAsk.js';
import { setFeedbackContext } from './src/ui/feedback/context.js';
import { StarPrompt } from './src/ui/StarPrompt.js';
import { FloatingFeedback } from './src/ui/FloatingFeedback.js';
import { Overview } from './src/ui/Overview.js';
import { Presets } from './src/ui/Presets.js';
import { SettingsPage } from './src/ui/SettingsPage.js';
import { OPTIMUS, OPTIMUS_LEGAL, OptimusMark } from './src/ui/product.js';
import { LegalPage } from './src/ui/brand/LegalPage.js';
import { RefreshLine, useGov, useHostTheme, useLive, usePanelBox, type Go, type PanelBox } from './src/ui/shared.js';
import { Threads } from './src/ui/Threads.js';
import { Machines } from './src/ui/Machines.js';
import { shortTitle } from './src/core/labels.js';

export const PANEL_PATH = 'governor';

const TABS = [
  { id: '', name: 'Overview' },
  { id: 'threads', name: 'Threads' },
  { id: 'machines', name: 'Machines' },
  { id: 'presets', name: 'Presets' },
  { id: 'settings', name: 'Settings' },
  { id: 'history', name: 'History' },
  { id: 'logs', name: 'Logs' },
] as const;

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/** subPath "threads/abc?x=1" → tab "threads", rest "abc", params x=1. */
export function parseRoute(subPath: string): {
  tab: string;
  rest: string | null;
  params: URLSearchParams;
} {
  // Cloudroom puts each segment through encodeURIComponent and hands the panel the route's raw,
  // still-encoded remainder (matchPath on location.pathname), so "logs?thread=x" arrives as
  // "logs%3Fthread%3Dx". Decode each segment once before reading the path and the query.
  const decoded = subPath.replace(/^\/+/, '').split('/').map(safeDecode).join('/');
  const [path = '', query = ''] = decoded.split('?');
  const [tab = '', ...rest] = path.split('/');
  // "ask" is no tab: it opens the Ask panel over the overview (kept for old links).
  const known = TABS.some((t) => t.id === tab) || tab === 'ask' || tab === 'terms' || tab === 'privacy' ? tab : '';
  return {
    tab: known,
    rest: rest.length ? safeDecode(rest.join('/')) : null,
    params: new URLSearchParams(query),
  };
}

export interface OpParts {
  box: PanelBox;
  /** Goes on .op-shell-main, the page column: its width decides the content's layout. */
  main: RefObject<HTMLDivElement | null>;
  /** The .op root: Ask's keyboard shortcuts work while focus is inside it. */
  root: RefObject<HTMLDivElement | null>;
}

/**
 * The .op root: our styles, light or dark to match the host, and the layout for the space the
 * panel really has (Cloudroom may show it narrow beside other panels, whatever the window's size).
 * Inside, .op-shell is a flex row (the page column, then Ask's layer) and the containing block for
 * everything that floats: nothing is fixed to the browser window.
 */
export function OpRoot({ children, testId, embedded = false }: { children: (parts: OpParts) => ReactNode; testId?: string; embedded?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const theme = useHostTheme(root);
  const box = usePanelBox(shell, main, embedded);
  const style = {
    ...(box.viewHeight ? { '--ask-view-h': `${box.viewHeight}px` } : {}),
    ...(box.width ? { '--ask-panel-w': `${box.width}px` } : {}),
  } as CSSProperties;
  return (
    <div ref={root} className={`op${embedded ? ' op-embedded' : ''}`} data-op-theme={theme} data-layout={box.layout} data-ask-mode={box.askMode} data-testid={testId} style={style}>
      <div ref={shell} className="op-shell">
        {children({ box, main, root })}
      </div>
    </div>
  );
}

function LiveBadge() {
  const on = useRealtimeConnectionState() === 'connected';
  return (
    <span className="op-live" title={on ? 'Updates as things happen' : 'Reconnecting; the page refreshes every few seconds meanwhile'}>
      <span className="op-dot" style={{ background: on ? 'var(--op-ok-dot)' : 'var(--op-warn)' }} aria-hidden="true" />
      {on ? 'Live' : 'Reconnecting'}
    </span>
  );
}

function Shell({ subPath, parts }: { subPath: string; parts: OpParts }) {
  const { box, main, root } = parts;
  const nav = useBbNavigate();
  const rpc = useGov();
  const route = parseRoute(subPath);
  // The feedback form names the view; the Threads page adds its own filters and counts while it is open.
  useEffect(() => {
    if (route.tab !== 'threads') setFeedbackContext({ view: route.tab, filters: [], notes: [] });
  }, [route.tab]);
  const go: Go = (p) => nav.toPluginPanel(PANEL_PATH, { subPath: p });
  const counts = useLive(
    async () => {
      const [s, c] = await Promise.all([
        rpc.call('status', null) as Promise<StatusSnapshot>,
        rpc.call('changes.list', {
          status: ['proposed'],
          limit: 50,
        }) as Promise<{ changes: ChangeRecord[] }>,
      ]);
      return { waiting: s.totals.waiting, proposed: c.changes.length, snap: s };
    },
    [rpc],
    20_000,
    'shell.counts',
  );
  const [navigationOpen, setNavigationOpen] = useState(false);
  const navigationButton = useRef<HTMLButtonElement>(null);
  const [askOpen, setAskOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<string | null>(null);
  const [askMachine, setAskMachine] = useState<string | null>(null);
  const openAsk = useCallback((text?: string, opts?: AskOptions) => {
    if (text?.trim()) (opts?.draft ? setPrefill : setPending)(text.trim().slice(0, 2000));
    setAskMachine(opts?.machineId ?? null);
    setAskOpen(true);
  }, []);
  const clearPending = useCallback(() => setPending(null), []);
  const clearPrefill = useCallback(() => setPrefill(null), []);
  // A machine named by a button counts until the page changes.
  useEffect(() => setAskMachine(null), [subPath]);
  // An old "ask?q=…" link opens the panel with its question in the box, not sent: a link can come
  // from anywhere, so you send it.
  const asked = route.tab === 'ask' ? (route.params.get('q') ?? '') : null;
  useEffect(() => {
    if (asked === null) return;
    if (asked.trim()) setPrefill(asked.trim().slice(0, 2000));
    setAskOpen(true);
    go('');
  }, [asked]);
  const snap = counts.data?.snap ?? null;
  const thread = route.tab === 'threads' && route.rest ? [...(snap?.running ?? []), ...(snap?.waiting ?? [])].find((t) => t.thread_id === route.rest) : undefined;
  const tabName = TABS.find((t) => t.id === route.tab)?.name ?? 'Overview';
  const looking = route.tab === 'threads' && route.rest ? `the Threads page, thread ${route.rest}${thread?.title ? ` ("${thread.title}")` : ''}` : route.tab === 'machines' && route.rest ? `the Machines page, machine ${route.rest}` : `the ${tabName} page`;
  const contextLabel = route.tab === 'threads' && route.rest ? `Thread: ${shortTitle(thread?.title) ?? 'this thread'}` : null;
  const badge = (id: string) => (id === 'threads' ? (counts.data?.waiting ?? 0) : id === 'history' ? (counts.data?.proposed ?? 0) : 0);

  let page: ReactNode;
  switch (route.tab) {
    case 'threads':
      page = <Threads go={go} selected={route.rest} />;
      break;
    case 'machines':
      page = <Machines go={go} selected={route.rest} />;
      break;
    case 'presets':
      page = <Presets />;
      break;
    case 'settings':
      page = <SettingsPage />;
      break;
    case 'history':
      page = <History />;
      break;
    case 'terms':
    case 'privacy':
      page = <LegalPage doc={route.tab} facts={OPTIMUS_LEGAL} onBack={() => go('')} onOther={(d) => go(d)} />;
      break;
    case 'logs':
      page = <Logs go={go} thread={route.params.get('thread')} />;
      break;
    default:
      page = <Overview go={go} />;
  }

  return (
    <AskContext.Provider value={openAsk}>
      <div className="op-shell-main" ref={main}>
        <header className="op-header" onKeyDown={(e) => {
          if (e.key !== 'Escape' || !navigationOpen) return;
          e.preventDefault();
          e.stopPropagation();
          setNavigationOpen(false);
          navigationButton.current?.focus();
        }}>
          <div className="op-header-in">
            {box.layout === 'phone' && <button ref={navigationButton} type="button" className="op-menu" aria-label="Open navigation" aria-expanded={navigationOpen} aria-controls="op-main-nav" onClick={() => setNavigationOpen((open) => !open)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M3 5h18M3 12h18M3 19h18" /></svg>
            </button>}
            <div className="op-brand" data-static>
              <OptimusMark size={30} />
              Optimus
            </div>
            <nav id="op-main-nav" className="op-nav" aria-label="Optimus" hidden={box.layout === 'phone' && !navigationOpen} data-static>
              {TABS.map((t) => {
                const n = badge(t.id);
                return (
                  <button key={t.id || 'overview'} type="button" aria-current={route.tab === t.id ? 'page' : undefined} onClick={() => { setNavigationOpen(false); go(t.id); }}>
                    {t.name}
                    {n > 0 && (
                      <span className="op-badge" aria-label={t.id === 'threads' ? `${n} waiting` : `${n} waiting for your OK`}>
                        {n}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
            <LiveBadge />
            <button type="button" className="op-btn op-ask-btn" title="Ask Optimus (⌘K)" onClick={() => setAskOpen(true)}>
              Ask Optimus
            </button>
          </div>
          <RefreshLine />
        </header>
        {page}
        <div className="op-footer-wrap">
          <BrandFooter product={OPTIMUS} onLegal={(d) => go(d)} />
        </div>
        <FloatingFeedback />
        <StarPrompt />
      </div>
      <OptimusAsk
        go={go}
        machineId={askMachine ?? (route.tab === 'machines' ? route.rest : null)}
        selectedId={route.tab === 'threads' && route.rest ? route.rest : null}
        open={askOpen}
        onOpenChange={setAskOpen}
        pending={pending}
        onPendingSent={clearPending}
        prefill={prefill}
        onPrefilled={clearPrefill}
        looking={looking}
        contextLabel={contextLabel}
        snap={snap}
        layout={box.askMode}
        shortcutScope={root}
      />
    </AskContext.Provider>
  );
}

/** The sidebar page. */
export function GovernorPage({ subPath }: PluginNavPanelProps) {
  return (
    <div className="op-scroll">
      <OpRoot testId="optimus">{(parts) => <Shell subPath={subPath} parts={parts} />}</OpRoot>
    </div>
  );
}

/** Optimus's section in Cloudroom's plugin settings: the same settings, with Ask beside them. */
function SettingsSection() {
  const nav = useBbNavigate();
  const [askOpen, setAskOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const openAsk = useCallback((text?: string) => {
    if (text?.trim()) setPending(text.trim());
    setAskOpen(true);
  }, []);
  const clearPending = useCallback(() => setPending(null), []);
  const go: Go = (p) => nav.toPluginPanel(PANEL_PATH, { subPath: p });
  return (
    <OpRoot embedded testId="optimus-settings-section">
      {({ box, main }) => (
        <AskContext.Provider value={openAsk}>
          <div className="op-shell-main" ref={main}>
            <SettingsPage embedded onLegal={(d) => go(d)} onOpen={() => go('')} />
            {/* No ⌘K here: this is Cloudroom's settings page, and its keys are Cloudroom's. */}
            <div className="op-bottom">
              <AskLauncher label="Ask Optimus" onOpen={() => setAskOpen(true)} hidden={askOpen} compact={box.layout === 'phone'} />
            </div>
          </div>
          <OptimusAsk
            go={go}
            open={askOpen}
            onOpenChange={setAskOpen}
            pending={pending}
            onPendingSent={clearPending}
            looking="Optimus's section in Cloudroom's settings"
            contextLabel="Settings"
            snap={null}
            layout={box.askMode}
          />
        </AskContext.Provider>
      )}
    </OpRoot>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: 'governor',
    title: 'Optimus',
    icon: 'ChartColumn',
    path: PANEL_PATH,
    component: GovernorPage,
  });
  app.slots.settingsSection({
    id: 'policies',
    title: 'Optimus',
    description: 'Accounts, model sources, how hard to use each account, and every lane and setting.',
    component: SettingsSection,
  });
});
