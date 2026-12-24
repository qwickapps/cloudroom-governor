/**
 * Which permission mode a worker can start in on a lane, chosen before the work is queued.
 *
 * Cloudroom narrows a mode a harness lacks or refuses the move, so a lane is only offered with a mode
 * its harness supports. A caller that asked for one mode keeps it (the lane is usable or it isn't). A
 * caller whose request is flexible takes the narrowest mode the lane supports that its parent's own mode
 * and its launcher's allowance both permit, so a Full-only free lane is offered only when both allow Full.
 */
export type PermissionMode = 'accept-edits' | 'auto' | 'full';

/** Narrowest first: a child never gets a broader mode than its parent runs in. */
export const MODE_ORDER: readonly PermissionMode[] = ['accept-edits', 'auto', 'full'];

export interface ModeRequest {
  /** The mode the caller asked for, or 'flexible' to let Optimus choose per lane. */
  mode: PermissionMode | 'flexible';
  /** The mode the parent thread runs in: a ceiling on the child's. Omit when there is no parent. */
  parentMode?: PermissionMode | null;
  /** The modes the launcher is trusted to start workers in, from its own authorization. Omit it and Full is not offered: it needs the launcher's say-so. */
  launcherModes?: PermissionMode[] | null;
}

export interface ModeChoice {
  /** The mode to start in on this lane, or null when none is allowed. */
  mode: PermissionMode | null;
  /** Why none is allowed, or null. */
  why: string | null;
}

const rank = (m: PermissionMode) => MODE_ORDER.indexOf(m);

/** The modes the parent and launcher together allow. */
export function allowedModes(req: ModeRequest): PermissionMode[] {
  // Without the launcher's own list, Full is never assumed; the narrower modes are.
  const launcher = req.launcherModes ?? MODE_ORDER.filter((m) => m !== 'full');
  return MODE_ORDER.filter((m) => (!req.parentMode || rank(m) <= rank(req.parentMode)) && launcher.includes(m));
}

/**
 * The mode a lane starts in. `supported` is the harness's own list; null or empty means it reported none,
 * which proves nothing, so a flexible caller gets its requested-or-narrowest allowed mode unchecked
 * and an explicit request is kept.
 */
export function chooseMode(supported: readonly string[] | null | undefined, req: ModeRequest): ModeChoice {
  const allowed = allowedModes(req);
  const lacks = (m: PermissionMode) => !!supported?.length && !supported.includes(m);
  if (req.mode !== 'flexible') {
    // An explicit choice is kept as asked or refused; it is never swapped for another mode.
    if (!allowed.includes(req.mode)) return { mode: null, why: `${req.mode} permission is more than ${req.parentMode && rank(req.mode) > rank(req.parentMode) ? `its parent (${req.parentMode})` : 'its launcher'} allows` };
    if (lacks(req.mode)) return { mode: null, why: `its harness does not support ${req.mode} permission` };
    return { mode: req.mode, why: null };
  }
  if (!allowed.length) return { mode: null, why: 'its parent and launcher allow no permission mode in common' };
  const pick = allowed.find((m) => !lacks(m));
  if (pick) return { mode: pick, why: null };
  const has = (supported ?? []).join(' and ');
  const need = (supported ?? []).filter((m): m is PermissionMode => (MODE_ORDER as readonly string[]).includes(m));
  const broader = need.find((m) => !allowed.includes(m));
  return { mode: null, why: `its harness supports only ${has}, ${broader ? `which its ${req.parentMode && rank(broader) > rank(req.parentMode) ? `parent (${req.parentMode})` : 'launcher'} does not allow` : 'none of which is allowed'}` };
}
