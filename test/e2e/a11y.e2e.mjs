// Real-browser accessibility audit (WCAG 2.1 A and AA, colour contrast included), run in CI.
//
// The page tests render every Optimus page, light and dark, and save each with its styles when
// A11Y_SNAPSHOT_DIR is set (test/app/pages.test.tsx). This opens each saved page in Chromium,
// where layout and colours are real, and runs axe on it. jsdom can't check contrast; this can.
//
//   A11Y_SNAPSHOT_DIR=.a11y npx vitest run test/app/pages.test.tsx -t accessibility
//   npx playwright install chromium    # once
//   node test/e2e/a11y.e2e.mjs .a11y
import { mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
/* global window, document */

const dir = resolve(process.argv[2] ?? '.a11y');
const pages = readdirSync(dir).filter((f) => f.endsWith('.html')).sort();
if (!pages.length) {
  console.error(`No saved pages in ${dir}. Run the page tests with A11Y_SNAPSHOT_DIR=${dir} first.`);
  process.exit(1);
}
const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');

const browser = await chromium.launch(process.env.A11Y_BROWSER_CHANNEL ? { channel: process.env.A11Y_BROWSER_CHANNEL } : {});
let failed = 0;
for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  const page = await browser.newPage({ viewport });
  for (const file of pages) {
    await page.goto(pathToFileURL(`${dir}/${file}`).href);
    await page.addScriptTag({ path: axePath });
    const violations = await page.evaluate(async () => {
      const r = await window.axe.run(document.querySelector('.op') ?? document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      });
      return r.violations.map((v) => ({ id: v.id, help: v.help, nodes: v.nodes.slice(0, 5).map((n) => `${n.target.join(' ')}: ${n.failureSummary?.split('\n').slice(1).join(' ')}`) }));
    });
    // Screenshots for a look at the pages (CI keeps them as the page-screens artifact).
    if (process.env.A11Y_SHOTS_DIR) {
      mkdirSync(process.env.A11Y_SHOTS_DIR, { recursive: true });
      await page.screenshot({ path: `${process.env.A11Y_SHOTS_DIR}/${file.replace(/\.html$/, '')}-${viewport.width}.png`, fullPage: true });
    }
    const where = `${file} at ${viewport.width}px`;
    if (violations.length) {
      failed++;
      console.error(`✗ ${where}`);
      for (const v of violations) console.error(`  ${v.id}: ${v.help}\n    ${v.nodes.join('\n    ')}`);
    } else console.log(`✓ ${where}`);
  }
  await page.close();
}
await browser.close();
if (failed) {
  console.error(`\n${failed} page(s) fail WCAG 2.1 AA.`);
  process.exit(1);
}
console.log(`\nAll ${pages.length} pages pass WCAG 2.1 AA at both widths.`);
