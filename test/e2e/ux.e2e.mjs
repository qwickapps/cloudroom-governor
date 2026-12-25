// Rendered checks in installed Chrome with a real mouse and keyboard: the folded family line, the floating feedback button and its form, the star offer.
// The real Optimus page, its rpc answered by the real plugin server in the SDK's fake host, synthetic data only. Nothing is submitted: window.open is
// captured and any request off this machine fails the run.
//
//   node test/e2e/ux.e2e.mjs <renders-dir> [fold-only]     (fold-only: just the family line, for an older build that has no feedback button)
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createViteServer } from 'vitest/node';
/* global window, document, localStorage, getComputedStyle, Storage, DOMException */

const out = resolve(process.argv[2] ?? 'renders');
const foldOnly = process.argv[3] === 'fold-only';
mkdirSync(out, { recursive: true });
let current = null;
const server = await createViteServer({
  root: process.cwd(), configFile: false, logLevel: 'error', appType: 'mpa', ...(process.env.VITE_CACHE_DIR ? { cacheDir: process.env.VITE_CACHE_DIR } : {}), server: { host: '127.0.0.1', port: 0 },
  plugins: [{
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
  }],
});
await server.listen();
const port = server.httpServer.address().port;
const origin = `http://127.0.0.1:${port}`;
const { backend } = await server.ssrLoadModule('/test/app/fake-backend.ts');
const { makeThreadResponse } = await import('@cloudroom-dev/plugin-sdk/testing');

const LONG = 'Release coordination lead for the quarterly infrastructure migration, rollback harness, and the long list of follow-up review items nobody wanted';
/** A lead with a very long name and nested subagents (one waiting for room), a second family, and quiet families so the list scrolls. */
async function fleet() {
  const listed = [
    { ...makeThreadResponse({ id: 'k4', title: 'Write the notes', status: 'idle' }), parentThreadId: 'p', lastActivityAt: 1 },
    { ...makeThreadResponse({ id: 'q', title: 'Second lead', status: 'idle' }), lastActivityAt: 2 },
    { ...makeThreadResponse({ id: 'qc', title: 'Second helper', status: 'idle' }), parentThreadId: 'q', lastActivityAt: 1 },
  ];
  const b = await backend({ listed });
  await b.dispatch('p', { title: LONG });
  for (const [id, parent, title] of [['k1', 'p', 'Check the docs'], ['k2', 'p', 'Run the tests'], ['k3', 'p', 'Fix the parser'], ['g', 'k1', 'Nested grandchild task']]) {
    b.clock.advance(2000);
    await b.dispatch(id, { parent, title });
  }
  current = b;
  return b;
}

