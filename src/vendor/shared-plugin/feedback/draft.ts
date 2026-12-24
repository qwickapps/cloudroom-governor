// A feedback draft and everything derived from it. Pure functions: nothing here reads the page, the network or any plugin data. The
// user types the draft; the only other fields are the plugin name and version, and (if they leave it ticked) coarse browser and system names.

export type FeedbackKind = 'bug' | 'feature';

export interface Environment {
  plugin: string;
  version: string;
  /** Coarse, e.g. "Chrome 142". Never the full user-agent string. */
  browser?: string;
  /** Coarse, e.g. "macOS". */
  system?: string;
}

export interface FeedbackDraft {
  kind: FeedbackKind;
  title: string;
  /** What happened, or what would help. */
  summary: string;
  /** Bugs: how to see it. */
  steps?: string;
  expected?: string;
  actual?: string;
  /** The user ticked "this contains private details": it never goes into a public issue. */
  sensitive: boolean;
  includeEnvironment: boolean;
  environment: Environment;
}

/** "Chrome 142 on macOS" from a user-agent string, as coarse as possible: no build numbers, no device, no language. */
export function coarseEnvironment(ua: string): { browser?: string; system?: string } {
  const out: { browser?: string; system?: string } = {};
  // Edge and the iOS browsers carry "Chrome" or "Safari" too, so they are named first.
  const b = /(Edg|FxiOS|CriOS|Firefox|Chrome|Version)\/(\d+)/.exec(ua);
  if (b) out.browser = `${b[1] === 'Edg' ? 'Edge' : b[1] === 'Version' ? 'Safari' : b[1] === 'FxiOS' ? 'Firefox' : b[1] === 'CriOS' ? 'Chrome' : b[1]} ${b[2]}`;
  const edge = /Edg\/(\d+)/.exec(ua);
  if (edge) out.browser = `Edge ${edge[1]}`;
  // An iPhone or iPad user-agent also says "like Mac OS X", so iOS is tested before macOS.
  out.system = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : undefined;
  if (!out.system) delete out.system;
  return out;
}

export function blankDraft(environment: Environment, kind: FeedbackKind = 'bug'): FeedbackDraft {
  return { kind, title: '', summary: '', sensitive: false, includeEnvironment: true, environment };
}

const heading = (s: string) => `### ${s}\n\n`;

/** The text that is sent, exactly as the preview shows it. The user can edit this text before anything leaves. */
export function renderMarkdown(d: FeedbackDraft): string {
  let out = '';
  out += heading(d.kind === 'bug' ? 'What happened' : 'What would help');
  out += `${d.summary.trim() || '_(not filled in)_'}\n\n`;
  if (d.kind === 'bug') {
    if (d.steps?.trim()) out += heading('Steps to see it') + `${d.steps.trim()}\n\n`;
    if (d.expected?.trim()) out += heading('Expected') + `${d.expected.trim()}\n\n`;
    if (d.actual?.trim()) out += heading('Actual') + `${d.actual.trim()}\n\n`;
  }
  if (d.includeEnvironment) {
    out += environmentBlock(d.environment);
  }
  return `${out.trimEnd()}\n`;
}

/** The title as sent: the issue title or the email subject. It is part of what is previewed, scanned and copied. */
export function renderTitle(d: FeedbackDraft): string {
  return d.title.trim() || (d.kind === 'bug' ? 'Bug report' : 'Feature request');
}

/** Everything that leaves with a copy or download: the title, then the text. */
export function renderFull(d: FeedbackDraft, body: string): string {
  return `# ${renderTitle(d)}\n\n${body}`;
}

/** The details section, as renderMarkdown writes it, so unticking "include" can take it out of text that was edited by hand. */
export function environmentBlock(e: Environment): string {
  const rows = [`- ${e.plugin} ${e.version}`, e.browser ? `- Browser: ${e.browser}` : null, e.system ? `- System: ${e.system}` : null].filter(Boolean);
  return heading('Details you chose to include') + `${rows.join('\n')}\n\n`;
}

/**
 * The text without its details section, wherever that section stands and whatever follows it: it is cut by its heading and list, not by the exact
 * blank lines `renderMarkdown` leaves, so text edited by hand loses it too.
 */
