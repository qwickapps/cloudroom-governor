// Local adoption preview: Optimus with What's New (real installed-version changelog.json) and the shared feedback widget, the real page in installed
// Chrome, its rpc answered by the real plugin server in the SDK's fake host. Desktop and phone, light and dark. Sends and installs nothing:
// window.open is captured, any request off this machine fails the run. Nothing here ships (test/ is not in the package).
//
//   node test/e2e/adoption.e2e.mjs <renders-dir>
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createViteServer } from 'vitest/node';
/* global window, document, innerWidth, URL, localStorage */

const out = resolve(process.argv[2] ?? 'renders');
mkdirSync(out, { recursive: true });
const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
const root = process.cwd();
// What shipped, read from the files the release check reads. The simulated 1.2.0 upgrade is NOT in them and is excluded from every
// comparison against shipped metadata; it exists only in test/e2e/adoption/release-sim.ts.
const SHIPPED = JSON.parse(readFileSync(resolve(root, 'changelog.json'), 'utf8')).entries;
const VERSION = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;
const SHIPPED_VERSIONS = SHIPPED.map((e) => e.version);
const SIMULATED = '1.2.0';
const versionsIn = (t) => [...new Set(t.match(/\b\d+\.\d+\.\d+\b/g) ?? [])];
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

