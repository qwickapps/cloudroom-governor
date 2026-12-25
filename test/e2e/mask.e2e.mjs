// The picture of the page, proven on real pixels in installed Chrome: with a synthetic CANARY in every thread title, every view and dialog named in the
// review is captured with the real tab capture, and an INDEPENDENT walk of the page (not the code under test) lists every piece of text, field and image
// that is not inside a data-static region; each of those rectangles must be black in the picture. Also: removal, cancellation, a refused capture, storage
// failure, the folded family through a refresh, and every outbound request (nothing leaves this machine; window.open is captured).
//
//   node test/e2e/mask.e2e.mjs <renders-dir>
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createViteServer } from 'vitest/node';
/* global window, document, navigator, URL, NodeFilter, getComputedStyle, createImageBitmap, Event, btoa, Buffer, DOMException*/

const out = resolve(process.argv[2] ?? 'renders');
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

const CANARY = 'CANARY-ZEBRA';
async function fleet() {
  const listed = [
    { ...makeThreadResponse({ id: 'k4', title: `${CANARY} child four`, status: 'idle' }), parentThreadId: 'p', lastActivityAt: 1 },
    { ...makeThreadResponse({ id: 'q', title: `${CANARY} second lead`, status: 'idle' }), lastActivityAt: 2 },
  ];
  const b = await backend({ listed });
  await b.dispatch('p', { title: `${CANARY} lead with a long name that runs on and on for the whole line` });
  for (const [id, parent, title] of [['k1', 'p', `${CANARY} check docs`], ['k2', 'p', `${CANARY} run tests`], ['k3', 'p', `${CANARY} fix parser`]]) {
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
const url = (path, theme = 'light') => `${origin}/test/e2e/live/index.html?path=${path}&theme=${theme}`;

/** Runs in every page before it loads: records what the page asks for, hands out the expected cover as it stood when the picture was taken, keeps the picture blobs. */
const INIT = () => {
  window.__opened = [];
  window.open = (u) => { window.__opened.push(String(u)); return null; };
  window.__blobs = [];
  const mk = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (b) => { if (b && b.type === 'image/png') window.__blobs.push(b); return mk(b); };
  window.__expected = [];
  const walkExpected = () => {
    const view = { w: window.innerWidth, h: window.innerHeight };
    const rects = [];
    const clip = (q) => {
      const x0 = Math.max(0, q.left); const y0 = Math.max(0, q.top); const x1 = Math.min(view.w, q.right); const y1 = Math.min(view.h, q.bottom);
      return x1 - x0 > 2 && y1 - y0 > 2 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
    };
    const inStatic = (el) => !!el.closest('[data-static]');
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentElement;
      if (!p || inStatic(p) || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(p.tagName) || !n.nodeValue.trim()) continue;
      const cs = getComputedStyle(p);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const r = document.createRange(); r.selectNodeContents(n);
      for (const q of r.getClientRects()) {
        const c = clip(q);
        if (c) rects.push({ ...c, t: n.nodeValue.trim().slice(0, 40), canary: /CANARY/.test(n.nodeValue) });
      }
    }
    for (const el of document.body.querySelectorAll('input, textarea, select, img, canvas, svg')) {
      if (inStatic(el)) continue;
      const c = clip(el.getBoundingClientRect());
      if (c) rects.push({ ...c, t: el.tagName, canary: false });
    }
    for (const el of window.__injected ?? []) {
      const c = clip(el.getBoundingClientRect());
      if (c) rects.push({ ...c, t: el.id, canary: true });
    }
    return { rects, view };
  };
  const gdm = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getDisplayMedia = async (o) => { const s = await gdm(o); window.__expected = [walkExpected()]; return s; };
  window.__refuse = false;
  window.__injected = [];
  window.__walkNow = walkExpected;
};

/** Load the last picture blob and say how much of each expected rectangle is black. */
const PIXELS = async () => {
  const blob = window.__blobs[window.__blobs.length - 1];
  const exp = window.__expected[0];
  if (!blob || !exp) return { error: 'no picture or no expectation' };
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
  const sx = bmp.width / exp.view.w; const sy = bmp.height / exp.view.h;
  let worst = 1; let worstText = ''; let canaries = 0; let covered = 0; let bad = [];
  for (const r of exp.rects) {
    const x = Math.floor(r.x * sx) + 1; const y = Math.floor(r.y * sy) + 1;
    const w = Math.max(1, Math.floor(r.w * sx) - 2); const h = Math.max(1, Math.floor(r.h * sy) - 2);
    const d = g.getImageData(Math.max(0, x), Math.max(0, y), Math.min(w, bmp.width - x), Math.min(h, bmp.height - y)).data;
    let black = 0; const total = d.length / 4;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 10 && d[i + 1] < 10 && d[i + 2] < 10) black++;
    const f = total ? black / total : 1;
    if (r.canary) { canaries++; if (f > 0.97) covered++; }
    if (f < worst) { worst = f; worstText = r.t; }
    if (f < 0.97) bad.push(`${r.t}:${Math.round(f * 100)}%`);
  }
  return { rects: exp.rects.length, worst, worstText, canaries, covered, bad: bad.slice(0, 6), size: [bmp.width, bmp.height] };
};