const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--use-fake-ui-for-media-stream', '--auto-accept-this-tab-capture', '--auto-select-desktop-capture-source=Entire screen'],
});
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` :: ${detail}`}`); };
const url = (path, theme) => `${origin}/test/e2e/live/index.html?path=${path}&theme=${theme}`;

try {
  // ------------------------------------------------------------------ 1. The folded family is one compact line
  for (const [dev, w, h] of [['desktop', 1280, 900], ['mobile', 390, 844]]) {
    for (const theme of ['light', 'dark']) {
      const at = `${dev}/${theme}`;
      const b = await fleet();
      const page = await browser.newPage({ viewport: { width: w, height: h }, colorScheme: theme });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(url('threads', theme));
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      const head = page.getByRole('button', { name: /^Family: Release coordination/ });
      await head.waitFor();
      const snap = () => page.evaluate(() => {
        const t = [...document.querySelectorAll('button[aria-expanded]')].find((x) => x.textContent.includes('Family: Release coordination'));
        const li = t.closest('li');
        const name = t.querySelector('.op-family-name');
        const lines = Math.round(t.getBoundingClientRect().height / parseFloat(getComputedStyle(t).lineHeight || '20'));
        return {
          expanded: t.getAttribute('aria-expanded'),
          rows: li.querySelectorAll('.op-thread-row').length,
          openButtons: [...li.querySelectorAll('button')].filter((e) => /^Open /.test(e.getAttribute('aria-label') ?? '')).length,
          headH: Math.round(t.getBoundingClientRect().height), liH: Math.round(li.getBoundingClientRect().height),
          nameCut: name ? name.scrollWidth > name.clientWidth : null, nameW: name ? Math.round(name.clientWidth) : null, countsCut: t.querySelector('.op-family-counts') ? t.querySelector('.op-family-counts').scrollWidth > t.querySelector('.op-family-counts').clientWidth : null, nameWraps: name ? name.getBoundingClientRect().height > 28 : null,
          state: t.querySelector('.op-family-state')?.textContent ?? null, counts: t.querySelector('.op-family-counts')?.textContent ?? null,
          aria: t.innerText.replace(/\s+/g, ' ').trim(), lines, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
        };
      });
      await page.locator('[data-thread-row="k3"]').click(); // pick a waiting subagent, then fold its family
      await page.waitForTimeout(300);
      if (!foldOnly) { /* the same page, expanded, for the picture */ }
      await page.screenshot({ path: `${out}/fold-${dev}-${theme}-1-expanded.png` });
      await head.click();
      await page.waitForTimeout(300);
      const f = await snap();
      check(`${at}: folded = ONE line: the header only, no rows, no Open buttons (parent, waiting and selected subagent all hidden)`, f.expanded === 'false' && f.rows === 0 && f.openButtons === 0 && f.liH - f.headH <= 4, JSON.stringify(f));
      check(`${at}: the long name is cut on one line (not wrapped); the state and counts show (phone: the short counts)`, f.nameCut === true && f.nameWraps === false && f.nameW >= 90 && f.state && f.counts && f.headH <= 52, JSON.stringify(f));
      check(`${at}: the line names the family, its state and counts: ${f.aria}`, /Waiting.*(5 subagents, 2 waiting|5 · 2 waiting)/.test(f.aria ?? ''), f.aria ?? '');
      check(`${at}: no horizontal overflow`, f.scrollW <= f.innerW, JSON.stringify(f));
      await page.screenshot({ path: `${out}/fold-${dev}-${theme}-2-folded.png` });
      // A new waiting subagent arrives while it is folded: no auto-expand, the counts grow, after the page's own refresh.
      b.clock.advance(2000);
      await b.dispatch('k9', { parent: 'k2', title: 'A late nested helper' });
      await page.waitForTimeout(6500);
      const live = await snap();
      check(`${at}: a live refresh with a new descendant leaves it folded (still one line, counts updated: ${live.counts})`, live.expanded === 'false' && live.rows === 0 && /6 subagents, 3 waiting/.test(live.counts ?? ''), JSON.stringify(live));
      // A filter lists threads alone; clearing it restores the folded family.
      await page.getByRole('button', { name: /^Waiting/ }).first().click().catch(() => undefined);
      await page.waitForTimeout(300);
      const filtered = await page.evaluate(() => document.querySelectorAll('button.op-family-toggle').length);
      check(`${at}: with the Waiting filter on, threads are listed alone (no family header)`, filtered === 0, String(filtered));
      await page.getByRole('button', { name: /^All/ }).first().click().catch(() => undefined);
      await page.waitForTimeout(300);
      const back = await snap();
      check(`${at}: clearing the filter restores the folded family`, back.expanded === 'false' && back.rows === 0, JSON.stringify(back));
      // Reopen restores the family (the whole tree, the nested one too).
      await head.click();
      await page.waitForTimeout(300);
      const opened = await snap();
      check(`${at}: reopening restores every row of the family, nested included (${opened.rows} rows)`, opened.expanded === 'true' && opened.rows >= 6, JSON.stringify(opened));
      await page.screenshot({ path: `${out}/fold-${dev}-${theme}-3-reopened.png` });
      check(`${at}: no page errors`, errors.length === 0, errors.join(' | '));
      await page.close();
    }
  }
  if (!foldOnly) {
    // ---------------------------------------------------------------- 2. The floating feedback button and its form
    for (const [dev, w, h] of [['desktop', 1280, 900], ['mobile', 390, 844]]) {
      for (const theme of ['light', 'dark']) {
        const at = `${dev}/${theme}`;
        await fleet();
        const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, permissions: [] });
        const page = await ctx.newPage();
        const errors = [];
        const offsite = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('request', (r) => { if (!r.url().startsWith(origin) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) offsite.push(r.url()); });
        await page.addInitScript(() => { window.__opened = []; window.open = (...a) => (window.__opened.push(a[0]), null); });
        await page.goto(url('threads', theme));
        await page.evaluate(() => { localStorage.clear(); localStorage.setItem('optimus.star', 'optout'); });
        await page.reload();
        const fab = page.getByRole('button', { name: /^Send feedback/ });
        await fab.waitFor();
        const box = await fab.boundingBox();
        check(`${at}: the floating button is in view at the bottom right with a touch target of at least 44px`, box && box.width >= 44 && box.height >= 44 && box.x + box.width <= w && box.y + box.height <= h && box.x > w / 2 && box.y > h / 2, JSON.stringify(box));
        check(`${at}: the old footer link is gone`, (await page.getByRole('button', { name: 'Report a bug or suggest a feature', exact: true }).count()) === 0);
        await page.screenshot({ path: `${out}/feedback-${dev}-${theme}-1-button.png` });
        await page.keyboard.press('Tab');
        await fab.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: 'Send feedback about Optimus' });
        await dialog.waitFor({ timeout: 5000 }).catch(async () => { console.log('DIALOG STATE', await page.evaluate(() => JSON.stringify({ open: document.querySelector('dialog')?.open, active: document.activeElement?.outerHTML.slice(0, 120), n: document.querySelectorAll('dialog').length }))); await page.screenshot({ path: `${out}/debug-dialog.png` }); throw new Error('dialog did not open'); });
        const text = () => page.getByLabel(/Exactly what will be sent/).inputValue();
        const t0 = await text();
        check(`${at}: the form is filled in with version, view, browser and display, and no thread name`, /- Optimus \d/.test(t0) && /- View: threads/.test(t0) && /- Chrome \d+/.test(t0) && /- Display: (desktop|phone|tablet) layout/.test(t0) && !/Release coordination|Fix the parser|Check the docs/.test(t0), t0);
        await page.screenshot({ path: `${out}/feedback-${dev}-${theme}-2-form.png` });
        // A filter the person set is described, never the search text.
        await dialog.getByRole('button', { name: 'Close' }).click();
        await page.getByRole('searchbox').or(page.getByPlaceholder(/search/i)).first().fill('super-secret-name').catch(() => undefined);
        await fab.click();
        const t1 = await text();
        check(`${at}: a search is described as 'A search is active', never by its text`, !/super-secret-name/.test(t1), t1);
        // Pointing at an element: the highlight follows the pointer, Escape cancels and brings the form back.
        await dialog.getByRole('button', { name: 'Point at an element' }).click();
        await page.locator('.op-pick-layer').waitFor();
        await page.mouse.move(w / 2, 200);
        await page.waitForTimeout(150);
        const hl = await page.locator('.op-pick-box').boundingBox();
        check(`${at}: pointing shows a highlight on the element under the pointer`, hl && hl.width > 20 && hl.height > 10, JSON.stringify(hl));
        await page.screenshot({ path: `${out}/feedback-${dev}-${theme}-3-pointing.png` });
        await page.keyboard.press('Escape');
        await dialog.waitFor({ timeout: 5000 }).catch(async () => { console.log('AFTER ESC', await page.evaluate(() => JSON.stringify({ open: document.querySelector('dialog')?.open, layer: !!document.querySelector('.op-pick-layer'), active: document.activeElement?.outerHTML.slice(0, 100), fab: document.querySelector('.op-fab')?.hidden }))); throw new Error('form did not return'); });
        check(`${at}: Escape cancels pointing and returns to the form with nothing captured`, (await page.locator('.op-pick-layer').count()) === 0 && /Pointing cancelled/.test(await dialog.getByRole('status').innerText()) && (await dialog.locator('.qa-fb-shot').count()) === 0);
        // Pointing and capturing the 'Needs attention' card (thread titles on it): thread names are covered by default, and not when the person unticks that.
        const attn = await page.locator('.op-attn').boundingBox();
        const blackPixels = () => page.evaluate(() => {
          const c = document.querySelector('.qa-fb-canvas');
          if (!c) return -1;
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          let n = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 0 && d[i + 3] === 255) n++;
          return n;
        });
        const point = async () => {
          await dialog.getByRole('button', { name: 'Point at an element' }).click();
          await page.locator('.op-pick-layer').waitFor();
          await page.mouse.move(attn.x + attn.width / 2, attn.y + 12);
          await page.mouse.click(attn.x + attn.width / 2, attn.y + 12);
          await dialog.waitFor();
          await page.waitForTimeout(900);
        };
        await point();
        const shot = await dialog.locator('.qa-fb-shot').count();
        const status = await dialog.getByRole('status').innerText();
        check(`${at}: a picture of the pointed element, or an honest fallback when this browser will not take it (${status.slice(0, 60)}...)`, shot === 1 || /does not allow a picture|does not allow/.test(status), status);
        check(`${at}: the pointed element is named without its text`, /- Element: [a-z0-9[\]=. -]+/i.test(await text()) && !/Release coordination|Fix the parser/.test(await text()), await text());
        let coveredBlack = 0;
        if (shot) {
          coveredBlack = await blackPixels();
          await dialog.locator('.qa-fb-shot').scrollIntoViewIfNeeded().catch(() => undefined);
          await page.screenshot({ path: `${out}/feedback-${dev}-${theme}-4-captured.png` });
          await dialog.getByRole('button', { name: 'Remove the picture' }).click();
          check(`${at}: Remove the picture removes it`, (await dialog.locator('.qa-fb-shot').count()) === 0);
          check(`${at}: the pointed element's text is covered in the picture (${coveredBlack} black pixels); the full-page proof over every view is test/e2e/mask.e2e.mjs`, coveredBlack > 500, String(coveredBlack));
        } else {
          await page.screenshot({ path: `${out}/feedback-${dev}-${theme}-4-captured.png` });
        }
        // The explicit review gate: nothing opens until the text is written and ticked; then exactly one open, and no request left this machine.
        const openBtn = dialog.getByRole('button', { name: 'Open prefilled GitHub issue' });
        check(`${at}: the destination is shown and Open is disabled before the review`, /Where it goes:\s*github\.com\/qwickapps\/cloudroom-governor\/issues\/new/.test(await dialog.innerText()) && (await openBtn.isDisabled()));
        await dialog.getByRole('textbox', { name: 'What happened?' }).fill('Synthetic: nothing real here.');
        await dialog.getByRole('checkbox', { name: /I have read the text above/ }).check();
        await page.screenshot({ path: `${out}/feedback-${dev}-${theme}-5-review.png` });
        check(`${at}: nothing was opened before the click`, (await page.evaluate(() => window.__opened.length)) === 0);
        await openBtn.click();
        const opened = await page.evaluate(() => window.__opened);
        check(`${at}: exactly one prefilled GitHub page was requested after the click, and no real submission`, opened.length === 1 && /^https:\/\/github\.com\/qwickapps\/cloudroom-governor\/issues\/new\?/.test(opened[0]), JSON.stringify(opened));
        await dialog.getByRole('button', { name: 'Close' }).click();
        await page.waitForTimeout(150);
        check(`${at}: closing returns focus to the floating button`, await fab.evaluate((e) => e === document.activeElement));
        check(`${at}: nothing left this machine and no page errors`, offsite.length === 0 && errors.length === 0, `${offsite.join(',')} ${errors.join(' | ')}`);
        await ctx.close();
      }
    }
    // ---------------------------------------------------------------- 3. The star offer
    for (const [dev, w, h] of [['desktop', 1280, 900], ['mobile', 390, 844]]) {
      for (const theme of ['light', 'dark']) {
        const at = `${dev}/${theme}`;
        const b = await fleet();
        await b.rpc['resets.add']({ account: 'claude-code', expiresAt: Date.now() + 5 * 86_400_000, note: null });
        const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme });
        const page = await ctx.newPage();
        const offsite = [];
        page.on('request', (r) => { if (!r.url().startsWith(origin) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) offsite.push(r.url()); });
        await page.addInitScript(() => { window.__opened = []; window.open = (...a) => (window.__opened.push(a[0]), null); });
        await page.goto(url('', theme));
        await page.evaluate(() => localStorage.clear());
        await page.reload();
        const offer = page.getByRole('region', { name: 'Star Optimus on GitHub' });
        await page.waitForTimeout(600);
        check(`${at}: no offer before anything worked`, (await offer.count()) === 0);
        await page.getByRole('button', { name: 'I used it' }).click();
        await offer.waitFor();
        const ob = await offer.boundingBox();
        const fb = await page.getByRole('button', { name: /^Send feedback/ }).boundingBox();
        check(`${at}: the offer is at the bottom left and does not overlap the feedback button`, ob && fb && ob.x < w / 2 && (ob.x + ob.width <= fb.x || ob.y + ob.height <= fb.y || fb.y + fb.height <= ob.y), JSON.stringify({ ob, fb }));
        await page.screenshot({ path: `${out}/star-${dev}-${theme}-1-offer.png` });
        const link = offer.getByRole('link', { name: 'Star on GitHub' });
        check(`${at}: Star on GitHub is a plain link to the official repository (new tab, noopener); nothing stars automatically`, (await link.getAttribute('href')) === 'https://github.com/qwickapps/cloudroom-governor' && (await link.getAttribute('target')) === '_blank' && /noopener/.test((await link.getAttribute('rel')) ?? '') && (await page.evaluate(() => window.__opened.length)) === 0);
        await offer.getByRole('button', { name: 'Not now' }).click();
        check(`${at}: Not now closes it`, (await offer.count()) === 0);
        await page.reload();
        await page.getByRole('button', { name: 'I used it' }).click().catch(() => undefined);
        await page.waitForTimeout(600);
        check(`${at}: it does not come back after a reload and another success`, (await offer.count()) === 0 && (await page.evaluate(() => localStorage.getItem('optimus.star'))) === 'dismissed');
        check(`${at}: nothing left this machine`, offsite.length === 0, offsite.join(','));
        await ctx.close();
      }
    }
    // Permanent opt-out and refused storage, in real Chrome.
    {
      await fleet();
      await current.rpc['resets.add']({ account: 'claude-code', expiresAt: Date.now() + 5 * 86_400_000, note: null });
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();
      await page.goto(url('', 'light'));
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      const offer = page.getByRole('region', { name: 'Star Optimus on GitHub' });
      await page.getByRole('button', { name: 'I used it' }).click();
      await offer.waitFor();
      await offer.getByRole('button', { name: "Don't ask again" }).click();
      for (let i = 0; i < 3; i++) { await page.reload(); await page.getByRole('button', { name: 'I used it' }).click().catch(() => undefined); await page.waitForTimeout(400); }
      check('Don\'t ask again survives three reloads with a success each time, and is stored as optout', (await offer.count()) === 0 && (await page.evaluate(() => localStorage.getItem('optimus.star'))) === 'optout');
      await ctx.close();
      await fleet();
      await current.rpc['resets.add']({ account: 'claude-code', expiresAt: Date.now() + 5 * 86_400_000, note: null });
      const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await ctx2.addInitScript(() => {
        const real = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) { if (/optimus\.star/.test(k)) throw new DOMException('full', 'QuotaExceededError'); return real.call(this, k, v); };
      });
      const p2 = await ctx2.newPage();
      await p2.goto(url('', 'light'));
      await p2.getByRole('button', { name: 'I used it' }).click();
      await p2.waitForTimeout(600);
      check('storage that refuses writes: a success does not offer the star at all (the opt-out could not be kept)', (await p2.getByRole('region', { name: 'Star Optimus on GitHub' }).count()) === 0);
      await ctx2.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