let current = null;
const swap = (name, sim) => ({
  name: `preview-${name}`,
  enforce: 'pre',
  async resolveId(source, importer) {
    if (importer?.endsWith('src/ui/Adoption.tsx') && source === `../${name}.js`) return resolve(root, sim);
  },
});
const server = await createViteServer({
  root,
  configFile: false,
  logLevel: 'error',
  appType: 'mpa',
  server: { host: '127.0.0.1', port: 0 },
  plugins: [
    swap('release', 'test/e2e/adoption/release-sim.ts'),
    {
      name: 'optimus-rpc',
      configureServer(s) {
        s.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith('/rpc/')) return next();
          let body = '';
          for await (const chunk of req) body += chunk;
          try {
            const result = await current.host.harness.callRpc(decodeURIComponent(req.url.slice(5)), JSON.parse(body || 'null'));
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
const origin = `http://127.0.0.1:${port}`;
const { backend } = await server.ssrLoadModule('/test/app/fake-backend.ts');
const { makeThreadResponse } = await import('@cloudroom-dev/plugin-sdk/testing');
current = await backend({ listed: [{ ...makeThreadResponse({ id: 'a', title: 'Release work', status: 'idle' }), lastActivityAt: 3 }, { ...makeThreadResponse({ id: 'b', title: 'Other work', status: 'idle' }), lastActivityAt: 1 }] });

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });
const browser = await chromium.launch({ channel: 'chrome' });
const axe = async (page, where, sel) => {
  await page.addScriptTag({ path: axePath });
  const v = await page.evaluate(async (s) => (await window.axe.run(document.querySelector(s) ?? document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.map((x) => `${x.id}: ${x.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | ')}`), sel);
  check(`${where}: axe WCAG A/AA`, v.length === 0, v.join(' ; '));
};
const noOverflow = async (page, where) => check(`${where}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
// A label wraps its field, so its accessible name grows with what is typed: find the field by the label's first words.
const fld = (dlg, text) => dlg.locator('label.qa-fb-field', { hasText: text }).locator('textarea, input').first();
const SHOT_PNG = (buffer) => ({ name: 'overview.png', mimeType: 'image/png', buffer });

try {
  for (const [w, h, dev] of [[1280, 900, 'desktop'], [390, 844, 'mobile']])
    for (const theme of ['light', 'dark']) {
      const at = `${dev}/${theme}`;
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, reducedMotion: 'reduce' });
      const page = await ctx.newPage();
      let popups = 0;
      ctx.on('page', () => popups++);
      const errors = [];
      const offsite = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => { if (!r.url().startsWith(origin) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) offsite.push(r.url()); });
      await page.addInitScript(() => { window.__opened = []; window.open = (...a) => (window.__opened.push(a[0]), null); });
      const goto = async (q = '') => { await page.goto(`${origin}/test/e2e/adoption/index.html${q}`); await page.waitForSelector('[data-testid="optimus-overview"]'); };

      // 0. A person who hid 1.1.0 still sees 1.1.1
      await page.addInitScript(() => { if (!localStorage.getItem('qwickapps.whats-new:local:usage-governor:1.1.0')) localStorage.setItem('qwickapps.whats-new:local:usage-governor:1.1.0', '1'); });

      // 1. What's New on Overview, real installed-version data
      await goto();
      const card = page.getByRole('region', { name: new RegExp(`What.s new in Optimus ${VERSION.replace(/\./g, '\\.')}`) });
      await card.waitFor();
      const text = await card.innerText();
      check(`${at}: shows the shipped ${VERSION} notes: every highlight title of changelog.json's newest entry`, SHIPPED[0].version === VERSION && SHIPPED[0].highlights.every((h) => text.includes(h.title)), text.slice(0, 80));
      check(`${at}: nothing unreleased in the shipped notes`, !/Choose model|stale|reroute/i.test(text));
      check(`${at}: every heading sits above its description, not run into it`, await page.evaluate(() => { const hs = [...document.querySelectorAll('.qa-wn-card .qa-wn-head')]; return hs.length >= 1 && hs.every((h) => { const b = h.nextElementSibling; return b?.matches('p.qa-wn-body') && b.getBoundingClientRect().top >= h.getBoundingClientRect().bottom - 1 && !h.textContent.includes(b.textContent.slice(0, 20)); }); }));
      check(`${at}: dismissal says Hide on this browser`, (await card.getByRole('button').first().innerText()) === 'Hide on this browser');
      await noOverflow(page, `${at} overview`);
      await axe(page, `${at} overview`, '.op');
      await page.screenshot({ path: `${out}/${dev}-${theme}-01-overview-whats-new.png` });

      // 2. History
      await page.getByRole('button', { name: /What.s new and earlier versions/ }).click();
      const hist = page.getByRole('region', { name: 'Optimus release history' });
      await hist.waitFor();
      const shown = await hist.innerText();
      check(`${at}: history lists exactly the shipped versions (${SHIPPED_VERSIONS.join(', ')}), ${VERSION} installed, no simulated ${SIMULATED}`, sameList(versionsIn(shown), SHIPPED_VERSIONS) && new RegExp(`${VERSION.replace(/\./g, '\\.')} · installed`).test(shown) && !shown.includes(SIMULATED) && !SHIPPED_VERSIONS.includes(SIMULATED), versionsIn(shown).join(','));
      await axe(page, `${at} history`, '.op');
      await page.screenshot({ path: `${out}/${dev}-${theme}-02-history.png` });

      // 3. Hide, refresh
      await card.getByRole('button', { name: 'Hide on this browser' }).click();
      await page.waitForFunction(() => !document.querySelector('.qa-wn-card'));
      check(`${at}: hidden after Hide`, (await page.locator('.qa-wn-card').count()) === 0);
      check(`${at}: focus lands on the history link`, await page.evaluate(() => document.activeElement?.classList.contains('qa-wn-link')));
      await page.reload();
      await page.waitForSelector('[data-testid="optimus-overview"]');
      check(`${at}: still hidden after refresh`, (await page.locator('.qa-wn-card').count()) === 0 && (await page.locator('.qa-wn-link').count()) === 1);
      await page.screenshot({ path: `${out}/${dev}-${theme}-03-hidden-after-refresh.png` });

      // 4. Simulated upgrade: same browser, pretend 1.2.0
      await goto('?simulate=1');
      const up = page.getByRole('region', { name: /What.s new in Optimus 1\.2\.0/ });
      await up.waitFor();
      check(`${at}: the upgrade shows again (hiding ${VERSION} does not hide ${SIMULATED})`, /Simulated upgrade/.test(await up.innerText()));
      await page.getByRole('button', { name: /What.s new and earlier versions/ }).click();
      const h2 = await page.getByRole('region', { name: 'Optimus release history' }).innerText();
      check(`${at}: history after upgrade lists the simulated ${SIMULATED} on top of exactly the shipped versions, ${SIMULATED} installed`, sameList(versionsIn(h2), [SIMULATED, ...SHIPPED_VERSIONS]) && new RegExp(`${SIMULATED.replace(/\./g, '\\.')} · installed`).test(h2), versionsIn(h2).join(','));
      await page.screenshot({ path: `${out}/${dev}-${theme}-04-simulated-upgrade.png` });
      await goto(); // back to the real build: the real version stays hidden, the real changelog has no simulated entry
      check(`${at}: the real build never shows the simulated note`, !/Simulated/.test(await page.locator('main').innerText()));

      // 5. Bug report
      await page.getByRole('button', { name: 'Report a bug or suggest a feature' }).click();
      const dlg = page.getByRole('dialog', { name: 'Send feedback about Optimus' });
      await dlg.waitFor();
      await fld(dlg, 'Title').fill('Overview shows stale numbers');
      await fld(dlg, 'What happened?').fill('The week bar did not move after a refresh.');
      await fld(dlg, 'Steps to see it').fill('1. Open Overview\n2. Wait a minute');
      const preview = dlg.getByLabel(/Exactly what will be sent/);
      const body = await preview.inputValue();
      check(`${at}: bug preview has the text, plugin version and coarse names only`, /week bar/.test(body) && /Optimus 1\.1\.1/.test(body) && /Browser: Chrome \d+/.test(body) && !/HeadlessChrome|Mozilla|\d+\.\d+\.\d+\.\d+/.test(body), body.slice(-160));
      check(`${at}: the title is shown beside the preview`, /Overview shows stale numbers/.test(await dlg.innerText()));
      await fld(dlg, 'Steps to see it').fill('1. Open Overview\n2. token=ghp_' + 'a'.repeat(36));
      check(`${at}: a pasted token raises a warning`, await dlg.getByRole('alert').filter({ hasText: /GitHub token|secret/i }).count() > 0);
      await dlg.getByRole('alert').filter({ hasText: /GitHub token|secret/i }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${out}/${dev}-${theme}-05-bug-report-warning.png` });
      await fld(dlg, 'Steps to see it').fill('1. Open Overview\n2. Wait a minute');
      const note = dlg.locator('.qa-fb-note', { hasText: 'Opening this page sends' });
      const noteText = await note.innerText();
      check(`${at}: before clicking, it says opening sends the title and text to GitHub, and that posting is public only on Submit`, /Opening this page sends the title and text above to GitHub, in the link, as soon as it loads/.test(noteText) && /posted publicly only when you press Submit/.test(noteText) && /Copy or Download send nothing/.test(noteText), noteText);
      check(`${at}: the top hint no longer says nothing is sent from here`, !/Nothing is sent from here/.test(await dlg.innerText()));
      await note.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${out}/${dev}-${theme}-05b-transmission-notice-before-open.png` });
      await dlg.getByRole('button', { name: 'Open prefilled GitHub issue' }).click();
      const opened = await page.evaluate(() => window.__opened);
      check(`${at}: the link was intercepted: no tab or popup opened, nothing navigated`, popups === 0 && page.url().includes('/test/e2e/adoption/'));
      check(`${at}: after opening, the status says GitHub has the text and it is public only on Submit`, /GitHub has received the title and text in the link\. It is posted publicly only when you press Submit/.test(await dlg.getByRole('status').innerText()));
      const u = new URL(opened[0]);
      check(`${at}: the prefilled issue goes to the Optimus repo, with the preview as body, and opens only on the click`, u.hostname === 'github.com' && u.pathname === '/qwickapps/cloudroom-governor/issues/new' && u.searchParams.get('body') === (await preview.inputValue()) && u.searchParams.get('title') === 'Overview shows stale numbers' && opened.length === 1);

      // stale confirmation: an edit clears it
      await fld(dlg, 'Title').fill('Overview shows stale numbers (edited)');
      check(`${at}: editing clears the Opened confirmation`, (await dlg.getByRole('status').innerText()) === '');
      await dlg.getByRole('button', { name: 'Open prefilled GitHub issue' }).click();
      check(`${at}: opening again says it again`, /GitHub has received/.test(await dlg.getByRole('status').innerText()));

      // 6. Feature request
      await dlg.getByLabel('A feature idea', { exact: true }).check();
      await fld(dlg, 'Title').fill('Show spend per day');
      await fld(dlg, 'What would help?').fill('A small chart of spend per day on Overview.');
      const fb = await preview.inputValue();
      check(`${at}: feature preview drops the bug-only sections and labels the issue enhancement`, /What would help/.test(fb) && !/Steps to see it/.test(fb));
      await dlg.getByRole('button', { name: 'Open prefilled GitHub issue' }).click();
      check(`${at}: feature link uses the enhancement label`, new URL((await page.evaluate(() => window.__opened)).at(-1)).searchParams.get('labels') === 'enhancement');
      await dlg.getByRole('button', { name: 'Open prefilled GitHub issue' }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${out}/${dev}-${theme}-06-feature-request.png` });

      // 7. Private fallback: no private contact configured, so it is copy-only
      await dlg.getByLabel(/This contains private details/).check();
      check(`${at}: switching to private clears the Opened confirmation`, (await dlg.getByRole('status').innerText()) === '');
      const before = (await page.evaluate(() => window.__opened)).length;
      check(`${at}: private report is not offered for a public issue`, (await dlg.getByRole('button', { name: 'Open prefilled GitHub issue' }).count()) === 0 && /no private contact/i.test(await dlg.innerText()));
      check(`${at}: private report keeps Copy and Download`, (await dlg.getByRole('button', { name: 'Copy text' }).count()) === 1 && (await dlg.getByRole('button', { name: 'Download text' }).count()) === 1 && (await page.evaluate(() => window.__opened)).length === before);
      await dlg.getByRole('button', { name: 'Copy text' }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${out}/${dev}-${theme}-08-private-copy-download-only.png` });
      check(`${at}: no email draft is offered either`, (await dlg.getByRole('button', { name: 'Open email draft' }).count()) === 0);
      await dlg.getByRole('button', { name: 'Close' }).click();
      await axe(page, `${at} feedback closed`, '.op');

      // 8. Screenshot with redaction
      await page.getByRole('button', { name: 'Report a bug or suggest a feature' }).click();
      await dlg.waitFor();
      const shotBuf = await page.screenshot();
      await dlg.getByLabel(/A screenshot/).setInputFiles(SHOT_PNG(shotBuf));
      const canvas = dlg.locator('canvas.qa-fb-canvas');
      await canvas.waitFor();
      await canvas.scrollIntoViewIfNeeded();
      const box = await canvas.boundingBox();
      await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.1);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.4, { steps: 6 });
      await page.mouse.up();
      const covered = await canvas.evaluate((c) => { const x = c.getContext('2d'); const d = x.getImageData(Math.floor(c.width * 0.3), Math.floor(c.height * 0.2), 1, 1).data; return [...d]; });
      check(`${at}: a dragged cover box overwrites the pixels (solid, not see-through)`, covered[0] === 0 && covered[1] === 0 && covered[2] === 0 && covered[3] === 255, JSON.stringify(covered));
      const dl = page.waitForEvent('download');
      await dlg.getByRole('button', { name: 'Save annotated screenshot' }).click();
      const file = await dl;
      check(`${at}: the annotated screenshot is saved as a local file, never uploaded`, /annotated\.png$/.test(file.suggestedFilename()) && /Saved .* on your computer/.test(await dlg.getByRole('status').innerText()));
      await page.screenshot({ path: `${out}/${dev}-${theme}-07-screenshot-redaction.png` });
      await axe(page, `${at} feedback open`, 'dialog[open]');
      await noOverflow(page, `${at} feedback open`);
      await page.keyboard.press('Escape');
      check(`${at}: Escape closes the dialog and returns focus to the button`, await page.evaluate(() => !document.querySelector('dialog[open]') && document.activeElement?.textContent === 'Report a bug or suggest a feature'));

      check(`${at}: nothing left this machine`, offsite.length === 0, offsite.join(', '));
      check(`${at}: no page errors`, errors.length === 0, errors.join(' | '));
      await ctx.close();
    }
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : ` :: ${r.detail}`}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