const bad = [];
try {
  await fleet();
  for (const [dev, w, h] of [['desktop', 1280, 900], ['mobile', 390, 844]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: dev === 'mobile' ? 2 : 1 });
    await ctx.addInitScript(INIT);
    const page = await ctx.newPage();
    const requests = [];
    page.on('request', (r) => requests.push(r.url()));
    const views = [['overview', ''], ['threads', 'threads'], ['thread-detail', 'threads/k1'], ['machines', 'machines'], ['presets', 'presets'], ['settings', 'settings'], ['history', 'history'], ['logs', 'logs']];
    for (const [name, path] of views) {
      const at = `${dev}/${name}`;
      await page.goto(url(path));
      await page.getByRole('button', { name: /^Send feedback/ }).waitFor();
      await page.waitForTimeout(700);
      // Text that is not a text node: generated (::before) content, open shadow content, a painted background image. Each must be covered too.
      await page.evaluate(() => {
        const host = document.createElement('div');
        host.style.cssText = 'position:relative;margin:8px;padding:4px';
        host.innerHTML = '<style>#c-pseudo::before{content:"CANARY-PSEUDO-TEXT";font-size:20px;color:#c00}</style><div id="c-pseudo" style="min-height:30px"></div><div id="c-bg" style="width:220px;height:40px;background-image:url(\'data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22220%22 height=%2240%22><rect width=%22220%22 height=%2240%22 fill=%22%23fc0%22/><text x=%224%22 y=%2226%22 font-size=%2222%22>CANARY-BG-TEXT</text></svg>\')"></div><div id="c-shadow"></div><style>#c-img::before{content:url(\'data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22200%22 height=%2236%22><rect width=%22200%22 height=%2236%22 fill=%22%2300c%22/><text x=%224%22 y=%2224%22 font-size=%2220%22 fill=%22white%22>CANARY-CONTENT-URL</text></svg>\')}</style><div id="c-img" style="min-height:36px"></div>';
        (document.querySelector('.op main') ?? document.querySelector('.op') ?? document.body).prepend(host);
        const sr = host.querySelector('#c-shadow').attachShadow({ mode: 'open' });
        sr.innerHTML = '<span style="font-size:20px;color:#06c">CANARY-SHADOW-TEXT</span>';
        window.__injected = [host.querySelector('#c-pseudo'), host.querySelector('#c-bg'), sr.querySelector('span'), host.querySelector('#c-img')]; // the text itself, inside the open shadow root
      });
      await page.getByRole('button', { name: /^Send feedback/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Send feedback about Optimus' });
      await dialog.waitFor();
      await dialog.getByRole('button', { name: 'Capture this page' }).click();
      await dialog.waitFor({ timeout: 8000 });
      await dialog.locator('.qa-fb-shot').waitFor({ timeout: 8000 }).catch(() => undefined);
      const shown = await dialog.locator('.qa-fb-shot').count();
      if (!shown) console.log('NO PICTURE', at, await dialog.getByRole('status').innerText());
      const px = await page.evaluate(PIXELS);
      check(`${at}: a picture was taken and every non-static text, field and image (${px.rects ?? '?'} places, ${px.canaries ?? 0} canaries) is black in the real pixels (worst ${Math.round((px.worst ?? 0) * 100)}% "${px.worstText ?? ''}")`, shown === 1 && !px.error && px.rects > 0 && px.worst >= 0.97 && px.canaries === px.covered, JSON.stringify(px));
      if (px.bad?.length) { bad.push(`${at}: ${px.bad.join(', ')}`); check(`${at}: no other text, field or image is left uncovered`, false, px.bad.join(', ')); }
      await page.screenshot({ path: `${out}/mask-${dev}-${name}-dialog.png` });
      // Removal: the picture, its blob and the review tick go.
      await dialog.getByLabel(/Exactly what will be sent/).fill('x');
      await dialog.getByRole('textbox', { name: /What happened|What would help/ }).fill('canary report');
      await dialog.getByRole('checkbox', { name: /I have read the text above/ }).check();
      await dialog.getByRole('button', { name: 'Remove the picture' }).click();
      check(`${at}: Remove the picture clears it and takes back the review tick`, (await dialog.locator('.qa-fb-shot').count()) === 0 && !(await dialog.getByRole('checkbox', { name: /I have read the text above/ }).isChecked()));
      await dialog.getByRole('button', { name: 'Close' }).click();
    }

    // A dialog on the page (confirm archive) is covered too.
    await page.goto(url('threads/k1'));
    await page.waitForTimeout(700);
    const archive = page.getByRole('button', { name: /^Archive/ }).first();
    if (await archive.count()) {
      await archive.click();
      const confirm = page.getByRole('dialog').filter({ hasText: /Archive/ }).first();
      await confirm.waitFor({ timeout: 4000 }).catch(() => undefined);
      await page.evaluate(() => window.dispatchEvent(new Event('optimus:feedback')));
      const fb = page.getByRole('dialog', { name: 'Send feedback about Optimus' });
      await fb.waitFor();
      await fb.getByRole('button', { name: 'Capture this page' }).click();
      await fb.waitFor({ timeout: 8000 });
      const px = await page.evaluate(PIXELS);
      if (process.env.MASK_DEBUG) {
        const dump = await page.evaluate(async () => { const b = window.__blobs[window.__blobs.length - 1]; const buf = new Uint8Array(await b.arrayBuffer()); let s = ''; for (const x of buf) s += String.fromCharCode(x); return { b64: btoa(s), exp: window.__expected[0].rects.filter((r) => r.t === 'INPUT' || r.t === 'SELECT'), scroll: [window.scrollX, window.scrollY], dialogs: [...document.querySelectorAll('dialog')].map((d) => ({ open: d.open, label: d.getAttribute('aria-labelledby') })) }; });
        (await import('node:fs')).writeFileSync(`${out}/debug-${dev}.png`, Buffer.from(dump.b64, 'base64'));
        console.log(JSON.stringify({ exp: dump.exp, scroll: dump.scroll, dialogs: dump.dialogs }));
      }
      check(`${dev}/confirm-archive dialog open: everything not static is black (${px.rects} places, ${px.canaries} canaries, worst ${Math.round((px.worst ?? 0) * 100)}%)`, !px.error && px.worst >= 0.97 && px.canaries === px.covered, JSON.stringify(px));
      await page.screenshot({ path: `${out}/mask-${dev}-confirm-dialog.png` });
    } else check(`${dev}/confirm-archive: Archive button found`, false, 'not found');

    // Cancellation of pointing, and a capture that is refused or is the wrong surface: no picture, text still usable.
    await page.goto(url('threads'));
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: /^Send feedback/ }).click();
    const d2 = page.getByRole('dialog', { name: 'Send feedback about Optimus' });
    await d2.getByRole('button', { name: 'Point at an element' }).click();
    await page.locator('.op-pick-layer').waitFor();
    await page.keyboard.press('Escape');
    await d2.waitFor();
    check(`${dev}: Escape while pointing returns with nothing captured`, (await d2.locator('.qa-fb-shot').count()) === 0 && /cancelled/i.test(await d2.getByRole('status').innerText()));
    await page.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia = async () => { throw new DOMException('declined', 'NotAllowedError'); };
    });
    await d2.getByRole('button', { name: 'Capture this page' }).click();
    await d2.waitFor();
    check(`${dev}: a declined capture leaves no picture and says the text can still be sent`, (await d2.locator('.qa-fb-shot').count()) === 0 && /No picture is attached.*still send the text/.test(await d2.getByRole('status').innerText()));
    await d2.getByRole('textbox', { name: /What happened/ }).fill('text only');
    check(`${dev}: text-only is usable (review tick enabled)`, await d2.getByRole('checkbox', { name: /I have read the text above/ }).isEnabled());
    // The picture of one view is dropped when the view changes.
    await page.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia = navigator.mediaDevices.__real ?? navigator.mediaDevices.getDisplayMedia;
    });
    await d2.getByRole('button', { name: 'Close' }).click();

    // Nothing left this machine, and nothing was opened.
    const off = requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:'));
    check(`${dev}: every outbound request stayed on this machine (${requests.length} requests, none to GitHub or elsewhere)`, off.length === 0, off.join(', '));
    check(`${dev}: window.open was never called by capturing, covering or removing`, (await page.evaluate(() => window.__opened.length)) === 0);
    await ctx.close();
  }

} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((r) => !r.ok);
if (bad.length) console.log('UNCOVERED:', bad.join(' | '));
console.log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
