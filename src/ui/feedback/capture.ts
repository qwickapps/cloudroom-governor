// Looking at the page for a report: pointing at an element, and (where the browser allows it) taking a picture of this tab. Nothing is stored or sent
// from here; the picture goes to the editor, where the person covers what is private and sees the result before anything is used.

/** The fixed test ids Optimus's own regions carry. A test id built from data (a row, a key, a route) is never named. */
const REGIONS = /^(optimus-(overview|threads|machines|presets|settings|history|logs)|thread-list-scroll|thread-detail-columns|thread-machine-status|governor-settings|ask-backdrop|change-readback|host-busy|providers-old|ungoverned)$/;

/** What an element is, in words that carry no content: its tag, role, Optimus's own class names and region test id. Never its text or a label. */
export function describeElement(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const role = el.getAttribute('role');
  const classes = [...el.classList].filter((c) => /^(op|qa)-[a-z0-9-]+$/.test(c)).slice(0, 2);
  let where = '';
  for (let p: Element | null = el, n = 0; p && n < 7; p = p.parentElement, n++) {
    const region = p.getAttribute('data-testid');
    if (region && REGIONS.test(region)) {
      where = ` in ${region}`;
      break;
    }
  }
  return `${tag}${role && /^[a-z]+$/.test(role) ? `[role=${role}]` : ''}${classes.map((c) => `.${c}`).join('')}${where}`;
}

/**
 * The proof that a captured frame is this page: a few squares of random colours in its top left corner while the picture is taken. A browser may
 * let the person share any tab, and another tab of the same size would pass every other check and be masked in the wrong places.
 */
const MARK_SIZE = 16;
const MARK_COLOURS: readonly (readonly [number, number, number])[] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [0, 255, 255], [255, 0, 255], [255, 255, 0]];

export function placeMark(): { colours: (readonly [number, number, number])[]; remove: () => void } {
  const random = crypto.getRandomValues(new Uint8Array(8));
  const colours = [...random].map((n) => MARK_COLOURS[n % MARK_COLOURS.length]!);
  const bar = document.createElement('div');
  bar.setAttribute('data-capture-mark', '');
  bar.setAttribute('aria-hidden', 'true');
  bar.style.cssText = 'position:fixed;inset:0 auto auto 0;margin:0;padding:0;border:0;background:none;overflow:visible;display:flex;z-index:2147483647;pointer-events:none;forced-color-adjust:none';
  for (const [r, g, b] of colours) {
    const square = document.createElement('div');
    square.style.cssText = `width:${MARK_SIZE}px;height:${MARK_SIZE}px;background:rgb(${r},${g},${b})`;
    bar.append(square);
  }
  document.body.append(bar);
  // In the top layer, so an open dialog and its backdrop don't dim the squares.
  bar.setAttribute('popover', 'manual');
  try { bar.showPopover?.(); } catch { /* no popover support: the z-index serves */ }
  return { colours, remove: () => bar.remove() };
}

/** Whether the frame shows the squares where this page drew them. `scale` is picture pixels per page pixel. */
export function showsMark(pixel: (x: number, y: number) => ArrayLike<number>, colours: readonly (readonly [number, number, number])[], scale: number): boolean {
  return colours.every((want, i) => {
    const got = pixel(Math.floor((i + 0.5) * MARK_SIZE * scale), Math.floor((MARK_SIZE / 2) * scale));
    // Each channel is fully on or off; a capture's colour handling moves it a little, never across the middle.
    return want.every((v, c) => (v > 127 ? got[c]! > 160 : got[c]! < 96));
  });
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

/**
 * A picture of this page is covered by default: every piece of text, every field and every image is hidden EXCEPT inside a region the page marked
 * `data-static` (fixed words that never hold a person's data: the tab bar and the brand). Marking more is a decision made in code and proven by the
 * canary e2e (test/e2e/mask.e2e.mjs). Nothing is hidden by looking at class names, so a new place that shows a name is covered without anyone remembering to mark it.
 */
export const STATIC_SELECTOR = '[data-static]';
const MEDIA = 'input, textarea, select, img, canvas, video, svg, iframe, object, embed';

/** Rectangles of everything on the page that is not proven static, in viewport pixels. Throws when it cannot tell: the caller must then refuse the picture. */
export function coverRects(root: HTMLElement = document.body, view: { width: number; height: number } = { width: window.innerWidth, height: window.innerHeight }): Rect[] {
  const out: Rect[] = [];
  const pad = 2;
  const add = (r: DOMRect) => {
    if (r.width <= 0 || r.height <= 0) return;
    const x0 = Math.max(0, r.left - pad);
    const y0 = Math.max(0, r.top - pad);
    const x1 = Math.min(view.width, r.right + pad);
    const y1 = Math.min(view.height, r.bottom + pad);
    if (x1 > x0 && y1 > y0) out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  };
  const isStatic = (el: Element | null) => !!el?.closest(STATIC_SELECTOR);
  const skipTag = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/;
  // Generated text (::before / ::after content) and painted images are not text nodes, so the box that carries them is covered whole.
  const generated = (el: Element) => {
    for (const pseudo of ['::before', '::after'] as const) {
      const c = getComputedStyle(el, pseudo).content;
      if (c && c !== 'none' && c !== 'normal' && c !== '""' && c !== "''") return true;
    }
    return /url\(/.test(getComputedStyle(el).backgroundImage || '');
  };
  const scan = (scope: Document | Element | ShadowRoot, host: Element | null) => {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement;
      if (!parent || skipTag.test(parent.tagName) || !(n.nodeValue ?? '').trim() || isStatic(parent) || (host && isStatic(host))) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) add(r);
    }
    for (const el of scope.querySelectorAll('*')) {
      if (isStatic(el) || (host && isStatic(host)) || skipTag.test(el.tagName)) continue;
      if (el.matches(MEDIA) || generated(el)) add(el.getBoundingClientRect());
      // Open shadow content is read like the page; a custom element whose content cannot be read (closed) is covered whole.
      if (el.shadowRoot) scan(el.shadowRoot, el);
      else if (el.tagName.includes('-')) add(el.getBoundingClientRect());
    }
  };
  scan(root, null);
  // Belt and braces: anything marked private is covered whole, whatever its box holds.
  for (const el of root.querySelectorAll('[data-redact]')) add(el.getBoundingClientRect());
  return out;
}

