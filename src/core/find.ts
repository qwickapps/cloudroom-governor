// Finding the thread a person names in Ask, among every thread they can see (idle ones too): by its
// exact name, or its name with case, hyphens, underscores, punctuation and spacing ignored. A name
// that fits several threads is never guessed: the person picks. Archived threads are listed apart
// and never offered.

/** A thread as Cloudroom's list gives it. */
export interface SeenThread {
  id: string;
  title: string | null;
  status?: string | null;
  providerId?: string | null;
  model?: string | null;
  parentThreadId?: string | null;
}

export interface FoundThread {
  id: string;
  title: string;
  /** exact: the name as written; normalized: case, hyphens or spacing differ; partial: it starts the name. */
  match: 'exact' | 'normalized' | 'partial';
}

export type Resolution =
  | { kind: 'none'; searched: number }
  | { kind: 'found'; threads: FoundThread[]; searched: number }
  | { kind: 'ambiguous'; phrase: string; candidates: FoundThread[]; archived: string[]; searched: number };

/** "Wall-E  Lead!" is "wall e lead". */
export function normName(s: string): string {
  return s
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Whether `name` appears in `text` as whole words (both already normalised). */
const within = (text: string, name: string) => name.length > 0 && ` ${text} `.includes(` ${name} `);

/**
 * The threads a message names. Every full name it contains is a hit (the longest wins over a name
 * inside it). With none, a name's first two or more words count as a partial hit; when that fits
 * several threads, the person is asked. `picked` (their answer) and `selected` (the thread on
 * screen, which wins a tie between threads of the same name) settle it.
 */
export function resolveThreads(text: string, visible: SeenThread[], archived: SeenThread[] = [], opts: { picked?: string | null; selected?: string | null } = {}): Resolution {
  const searched = visible.length;
  const named = visible.filter((t): t is SeenThread & { title: string } => !!t.title?.trim());
  // A one-word name like "Fix" is too common to find inside a message; it needs two words or 8 letters.
  const nameable = (t: { title: string }) => normName(t.title).includes(' ') || normName(t.title).length >= 8;
  if (opts.picked) {
    const p = named.find((t) => t.id === opts.picked);
    if (p) return { kind: 'found', threads: [{ id: p.id, title: p.title, match: 'exact' }], searched };
  }
  const n = normName(text);
  const full = named.filter((t) => nameable(t) && within(n, normName(t.title)));
  // A name that is part of a longer name also found ("Wall E" inside "Wall E Lead") is not a second hit.
  const longest = full.filter((t) => !full.some((o) => o !== t && normName(o.title).length > normName(t.title).length && within(normName(o.title), normName(t.title))));
  if (longest.length) {
    // Threads with the same name: the one on screen wins; otherwise ask.
    const byName = new Map<string, typeof longest>();
    for (const t of longest) byName.set(normName(t.title), [...(byName.get(normName(t.title)) ?? []), t]);
    const threads: FoundThread[] = [];
    for (const [name, same] of byName) {
      const one = same.length === 1 ? same[0]! : same.find((t) => t.id === opts.selected);
      if (!one) return { kind: 'ambiguous', phrase: same[0]!.title, candidates: same.map((t) => ({ id: t.id, title: t.title, match: 'normalized' })), archived: archivedLike(archived, name), searched };
      threads.push({ id: one.id, title: one.title, match: text.includes(one.title) ? 'exact' : 'normalized' });
    }
    return { kind: 'found', threads, searched };
  }
  // No full name: the longest run of two or more of a name's first words that the message holds.
  let best = { words: 0, phrase: '', hits: [] as (SeenThread & { title: string })[] };
  for (const t of named) {
    const words = normName(t.title).split(' ');
    for (let k = words.length - 1; k >= 2; k--) {
      const head = words.slice(0, k).join(' ');
      if (!within(n, head)) continue;
      if (k > best.words) best = { words: k, phrase: head, hits: [t] };
      else if (k === best.words && head === best.phrase) best.hits.push(t);
      break;
    }
  }
  if (!best.hits.length) return { kind: 'none', searched };
  if (best.hits.length === 1) return { kind: 'found', threads: [{ id: best.hits[0]!.id, title: best.hits[0]!.title, match: 'partial' }], searched };
  return { kind: 'ambiguous', phrase: best.phrase, candidates: best.hits.map((t) => ({ id: t.id, title: t.title, match: 'partial' })), archived: archivedLike(archived, best.phrase), searched };
}

/** Archived threads whose name holds the phrase: said, never offered. */
function archivedLike(archived: SeenThread[], phrase: string): string[] {
  return archived.filter((t) => t.title && normName(t.title).includes(phrase)).map((t) => t.title!);
}
