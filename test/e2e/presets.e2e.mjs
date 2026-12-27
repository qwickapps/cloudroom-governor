// Approved Presets tasks on the real page and server, synthetic data only (#109).
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createViteServer } from 'vitest/node';
/* global window, document, innerWidth, localStorage */
const renders = resolve(process.argv[2] ?? '/tmp/optimus-presets-built');
mkdirSync(renders, { recursive: true });
const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
let current, fault = '', pause = '';
const server = await createViteServer({
  root: process.cwd(),
  configFile: false,
  logLevel: 'error',
  appType: 'mpa',
  server: { host: '127.0.0.1', port: 0 },
  plugins: [
    {
      name: 'optimus-rpc',
      configureServer(s) {
        s.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith('/rpc/')) return next();
          let body = '';
          for await (const chunk of req) body += chunk;
          const method = decodeURIComponent(req.url.slice(5));
          try {
            if (fault === method) throw new Error('Example failure');
            if (pause === method) await new Promise((resolve) => setTimeout(resolve, 800));
            const result = await current.host.harness.callRpc(method, JSON.parse(body || 'null'));
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ result }));
          } catch (err) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          }
        });
      },
    },
  ],
});
await server.listen();
const port = server.httpServer.address().port;
const { backend, readQuota } = await server.ssrLoadModule('/test/app/fake-backend.ts');
const notes = [];
async function fixture() {
  current = await backend({ readyProviders: ['claude-code'], catalogModels: {
    'claude-code': [
      { model: 'claude-fable-5-2', displayName: 'Fable 5.2', contextWindow: 400000 },
      { model: 'claude-opus-5-6', displayName: 'Opus 5.6', contextWindow: 400000 },
      { model: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6', contextWindow: 400000 },
    ],
    codex: [
      { model: 'gpt-6-astra', displayName: '6.3-Astra', contextWindow: 400000 },
      { model: 'gpt-6-sol', displayName: 'GPT-6.2 Sol', contextWindow: 400000 },
      { model: 'deepseek-v4-flash', displayName: 'DeepSeek V4.1 Flash', contextWindow: 400000 },
      { model: 'nemotron-lightning', displayName: 'Nemotron 3.5 Lightning', contextWindow: 400000 },
    ],
  }, seed(db) {
    db.prepare('DELETE FROM presets').run();
    const put = db.prepare(`INSERT INTO presets (id,name,description,lanes,effort,needs,step_down,position,updated_at,mode,auto_order,auto_exclude) VALUES (?,?,?,?,NULL,'',NULL,?,0,?,'','')`);
    const presets = [
      ['super-smart','Scientist','Design & hard problems','claude-code:claude-fable-5-2, codex:gpt-6-astra, claude-code:claude-opus-5-6'],
      ['smart','Engineer','Coding & review','codex:gpt-6-sol'],
      ['average','Builder','Build & test','codex:deepseek-v4-flash'],
      ['lightweight','Worker','Docs & routine tasks','codex:nemotron-lightning'],
      ['leader','Leader','Coordinate projects','claude-code:claude-sonnet-5-6'],
      ['director','Director','Oversee the fleet','claude-code:claude-opus-5-6'],
      ['no-openai','No OpenAI','Claude only','claude-code:claude-opus-5-6, claude-code:claude-sonnet-5-6'],
    ];
    presets.forEach((p,i) => put.run(...p,i,i === 6 ? 'manual' : 'auto'));
    const thread = db.prepare(`INSERT INTO thread_class (thread_id,priority,role,source,first_seen_at,preset) VALUES (?,2,'worker','fixture',?,'leader')`);
    thread.run('coordination-example-one', Date.now());
    thread.run('coordination-example-two', Date.now());
    db.prepare(`INSERT INTO model_outcomes (provider,model,task,day,completed) VALUES ('claude-code','claude-fable-5-2','design',?,2)`).run(Math.floor(Date.now() / 86400000));
    const model = db.prepare(`INSERT OR REPLACE INTO model_caps (provider,model,in_catalog,display_name,context_window) VALUES (?,?,1,?,400000)`);
    for (const [provider,id,name] of [
      ['claude-code','claude-fable-5-2','Fable 5.2'], ['claude-code','claude-opus-5-6','Opus 5.6'], ['claude-code','claude-sonnet-5-6','Sonnet 5.6'],
      ['codex','gpt-6-astra','GPT-6.3 Astra'], ['codex','gpt-6-sol','GPT-6.2 Sol'], ['codex','deepseek-v4-flash','DeepSeek V4.1 Flash'], ['codex','nemotron-lightning','Nemotron 3.5 Lightning'],
    ]) model.run(provider,id,name);
  }});
  await readQuota(current.host);
  await current.rpc['settings.update']({ pace_line_enabled: false, account_pace: { codex: { ahead: true, keep_pct: 20 } } });
}
try {
  for (const width of [390, 1280]) {
    await fixture();
    const profile = mkdtempSync(join(tmpdir(), 'optimus-presets-chromium-'));
    const browser = await chromium.launchPersistentContext(profile, { executablePath: process.env.OPTIMUS_BROWSER_EXECUTABLE, headless: true, viewport: { width, height: width === 390 ? 844 : 900 }, deviceScaleFactor: width === 390 ? 2 : 1, isMobile: width === 390, hasTouch: width === 390 });
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const visit = async (path = 'presets', theme = 'dark') => { await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=${path}&theme=${theme}`); await page.getByTestId(`optimus-${path}`).waitFor(); };
    const shot = async (name) => {
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: no horizontal overflow`);
      await page.screenshot({ path: `${renders}/${name}-${width}.png` });
    };
    const audit = async () => {
      await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('dialog[open]:last-of-type') ?? document.querySelector('.op'), { runOnly: { type: 'tag', values: ['wcag2a','wcag2aa','wcag21a','wcag21aa'] } })).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(',')}`));
      assert.deepEqual(violations, [], 'WCAG AA');
    };
    try {
      await visit();
      await page.getByRole('button', { name: /^Scientist/ }).waitFor();
      assert.equal(await page.locator('.op-preset-summary').count(), 7);
      const last = await page.locator('.op-preset-summary').last().boundingBox();
      if (width === 390) assert(last.y + last.height <= 844, 'all seven rows on the first screen');
      await shot('list'); await audit();
      if (width === 390) {
        assert(!(await page.getByRole('navigation', { name: 'Optimus', exact: true }).isVisible()), 'phone navigation starts collapsed');
        assert((await page.locator('.op-header').boundingBox()).height <= 53, 'compact phone header');
        await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
        assert(await page.getByRole('navigation', { name: 'Optimus', exact: true }).isVisible(), 'phone navigation opens');
        await page.keyboard.press('Escape');
        assert(!(await page.getByRole('navigation', { name: 'Optimus', exact: true }).isVisible()), 'Escape closes navigation');
      }

      await page.getByRole('button', { name: /^Scientist/ }).click();
      await page.getByRole('dialog', { name: 'Scientist', exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Delete preset', exact: true }).count(), 0);
      assert.equal(await page.getByRole('list', { name: 'Model order' }).getByRole('listitem').count(), 3);
      await shot('automatic'); await audit();
      await page.getByRole('button', { name: 'Why this model?' }).first().click();
      await page.getByText(/tasks finished, .* failed/).waitFor();
      await shot('why'); await audit();
      await page.keyboard.press('Escape');
      assert(await page.getByRole('dialog', { name: 'Scientist', exact: true }).isVisible(), 'Escape closes only the top sheet');
      await page.getByRole('button', { name: 'Actions for GPT-6.3 Astra' }).click();
      await shot('auto-actions');
      await page.getByRole('button', { name: 'Move up', exact: true }).click();
      await shot('make-mine');
      await page.getByRole('button', { name: 'Make it mine' }).click();
      assert.match(await page.getByRole('list', { name: 'Model order' }).getByRole('listitem').first().innerText(), /Astra/);
      await shot('editing');
      fault = 'presets.upsert';
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.getByText(/Not saved: Example failure/).waitFor();
      await shot('save-error');
      fault = '';
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.getByText('Saved. Threads use it from their next message.').waitFor();
      await shot('saved');
      await page.getByRole('button', { name: /^Scientist/ }).click();
      await page.getByRole('button', { name: 'Automatic', exact: true }).click();
      await shot('replace');
      await page.getByRole('button', { name: 'Replace', exact: true }).click();
      await page.getByText('Saved. Threads use it from their next message.').waitFor();
      const restored = (await current.rpc['presets.list'](null)).presets.find((p) => p.id === 'super-smart');
      assert.equal(restored.mode, 'auto'); assert(restored.lanes.startsWith('claude-code:claude-fable'));
      await page.getByRole('button', { name: /^No OpenAI/ }).click();
      await shot('custom');
      await page.getByRole('button', { name: 'Actions for Sonnet 5.6' }).click();
      await shot('actions');
      await page.getByRole('button', { name: 'Move up', exact: true }).click();
      await page.getByRole('button', { name: 'Actions for Opus 5.6' }).click();
      await page.getByRole('button', { name: 'Remove', exact: true }).click();
      await shot('removed');
      await page.getByRole('button', { name: '+ Add model', exact: true }).click();
      await page.getByRole('textbox', { name: 'Search by name' }).fill('Fable');
      await shot('search'); await audit();
      await page.getByRole('button', { name: 'Add Fable 5.2' }).click();
      await shot('added');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await shot('discard');
      await page.getByRole('button', { name: 'Keep editing', exact: true }).click();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.getByText('Saved. Threads use it from their next message.').waitFor();
      assert.equal((await current.rpc['presets.list'](null)).presets.find((p) => p.id === 'no-openai').lanes, 'claude-code:claude-sonnet-5-6, claude-code:claude-fable-5-2');
      await page.getByRole('button', { name: 'Change', exact: true }).click();
      await shot('default');
      await page.getByRole('radio', { name: 'No OpenAI', exact: true }).check();
      await page.getByRole('dialog', { name: 'New threads use', exact: true }).waitFor({ state: 'hidden' });
      assert.equal((await current.rpc['settings.get'](null)).settings.default_preset, 'no-openai');
      await page.getByRole('button', { name: 'Add preset', exact: true }).click();
      await page.getByRole('radio', { name: 'Engineer', exact: true }).check();
      await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Code review');
      await shot('add'); await audit();
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await page.getByRole('button', { name: /^Code review/ }).waitFor();
      assert.equal((await current.rpc['presets.list'](null)).presets.find((p) => p.id === 'code-review').mode, 'auto');
      await page.getByRole('button', { name: /^Code review/ }).click();
      await page.getByRole('button', { name: 'Delete preset', exact: true }).click();
      await shot('delete-unused');
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      await page.getByRole('button', { name: /^Code review/ }).waitFor({ state: 'hidden' });
      await current.dispatch('example-one'); await current.dispatch('example-two');
      await current.rpc['threads.setPreset']({ threadId: 'example-one', preset: 'no-openai' });
      await current.rpc['threads.setPreset']({ threadId: 'example-two', preset: 'no-openai' });
      await visit();
      await page.getByRole('button', { name: /^No OpenAI/ }).click();
      await page.getByRole('button', { name: 'Delete preset', exact: true }).click();
      await page.getByRole('radio', { name: 'Engineer', exact: true }).check();
      await shot('delete'); await audit();
      await page.getByRole('button', { name: 'Delete and move them', exact: true }).click();
      await page.getByRole('button', { name: /^No OpenAI/ }).waitFor({ state: 'hidden' });
      assert.equal((await current.rpc['settings.get'](null)).settings.default_preset, 'smart');
      assert.equal((await current.rpc['threads.all'](null)).threads.filter((t) => ['example-one','example-two'].includes(t.id) && t.preset === 'smart').length, 2);
      await shot('delete-saved');
      await page.getByRole('button', { name: 'Add preset', exact: true }).click();
      await page.getByRole('radio', { name: 'Empty', exact: true }).check();
      await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Empty example');
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await page.getByRole('button', { name: /^Empty example/ }).click();
      await page.getByText('No models yet. Add one, or switch to Automatic.').waitFor();
      await shot('empty-models');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await visit('settings');
      await page.getByRole('button', { name: 'Customize Claude Code', exact: true }).waitFor();
      await shot('settings-pace'); await audit();
      const codex = page.getByRole('region', { name: 'Codex pace', exact: true });
      await codex.getByRole('switch').click();
      await codex.getByText('Saved', { exact: true }).waitFor();
      assert.equal((await current.rpc['settings.get'](null)).settings.account_pace.codex.ahead, false);
      const reserve = codex.getByRole('spinbutton');
      await reserve.fill('30'); await reserve.press('Tab');
      await codex.getByText('Saved', { exact: true }).waitFor();
      assert.equal((await current.rpc['settings.get'](null)).settings.account_pace.codex.keep_pct, 30);
      pause = 'settings.accountPace';
      await codex.getByRole('switch').click();
      await codex.getByText('Saving…', { exact: true }).waitFor(); await shot('settings-pace-saving');
      pause = ''; await codex.getByText('Saved', { exact: true }).waitFor();
      fault = 'settings.accountPace';
      await codex.getByRole('switch').click();
      await codex.getByText(/Not saved: Example failure/).waitFor(); await shot('settings-pace-error');
      fault = '';
      await codex.getByRole('button', { name: 'Restore default', exact: true }).click();
      await codex.getByRole('button', { name: 'Customize Codex', exact: true }).waitFor();
      assert.equal((await current.rpc['settings.get'](null)).settings.account_pace.codex, undefined);
      await page.getByText('Models', { selector: 'summary', exact: true }).click();
      await page.getByRole('searchbox', { name: 'Search models', exact: true }).fill('Fable');
      await page.getByRole('list', { name: 'Models', exact: true }).getByText('Fable 5.2', { exact: true }).waitFor();
      await shot('settings-models');
      // Review regressions: inspect the same inherited model named in Now, in both modes.
      await current.rpc['presets.upsert']({ id: 'fallback-demo', name: 'Fallback demo', lanes: '', step_down: 'smart', mode: 'manual' });
      for (const mode of ['manual', 'auto']) {
        await current.rpc['presets.upsert']({ id: 'fallback-demo', mode });
        await visit();
        const summary = page.getByRole('button', { name: /^Fallback demo/ });
        assert.match(await summary.innerText(), /Now: GPT-6.2 Sol/);
        await summary.click();
        const inherited = page.getByRole('list', { name: 'Fallback models', exact: true });
        await inherited.getByText('GPT-6.2 Sol', { exact: true }).waitFor();
        assert.equal(await inherited.getByRole('button', { name: /Actions for/ }).count(), 0);
        await shot(`fallback-${mode}`); await audit();
        await inherited.getByRole('button', { name: 'Why this model?', exact: true }).click();
        await page.getByText('Ready now.', { exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      }
      await current.rpc['changes.apply']({ title: 'Synthetic scoped route', ops: [{ kind: 'route', input: { id: 'demo-route', label: 'Restricted work', preset: 'fallback-demo', exclusive: true, steps: [{ label: 'Codex only', provider: 'codex' }] } }] });
      await visit();
      await page.getByRole('button', { name: /^Fallback demo/ }).click();
      await page.getByRole('button', { name: 'Delete preset', exact: true }).click();
      const routeWarning = page.getByRole('dialog', { name: 'Delete Fallback demo?', exact: true });
      await routeWarning.getByText(/Change the preset on these routes before deleting: Restricted work/).waitFor();
      assert(await routeWarning.getByRole('button', { name: 'Delete', exact: true }).isDisabled());
      await shot('route-protected'); await audit();
      // Finished load states are checked with a new browser page, without a cached view.
      await page.evaluate(() => localStorage.clear());
      fault = 'presets.list'; await visit();
      await page.getByText("Couldn't load presets.", { exact: true }).waitFor(); await shot('error');
      fault = ''; pause = 'presets.list';
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
      await shot('retry'); pause = '';
      await page.getByRole('button', { name: /^Scientist/ }).waitFor();
      await page.evaluate(() => localStorage.clear());
      pause = 'presets.list'; await visit();
      await page.getByText('Loading presets…', { exact: true }).waitFor(); await shot('loading'); pause = '';
      await page.getByRole('button', { name: /^Scientist/ }).waitFor();
      await visit('presets', 'light'); await page.getByRole('button', { name: /^Scientist/ }).waitFor(); await shot('list-light'); await audit();
      assert.deepEqual(errors, [], 'no browser errors');
      notes.push(`${width}px: all Presets tasks, pace controls, load/save errors, keyboard, overflow and WCAG AA passed.`);
    } finally { await browser.close(); rmSync(profile, { recursive: true, force: true }); }
  }
} finally { await server.close(); }
console.log(notes.join('\n'));
