// Looking at the page for a report: pointing at an element, and (where the browser allows it) taking a picture of this tab. Nothing is stored or sent
// from here; the picture goes to the editor, where the person covers what is private and sees the result before anything is used.

/** What an element is, in words that carry no content: its tag, role or accessible kind, and Optimus's own class names. Never its text. */
export function describeElement(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const role = el.getAttribute('role');
  const classes = [...el.classList].filter((c) => /^(op|qa)-[a-z0-9-]+$/.test(c)).slice(0, 2);
  let where = '';
  for (let p = el.parentElement, n = 0; p && n < 6; p = p.parentElement, n++) {
    const region = p.getAttribute('data-testid') ?? (p.getAttribute('role') === 'region' ? p.getAttribute('aria-label') : null);
    if (region && /^[\w .:-]{1,40}$/.test(region)) {
      where = ` in ${region}`;
      break;
    }
  }
  return `${tag}${role ? `[role=${role}]` : ''}${classes.map((c) => `.${c}`).join('')}${where}`;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A page rectangle as picture pixels, for a picture of the whole viewport taken at another size (device pixels, or a scaled tab capture). */
export function toFrame(r: Rect, page: { width: number; height: number }, frame: { width: number; height: number }): Rect {
  const sx = frame.width / page.width;
  const sy = frame.height / page.height;
  return { x: Math.round(r.x * sx), y: Math.round(r.y * sy), w: Math.round(r.w * sx), h: Math.round(r.h * sy) };
}

/** Which parts of the page are private by default: thread names and rows, live lines, anything marked data-redact. */
export const PRIVATE_SELECTOR = '[data-redact], .op-thread-btn, .op-live-line, [data-thread-row], .op-family-name';

export function privateRects(root: ParentNode = document): Rect[] {
  return [...root.querySelectorAll(PRIVATE_SELECTOR)]
    .map((el) => el.getBoundingClientRect())
    .filter((r) => r.width > 0 && r.height > 0)
    .map((r) => ({ x: r.left, y: r.top, w: r.width, h: r.height }));
}

/** Whether this browser can take a picture of the tab at all. */
export function canCapture(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function';
}

/** One frame of this tab as a PNG, or null when the person declines or the browser or host does not allow it. The stream is stopped at once. */
export async function captureTab(): Promise<Blob | null> {
  if (!canCapture()) return null;
  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include' } as DisplayMediaStreamOptions);
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    await new Promise((r) => setTimeout(r, 120)); // the first frame
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')!.drawImage(video, 0, 0);
    return await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), 'image/png'));
  } catch {
    return null;
  } finally {
    stream?.getTracks().forEach((t) => t.stop());
  }
}

/** Crop a picture of the viewport to a page rectangle (with a margin), cover the private parts, and outline the rectangle. All in pixels, locally. */
export async function prepareShot(png: Blob, opts: { crop: Rect | null; cover: Rect[]; outline: Rect | null; page: { width: number; height: number } }): Promise<Blob | null> {
  const bitmap = await createImageBitmap(png);
  const frame = { width: bitmap.width, height: bitmap.height };
  const canvas = document.createElement('canvas');
  const margin = 24;
  const src = opts.crop ? toFrame({ x: opts.crop.x - margin, y: opts.crop.y - margin, w: opts.crop.w + margin * 2, h: opts.crop.h + margin * 2 }, opts.page, frame) : { x: 0, y: 0, w: frame.width, h: frame.height };
  const sx = Math.max(0, Math.min(src.x, frame.width - 1));
  const sy = Math.max(0, Math.min(src.y, frame.height - 1));
  const sw = Math.max(1, Math.min(src.w, frame.width - sx));
  const sh = Math.max(1, Math.min(src.h, frame.height - sy));
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  ctx.fillStyle = '#000';
  for (const c of opts.cover.map((r) => toFrame(r, opts.page, frame))) ctx.fillRect(c.x - sx, c.y - sy, c.w, c.h);
  if (opts.outline) {
    const o = toFrame(opts.outline, opts.page, frame);
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#ff5a00';
    ctx.strokeRect(o.x - sx, o.y - sy, o.w, o.h);
  }
  return await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), 'image/png'));
}

/**
 * Point at an element on the page. A highlight follows the pointer (or the arrow keys: Up to the parent, Down to the first child, Left and Right
 * to the siblings); a click or Enter picks it; Escape cancels. Resolves with the element or null. The overlay is removed in every case.
 */
export function pickElement(root: HTMLElement = document.body): Promise<Element | null> {
  return new Promise((resolve) => {
    const layer = document.createElement('div');
    layer.className = 'op-pick-layer';
    layer.setAttribute('role', 'application');
    layer.setAttribute('aria-label', 'Pick an element. Move the pointer or use the arrow keys, Enter to pick, Escape to cancel.');
    layer.tabIndex = 0;
    const box = document.createElement('div');
    box.className = 'op-pick-box';
    const tip = document.createElement('div');
    tip.className = 'op-pick-tip';
    tip.setAttribute('aria-live', 'polite');
    layer.append(box, tip);
    root.append(layer);
    layer.focus();
    let current: Element | null = null;
    const show = (el: Element | null) => {
      current = el;
      if (!el) return;
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      tip.textContent = `${describeElement(el)} · Enter to pick, Esc to cancel`;
      Object.assign(tip.style, { left: `${Math.max(8, r.left)}px`, top: `${Math.max(8, r.top - 30)}px` });
    };
    const done = (el: Element | null) => {
      layer.removeEventListener('pointermove', onMove);
      layer.removeEventListener('click', onClick);
      layer.removeEventListener('keydown', onKey);
      layer.remove();
      resolve(el);
    };
    const under = (x: number, y: number) => {
      if (typeof document.elementFromPoint !== 'function') return null;
      layer.style.pointerEvents = 'none';
      const el = document.elementFromPoint(x, y);
      layer.style.pointerEvents = '';
      return el && !layer.contains(el) && el !== document.body && el !== document.documentElement ? el : null;
    };
    const onMove = (e: PointerEvent) => show(under(e.clientX, e.clientY));
    const onClick = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      done(under(e.clientX, e.clientY) ?? current);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter') {
        // The key is ours: the browser's own Escape handling must not reach a form that is opened again right after.
        e.preventDefault();
        e.stopPropagation();
        return void done(e.key === 'Escape' ? null : current);
      }
      const cur = current ?? document.querySelector('main') ?? root;
      const next = e.key === 'ArrowUp' ? cur.parentElement : e.key === 'ArrowDown' ? cur.firstElementChild : e.key === 'ArrowLeft' ? cur.previousElementSibling : e.key === 'ArrowRight' ? cur.nextElementSibling : undefined;
      if (next === undefined) return;
      e.preventDefault();
      if (next && next !== document.body && next !== document.documentElement) show(next);
    };
    layer.addEventListener('pointermove', onMove);
    layer.addEventListener('click', onClick);
    layer.addEventListener('keydown', onKey);
    show(document.querySelector('main') ?? root.firstElementChild);
  });
}
