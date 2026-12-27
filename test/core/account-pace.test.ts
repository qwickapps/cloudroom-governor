import { describe, expect, it } from 'vitest';
import { describe as describeChanges } from '../../src/core/changes.js';
import { accountPace, accountPaceWords, getSettings, parseSettingValue, updateSettings } from '../../src/core/settings.js';
import { quotaView } from '../../src/core/quota.js';
import { input, setup } from '../helpers.js';

const DAY = 86_400_000;
const worker = (id: string, providerId = 'codex') => input(id, { providerId, model: providerId === 'codex' ? 'gpt-6-astra' : 'claude-sonnet-5-5', initiator: 'agent', parentThreadId: 'lead' });

async function fleet(used: number, ahead = true, keep_pct = 20) {
  const ctx = setup();
  updateSettings(ctx.db, { reroute_enabled: false, account_pace: { codex: { ahead, keep_pct } } });
  const resetsAt = ctx.clock.t + 6 * DAY;
  for (const provider of ['codex', 'claude-code']) ctx.cloud.quota.set(provider, { status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }] });
  await ctx.core.pollQuotas(ctx.clock.t, undefined, true);
  return { ...ctx, resetsAt };
}

describe('account pace', () => {
  it('lets codex run past its line while claude stays on its own line', async () => {
    const { core } = await fleet(79);
    expect((await core.decide(worker('codex'))).action).toBe('proceed');
    const held = await core.decide(worker('claude', 'claude-code'));
    expect(held).toMatchObject({ action: 'wait' });
    expect('reason' in held && held.reason).toContain('pace line');
  });

  it('ignores the weekly forecast with ahead on even when the global pace line is off', async () => {
    const { core, cloud, clock, db, resetsAt } = await fleet(20);
    updateSettings(db, { pace_line_enabled: false });
    clock.advance(4 * 3_600_000);
    cloud.quota.set('codex', { status: 'ok', windows: [{ label: '7d', usedPercent: 26, resetsAt }] });
    await core.pollQuotas(clock.t, undefined, true);
    const view = () => quotaView(db, 'codex', clock.t, getSettings(db));
    expect(view().windows[0]!.projected).toBeGreaterThan(1.65);
    expect(view().windows[0]).toMatchObject({ holdsP2: false, holdsP3: false });
    expect((await core.decide(worker('ahead'))).action).toBe('proceed');
    // Negative control: the same forecast still holds an account with no override.
    updateSettings(db, { account_pace: {} });
    clock.advance(5_000); // clear the ordinary launch interval before checking the forecast reason
    expect(view().windows[0]).toMatchObject({ holdsP2: true, holdsP3: true });
    const held = await core.decide(worker('global-off'));
    expect(held.action).toBe('wait');
    expect('reason' in held && held.reason).toMatch(/before it resets/);
  });

  it('keeps 20% at 80%, names the reset, and leaves P0 and interactive turns with line-off behavior', async () => {
    const { core, resetsAt } = await fleet(80);
    const held = await core.decide(worker('bg'));
    expect(held).toMatchObject({ action: 'wait', sendAt: resetsAt });
    expect('reason' in held && held.reason).toContain('keep 20% for emergencies');
    const p0 = await core.decide({ ...worker('urgent'), parentThreadId: null, originPluginId: 'director' });
    expect(p0.action).toBe('proceed');
    expect((await core.decide(input('person', { providerId: 'codex', model: 'gpt-6-astra' }))).action).toBe('wait');
  });

  it('applies an explicit line and reserve even when the global line is off', async () => {
    const { core, db } = await fleet(30, false, 25);
    updateSettings(db, { pace_line_enabled: false });
    expect(accountPace(core.settings(), 'codex')).toEqual({ enabled: true, keepPct: 25, ahead: false });
    expect((await core.decide(worker('bg'))).action).toBe('wait');
  });

  it('no entry is exactly the global behavior', async () => {
    const { core, db } = await fleet(30);
    updateSettings(db, { account_pace: {} });
    expect(accountPace(core.settings(), 'codex')).toEqual({ enabled: true, keepPct: 10, ahead: false });
    expect((await core.decide(worker('line'))).action).toBe('wait');
    updateSettings(db, { pace_line_enabled: false });
    expect((await core.decide(worker('off'))).action).toBe('proceed');
  });

  it('parses CLI JSON, persists it, and describes it in plain words', () => {
    const { core, db } = setup();
    const value = parseSettingValue('account_pace', '{"codex":{"ahead":true,"keep_pct":20}}');
    const lines = describeChanges(core, [{ kind: 'settings', patch: { account_pace: value } }]);
    expect(lines[0]!.after).toBe('codex: may run ahead of the pace; keep 20% for emergencies');
    updateSettings(db, { account_pace: value });
    expect(accountPaceWords(getSettings(db).account_pace)).toBe(lines[0]!.after);
  });

  it.each([null, [], { codex: { ahead: 'yes', keep_pct: 20 } }, { codex: { ahead: true, keep_pct: -1 } }, { codex: { ahead: true, keep_pct: 51 } }, { codex: { ahead: true, keep_pct: 1.5 } }, { codex: { ahead: true } }, { codex: { ahead: true, keep_pct: 20, typo: true } }])('refuses invalid values: %j', (value) => {
    const { db } = setup();
    expect(() => updateSettings(db, { account_pace: value })).toThrow();
    expect(getSettings(db).account_pace).toEqual({});
  });
});
