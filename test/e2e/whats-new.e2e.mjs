// WHATS_NEW_SNAPSHOT=/tmp/whats-new.html npm test -- --maxWorkers=2
// node test/e2e/whats-new.e2e.mjs /tmp/whats-new.html
/* global getComputedStyle */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
const browser = await chromium.launch(process.env.WHATS_NEW_BROWSER ? { executablePath: process.env.WHATS_NEW_BROWSER } : { channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(pathToFileURL(resolve(process.argv[2])).href);
  const titles = await page.locator('.qa-wn-head').evaluateAll(elements => elements.map(el => {
    const style = getComputedStyle(el);
    return { title: el.textContent, height: el.getBoundingClientRect().height, max: 2 * parseFloat(style.lineHeight) };
  }));
  assert(titles.length > 0);
  for (const title of titles) assert(title.height > 0 && title.height <= title.max + 1, JSON.stringify(title));
  console.log(`390px Chrome: ${titles.length} highlight titles fit within two visible lines.`);
} finally { await browser.close(); }