export function withoutEnvironment(text: string, e: Environment): string {
  const block = environmentBlock(e).trimEnd();
  const i = text.indexOf(block);
  if (i < 0) return text;
  const before = text.slice(0, i);
  const after = text.slice(i + block.length);
  return after.trim() === '' ? `${before.trimEnd()}\n` : `${before}${after}`.replace(/\n{3,}/g, '\n\n');
}

export interface Destination {
  kind: 'github' | 'private' | 'copy-only';
  /** Where the user is sent to submit (a prefilled page), when there is one. */
  url?: string;
  /** The text was cut to fit a link: the full text is what Copy and Download give. */
  truncated?: boolean;
  note: string;
}

export interface DestinationConfig {
  /** "owner/repo" for public issues. */
  repo?: string;
  /** An address for anything sensitive, e.g. security reports. */
  privateContact?: string;
  labels?: { bug?: string; feature?: string };
}

const GITHUB_URL_LIMIT = 7_000; // GitHub rejects very long query strings; keep well inside it.
const MAILTO_LIMIT = 1_800;

/** The first n UTF-16 units, never ending inside a surrogate pair (encodeURIComponent throws on a lone half). */
function head(text: string, n: number): string {
  const code = n > 0 ? text.charCodeAt(n - 1) : 0;
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

function fit(base: string, text: string, limit: number): { text: string; truncated: boolean } {
  const room = Math.max(0, limit - base.length);
  if (encodeURIComponent(text).length <= room) return { text, truncated: false };
  const note = '\n\n_(Cut to fit the link: the rest of the report is not included here.)_';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encodeURIComponent(head(text, mid) + note).length <= room) lo = mid;
    else hi = mid - 1;
  }
  return { text: head(text, lo) + note, truncated: true };
}

/** Where this draft goes. Sensitive drafts never go to a public issue; with no private contact they stay copy-only. */
export function destinationFor(d: FeedbackDraft, body: string, cfg: DestinationConfig): Destination {
  const title = renderTitle(d);
  if (d.sensitive) {
    if (!cfg.privateContact) return { kind: 'copy-only', note: 'This has private details and no private contact is set up, so it is not offered for a public issue. Copy or download it and send it yourself.' };
    const base = `mailto:${cfg.privateContact}?subject=${encodeURIComponent(`[${d.environment.plugin}] ${title}`)}&body=`;
    const f = fit(base, body, MAILTO_LIMIT);
    return { kind: 'private', url: base + encodeURIComponent(f.text), truncated: f.truncated, note: `Opens your email program with a draft to ${cfg.privateContact}. You send it yourself.` };
  }
  if (!cfg.repo) return { kind: 'copy-only', note: 'Copy or download this and send it where you report problems.' };
  const label = d.kind === 'bug' ? (cfg.labels?.bug ?? 'bug') : (cfg.labels?.feature ?? 'enhancement');
  const base = `https://github.com/${cfg.repo}/issues/new?labels=${encodeURIComponent(label)}&title=${encodeURIComponent(title)}&body=`;
  const f = fit(base, body, GITHUB_URL_LIMIT);
  return { kind: 'github', url: base + encodeURIComponent(f.text), truncated: f.truncated, note: 'Opening this page sends the title and text above to GitHub, in the link, as soon as it loads (even before you sign in). It is posted publicly only when you press Submit there, and you need a GitHub account for that. Copy or Download send nothing.' };
}

/** Likely secrets in text the user is about to share, so the preview can warn. Matches are a hint, never a guarantee. */
export function findSecrets(text: string): { kind: string; match: string }[] {
  const rules: [string, RegExp][] = [
    ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
    ['API key', /\b(?:(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g],
    ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
    ['password in a link', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/gi],
    ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/g],
    ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
    ['Bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g],
    // A name that ends in a secret word (OPENAI_API_KEY=, DB_PASSWORD=, client_secret=) or a JSON key ("password": "x").
    ['password or secret assignment', /(?:[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)|"(?:password|passwd|secret|token|api[_-]?key)")\s*[=:]\s*"?[^\s",}]{3,}/gi],
    ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
    ['email address', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ];
  const found: { kind: string; match: string }[] = [];
  for (const [kind, re] of rules) for (const m of text.matchAll(re)) found.push({ kind, match: m[0] });
  return found;
}
