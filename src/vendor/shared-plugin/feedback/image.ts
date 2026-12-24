// Screenshot redaction on raw pixels: a redacted box is overwritten (black), so nothing under it survives export. Pure; the widget feeds it
// ImageData from a canvas the user drew on. Nothing is uploaded: the result is a file the user saves and attaches themselves.

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Mark = ({ kind: 'redact' } | { kind: 'highlight' }) & Box;

/** Clamp to the image; an empty or off-image box becomes null. */
export function clampBox(b: Box, width: number, height: number): Box | null {
  const x0 = Math.max(0, Math.min(width, Math.round(Math.min(b.x, b.x + b.w))));
  const y0 = Math.max(0, Math.min(height, Math.round(Math.min(b.y, b.y + b.h))));
  const x1 = Math.max(0, Math.min(width, Math.round(Math.max(b.x, b.x + b.w))));
  const y1 = Math.max(0, Math.min(height, Math.round(Math.max(b.y, b.y + b.h))));
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** Fill the box with opaque black, in place. */
export function redactPixels(data: Uint8ClampedArray, width: number, height: number, box: Box): void {
  const b = clampBox(box, width, height);
  if (!b) return;
  for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) data.set([0, 0, 0, 255], (y * width + x) * 4);
}

/** A 3 px red outline around the box, in place (the highlight tool). */
export function outlinePixels(data: Uint8ClampedArray, width: number, height: number, box: Box, thickness = 3): void {
  const b = clampBox(box, width, height);
  if (!b) return;
  for (let y = b.y; y < b.y + b.h; y++)
    for (let x = b.x; x < b.x + b.w; x++) if (x < b.x + thickness || x >= b.x + b.w - thickness || y < b.y + thickness || y >= b.y + b.h - thickness) data.set([220, 38, 38, 255], (y * width + x) * 4);
}

/** Apply every mark; redactions last so a highlight can never sit on top of a redacted area and re-expose it. */
export function applyMarks(data: Uint8ClampedArray, width: number, height: number, marks: Mark[]): void {
  for (const m of marks) if (m.kind === 'highlight') outlinePixels(data, width, height, m);
  for (const m of marks) if (m.kind === 'redact') redactPixels(data, width, height, m);
}
