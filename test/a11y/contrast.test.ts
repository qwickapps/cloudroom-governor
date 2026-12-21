// Raaj, Dec 19: "Poor contrast ratio! how come you are not checking these things?" Every text and
// icon colour Optimus uses is a theme token, so this checks each pairing the pages draw, in light
// and dark, against WCAG 2.1 AA: 4.5:1 for text, 3:1 for icons, borders of controls and large text.
// The real-browser check (test/e2e/a11y.e2e.mjs, axe in Chromium) catches what tokens can't.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../../app.css', import.meta.url), 'utf8');

/** The custom properties in one rule block, e.g. `.op {` or `.op[data-op-theme='dark'] {`. */
function tokens(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block in app.css`);
  const body = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/--op-([a-z0-9-]+):\s*([^;]+);/gi)].map((m) => [m[1]!, m[2]!.trim()]));
}

const THEMES = { light: tokens('.op'), dark: { ...tokens('.op'), ...tokens(".op[data-op-theme='dark']") } };

function rgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h.slice(0, 6);
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

/** [foreground token, background tokens, minimum ratio, what it is] */
const TEXT = 4.5;
const UI = 3;
const PAIRS: [string, string[], number, string][] = [
  ['ink', ['bg', 'surface', 'chip', 'accent-bg'], TEXT, 'body text'],
  ['ink2', ['bg', 'surface', 'chip'], TEXT, 'secondary text, tabs and provider marks'],
  ['ink3', ['bg', 'surface', 'chip'], TEXT, 'muted text, hints and tags'],
  ['accent', ['bg', 'surface'], TEXT, 'links'],
  ['accent-ink', ['accent-bg', 'surface'], TEXT, 'selected items'],
  ['on-accent', ['accent'], TEXT, 'primary buttons'],
  ['ok', ['ok-bg', 'surface'], TEXT, 'good-news text'],
  ['warn', ['warn-bg', 'surface'], TEXT, 'warnings'],
  ['bad', ['bad-bg', 'surface'], TEXT, 'errors'],
  ['on-bad', ['bad'], TEXT, 'danger buttons'],
  ['hero-ink', ['hero'], TEXT, 'the selected thread title'],
  ['hero-ink2', ['hero'], TEXT, 'the selected thread reason'],
  ['hero-accent', ['hero'], TEXT, 'the selected thread label and focus ring'],
  ['ok-dot', ['surface'], UI, 'status dots'],
  ['field', ['surface', 'bg'], UI, 'borders of inputs and selects'],
  ['pace', ['surface'], UI, 'the pace line on usage bars'],
];

describe('colour contrast (WCAG 2.1 AA)', () => {
  for (const [theme, t] of Object.entries(THEMES)) {
    for (const [fg, bgs, min, what] of PAIRS) {
      for (const bg of bgs) {
        it(`${theme}: ${fg} on ${bg} (${what}) is at least ${min}:1`, () => {
          expect(t[fg], `--op-${fg}`).toMatch(/^#/);
          expect(t[bg], `--op-${bg}`).toMatch(/^#/);
          expect(Math.round(contrast(t[fg]!, t[bg]!) * 100) / 100).toBeGreaterThanOrEqual(min);
        });
      }
    }
  }

  it('draws no text in a fixed colour outside the theme tokens', () => {
    // A colour written straight into a rule skips both themes; only the token blocks may hold them.
    const blocks = css.replace(/\.op(\[data-op-theme='dark'\])? \{[^}]*\}/g, '');
    const fixed = [...blocks.matchAll(/(?:^|[;{\s])color:\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\)|white|black)/gim)].map((m) => m[1]);
    expect(fixed).toEqual([]);
  });
});
