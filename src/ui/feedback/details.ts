// The details the feedback form fills in, each one a line the person can leave out. Everything here is coarse and safe by construction: it is built from
// the version, the browser's name, the screen size class and the page's own published facts. Anything that looks like a secret is dropped, and a
// line is cut to a short length, so a stray value cannot ride along.
import { findSecrets } from '../../vendor/shared-plugin/feedback/draft.js';
import type { FeedbackContext } from './context.js';

export interface DetailItem {
  id: string;
  label: string;
  text: string;
}

export interface EnvFacts {
  version: string;
  browser?: string;
  system?: string;
  /** phone, tablet or desktop, from the page's layout class. */
  layout?: string;
  viewport?: { width: number; height: number };
  theme?: 'light' | 'dark';
}

const MAX = 120;

/** One line, no control characters, cut short, and nothing that looks like a key or password. */
export function safeLine(text: string): string | null {
  const one = [...text].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c)).join('').replace(/\s+/g, ' ').trim().slice(0, MAX);
  if (!one || findSecrets(one).length) return null;
  return one;
}

const bucket = (n: number) => `${Math.round(n / 50) * 50}`; // 1283 -> 1300: not an exact device fingerprint

export function buildDetails(ctx: FeedbackContext, env: EnvFacts, selected: string | null): DetailItem[] {
  const out: DetailItem[] = [];
  const add = (id: string, label: string, text: string | null | undefined) => {
    const t = text ? safeLine(text) : null;
    if (t) out.push({ id, label, text: t });
  };
  add('version', 'Optimus version', `Optimus ${env.version}`);
  add('view', 'The page you are on', `View: ${ctx.view}`);
  // Each filter on its own: one that looks like a secret is dropped, the safe ones stay.
  const filters = ctx.filters.filter((f) => safeLine(f) !== null);
  if (filters.length) add('filters', 'Filters that are on', `Filters: ${filters.join('; ')}`);
  add('browser', 'Browser and system', [env.browser, env.system].filter(Boolean).join(' on ') || null);
  const display = [env.layout ? `${env.layout} layout` : null, env.viewport ? `about ${bucket(env.viewport.width)}×${bucket(env.viewport.height)}` : null, env.theme ? `${env.theme} theme` : null].filter(Boolean).join(', ');
  add('display', 'Screen size and theme', display ? `Display: ${display}` : null);
  if (ctx.notes.length) add('counts', 'Counts on the page (no names)', `Page: ${ctx.notes.join('; ')}`);
  if (selected) add('element', 'The element you pointed at (no text)', `Element: ${selected}`);
  return out;
}

/** The section that goes into the report. */
export function detailsBlock(items: DetailItem[], left: ReadonlySet<string>): string {
  const rows = items.filter((i) => !left.has(i.id)).map((i) => `- ${i.text}`);
  return rows.length ? `### Details you chose to include\n\n${rows.join('\n')}\n` : '';
}
