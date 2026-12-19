import { definePluginApp, useBbNavigate, useRealtimeConnectionState, type PluginNavPanelProps } from '@cloudroom-dev/plugin-sdk/app';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ChangeRecord } from './src/core/changes.js';
import type { StatusSnapshot } from './src/core/stats.js';
import { History } from './src/ui/History.js';
import { Logs } from './src/ui/Logs.js';
import './app.css';
import { AskLauncher } from './src/ui/ask/AskDock.js';
import './src/ui/ask/ask-dock.css';
import { BrandFooter } from './src/ui/brand/Brand.js';
import './src/ui/brand/brand.css';
import { AskContext, OptimusAsk } from './src/ui/OptimusAsk.js';
import { Overview } from './src/ui/Overview.js';
import { Presets } from './src/ui/Presets.js';
import { SettingsPage } from './src/ui/SettingsPage.js';
import { OPTIMUS, OptimusMark } from './src/ui/product.js';
import { useGov, useHostTheme, useLive, type Go } from './src/ui/shared.js';
import { Threads } from './src/ui/Threads.js';

export const PANEL_PATH = 'governor';

const TABS = [
  { id: '', name: 'Overview' },
  { id: 'threads', name: 'Threads' },
  { id: 'presets', name: 'Presets' },
  { id: 'settings', name: 'Settings' },
  { id: 'history', name: 'History' },
  { id: 'logs', name: 'Logs' },
] as const;

/** subPath "threads/abc?x=1" → tab "threads", rest "abc", params x=1. */
export function parseRoute(subPath: string): {
  tab: string;
  rest: string | null;
  params: URLSearchParams;
} {
  const [path = '', query = ''] = subPath.replace(/^\/+/, '').split('?');
  const [tab = '', ...rest] = path.split('/');
  // "ask" is no tab: it opens the Ask panel over the overview (kept for old links).
  const known = TABS.some((t) => t.id === tab) || tab === 'ask' ? tab : '';
  return {
    tab: known,
    rest: rest.length ? decodeURIComponent(rest.join('/')) : null,
    params: new URLSearchParams(query),
  };
}

/** The .op root: our styles, light or dark to match the host. */
export function OpRoot({ children, testId }: { children: ReactNode; testId?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const theme = useHostTheme(ref);
  return (
    <div ref={ref} className="op" data-op-theme={theme} data-testid={testId}>
      {children}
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

function Shell({ subPath }: { subPath: string }) {
  const nav = useBbNavigate();
  const rpc = useGov();
  const route = parseRoute(subPath);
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
  );
  const [askOpen, setAskOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const openAsk = useCallback((text?: string) => {
    if (text?.trim()) setPending(text.trim());
    setAskOpen(true);
  }, []);
  // An old "ask?q=…" link opens the panel with its question.
  const asked = route.tab === 'ask' ? (route.params.get('q') ?? '') : null;
  useEffect(() => {
    if (asked === null) return;
    openAsk(asked || undefined);
    go('');
  }, [asked]);
  const snap = counts.data?.snap ?? null;
  const thread = route.tab === 'threads' && route.rest ? [...(snap?.running ?? []), ...(snap?.waiting ?? [])].find((t) => t.thread_id === route.rest) : undefined;
  const tabName = TABS.find((t) => t.id === route.tab)?.name ?? 'Overview';
  const looking = route.tab === 'threads' && route.rest ? `the Threads page, thread ${route.rest}${thread?.title ? ` ("${thread.title}")` : ''}` : `the ${tabName} page`;
  const contextLabel = route.tab === 'threads' && route.rest ? `Thread: ${thread?.title ?? 'this thread'}` : null;
  const badge = (id: string) => (id === 'threads' ? (counts.data?.waiting ?? 0) : id === 'history' ? (counts.data?.proposed ?? 0) : 0);

  let page: ReactNode;
  switch (route.tab) {
    case 'threads':
      page = <Threads go={go} selected={route.rest} />;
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
    case 'logs':
      page = <Logs go={go} thread={route.params.get('thread')} />;
      break;
    default:
      page = <Overview go={go} />;
  }

  return (
    <AskContext.Provider value={openAsk}>
      <div className="op-shell">
        <div className="op-shell-main">
          <header className="op-header">
            <div className="op-header-in">
              <div className="op-brand">
                <OptimusMark size={26} />
                Optimus
              </div>
              <nav className="op-nav" aria-label="Optimus">
                {TABS.map((t) => {
                  const n = badge(t.id);
                  return (
                    <button key={t.id || 'overview'} type="button" aria-current={route.tab === t.id ? 'page' : undefined} onClick={() => go(t.id)}>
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
            </div>
          </header>
          {page}
          <div className="op-footer-wrap">
            <BrandFooter product={OPTIMUS} />
          </div>
        </div>
        <OptimusAsk
          go={go}
          open={askOpen}
          onOpenChange={setAskOpen}
          pending={pending}
          onPendingSent={() => setPending(null)}
          looking={looking}
          contextLabel={contextLabel}
          snap={snap}
        />
      </div>
      <AskLauncher label="Ask Optimus" onOpen={() => setAskOpen(true)} hidden={askOpen} />
    </AskContext.Provider>
  );
}

/** The sidebar page. */
export function GovernorPage({ subPath }: PluginNavPanelProps) {
  return (
    <div style={{ height: '100%', overflow: 'auto' }}>
      <OpRoot testId="optimus">
        <Shell subPath={subPath} />
      </OpRoot>
    </div>
  );
}

function SettingsSection() {
  return (
    <OpRoot>
      <SettingsPage embedded />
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
