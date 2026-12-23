// A collapsed Family shows its header and counts only, in installed Chrome with a real mouse and keyboard.
// The real Optimus page, its rpc answered by the real plugin server in the SDK's fake host. Anonymized data.
//
//   node test/e2e/family-collapse.e2e.mjs [renders-dir]
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createViteServer } from 'vitest/node';
/* global window, document, localStorage, getComputedStyle */

const renders = process.argv[2] ? resolve(process.argv[2]) : null;
if (renders) mkdirSync(renders, { recursive: true });
let current = null;
const server = await createViteServer({
  root: process.cwd(), configFile: false, logLevel: 'error', appType: 'mpa', server: { host: '127.0.0.1', port: 0 },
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
const { backend } = await server.ssrLoadModule('/test/app/fake-backend.ts');
const { makeThreadResponse } = await import('@cloudroom-dev/plugin-sdk/testing');

/** Optimus Lead with four subagents (one waiting for room), and several quiet families so the list scrolls. */
async function fleet() {
  const listed = [{ ...makeThreadResponse({ id: 'k4', title: 'Write the notes', status: 'idle' }), parentThreadId: 'p', lastActivityAt: 1 }];
  for (let i = 0; i < 9; i++) {
    listed.push({ ...makeThreadResponse({ id: `f${i}`, title: `Side project ${i + 1}`, status: 'idle' }), lastActivityAt: 0 });
    for (let j = 0; j < 2; j++) listed.push({ ...makeThreadResponse({ id: `f${i}-${j}`, title: `Side helper ${i + 1}.${j + 1}`, status: 'idle' }), parentThreadId: `f${i}`, lastActivityAt: 0 });
  }
  const b = await backend({ listed });
  await b.dispatch('p', { title: 'Optimus Lead' });
  for (const [id, title] of [['k1', 'Check the docs'], ['k2', 'Run the tests'], ['k3', 'Fix the parser']]) {
    b.clock.advance(2000);
    await b.dispatch(id, { parent: 'p', title });
  }
  current = b;
  return b;
}

const browser = await chromium.launch({ channel: 'chrome' });
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });
try {
  for (const theme of ['light', 'dark']) {
    const where = `${theme}`;
    const b = await fleet();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads&theme=${theme}`);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    const toggle = page.getByRole('button', { name: /^Family: Optimus Lead/ });
    await toggle.waitFor();
        const snap = async () => page.evaluate(() => {
      const t = [...document.querySelectorAll('button[aria-expanded]')].find((b) => b.textContent.includes('Family: Optimus Lead'));
      const li = t.closest('li');
      const focusables = [...li.querySelectorAll('button, a, input, [tabindex]')].filter((e) => e !== t);
      return {
        expanded: t.getAttribute('aria-expanded'), label: t.textContent,
        rows: li.querySelectorAll('.op-thread-row').length, openButtons: [...li.querySelectorAll('button')].filter((e) => /^Open /.test(e.getAttribute('aria-label') ?? '')).length,
        otherFocusables: focusables.length, extra: Math.round(li.getBoundingClientRect().height - t.getBoundingClientRect().height),
        controlled: !!document.getElementById('op-family-p'),
      };
    });
    // Select the parent with the mouse, then fold the family with the mouse.
    await page.locator('[data-thread-row="p"]').click();
    await page.waitForTimeout(300);
    check(`${where}: parent selected before folding`, (await page.locator('[data-thread-row="p"]').evaluate((e) => e.closest('li').getAttribute('aria-current'))) === 'true');
    const open0 = await snap();
    check(`${where}: expanded shows 5 rows`, open0.rows === 5 && open0.label.includes('4 subagents, 1 waiting'), JSON.stringify(open0));
    if (renders) await page.screenshot({ path: `${renders}/${theme}-1-expanded.png` });
    await toggle.click();
    await page.waitForTimeout(300);
    const folded = await snap();
    check(`${where}: collapsed header says 4 subagents, 1 waiting and aria-expanded=false`, folded.expanded === 'false' && folded.label.includes('4 subagents, 1 waiting'), JSON.stringify(folded));
    check(`${where}: collapsed shows no rows and no Open buttons (selected parent and waiting subagent hidden)`, folded.rows === 0 && folded.openButtons === 0, JSON.stringify(folded));
    check(`${where}: collapsed has no focusable hidden controls and no blank space`, folded.otherFocusables === 0 && folded.extra <= 4, JSON.stringify(folded));
    check(`${where}: collapsed does not leave an empty region for the toggle to control`, folded.controlled === false || (await page.locator('#op-family-p').evaluate((e) => e.getBoundingClientRect().height)) === 0, JSON.stringify(folded));
    const detail = await page.locator('.op-split-detail').innerText();
    check(`${where}: the selection panel still shows the selected parent itself (not a fallback to another thread)`, /Top-level thread/.test(detail) && !/Subagent of/.test(detail) && (await page.locator('#op-focus-h').innerText()) === 'Optimus Lead', detail.slice(0, 120));
    if (renders) await page.screenshot({ path: `${renders}/${theme}-2-collapsed.png` });
    // Keyboard: Tab leaves the folded family for the next thing, never into hidden rows.
    await toggle.focus();
    await page.keyboard.press('Tab');
    const next = await page.evaluate(() => ({ inFam: !!document.activeElement?.closest('li.op-family')?.textContent.includes('Family: Optimus Lead'), tag: document.activeElement?.tagName, label: (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '').slice(0, 40) }));
    check(`${where}: Tab from the folded header does not land inside the family`, !next.inFam, JSON.stringify(next));
    // Unfold and fold again from the keyboard: the selected parent is still the selected one (a page reload starts with none selected).
    await toggle.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    check(`${where}: Enter unfolds and the parent is still the selected thread`, (await page.locator('[data-thread-row="p"]').evaluate((e) => e.closest('li').getAttribute('aria-current'))) === 'true' && (await snap()).rows === 5);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    check(`${where}: Enter folds it again to the header only`, (await snap()).rows === 0);
    // Persists through a refresh of the page.
    await page.reload();
    await toggle.waitFor();
    const afterReload = await snap();
    check(`${where}: still folded after a page refresh`, afterReload.expanded === 'false' && afterReload.rows === 0, JSON.stringify(afterReload));
    // Live refresh: another waiting subagent appears; the family stays folded and the counts follow.
    b.clock.advance(2000);
    await b.dispatch('k5', { parent: 'p', title: 'Draft the release notes' });
    await page.waitForFunction(() => [...document.querySelectorAll('button[aria-expanded]')].find((b) => b.textContent.includes('Family: Optimus Lead'))?.textContent.includes('5 subagents'), null, { timeout: 15000 }).catch(() => {});
    const live = await snap();
    check(`${where}: a live refresh keeps it folded and updates the counts`, live.expanded === 'false' && live.rows === 0 && live.label.includes('5 subagents, 2 waiting'), JSON.stringify(live));
    // Scroll: fold a lower family; the list keeps its place and the header stays in view.
    const scroller = page.locator('.op-queue-list').first();
    const sc = () => scroller.evaluate((ul) => { let e = ul; while (e && !(e.scrollHeight > e.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(e).overflowY))) e = e.parentElement; return e ? { top: Math.round(e.scrollTop), canScroll: true } : { top: 0, canScroll: false }; });
    await scroller.evaluate((ul) => { let e = ul; while (e && !(e.scrollHeight > e.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(e).overflowY))) e = e.parentElement; if (e) e.scrollTop = 220; });
    const before = await sc();
    const lower = page.getByRole('button', { name: /^Family: Side project 4/ });
    await lower.scrollIntoViewIfNeeded();
    const beforeFold = await sc();
    const topBefore = await lower.evaluate((e) => Math.round(e.getBoundingClientRect().top));
    await lower.click();
    await page.waitForTimeout(200);
    const afterFold = await sc();
    const topAfter = await lower.evaluate((e) => Math.round(e.getBoundingClientRect().top));
    const inView = await lower.evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; });
    check(`${where}: folding a lower family keeps the list where it was and its header in view`, before.canScroll && inView && Math.abs(afterFold.top - beforeFold.top) <= 1 && Math.abs(topAfter - topBefore) <= 2, JSON.stringify({ beforeFold, afterFold, topBefore, topAfter, inView }));
    await lower.click();
    // Re-expand the first family from the keyboard: all rows back, the selection kept, focus stays on the header.
    await toggle.scrollIntoViewIfNeeded();
    await toggle.focus();
    await page.keyboard.press('Space');
    await page.waitForTimeout(300);
    const again = await snap();
    check(`${where}: Space re-expands to all 6 rows`, again.expanded === 'true' && again.rows === 6, JSON.stringify(again));
    check(`${where}: focus stays on the header after re-expanding`, await toggle.evaluate((e) => e === document.activeElement));
    check(`${where}: the waiting subagents show in the expanded family`, (await page.locator('li.op-family').filter({ hasText: 'Family: Optimus Lead' }).locator('.op-thread-row').filter({ hasText: 'Waiting' }).count()) >= 2);
    if (renders) await page.screenshot({ path: `${renders}/${theme}-3-reexpanded.png` });
    check(`${where}: no page errors`, errors.length === 0, errors.join(' | '));
    await page.close();
  }
  // A phone-width panel: a waiting subagent of a FOLDED family is opened (as See details does), and Back to the list lands on that family's header.
  for (const theme of ['light', 'dark']) {
    const b = await fleet();
    void b;
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: theme });
    await phone.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads&theme=${theme}`);
    await phone.evaluate(() => localStorage.setItem('optimus.threads.folded', JSON.stringify(['p'])));
    await phone.goto(`http://127.0.0.1:${port}/test/e2e/live/index.html?path=threads/k3&theme=${theme}`);
    const head = phone.getByRole('button', { name: /^Family: Optimus Lead/ });
    await head.waitFor();
    check(`phone ${theme}: the family is folded and the opened subagent has no row in the list`, (await head.getAttribute('aria-expanded')) === 'false' && (await phone.locator('[data-thread-row="k3"]').count()) === 0);
    if (renders) await phone.screenshot({ path: `${renders}/${theme}-4-phone-opened.png` });
    await phone.getByRole('button', { name: '← Back to the list' }).click();
    check(`phone ${theme}: Back to the list puts focus on the folded family's header`, await head.evaluate((e) => e === document.activeElement), await phone.evaluate(() => `${document.activeElement?.tagName} ${document.activeElement?.textContent?.slice(0, 30)}`));
    await phone.close();
  }
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : ` :: ${r.detail}`}`);
console.log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
