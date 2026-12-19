import { definePluginApp, useBbNavigate, useRealtimeConnectionState, type PluginNavPanelProps } from '@cloudroom-dev/plugin-sdk/app';
import { useRef, type ReactNode } from 'react';
import type { ChangeRecord } from './src/core/changes.js';
import type { StatusSnapshot } from './src/core/stats.js';
import { Ask } from './src/ui/Ask.js';
import { History } from './src/ui/History.js';
import { Logs } from './src/ui/Logs.js';
import './app.css';
import { Overview } from './src/ui/Overview.js';
import { Presets } from './src/ui/Presets.js';
import { SettingsView } from './src/ui/Settings.js';
import { SettingsPage } from './src/ui/SettingsPage.js';
import { GaugeIcon, useGov, useHostTheme, useLive, type Go } from './src/ui/shared.js';
import { Threads } from './src/ui/Threads.js';

export const PANEL_PATH = 'governor';

const TABS = [
  { id: '', name: 'Overview' },
  { id: 'threads', name: 'Threads' },
  { id: 'ask', name: 'Ask' },
  { id: 'presets', name: 'Presets' },
  { id: 'settings', name: 'Settings' },
  { id: 'history', name: 'History' },
  { id: 'logs', name: 'Logs' },
] as const;

/** subPath "threads/abc?x=1" → tab "threads", rest "abc", params x=1. */
export function parseRoute(subPath: string): { tab: string; rest: string | null; params: URLSearchParams } {
  const [path = '', query = ''] = subPath.replace(/^\/+/, '').split('?');
  const [tab = '', ...rest] = path.split('/');
  const known = TABS.some((t) => t.id === tab) ? tab : '';
  return { tab: known, rest: rest.length ? decodeURIComponent(rest.join('/')) : null, params: new URLSearchParams(query) };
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
      const [s, c] = await Promise.all([rpc.call('status', null) as Promise<StatusSnapshot>, rpc.call('changes.list', { status: ['proposed'], limit: 50 }) as Promise<{ changes: ChangeRecord[] }>]);
      return { waiting: s.totals.waiting, proposed: c.changes.length };
    },
    [rpc],
    20_000,
  );
  const badge = (id: string) => (id === 'threads' ? (counts.data?.waiting ?? 0) : id === 'history' ? (counts.data?.proposed ?? 0) : 0);

  let page: ReactNode;
  switch (route.tab) {
    case 'threads':
      page = <Threads go={go} selected={route.rest} />;
      break;
    case 'ask':
      page = <Ask go={go} initial={route.params.get('q')} />;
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
    <>
      <header className="op-header">
        <div className="op-header-in">
          <div className="op-brand">
            <GaugeIcon />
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
    </>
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
      <div style={{ padding: 16 }}>
        <SettingsView />
      </div>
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
    title: 'Optimus: lanes and settings',
    description: 'Every lane and setting. The Optimus page in the sidebar has the overview, threads, Ask, presets, history and logs.',
    component: SettingsSection,
  });
});
