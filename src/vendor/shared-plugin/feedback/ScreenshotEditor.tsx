import { useEffect, useRef, useState } from 'react';
import { applyMarks, clampBox, type Mark } from './image.js';

export interface ScreenshotEditorProps {
  file: File;
  /** Called with the annotated PNG when the user asks to save it. Nothing else leaves the editor. */
  onSave: (png: Blob, name: string) => void;
}

/** Look at a screenshot the user chose, cover private parts (black, burned into the pixels) and outline what matters. Local only. */
export function ScreenshotEditor({ file, onSave }: ScreenshotEditorProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const img = useRef<HTMLImageElement | null>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [tool, setTool] = useState<'redact' | 'highlight'>('redact');
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [typed, setTyped] = useState({ x: 0, y: 0, w: 100, h: 40 });
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let url = '';
    let gone = false;
    const el = new Image();
    el.onload = () => {
      if (gone) return;
      img.current = el;
      setSize({ w: el.naturalWidth, h: el.naturalHeight });
    };
    setFailed(false);
    el.onerror = () => !gone && setFailed(true);
    url = URL.createObjectURL(file);
    el.src = url;
    setMarks([]);
    return () => {
      gone = true;
      URL.revokeObjectURL(url);
    };
  }, [file]);

  useEffect(() => {
    const c = canvas.current;
    const el = img.current;
    if (!c || !el || !size) return;
    c.width = size.w;
    c.height = size.h;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(el, 0, 0);
    const all: Mark[] = drag ? [...marks, { kind: tool, ...drag }] : marks;
    const data = ctx.getImageData(0, 0, size.w, size.h);
    applyMarks(data.data, size.w, size.h, all);
    ctx.putImageData(data, 0, 0);
  }, [marks, size, drag, tool]);

  const at = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * size!.w, y: ((e.clientY - r.top) / r.height) * size!.h };
  };
  const start = useRef<{ x: number; y: number } | null>(null);
  const add = (b: { x: number; y: number; w: number; h: number }) => {
    const c = size && clampBox(b, size.w, size.h);
    if (c) setMarks((m) => [...m, { kind: tool, ...c }]);
  };

  if (failed) return <p role="alert">That file could not be read as an image.</p>;
  return (
    <div className="qa-fb-shot">
      <fieldset className="qa-fb-tools">
        <legend>Tool</legend>
        <label>
          <input type="radio" name="qa-shot-tool" checked={tool === 'redact'} onChange={() => setTool('redact')} /> Cover private parts
        </label>
        <label>
          <input type="radio" name="qa-shot-tool" checked={tool === 'highlight'} onChange={() => setTool('highlight')} /> Outline the problem
        </label>
        <button type="button" className="qa-fb-btn" disabled={marks.length === 0} onClick={() => setMarks((m) => m.slice(0, -1))}>
          Undo last mark
        </button>
      </fieldset>
      <p className="qa-fb-hint">Drag on the picture, or type a box below. Covered areas are overwritten in the saved file.</p>
      <canvas
        ref={canvas}
        className="qa-fb-canvas"
        aria-label={`Screenshot ${file.name}, ${marks.length} marks`}
        role="img"
        onPointerDown={(e) => {
          if (!size) return;
          (e.target as Element).setPointerCapture?.(e.pointerId);
          start.current = at(e);
        }}
        onPointerMove={(e) => {
          if (!start.current) return;
          const p = at(e);
          setDrag({ x: start.current.x, y: start.current.y, w: p.x - start.current.x, h: p.y - start.current.y });
        }}
        onPointerUp={(e) => {
          if (!start.current) return;
          const p = at(e);
          add({ x: start.current.x, y: start.current.y, w: p.x - start.current.x, h: p.y - start.current.y });
          start.current = null;
          setDrag(null);
        }}
      />
      {size ? (
        <fieldset className="qa-fb-box">
          <legend>Add a box by number (pixels of the picture, {size.w} by {size.h})</legend>
          {(['x', 'y', 'w', 'h'] as const).map((k) => (
            <label key={k}>
              {{ x: 'Left', y: 'Top', w: 'Width', h: 'Height' }[k]}
              <input type="number" min={0} value={typed[k]} onChange={(e) => setTyped({ ...typed, [k]: Number(e.target.value) })} />
            </label>
          ))}
          <button type="button" className="qa-fb-btn" onClick={() => add(typed)}>
            Add box
          </button>
        </fieldset>
      ) : null}
      <button
        type="button"
        className="qa-fb-btn"
        disabled={!size}
        onClick={() => canvas.current?.toBlob((b) => b && onSave(b, `${file.name.replace(/\.[^.]+$/, '')}-annotated.png`), 'image/png')}
      >
        Save annotated screenshot
      </button>
    </div>
  );
}
