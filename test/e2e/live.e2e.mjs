// Live check in a real browser: the real Optimus page (app.tsx), its rpc answered by the real plugin
// server in the SDK's fake host, in installed Google Chrome. It covers what jsdom can't: a native
// modal dialog's focus, Tab and Escape, and axe with real layout and colours. Nothing here ships
// (test/ is not in the package), and nothing reaches a real Cloudroom: archive and delete go to the
// fake host, and the checks always cancel or are refused.
//
//   node test/e2e/live.e2e.mjs [renders-dir]
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createViteServer } from 'vitest/node';
/* global window, document, innerWidth, innerHeight, getComputedStyle */

const renders = process.argv[2] ? resolve(process.argv[2]) : null;
if (renders) mkdirSync(renders, { recursive: true });
const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');

let current = null; // the fake backend the page talks to now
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
const { makeThreadResponse, makeHostResponse } = await import('@cloudroom-dev/plugin-sdk/testing');

/** A lead with four subagents, and one other thread. Anonymized. */
async function family(extra = {}, kids = ['Check the docs', 'Run the tests', 'Fix the parser', 'Write the notes']) {
  const actions = [];
  const listed = [
    { ...makeThreadResponse({ id: 'lead', title: 'Release work', status: 'idle' }), lastActivityAt: 9 },
    ...kids.map((title, i) => ({
      ...makeThreadResponse({ id: `kid${i}`, title, status: 'idle' }),
      parentThreadId: 'lead',
      lastActivityAt: 8 - i,
    })),
    { ...makeThreadResponse({ id: 'other', title: 'Other work', status: 'idle' }), lastActivityAt: 1 },
  ];
  current = await backend({ listed, actions, ...extra });
  return actions;
}

