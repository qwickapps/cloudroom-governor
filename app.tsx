import { definePluginApp, useBbNavigate, type PluginNavPanelProps } from '@cloudroom-dev/plugin-sdk/app';
import { Dashboard } from './src/ui/Dashboard.js';
import { SettingsView } from './src/ui/Settings.js';

export const PANEL_PATH = 'governor';

/** The sidebar page: Dashboard at the root, Settings at /settings. */
export function GovernorPage({ subPath }: PluginNavPanelProps) {
  const nav = useBbNavigate();
  const tab = subPath.startsWith('settings') ? 'settings' : 'dashboard';
  const tabClass = (t: string) =>
    `border-b-2 px-3 py-2 text-sm ${tab === t ? 'border-primary font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`;
  return (
    <div className="flex h-full flex-col overflow-auto">
      <div className="flex gap-1 border-b border-border px-4" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'dashboard'} className={tabClass('dashboard')} onClick={() => nav.toPluginPanel(PANEL_PATH, { subPath: '' })}>
          Dashboard
        </button>
        <button type="button" role="tab" aria-selected={tab === 'settings'} className={tabClass('settings')} onClick={() => nav.toPluginPanel(PANEL_PATH, { subPath: 'settings' })}>
          Settings
        </button>
      </div>
      {tab === 'dashboard' ? <Dashboard /> : <SettingsView />}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: 'governor',
    title: 'Usage governor',
    icon: 'ChartColumn',
    path: PANEL_PATH,
    component: GovernorPage,
  });
  app.slots.settingsSection({
    id: 'policies',
    title: 'Policies and settings',
    description: 'Caps, reserve, pacing and budgets per model. The dashboard is in the sidebar under Usage governor.',
    component: SettingsView,
  });
});
