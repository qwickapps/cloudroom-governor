// The one-time offer to star Optimus on GitHub. Optimus never stars anything: it shows a link to the official repository, once, after something it did
// for the person worked, and the person clicks (or not). "Don't ask again" is permanent on this browser. The page has no user identity, so the choice is kept
// per browser (localStorage), and a browser that refuses storage is never offered the star at all, because "Don't ask again" could not last.

export const STAR_REPO_URL = 'https://github.com/qwickapps/cloudroom-governor';
const KEY = 'optimus.star';

export type StarState = 'new' | 'shown' | 'starred' | 'dismissed' | 'optout';

/** Whether this browser can keep a choice from one visit to the next (storage may be off, full or blocked). */
function canKeepChoice(): boolean {
  try {
    const probe = `${KEY}.probe`;
    localStorage.setItem(probe, '1');
    const ok = localStorage.getItem(probe) === '1';
    localStorage.removeItem(probe);
    return ok;
  } catch {
    return false;
  }
}

let memory: StarState | null = null;
const listeners = new Set<() => void>();
let offered = false;

function read(): StarState {
  if (memory) return memory;
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'shown' || v === 'starred' || v === 'dismissed' || v === 'optout') return v;
  } catch {
    /* storage refused: the visit's own memory below */
  }
  return 'new';
}

function write(s: StarState): void {
  memory = s;
  try {
    localStorage.setItem(KEY, s);
  } catch {
    /* kept for the visit */
  }
  for (const l of listeners) l();
}

export const starState = read;
export const starOffered = () => offered && read() === 'shown';
export const onStar = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Something worked (a change the person applied, a usage reset they used). Offers the star once, ever, unless they opted out. */
export function markUseful(): void {
  if (read() !== 'new') return;
  // A choice that cannot be kept cannot be honoured: with storage refused, "Don't ask again" would not last, so nothing is offered.
  if (!canKeepChoice()) return;
  offered = true;
  write('shown');
}

/** The person went to GitHub from the offer. Nothing is checked or recorded about whether they starred. */
export const markStarClicked = () => write('starred');
export const dismissStar = () => write('dismissed');
export const optOutOfStar = () => write('optout');

/** For tests: forget everything. */
export function resetStar(): void {
  memory = null;
  offered = false;
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
  for (const l of listeners) l();
}