/** Whether this browser can take a picture of the tab at all. */
export function canCapture(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function';
}

/** Why the last picture was refused, in words for the person; empty when it was not. */
export let lastCaptureProblem = '';

/**
 * One frame of THIS tab as a PNG, or null when the person declines, the browser or host does not allow it, or what was shared is not this tab
 * (another tab, window or screen: the frame must show this page's own random squares). The stream is stopped at once.
 */
export async function captureTab(): Promise<Blob | null> {
  lastCaptureProblem = '';
  if (!canCapture()) return null;
  let stream: MediaStream | null = null;
  let mark: ReturnType<typeof placeMark> | null = null;
  try {
    mark = placeMark();
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include' } as DisplayMediaStreamOptions);
    const surface = (stream.getVideoTracks()[0]?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface;
    if (surface && surface !== 'browser') {
      lastCaptureProblem = 'What was shared is not this browser tab, so the private parts could not be covered. Nothing was kept.';
      return null;
    }
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    await new Promise((r) => setTimeout(r, 120)); // the first frame
    // The first frames can be stale or change size, so a few are looked at. Only one that shows this page's squares where it drew them is kept.
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    let scale = 0;
    for (let look = 0; look < 12 && !scale; look++) {
      if (look) await new Promise((r) => setTimeout(r, 150));
      if (!video.videoWidth || !video.videoHeight) continue;
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx!.drawImage(video, 0, 0, canvas.width, canvas.height);
      const s = canvas.width / window.innerWidth;
      if (showsMark((x, y) => ctx!.getImageData(x, y, 1, 1).data, mark.colours, s)) scale = s;
    }
    if (!scale || !ctx) {
      lastCaptureProblem = canvas.width ? 'What was shared is not this Optimus tab. Nothing was kept.' : 'The picture came back empty. Nothing was kept.';
      return null;
    }
    // The squares themselves are no part of the report.
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, Math.ceil(mark.colours.length * MARK_SIZE * scale), Math.ceil(MARK_SIZE * scale));
    return await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), 'image/png'));
  } catch {
    return null;
  } finally {
    mark?.remove();
    stream?.getTracks().forEach((t) => t.stop());
  }
}

/** How far a picture's shape may differ from the page's before it is refused as not being this page (a scaled tab is fine; another window is not). */
const SHAPE_TOLERANCE = 0.03;

/**
 * Crop a picture of the viewport to a page rectangle (with a margin), cover what is private, and outline the rectangle. All in pixels, locally.
 * It never hands back the original: when the picture does not match the page, there is nothing to cover with, or the result cannot be made, it throws.
 */
export async function prepareShot(png: Blob, opts: { crop: Rect | null; cover: Rect[]; outline: Rect | null; page: { width: number; height: number } }): Promise<Blob> {
  const bitmap = await createImageBitmap(png);
  try {
    const frame = { width: bitmap.width, height: bitmap.height };
    if (frame.width < 50 || frame.height < 50 || opts.page.width <= 0 || opts.page.height <= 0) throw new Error('picture is empty');
    const shape = Math.abs(frame.width / frame.height / (opts.page.width / opts.page.height) - 1);
    if (shape > SHAPE_TOLERANCE) throw new Error('picture does not match this page');
    const canvas = document.createElement('canvas');
    const margin = 24;
    const src = opts.crop ? toFrame({ x: opts.crop.x - margin, y: opts.crop.y - margin, w: opts.crop.w + margin * 2, h: opts.crop.h + margin * 2 }, opts.page, frame) : { x: 0, y: 0, w: frame.width, h: frame.height };
    const sx = Math.max(0, Math.min(src.x, frame.width - 1));
    const sy = Math.max(0, Math.min(src.y, frame.height - 1));
    const sw = Math.max(1, Math.min(src.w, frame.width - sx));
    const sh = Math.max(1, Math.min(src.h, frame.height - sy));
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    ctx.fillStyle = '#000';
    for (const c of opts.cover.map((r) => toFrame(r, opts.page, frame))) ctx.fillRect(c.x - sx, c.y - sy, c.w, c.h);
    if (opts.outline) {
      const o = toFrame(opts.outline, opts.page, frame);
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#ff5a00';
      ctx.strokeRect(o.x - sx, o.y - sy, o.w, o.h);
    }
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), 'image/png'));
    if (!blob) throw new Error('could not make the picture');
    return blob;
  } finally {
    bitmap.close?.();
  }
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