const browser = await chromium.launch({ channel: 'chrome' });
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });
try {
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark'])
      for (const action of ['Archive', 'Delete']) {
        const where = `${action} ${w}px ${theme}`;
        const actions = await family();
        const page = await browser.newPage({ viewport: { width: w, height: h } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/lead&theme=${theme}`);
        const trigger = page.getByRole('button', { name: `${action} thread`, exact: true });
        await trigger.waitFor();
        await trigger.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: `${action} Release work?` });
        await dialog.waitFor();
        await page.waitForFunction(() => document.querySelector('dialog[open]')?.matches(':modal'));
        await page.waitForTimeout(50);
        const focused = await page.evaluate(() => ({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent, cls: document.activeElement?.className }));
        check(`${where}: Cancel has initial focus in a family dialog`, focused.tag === 'BUTTON' && focused.text === 'Cancel', JSON.stringify(focused));
        check(`${where}: names all four subagents`, (await dialog.getByRole('listitem').count()) === 4);
        const list = await page.evaluate(() => { const st = getComputedStyle(document.querySelector('.op-confirm-list')); return { pad: st.paddingLeft, bullets: st.listStyleType }; });
        check(`${where}: the subagent list keeps its padding and bullets`, list.pad !== '0px' && list.bullets !== 'none', JSON.stringify(list));
        for (let i = 0; i < 5; i++) await page.keyboard.press('Tab');
        check(`${where}: Tab stays inside the dialog`, await page.evaluate(() => document.querySelector('dialog[open]').contains(document.activeElement)));
        await page.addScriptTag({ path: axePath });
        const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('dialog[open]'), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => v.id));
        check(`${where}: axe WCAG A/AA on the open dialog`, violations.length === 0, violations.join(','));
        check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (renders) await page.screenshot({ path: `${renders}/live-${action.toLowerCase()}-${w}-${theme}.png` });
        // Cloudroom listens for keys above the plugin; an Escape that reaches it leaves the plugin page.
        await page.evaluate(() => {
          window.__keys = [];
          window.addEventListener('keydown', (e) => window.__keys.push(`window:${e.key}`));
          document.addEventListener('keydown', (e) => window.__keys.push(`document:${e.key}`));
        });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog[open]')?.open);
        await page.waitForTimeout(50);
        check(`${where}: Escape closes and focus returns to ${action} thread`, await trigger.evaluate((el) => el === document.activeElement));
        check(`${where}: Escape does not reach Cloudroom's page`, (await page.evaluate(() => window.__keys)).length === 0, JSON.stringify(await page.evaluate(() => window.__keys)));
        check(`${where}: nothing was archived or deleted`, actions.length === 0, JSON.stringify(actions));
        check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
        await page.close();
      }

  // Real-shaped long titles on a phone-sized panel: nothing may widen the page (the list's
  // screen-reader text included).
  for (const theme of ['light', 'dark']) {
    const lead = 'Hi, can you look at the failing CI on the governor repo and fix the flaky delivery test that fails about one run in five';
    const listed = [
      { ...makeThreadResponse({ id: 'long', title: lead, status: 'idle' }), lastActivityAt: 9 },
      ...['Investigate the intermittent timeout in the delivery integration test suite on macOS runners', 'Rewrite the parser error messages so they name the file, the line and the expected token'].map((title, i) => ({
        ...makeThreadResponse({ id: `long-kid${i}`, title, status: 'idle' }),
        parentThreadId: 'long',
        lastActivityAt: 8 - i,
      })),
    ];
    current = await backend({ listed });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/long&theme=${theme}`);
    await page.getByRole('list', { name: 'Threads, live' }).getByRole('button', { name: /^Open Investigate/ }).waitFor();
    const widths = await page.evaluate(() => {
      const op = document.querySelector('.op');
      return { op: op.scrollWidth, opClient: op.clientWidth, doc: document.documentElement.scrollWidth, view: innerWidth };
    });
    check(`long titles 390px ${theme}: Threads does not scroll sideways`, widths.op <= widths.opClient && widths.doc <= widths.view, JSON.stringify(widths));
    if (renders) await page.screenshot({ path: `${renders}/live-long-titles-390-${theme}.png`, fullPage: true });
    await page.close();
  }

  // Few focusable elements (0 or 1 subagent): Tab and Shift+Tab never leave the dialog for the
  // page or the browser, and an Escape pressed with focus blurred (on body) still never reaches
  // Cloudroom's page, idle or while the request runs.
  for (const kids of [[], ['Check the docs']])
    for (const action of ['Archive', 'Delete']) {
      const where = `${action} with ${kids.length} subagent${kids.length === 1 ? '' : 's'}`;
      const actions = await family({ actionDelayMs: 800 }, kids);
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/lead`);
      const trigger = page.getByRole('button', { name: `${action} thread`, exact: true });
      await trigger.click();
      await page.getByRole('dialog', { name: `${action} Release work?` }).waitFor();
      await page.waitForTimeout(50);
      const left = [];
      for (const key of ['Tab', 'Shift+Tab'])
        for (let i = 0; i < 6; i++) {
          await page.keyboard.press(key);
          const at = await page.evaluate(() => (document.querySelector('dialog[open]').contains(document.activeElement) ? null : document.activeElement?.tagName ?? 'none'));
          if (at) left.push(`${key}#${i + 1}:${at}`);
        }
      check(`${where}: Tab and Shift+Tab x6 stay inside the dialog`, left.length === 0, left.join(' '));
      await page.evaluate(() => {
        window.__keys = [];
        window.addEventListener('keydown', (e) => window.__keys.push(`window:${e.key}`));
        document.addEventListener('keydown', (e) => window.__keys.push(`document:${e.key}`));
        document.activeElement?.blur();
      });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      check(`${where}: Escape with focus blurred does not reach Cloudroom's page`, (await page.evaluate(() => window.__keys)).length === 0, JSON.stringify(await page.evaluate(() => window.__keys)));
      check(`${where}: Escape with focus blurred closes the dialog`, await page.evaluate(() => !document.querySelector('dialog[open]')?.open));
      // Again while the request runs: blurred Escape neither closes nor leaks.
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: `${action} Release work?` });
      await dialog.waitFor();
      await dialog.getByRole('button', { name: kids.length ? `${action} thread family` : `${action} thread`, exact: true }).click();
      await page.evaluate(() => { window.__keys = []; document.activeElement?.blur(); });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      check(`${where}, busy: blurred Escape leaves the dialog open`, await page.evaluate(() => !!document.querySelector('dialog[open]')?.open));
      check(`${where}, busy: blurred Escape does not reach Cloudroom's page`, (await page.evaluate(() => window.__keys)).length === 0, JSON.stringify(await page.evaluate(() => window.__keys)));
      await page.waitForFunction(() => !document.querySelector('dialog[open]')?.open, null, { timeout: 5000 });
      check(`${where}: the request finishes once`, actions.length === 1, JSON.stringify(actions));
      await page.close();
    }

  // A long family: the descendant list scrolls, so it must be reachable by keyboard both ways and
  // scroll with the arrow keys.
  for (const action of ['Archive', 'Delete']) {
    const kids = Array.from({ length: 19 }, (_, i) => `Subagent task number ${i + 1}`);
    await family({}, kids);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/lead`);
    await page.getByRole('button', { name: `${action} thread`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `${action} Release work?` });
    await dialog.waitFor();
    await page.waitForTimeout(50);
    const list = dialog.getByRole('list', { name: 'Descendant threads affected' });
    check(`${action} with 19 subagents: the list overflows`, await list.evaluate((el) => el.scrollHeight > el.clientHeight));
    const onList = () => list.evaluate((el) => el === document.activeElement);
    // From Cancel: Tab to the confirm button, Tab wraps to the list.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    check(`${action} with 19 subagents: Tab from the confirm button reaches the list`, await onList(), await page.evaluate(() => document.activeElement?.textContent?.slice(0, 40)));
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('PageDown');
    // Chrome animates keyboard scrolling: wait for it rather than a fixed pause.
    const scrolled = await page.waitForFunction(() => document.querySelector('.op-confirm-list').scrollTop > 0, null, { timeout: 2000 }).then(() => true, () => false);
    check(`${action} with 19 subagents: arrow keys scroll the list`, scrolled, String(await list.evaluate((el) => el.scrollTop)));
    // Back to Cancel, then Shift+Tab reaches the list too.
    await page.keyboard.press('Tab');
    check(`${action} with 19 subagents: Tab from the list goes to Cancel`, await page.evaluate(() => document.activeElement?.textContent === 'Cancel'));
    await page.keyboard.press('Shift+Tab');
    check(`${action} with 19 subagents: Shift+Tab from Cancel reaches the list`, await onList(), await page.evaluate(() => document.activeElement?.textContent?.slice(0, 40)));
    const named = await list.evaluate((el) => ({ label: el.getAttribute('aria-label'), tabindex: el.getAttribute('tabindex') }));
    check(`${action} with 19 subagents: the list has a name and is focusable`, named.label === 'Descendant threads affected' && named.tabindex === '0', JSON.stringify(named));
    await page.keyboard.press('Escape');
    await page.close();
  }

  // While Cloudroom works on the request, Escape neither closes the dialog nor reaches the page.
  for (const action of ['Archive', 'Delete']) {
    const actions = await family({ actionDelayMs: 800 });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/lead`);
    await page.getByRole('button', { name: `${action} thread`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `${action} Release work?` });
    await dialog.waitFor();
    await page.evaluate(() => {
      window.__keys = [];
      window.addEventListener('keydown', (e) => window.__keys.push(`window:${e.key}`));
      document.addEventListener('keydown', (e) => window.__keys.push(`document:${e.key}`));
    });
    await dialog.getByRole('button', { name: `${action} thread family`, exact: true }).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    check(`${action} while busy: Escape leaves the dialog open`, await page.evaluate(() => !!document.querySelector('dialog[open]')?.open));
    check(`${action} while busy: Escape does not reach Cloudroom's page`, (await page.evaluate(() => window.__keys)).length === 0, JSON.stringify(await page.evaluate(() => window.__keys)));
    await page.waitForFunction(() => !document.querySelector('dialog[open]')?.open, null, { timeout: 5000 });
    check(`${action} while busy: the request still finishes once`, actions.length === 1, JSON.stringify(actions));
    await page.close();
  }

  // Cloudroom refuses the delete: the error shows and focus goes back to the Delete button.
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ]) {
    await family({ refuse: true });
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/lead`);
    const trigger = page.getByRole('button', { name: 'Delete thread', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Delete Release work?' });
    await dialog.getByRole('button', { name: 'Delete thread family', exact: true }).click();
    await page.getByText('Cloudroom refused deletion').waitFor();
    await page.waitForTimeout(100);
    check(`refused delete ${w}px: dialog closed`, await page.evaluate(() => !document.querySelector('dialog[open]')?.open));
    check(`refused delete ${w}px: focus returns to Delete thread`, await trigger.evaluate((el) => el === document.activeElement), await page.evaluate(() => document.activeElement?.tagName));
    await page.close();
  }

  // #23 Choose model: the same containment as Archive and Delete (one shared hook). A waiting
  // thread, 81 Codex models and one Hermes model on its machine. Browsing and Escape change nothing.
  const waitingThread = async () => {
    const actions = [];
    const many = Array.from({ length: 80 }, (_, i) => ({ model: `gpt-mini-${i + 1}` }));
    current = await backend({ machine: true, hermes: true, actions, threadStatus: 'idle', envModels: { codex: [{ model: 'gpt-6-astra', isDefault: true }, ...many], 'acp-hermes': [{ model: 'kimi-k2' }] } });
    for (const id of ['a', 'b', 'c', 'd']) {
      await current.dispatch(id, { parent: 'lead', title: `Subagent ${id}` });
      current.clock.advance(2000);
    }
    return actions;
  };
  const listenKeys = (page) =>
    page.evaluate(() => {
      window.__keys = [];
      window.addEventListener('keydown', (e) => window.__keys.push(`window:${e.key}`));
      document.addEventListener('keydown', (e) => window.__keys.push(`document:${e.key}`));
    });
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      const where = `Choose model ${w}px ${theme}`;
      const actions = await waitingThread();
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/d&theme=${theme}`);
      const trigger = page.getByRole('button', { name: 'Choose model…', exact: true });
      await trigger.waitFor();
      await trigger.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Choose a model' });
      await dialog.waitFor();
      await page.waitForFunction(() => document.querySelector('dialog.op-choose')?.matches(':modal'));
      await dialog.getByRole('radio').first().waitFor();
      check(`${where}: the search box has initial focus`, await page.evaluate(() => document.activeElement?.getAttribute('type') === 'search'));
      const box = await page.evaluate(() => {
        const d = document.querySelector('dialog.op-choose').getBoundingClientRect();
        const l = document.querySelector('.op-choose-list');
        return { top: d.top, bottom: d.bottom, h: innerHeight, scrolls: l.scrollHeight > l.clientHeight };
      });
      check(`${where}: the dialog fits the viewport and its list scrolls inside it`, box.top >= 0 && box.bottom <= box.h && box.scrolls, JSON.stringify(box));
      check(`${where}: at most 30 models drawn per group`, (await dialog.getByRole('radio').count()) <= 30);
      if (renders) await page.screenshot({ path: `${renders}/live-choose-${w}-${theme}.png` });
      const left = [];
      for (const key of ['Tab', 'Shift+Tab'])
        for (let i = 0; i < 8; i++) {
          await page.keyboard.press(key);
          const at = await page.evaluate(() => (document.querySelector('dialog.op-choose').contains(document.activeElement) ? null : document.activeElement?.tagName ?? 'none'));
          if (at) left.push(`${key}#${i}:${at}`);
        }
      check(`${where}: Tab and Shift+Tab x8 stay inside the dialog`, left.length === 0, left.join(' '));
      await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('dialog.op-choose'), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => v.id));
      check(`${where}: axe WCAG A/AA on the open dialog`, violations.length === 0, violations.join(','));
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      // Browse: pick one, search, then Escape. Nothing applies and Cloudroom never sees the key.
      await dialog.getByRole('radio', { name: /gpt-6-astra/ }).check();
      await dialog.getByRole('searchbox', { name: 'Search models' }).fill('mini-77');
      await listenKeys(page);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog.op-choose')?.open);
      check(`${where}: Escape closes and focus returns to Choose model`, await trigger.evaluate((el) => el === document.activeElement));
      check(`${where}: Escape does not reach Cloudroom's page`, (await page.evaluate(() => window.__keys)).length === 0, JSON.stringify(await page.evaluate(() => window.__keys)));
      // Escape with focus blurred (on body) is caught too.
      await trigger.click();
      await dialog.waitFor();
      await page.evaluate(() => document.activeElement?.blur());
      await listenKeys(page);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      check(`${where}: blurred Escape closes the dialog`, await page.evaluate(() => !document.querySelector('dialog.op-choose')?.open));
      check(`${where}: blurred Escape does not reach Cloudroom's page`, (await page.evaluate(() => window.__keys)).length === 0, JSON.stringify(await page.evaluate(() => window.__keys)));
      check(`${where}: browsing and Escape changed nothing`, actions.length === 0, JSON.stringify(actions));
      // Choosing is explicit and applies once.
      await trigger.click();
      await dialog.getByRole('radio', { name: /gpt-6-astra/ }).check();
      await dialog.getByRole('button', { name: 'Use this model' }).click();
      await page.waitForFunction(() => !document.querySelector('dialog.op-choose')?.open, null, { timeout: 5000 });
      check(`${where}: Use this model moves it once, to Codex, naming no machine`, actions.length === 1 && actions[0][1].providerId === 'codex' && !('hostId' in actions[0][1]) && !('environmentId' in actions[0][1]), JSON.stringify(actions));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }

  // #24 Machines: grouped by harness, filters and search, one line per failed harness. Guidance only.
  const ok = (id, models) => ({ providers: [{ id, available: true, capabilities: { modelCatalogScope: 'host' } }], models, selectedOnlyModels: [], modelLoadError: null });
  const failed = (id, code) => ({ providers: [], models: [], selectedOnlyModels: [], modelLoadError: { providerId: id, code } });
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      const where = `Machines ${w}px ${theme}`;
      const actions = [];
      current = await backend({
        actions,
        hosts: { a: makeHostResponse({ id: 'host-a', name: 'Machine A' }), b: makeHostResponse({ id: 'host-b', name: 'Machine B' }) },
        hostProviders: {
          'host-a': [{ id: 'claude-code', displayName: 'Claude Code' }, { id: 'codex', displayName: 'Codex' }, { id: 'acp-hermes', displayName: 'Hermes' }],
          'host-b': [{ id: 'codex', displayName: 'Codex' }],
        },
        hostModels: {
          'host-a': {
            'claude-code': ok('claude-code', [{ model: 'claude-opus', displayName: 'Opus' }, { model: 'claude-sonnet', displayName: 'Sonnet' }]),
            codex: ok('codex', Array.from({ length: 40 }, (_, i) => ({ model: `codex-model-${i + 1}`, displayName: `Codex model ${i + 1}` }))),
            'acp-hermes': failed('acp-hermes', 'missing_executable'),
          },
          'host-b': { codex: failed('codex', 'auth_required') },
        },
      });
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=machines/host-a&theme=${theme}`);
      await page.getByRole('list', { name: 'Codex on Machine A' }).waitFor();
      check(`${where}: Hermes needs attention once`, (await page.getByRole('list', { name: 'Harnesses that need attention on Machine A' }).getByRole('listitem').count()) === 1);
      await page.getByRole('button', { name: 'How to set up Hermes on Machine A' }).click();
      if (renders) await page.screenshot({ path: `${renders}/live-machines-${w}-${theme}.png`, fullPage: false });
      await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('[data-testid="optimus-machines"]'), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => `${v.id}:${v.nodes.length}`));
      check(`${where}: axe WCAG A/AA on the page`, violations.length === 0, violations.join(','));
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      // Keyboard: the harness filter is a radio group; arrow keys move within it.
      await page.getByRole('group', { name: 'Harness' }).getByRole('radio', { name: 'All' }).focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      check(`${where}: arrow keys pick Codex in the harness filter`, await page.getByRole('radio', { name: 'Codex' }).isChecked());
      check(`${where}: only Codex is listed (Hermes's attention line is filtered out too)`, (await page.getByRole('list', { name: /on Machine A$/ }).count()) === 1);
      await page.getByRole('searchbox', { name: 'Search models' }).fill('model 3');
      const shown = await page.getByRole('list', { name: 'Codex on Machine A' }).getByRole('listitem').count();
      check(`${where}: search narrows within the filter`, shown === 11, String(shown)); // 3, 30..39
      await page.getByRole('button', { name: 'Clear filters' }).click();
      check(`${where}: Clear filters restores every group`, (await page.getByRole('list', { name: /on Machine A$/ }).count()) === 3);
      check(`${where}: nothing ran by itself`, actions.length === 0, JSON.stringify(actions));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }

  // #36: machines by name, one row per account with Details, honest live activity. Sanitized:
  // made-up host ids, names and email.
  const t0 = Date.now();
  const item = (type, seq, data) => ({ type, seq, createdAt: t0 - 60_000 + seq * 1000, data: { item: data } });
  const named = async () => {
    const b = await backend({
      accountEmail: 'dev@example.test',
      hosts: { s: makeHostResponse({ id: 'host_9f2c41', name: 'Studio Mac' }), b: makeHostResponse({ id: 'host_77ab02', name: 'Build Box', status: 'disconnected' }) },
      events: {
        work: [
          item('item/started', 1, { type: 'fileRead', id: 'r1', path: 'src/a.ts' }),
          item('item/completed', 2, { type: 'fileRead', id: 'r1', path: 'src/a.ts', status: 'completed' }),
          item('item/completed', 3, { type: 'fileRead', id: 'r2', path: 'src/b.ts', status: 'completed' }),
          item('item/completed', 4, { type: 'fileRead', id: 'r3', path: 'src/c.ts', status: 'completed' }),
          item('item/started', 5, { type: 'fileChange', id: 'f1', status: 'pending', changes: [{ path: 'README.md', kind: 'update' }] }),
          item('item/completed', 6, { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: 'README.md', kind: 'update', diffStats: { added: 30, removed: 2 } }] }),
          item('item/started', 7, { type: 'commandExecution', id: 'c1', status: 'pending', command: 'npx vitest run' }),
          item('item/completed', 8, { type: 'commandExecution', id: 'c1', status: 'completed', command: 'npx vitest run' }),
        ],
      },
    });
    await b.dispatch('work', { title: 'Tidy the README', host: 'host_9f2c41' });
    await b.dispatch('off', { title: 'Build the docs', host: 'host_77ab02' });
    await b.dispatch('gone', { title: 'Old experiment', host: 'host_dead00' });
    await readQuota(b.host);
    return b;
  };
  const noIds = async (page) => !/host_/.test(await page.evaluate(() => document.body.innerText + document.body.textContent));
  // #34: Ask names threads. A name that fits two asks which one (by keyboard), the pick asks again,
  // the change shows the thread it is for, and Apply reads back what was saved. Sanitized fixture.
  // #35: Threads (counts, attention, search, selection in place, activity tabs, standing settings,
  // where it runs, model, clean up) and Machines (find capacity, status table). Sanitized fixture.
  const okp = (id, models, modes = ['accept-edits', 'auto', 'full']) => ({ providers: [{ id, available: true, capabilities: { modelCatalogScope: 'host', permissionModes: modes } }], models, selectedOnlyModels: [], modelLoadError: null });
  const failp = (id, code) => ({ providers: [], models: [], selectedOnlyModels: [], modelLoadError: { providerId: id, code } });
  const gaps = async (actions) => {
    const listed = [
      { ...makeThreadResponse({ id: 'ask', title: 'Migrate the auth tokens', status: 'idle' }), hasPendingInteraction: true, environmentHostId: 'host-a', lastActivityAt: Date.now() - 18 * 60_000 },
      { ...makeThreadResponse({ id: 'notes', title: 'Draft the release notes for the billing sync and the docs site', status: 'idle' }), providerId: 'codex', model: 'gpt-6-astra', environmentHostId: 'host-b', lastActivityAt: Date.now() - 40 * 60_000 },
      { ...makeThreadResponse({ id: 'lead', title: 'Release work', status: 'idle' }), environmentHostId: 'host-a', lastActivityAt: Date.now() - 3 * 3_600_000 },
      { ...makeThreadResponse({ id: 'broken', title: 'Profile the checkout service', status: 'error' }), environmentHostId: 'host-a', lastActivityAt: Date.now() - 5 * 60_000 },
    ];
    const b = await backend({
      listed,
      actions,
      hosts: { a: makeHostResponse({ id: 'host-a', name: 'Machine A' }), b: makeHostResponse({ id: 'host-b', name: 'Machine B' }), c: makeHostResponse({ id: 'host-c', name: 'Machine C', status: 'disconnected' }) },
      hostProviders: { 'host-a': [{ id: 'opencode', displayName: 'OpenCode' }, { id: 'codex', displayName: 'Codex' }], 'host-b': [{ id: 'opencode', displayName: 'OpenCode' }, { id: 'codex', displayName: 'Codex' }] },
      hostModels: {
        'host-a': { opencode: okp('opencode', [{ model: 'qwen3-coder-30b', displayName: 'Qwen3 Coder' }]), codex: okp('codex', [{ model: 'gpt-6-astra', displayName: 'Astra' }]) },
        'host-b': { opencode: failp('opencode', 'missing_executable'), codex: okp('codex', [{ model: 'gpt-6-astra', displayName: 'Astra' }], ['accept-edits', 'full']) },
      },
    });
    for (const id of ['a', 'b', 'c', 'd']) {
      await b.dispatch(id, { parent: 'lead', title: `Subagent ${id}` });
      b.clock.advance(2000);
    }
    return b;
  };
  const axeOn = async (page, sel) => {
    await page.addScriptTag({ path: axePath });
    return page.evaluate(async (s) => (await window.axe.run(document.querySelector(s), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => `${v.id}:${v.nodes.map((n) => n.target.join(" ") + " " + (n.any[0]?.message ?? "")).join("|")}`), sel);
  };
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      current = await named();
      for (const [label, path, testId] of [
        ['Overview', '', 'optimus-overview'],
        ['Settings', 'settings', 'optimus-settings'],
      ]) {
        const where = `#36 ${label} accounts ${w}px ${theme}`;
        const page = await browser.newPage({ viewport: { width: w, height: h } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=${path}&theme=${theme}`);
        const list = page.getByRole('list', { name: 'Accounts' });
        await list.waitFor();
        const row = list.getByRole('listitem').filter({ hasText: 'Codex' }).first();
        await row.waitFor();
        const btn = row.getByRole('button', { name: /^Details about Codex/ });
        check(`${where}: Details starts closed`, (await btn.getAttribute('aria-expanded')) === 'false');
        const panelId = await btn.getAttribute('aria-controls');
        check(`${where}: the panel it controls exists and is hidden`, await page.evaluate((id) => { const p = document.getElementById(id); return !!p && p.hidden && p.offsetHeight === 0; }, panelId));
        check(`${where}: the row says its use once`, ((await row.innerText()).match(/\d+% used/g) ?? []).length === (label === 'Overview' ? 2 : 1), await row.innerText());
        await btn.focus();
        await page.keyboard.press('Enter');
        check(`${where}: Enter opens it`, (await btn.getAttribute('aria-expanded')) === 'true' && (await page.evaluate((id) => !document.getElementById(id).hidden, panelId)));
        const panelText = await page.evaluate((id) => document.getElementById(id).innerText, panelId);
        check(`${where}: machines by name, offline marked, unknown said in words`, /Studio Mac/.test(panelText) && /Build Box \(offline\)/.test(panelText) && /an unknown machine/.test(panelText), panelText);
        check(`${where}: focus ring shows on the Details button`, await btn.evaluate((el) => getComputedStyle(el).outlineStyle !== 'none'));
        // The chevron turns over in 0.15 s: judged and photographed once it has settled (the first photos caught it mid-turn).
        const turned = (el) => { const m = new window.DOMMatrix(getComputedStyle(el).transform); return Math.abs(m.a) < 0.01 && Math.abs(m.b - 1) < 0.01; };
        await btn.locator('.op-details-chev').evaluate((el, src) => new Promise((ok) => { const t0 = Date.now(); const f = new Function('el', `return (${src})(el)`); const tick = () => (f(el) || Date.now() - t0 > 3000 ? ok(null) : window.requestAnimationFrame(tick)); tick(); }), turned.toString());
        const chev = await btn.locator('.op-details-chev').evaluate((el) => { const r = el.getBoundingClientRect(); return { t: getComputedStyle(el).transform, w: Math.round(r.width), h: Math.round(r.height) }; });
        check(`${where}: the open chevron has turned a full quarter and keeps its size`, await btn.locator('.op-details-chev').evaluate(turned) && chev.w >= 11 && chev.h >= 11, JSON.stringify(chev));
        if (renders) await page.screenshot({ path: `${renders}/36-${label.toLowerCase()}-${w}-${theme}.png`, fullPage: true });
        await page.keyboard.press('Space');
        check(`${where}: Space closes it`, (await btn.getAttribute('aria-expanded')) === 'false');
        check(`${where}: no Cloudroom host id on the page`, await noIds(page));
        await page.addScriptTag({ path: axePath });
        const violations = await page.evaluate(async (tid) => (await window.axe.run(document.querySelector(`[data-testid="${tid}"]`), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => `${v.id}:${v.nodes.length}`), testId);
        check(`${where}: axe WCAG A/AA on the page`, violations.length === 0, violations.join(','));
        check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
        await page.close();
      }
      const where = `#36 live activity ${w}px ${theme}`;
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/work&theme=${theme}`);
      const feed = page.getByRole('list', { name: 'Its newest activity' });
      await feed.waitFor();
      await feed.getByText('Ran unit tests').waitFor();
      // Each line starts with its screen-reader label ("Done: "); the words are what follows.
      const lines = (await feed.getByRole('listitem').allInnerTexts()).map((l) => l.replace(/^(Running|Done|Failed|Stopped):\s*/, ''));
      check(`${where}: finished work in the past, with the edit summed`, lines.some((l) => l.startsWith('Ran unit tests')) && lines.some((l) => l.startsWith('Edited README.md +30 -2')) && lines.some((l) => l.startsWith('Read 3 files')), lines.join(' | '));
      const marks = await feed.getByRole('listitem').evaluateAll((els) => els.map((el) => el.querySelector('.op-feed-mark')?.className ?? ''));
      check(`${where}: every finished line carries a done mark, not a running dot`, marks.length > 0 && marks.every((m) => /op-feed-done/.test(m)), marks.join(' | '));
      check(`${where}: a screen reader hears Done on each finished line`, (await feed.innerText()).split('Done: ').length - 1 === marks.length || (await feed.getByRole('listitem').allTextContents()).every((t) => /^Done: /.test(t.trim())));
      check(`${where}: nothing finished reads as running`, !lines.some((l) => /^Running/.test(l)), lines.join(' | '));
      check(`${where}: the thread's machine by name`, /On Studio Mac/.test(await page.locator('.op-focus').innerText()));
      if (renders) await page.screenshot({ path: `${renders}/36-activity-${w}-${theme}.png`, fullPage: true });
      check(`${where}: no Cloudroom host id on the page`, await noIds(page));
      await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('[data-testid="optimus-threads"]'), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => `${v.id}:${v.nodes.length}`));
      check(`${where}: axe WCAG A/AA on the page`, violations.length === 0, violations.join(','));
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      const where = `#34 Ask ${w}px ${theme}`;
      const prompts = [];
      const complete = async (a) => {
        prompts.push(a.prompt);
        const id = /Threads the person named \(found[^\n]*\n- (\S+)/.exec(a.prompt)?.[1] ?? null;
        return {
          reply: 'Smart and Normal, in one change.',
          threadId: id,
          change: id ? { title: 'Smart, Normal', tradeoff: 'It leaves its model.', ops: [{ kind: 'threadPriority', json: JSON.stringify({ threadId: id, priority: 1, reason: 'Ask' }) }, { kind: 'threadPreset', json: JSON.stringify({ threadId: id, preset: 'smart' }) }] } : null,
        };
      };
      current = await backend({
        complete,
        listed: [
          { ...makeThreadResponse({ id: 'lead', title: 'Wall E Lead', status: 'idle' }), providerId: 'opencode', model: 'qwen3-coder-30b' },
          { ...makeThreadResponse({ id: 'sweep', title: 'Wall-E review sweep', status: 'idle' }), providerId: 'codex', model: 'gpt-6-astra' },
        ],
      });
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=presets&theme=${theme}`);
      await page.getByRole('button', { name: 'Ask Optimus' }).click();
      // A side panel when there is room, a modal sheet on a phone.
      const dock = page.locator('aside.ask-dock');
      await dock.getByLabel('Message Optimus').fill('Set Wall E to Smart and Normal');
      await dock.getByRole('button', { name: 'Send' }).click();
      await dock.getByText(/Which one\?/).waitFor();
      check(`${where}: a name that fits two asks which one, without a model call`, prompts.length === 0);
      const choice = dock.getByRole('button', { name: /^Wall E Lead/ });
      await choice.focus();
      await page.keyboard.press('Enter');
      await dock.getByText('This change is for Wall E Lead').waitFor();
      check(`${where}: the pick asks again with that thread`, /- lead "Wall E Lead"/.test(prompts[0] ?? ''));
      const table = await dock.getByRole('table').innerText();
      check(`${where}: the comparison says runs on, priority and preset now and asked`, /opencode:qwen3-coder-30b/.test(table) && /Normal/.test(table) && /Smart/.test(table), table);
      if (renders) await page.screenshot({ path: `${renders}/34-ask-${w}-${theme}.png` });
      await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('aside.ask-dock'), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => `${v.id}:${v.nodes.map((n) => n.target.join(' ')).join('|')}`));
      check(`${where}: axe WCAG A/AA on Ask`, violations.length === 0, violations.join(','));
      await dock.getByRole('button', { name: 'Apply change' }).click();
      await dock.getByTestId('change-readback').waitFor();
      const saved = await dock.getByTestId('change-readback').innerText();
      check(`${where}: Apply reads back what was saved`, /Saved: Wall E Lead is Normal priority, preset Smart\./.test(saved), saved);
      if (renders) await page.screenshot({ path: `${renders}/34-ask-applied-${w}-${theme}.png` });
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }
  // #33: the footer's QwickApps icon and the Terms page with the PolyForm Shield licence.
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      const where = `#33 Terms ${w}px ${theme}`;
      current = await backend();
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=terms&theme=${theme}`);
      await page.getByRole('heading', { name: 'Terms of Use' }).first().waitFor();
      const text = await page.locator('.op').first().innerText();
      check(`${where}: the Terms grant PolyForm Shield 1.0.0`, /PolyForm Shield License 1\.0\.0/.test(text) && /PolyForm-Shield-1\.0\.0/.test(text), text.slice(0, 200));
      check(`${where}: no proprietary or closed-source wording`, !/proprietary|closed source|all rights reserved/i.test(text));
      const footer = page.getByRole('contentinfo', { name: 'About Optimus' });
      const icon = footer.getByRole('img', { name: 'QwickApps' });
      check(`${where}: the footer marks the company with the QwickApps icon`, (await icon.count()) === 1);
      const tile = await icon.evaluate((el) => getComputedStyle(el.querySelector('.qa-qwick-tile')).fill);
      check(`${where}: the icon's tile follows the theme`, theme === 'dark' ? tile === 'rgb(24, 35, 53)' : tile === 'rgb(15, 23, 42)', tile);
      if (renders) {
        await page.screenshot({ path: `${renders}/33-terms-${w}-${theme}.png` });
        await footer.screenshot({ path: `${renders}/33-footer-${w}-${theme}.png` });
      }
      await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('.op'), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => `${v.id}:${v.nodes.map((n) => n.target.join(' ')).join('|')}`));
      check(`${where}: axe WCAG A/AA on the page`, violations.length === 0, violations.join(','));
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      const actions = [];
      current = await gaps(actions);
      let where = `#35 Threads ${w}px ${theme}`;
      let page = await browser.newPage({ viewport: { width: w, height: h } });
      let errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/notes&theme=${theme}`);
      const counts = page.getByRole('group', { name: 'Show threads' });
      await counts.waitFor();
      await page.getByRole('region', { name: 'Needs attention' }).waitFor();
      check(`${where}: Needs attention lists what needs you first`, /Migrate the auth tokens/.test(await page.getByRole('region', { name: 'Needs attention' }).getByRole('listitem').first().innerText()));
      await page.getByRole('list', { name: 'Machines for this thread' }).getByRole('listitem').first().waitFor();
      const fam = await page.locator('#op-family-lead > li').evaluateAll((els) => els.map((e) => ({ t: e.querySelector('.op-h3')?.textContent, h: Math.round(e.getBoundingClientRect().height), vis: getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden' })));
      check(`${where}: the family shows the parent and all four subagents`, fam.length === 5 && fam.every((r) => r.h > 20 && r.vis), JSON.stringify(fam));
      // The list scrolls, and says so: a named region the keyboard reaches, a "more below" button while rows are hidden,
      // and the last row fully reachable at the bottom.
      const region = page.getByRole('region', { name: 'Thread list, scrolls' });
      const over = await region.evaluate((el) => el.scrollHeight > el.clientHeight + 4);
      check(`${where}: the thread list is a named, focusable scrolling region`, (await region.count()) === 1 && (await region.getAttribute('tabindex')) === '0');
      const more = page.getByRole('button', { name: /More threads below/ });
      check(`${where}: while rows are out of sight a "More threads below" button says so`, over ? await more.isVisible() : (await more.count()) === 0, String(over));
      if (renders) await page.screenshot({ path: `${renders}/35-threads-${w}-${theme}.png`, fullPage: true });
      if (over) {
        await more.click();
        await page.waitForFunction(() => { const el = document.querySelector('[data-testid="thread-list-scroll"]'); return el.scrollHeight - el.scrollTop - el.clientHeight <= 4; }, null, { timeout: 5000 });
        const last = await region.evaluate((el) => { const lis = [...el.querySelectorAll('li')]; const r = lis[lis.length - 1].getBoundingClientRect(); const b = el.getBoundingClientRect(); return { rowBottom: Math.round(r.bottom), boxBottom: Math.round(b.bottom) }; });
        check(`${where}: scrolled to the end, the last row shows in full`, last.rowBottom <= last.boxBottom, JSON.stringify(last));
        check(`${where}: the button goes once the end is reached`, (await more.count()) === 0);
        if (renders) await page.screenshot({ path: `${renders}/35-threads-end-${w}-${theme}.png`, fullPage: true });
        await region.evaluate((el) => { el.scrollTop = 0; });
      }
      // Keyboard: the Waiting count filters; All restores.
      const waitingBtn = counts.getByRole('button', { name: /^Waiting \d+$/ });
      await waitingBtn.focus();
      await page.keyboard.press('Enter');
      check(`${where}: Enter on Waiting filters the list`, (await waitingBtn.getAttribute('aria-pressed')) === 'true' && (await page.getByRole('list', { name: 'Threads, live' }).getByRole('button', { name: /^Open / }).count()) === 1);
      await counts.getByRole('button', { name: /^All \d+$/ }).click();
      // Activity tabs: arrow keys move between Live and Recorded.
      const live = page.getByRole('tab', { name: 'Live' });
      await live.focus();
      await page.keyboard.press('ArrowRight');
      check(`${where}: ArrowRight selects Recorded and focuses it`, (await page.getByRole('tab', { name: 'Recorded' }).getAttribute('aria-selected')) === 'true' && (await page.evaluate(() => document.activeElement?.textContent)) === 'Recorded');
      const fits = await page.getByRole('list', { name: 'Machines for this thread' }).innerText();
      check(`${where}: Where it runs names its machine, where it can start and why not`, /Machine B[\s\S]*Its machine/.test(fits) && /Machine A[\s\S]*Can start here/.test(fits) && /Machine C[\s\S]*Can't check/.test(fits), fits);
      check(`${where}: Where it runs moves nothing (no buttons)`, (await page.getByRole('list', { name: 'Machines for this thread' }).getByRole('button').count()) === 0);
      check(`${where}: Model offers Choose model while idle`, (await page.getByRole('region', { name: 'Model' }).getByRole('button', { name: 'Choose model…' }).count()) === 1);
      // Selecting another thread keeps the list where it is (wide) or moves to the thread (narrow).
      const scroller = page.getByTestId('thread-list-scroll');
      const rowsBefore = await page.getByRole('list', { name: 'Threads, live' }).getByRole('button', { name: /^Open / }).evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
      const top = await scroller.evaluate((el) => el.scrollTop);
      const row = page.locator('[data-thread-row="lead"]');
      await row.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { level: 2, name: 'Release work' }).waitFor();
      const rowsAfter = await page.getByRole('list', { name: 'Threads, live' }).getByRole('button', { name: /^Open / }).evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
      check(`${where}: selecting keeps the list order and scroll`, JSON.stringify(rowsBefore) === JSON.stringify(rowsAfter) && (await scroller.evaluate((el) => el.scrollTop)) === top);
      const focusOn = await page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('data-thread-row'));
      check(`${where}: focus ${w > 860 ? 'stays on the row' : 'moves to the thread, with Back to the list'}`, w > 860 ? focusOn === 'lead' : focusOn === 'op-focus-h', String(focusOn));
      if (w <= 860) {
        await page.getByRole('button', { name: '← Back to the list' }).click();
        check(`${where}: Back to the list returns focus to the row`, (await page.evaluate(() => document.activeElement?.getAttribute('data-thread-row'))) === 'lead');
      }
      check(`${where}: Clean up names its scope`, /this thread and its 4 subagents/.test(await page.getByRole('region', { name: 'Clean up' }).innerText()));
      // Counts add up to All, and a failed thread is counted as Failed.
      const nums = await counts.getByRole('button').evaluateAll((els) => els.map((e) => [e.textContent.replace(/\s*\d+$/, '').trim(), Number(/(\d+)$/.exec(e.textContent)?.[1])]));
      const total = nums.find(([k]) => k === 'All')?.[1];
      check(`${where}: the counts add up to All, Failed counted apart`, nums.filter(([k]) => k !== 'All').reduce((n, [, v]) => n + v, 0) === total && nums.some(([k, v]) => k === 'Failed' && v === 1), JSON.stringify(nums));
      // Filter chips by keyboard: Space toggles Subagents; Group by parent off lists every thread flat.
      const chips = page.getByRole('group', { name: 'Filter threads' });
      await chips.getByRole('button', { name: 'Subagents' }).focus();
      await page.keyboard.press('Space');
      check(`${where}: Space on Subagents filters to subagents`, (await chips.getByRole('button', { name: 'Subagents' }).getAttribute('aria-pressed')) === 'true' && (await page.getByRole('list', { name: 'Threads, live' }).getByRole('button', { name: /^Open / }).count()) === 4);
      await page.keyboard.press('Space');
      await chips.getByRole('button', { name: 'Group by parent' }).click();
      check(`${where}: Group by parent off shows no families`, (await page.getByRole('button', { name: /^Family: / }).count()) === 0);
      await chips.getByRole('button', { name: 'Group by parent' }).click();
      // Priority radios by keyboard.
      const prio = page.getByRole('radiogroup', { name: 'Priority' });
      check(`${where}: priority is a radio group of four`, (await prio.getByRole('radio').count()) === 4);
      // Titles are not cut to one line.
      const clipped = await page.locator('.op-thread-btn .op-clamp3').evaluateAll((els) => els.filter((e) => e.scrollHeight > e.clientHeight + 1).map((e) => e.textContent));
      check(`${where}: thread titles are readable (none clipped)`, clipped.length === 0, clipped.join(' | '));
      if (w > 1100) {
        const boxes = await page.getByTestId('thread-detail-columns').evaluate((el) => [...el.children].map((c) => { const r = c.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) }; }));
        check(`${where}: Activity and Actions sit side by side`, boxes.length === 2 && boxes[1].x > boxes[0].x && Math.abs(boxes[1].y - boxes[0].y) < 4, JSON.stringify(boxes));
      }
      let violations = await axeOn(page, '[data-testid="optimus-threads"]');
      check(`${where}: axe WCAG A/AA on the page`, violations.length === 0, violations.join(','));
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${where}: browsing changed nothing`, actions.length === 0, JSON.stringify(actions));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();

      where = `#35 Machines ${w}px ${theme}`;
      page = await browser.newPage({ viewport: { width: w, height: h } });
      errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=machines&theme=${theme}`);
      const form = page.getByRole('region', { name: 'Find capacity for a task' });
      await form.waitFor();
      await form.getByLabel('Machine', { exact: true }).selectOption('host-b');
      await form.getByLabel('Permission mode').selectOption('auto');
      const res = form.getByRole('list', { name: 'Machine B: who can take it' });
      await res.waitFor();
      await page.waitForFunction(() => /doesn't offer auto/.test(document.querySelector('[aria-label="Machine B: who can take it"]')?.textContent ?? ''));
      const txt = await res.innerText();
      check(`${where}: auto on Machine B: Codex can't (no auto), OpenCode isn't installed`, /Can't take it[\s\S]*Codex[\s\S]*auto/.test(txt) && /isn't installed/.test(txt), txt);
      const table = page.getByRole('table', { name: 'Harnesses and machines' });
      check(`${where}: the status table has a row per machine`, (await table.getByRole('row').count()) === 4);
      if (renders) await page.screenshot({ path: `${renders}/35-machines-${w}-${theme}.png`, fullPage: true });
      const cell = table.getByRole('button', { name: /^Machine B, OpenCode: / });
      await cell.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('list', { name: 'Harnesses that need attention on Machine B' }).waitFor({ timeout: 5000 }).catch(() => null);
      check(`${where}: a cell opens that machine's diagnosis`, (await page.getByRole('list', { name: 'Harnesses that need attention on Machine B' }).count()) === 1);
      violations = await axeOn(page, '[data-testid="optimus-machines"]');
      check(`${where}: axe WCAG A/AA on the page`, violations.length === 0, violations.join(','));
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${where}: looking changed nothing`, actions.length === 0, JSON.stringify(actions));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }

  // Paid keys and project routes (Settings): spend, what is left, resets, source and freshness, with a fake
  // provider and a placeholder secret. No real key, call or amount.
  const doc = { data: { limit: 50, limit_reset: 'monthly', limit_remaining: 41.5, usage_daily: 0.8, usage_weekly: 2.1, usage_monthly: 8.5, effective_budget: { scope: 'key_limit', remaining_usd: 41.5, resets_at: '2027-01-01T00:00:00.000Z' } } };
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      const where = `Paid keys ${w}px ${theme}`;
      current = await backend({ keySecret: async () => 'placeholder-secret', keyFetch: async () => ({ ok: true, status: 200, json: async () => doc }) });
      await current.host.harness.callRpc('changes.apply', { title: 'k', ops: [
        { kind: 'paidKey', input: { id: 'k1', label: 'Example key', source: 'openrouter', daily_usd: 2, weekly_usd: 10, monthly_usd: 30, turn_reserve_usd: 0.25, reader: 'openrouter', secret_slot: 'paid_key_secret_1' } },
        { kind: 'paidKey', input: { id: 'k2', label: 'Unread key', source: 'acme', monthly_usd: 100, reader: 'none' } },
        { kind: 'route', input: { id: 'r1', label: 'Example route', project: 'proj-a', exclusive: true, steps: [{ label: 'Local model', provider: 'acp-free-local' }, { label: 'Subscription', provider: 'claude-code' }, { label: 'Paid API', kind: 'emergency-only', provider: 'pay-api', key_id: 'k1' }] } },
      ] });
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=settings&theme=${theme}`);
      const card = page.getByTestId('key-k1');
      await card.waitFor();
      check(`${where}: an unread key is held and says why`, /Held/.test(await page.getByTestId('key-k2').innerText()) && /no spend reading/.test(await page.getByTestId('key-k2').innerText()));
      await card.getByRole('button', { name: 'Read now: Example key' }).click();
      await card.getByText('Can start work').waitFor();
      const text = await card.innerText();
      check(`${where}: each cap shows spend, what is left and its reset`, /Daily: \$0\.80 of \$2\.00 used · \$0\.95 left/.test(text) && /Monthly: \$8\.50 of \$30\.00 used/.test(text) && /resets \d{4}-\d\d-\d\d \d\d:\d\d UTC/.test(text), text);
      check(`${where}: the provider's limit is marked as the provider's to enforce, and the source and age are shown`, /the provider enforces this one/.test(text) && /From the provider's key endpoint · read/.test(text));
      check(`${where}: the secret is nowhere on the page`, !(await page.content()).includes('placeholder-secret'));
      check(`${where}: the route lists its steps and the urgent-only kind`, /Paid API \(explicitly urgent work only\)/.test(await page.getByTestId('route-r1').innerText()));
      await page.getByText('Add a paid key').click();
      await page.getByLabel('Key id (lowercase letters, digits, dashes)').focus();
      check(`${where}: the form's first field takes the keyboard focus`, await page.evaluate(() => document.activeElement?.tagName === 'INPUT'));
      if (renders) await page.screenshot({ path: `${renders}/37-paid-keys-${w}-${theme}.png`, fullPage: true });
      await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('[data-testid="optimus-settings"]'), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => `${v.id}:${v.nodes.length}`));
      check(`${where}: axe WCAG A/AA on the page`, violations.length === 0, violations.join(','));
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }

  // Auto presets (Presets page): lanes kept up to date from the catalog, ranked by local counts, with fixtures only.
  for (const [w, h] of [
    [1280, 900],
    [390, 844],
  ])
    for (const theme of ['light', 'dark']) {
      const where = `Auto presets ${w}px ${theme}`;
      const day = Math.floor(Date.now() / 86_400_000);
      current = await backend({
        claudeModels: true,
        seed: (db) => {
          const put = db.prepare(`INSERT INTO model_outcomes (provider, model, task, day, completed, failed_model, excluded_policy, excluded_other, fb_up, fb_down, tests_pass, tests_fail, review_ok, review_changes, max_context) VALUES (?, ?, 'worker', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
          put.run('codex', 'gpt-6-astra', day, 31, 1, 2, 5, 4, 1, 9, 1, 3, 0, 150000);
          put.run('claude-code', 'claude-sonnet-5-6', day, 6, 0, 0, 1, 1, 0, 2, 0, 0, 0, 90000);
          db.prepare(`INSERT OR REPLACE INTO model_caps (provider, model, in_catalog, context_window) VALUES ('claude-code', 'claude-opus-5-5', 1, 1000000), ('claude-code', 'claude-sonnet-5-6', 1, 200000), ('claude-code', 'claude-haiku-5-5', 1, 200000), ('codex', 'gpt-6-astra', 1, 400000)`).run();
          const big = [];
          for (let i = 0; i < 300; i++) big.push({ model: `vendor/family${i % 30}-v${1 + Math.floor(i / 30)}${i % 2 ? '-70b' : ''}`, contextWindow: [4096, 128000, 1000000][i % 3], parameters: i % 2 ? '70B' : null });
          const ins = db.prepare(`INSERT OR REPLACE INTO model_caps (provider, model, in_catalog, context_window, parameters) VALUES ('hub', ?, 1, ?, ?)`);
          for (const m of big) ins.run(m.model, m.contextWindow, m.parameters);
          db.prepare(`UPDATE model_outcomes SET max_streak = 11 WHERE provider = 'codex'`).run();
          db.prepare(`INSERT OR REPLACE INTO catalog_reads (provider, host, at, status, models) VALUES ('claude-code', '', ?, 'ok', 3), ('codex', '', ?, 'failed', 0)`).run(Date.now() - 120000, Date.now() - 60000);
        },
      });
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=presets&theme=${theme}`);
      const smart = page.getByTestId('auto-smart');
      await smart.waitFor();
      const text = await smart.innerText();
      check(`${where}: Smart is Auto and says why its lane is there`, /Auto/.test(text) && /Replaces a retired model/.test(text) && /claude-sonnet-5-5 left the catalog; claude-sonnet-5-6 is its newest same-family model/.test(text));
      check(`${where}: counts, not completion, and what is unknown`, /31 turns finished \(shown, never scored\)/.test(text) && /Tool use and maximum output: unknown/.test(text) && /Deepest successful turn seen: 150k of 400k advertised tokens \(38%\)/.test(text));
      const grades = page.getByLabel('Grade counts');
      await grades.waitFor();
      check(`${where}: the whole catalog is graded, with an ungraded count`, /\d+ models: .* ungraded/.test(await grades.innerText()));
      check(`${where}: the longest run of completed turns is shown, as at least`, /Longest run of completed turns on one thread: at least 11/.test(text));
      await page.getByRole('form', { name: 'Filter models' }).locator('select').first().selectOption('ungraded');
      await page.getByText(/Basis: no model of the same family/).first().waitFor();
      check(`${where}: ungraded models say what was missing and that they are never routed to`, /Discovered only: never routed to/.test(await page.getByLabel('Graded models').innerText()));
      check(`${where}: a failed catalog read is shown as failed, not as a retirement`, /codex could not be read/.test(await page.getByLabel('Catalog reads').innerText()));
      await page.getByRole('button', { name: 'Edit Smart' }).click();
      await page.getByLabel(/Mode of smart/).selectOption('manual');
      await page.getByRole('button', { name: 'Preview the change' }).click();
      await page.getByLabel('What would change').waitFor();
      check(`${where}: an edit is previewed before it applies`, /kept up to date from the catalogs → as listed by hand/.test(await page.getByLabel('What would change').innerText()));
      if (renders) await page.screenshot({ path: `${renders}/50-auto-presets-${w}-${theme}.png`, fullPage: true });
      await page.addScriptTag({ path: axePath });
      const violations = await page.evaluate(async () => (await window.axe.run(document.querySelector('[data-testid="optimus-presets"]'), { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((v) => `${v.id}:${v.nodes.length}:${v.nodes[0].target.join(' ')}:${(v.nodes[0].any[0]?.message ?? '').slice(0, 90)}`));
      check(`${where}: axe WCAG A/AA on the page`, violations.length === 0, violations.join(','));
      check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }
} finally {
  await browser.close();
  await server.close();
}

for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok || !r.detail ? '' : `  (${r.detail})`}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `\n${failed} of ${results.length} live checks failed.` : `\nAll ${results.length} live checks pass in installed Chrome.`);
process.exit(failed ? 1 : 0);
