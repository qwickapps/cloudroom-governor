// The structured changelog: the source of truth for What's New. Pure functions, no DOM.

export type HighlightKind = 'new' | 'improved' | 'fixed' | 'changed';
export const KINDS: readonly HighlightKind[] = ['new', 'improved', 'fixed', 'changed'];

export interface Highlight {
  kind: HighlightKind;
  title: string;
  body?: string;
}

export interface ChangelogEntry {
  version: string;
  /** ISO date (YYYY-MM-DD) the version was released. */
  date: string;
  highlights: Highlight[];
}

export interface Changelog {
  plugin: string;
  /** Newest first. */
  entries: ChangelogEntry[];
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isSemver(v: string): boolean {
  return SEMVER.test(v);
}

/** Negative when a < b. Pre-releases sort before their release; invalid versions sort first. */
export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(a);
  const y = SEMVER.exec(b);
  if (!x || !y) return x ? 1 : y ? -1 : a.localeCompare(b);
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d;
  }
  if (x[4] === y[4]) return 0;
  if (!x[4]) return 1;
  if (!y[4]) return -1;
  return x[4]!.localeCompare(y[4]!, 'en', { numeric: true });
}

export function validDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export interface ParseResult {
  changelog: Changelog | null;
  errors: string[];
}

/** Validates an unknown value (parsed JSON) and returns it sorted newest first, or every problem found. */
export function parseChangelog(raw: unknown): ParseResult {
  const errors: string[] = [];
  const o = raw as { plugin?: unknown; entries?: unknown } | null;
  if (!o || typeof o !== 'object') return { changelog: null, errors: ['the changelog must be an object with "plugin" and "entries"'] };
  if (typeof o.plugin !== 'string' || !o.plugin.trim()) errors.push('"plugin" must be the plugin id');
  if (!Array.isArray(o.entries)) return { changelog: null, errors: [...errors, '"entries" must be a list'] };
  const entries: ChangelogEntry[] = [];
  const seen = new Set<string>();
  o.entries.forEach((e: unknown, i: number) => {
    const at = `entries[${i}]`;
    const x = e as Partial<ChangelogEntry> | null;
    if (!x || typeof x !== 'object') return void errors.push(`${at} must be an object`);
    if (typeof x.version !== 'string' || !isSemver(x.version)) return void errors.push(`${at}.version "${String(x.version)}" is not a version like 1.2.3`);
    if (seen.has(x.version)) errors.push(`${at}: version ${x.version} appears twice`);
    seen.add(x.version);
    if (typeof x.date !== 'string' || !validDate(x.date)) errors.push(`${at} (${x.version}): date "${String(x.date)}" must be a real YYYY-MM-DD date`);
    const hs = x.highlights;
    if (!Array.isArray(hs) || hs.length === 0) errors.push(`${at} (${x.version}): needs at least one highlight`);
    const highlights: Highlight[] = [];
    (Array.isArray(hs) ? hs : []).forEach((h: unknown, j: number) => {
      const y = h as Partial<Highlight> | null;
      if (!y || typeof y.title !== 'string' || !y.title.trim()) return void errors.push(`${at}.highlights[${j}] (${x.version}) needs a title`);
      if (!KINDS.includes(y.kind as HighlightKind)) return void errors.push(`${at}.highlights[${j}] (${x.version}): kind "${String(y.kind)}" must be one of ${KINDS.join(', ')}`);
      if (y.body !== undefined && typeof y.body !== 'string') errors.push(`${at}.highlights[${j}] (${x.version}): body must be text`);
      highlights.push({ kind: y.kind as HighlightKind, title: y.title.trim(), ...(typeof y.body === 'string' && y.body.trim() ? { body: y.body.trim() } : {}) });
    });
    entries.push({ version: x.version, date: typeof x.date === 'string' ? x.date : '', highlights });
  });
  if (errors.length) return { changelog: null, errors };
  entries.sort((a, b) => compareVersions(b.version, a.version));
  return { changelog: { plugin: (o.plugin as string).trim(), entries }, errors };
}

export function entryFor(changelog: Changelog, version: string): ChangelogEntry | undefined {
  return changelog.entries.find((e) => e.version === version);
}

/** Every entry up to and including `version`, newest first: what a person who installed `version` may read. */
export function historyUpTo(changelog: Changelog, version: string): ChangelogEntry[] {
  return changelog.entries.filter((e) => compareVersions(e.version, version) <= 0);
}
