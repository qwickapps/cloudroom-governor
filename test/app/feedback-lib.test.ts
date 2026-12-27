// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { coverRects, describeElement, pickElement, placeMark, prepareShot, showsMark, toFrame } from '../../src/ui/feedback/capture.js';
import { buildDetails, detailsBlock, safeLine } from '../../src/ui/feedback/details.js';

const ENV = { version: '1.2.3', browser: 'Chrome 142', system: 'macOS', layout: 'phone', viewport: { width: 391, height: 844 }, theme: 'dark' as const };

describe('details are coarse and safe by construction', () => {
  it('drops a secret-looking line, control characters and long text; keeps ordinary facts', () => {
    expect(safeLine('State: Waiting')).toBe('State: Waiting');
    expect(safeLine('token ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
    expect(safeLine('a\u0000b\nc')).toBe('a b c');
    expect(safeLine('x'.repeat(500))!.length).toBe(120);
    expect(safeLine('   ')).toBeNull();
  });

  it('builds the lines, rounds the screen size, leaves out empty facts and puts the picked element in with no text', () => {
    const items = buildDetails({ view: 'machines', filters: [], notes: [] }, ENV, 'button.op-btn in Machines');
    expect(items.map((i) => i.id)).toEqual(['version', 'view', 'browser', 'display', 'element']);
    expect(items.find((i) => i.id === 'display')!.text).toBe('Display: phone layout, about 400×850, dark theme');
    expect(items.find((i) => i.id === 'element')!.text).toBe('Element: button.op-btn in Machines');
    const with2 = buildDetails({ view: 'threads', filters: ['State: Idle'], notes: ['Threads listed: 1 of 1'] }, ENV, null);
    expect(with2.map((i) => i.id)).toEqual(['version', 'view', 'filters', 'browser', 'display', 'counts']);
  });

  it('the report section lists only what was not left out, and is empty when everything was', () => {
    const items = buildDetails({ view: 'overview', filters: [], notes: [] }, ENV, null);
    expect(detailsBlock(items, new Set())).toMatch(/^### Details you chose to include\n\n- Optimus 1\.2\.3\n- View: overview\n/);
    expect(detailsBlock(items, new Set(['view']))).not.toContain('View:');
    expect(detailsBlock(items, new Set(items.map((i) => i.id)))).toBe('');
  });
});

describe('capture helpers', () => {
  it('names an element without its text', () => {
    document.body.innerHTML = '<section data-testid="threads-page"><button class="op-thread-btn x-other" role="button">Secret thread title</button></section>';
    const d = describeElement(document.querySelector('button')!);
    expect(d).toBe('button[role=button].op-thread-btn');
    expect(d).not.toContain('Secret');
  });

  it('maps a page rectangle onto a picture taken at another size', () => {
    expect(toFrame({ x: 100, y: 50, w: 200, h: 80 }, { width: 1000, height: 500 }, { width: 2000, height: 1000 })).toEqual({ x: 200, y: 100, w: 400, h: 160 });
    expect(toFrame({ x: 10, y: 10, w: 10, h: 10 }, { width: 100, height: 100 }, { width: 100, height: 100 })).toEqual({ x: 10, y: 10, w: 10, h: 10 });
  });

  it('covers everything that is not proven static: text, fields and images, with the tab bar left alone', () => {
    document.body.innerHTML = '<nav data-static><a>Overview</a><a>Threads 2</a></nav><main><h1>Any heading</h1><p>a brand-new place that shows a name: CANARY-1</p><input value="CANARY-2"><img alt="x"><svg></svg><p data-redact></p></main>';
    const box = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 } as DOMRect;
    for (const el of document.querySelectorAll('nav, nav *, main, main *')) (el as HTMLElement).getBoundingClientRect = () => box;
    Range.prototype.getClientRects = function () { return [box] as unknown as DOMRectList; };
    const texts = new Set<string>();
    const real = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function (this: Range) { texts.add(this.toString()); return real.call(this); };
    const rects = coverRects(document.body, { width: 800, height: 600 });
    expect([...texts]).toEqual(expect.arrayContaining(['Any heading', 'a brand-new place that shows a name: CANARY-1']));
    expect([...texts].some((t) => /Overview|Threads/.test(t))).toBe(false); // the static tab bar is not covered
    expect(rects.length).toBe(2 + 3 + 1); // two texts, the input, the image and the svg, and the marked box
    for (const r of rects) expect(r.w).toBeGreaterThan(0);
  });

  it('also covers open shadow content, a closed custom element whole, and a painted background image', () => {
    document.body.innerHTML = '<main><x-open id="o"></x-open><x-closed id="c"></x-closed><div id="bg" style="background-image:url(x.png)"></div><p id="plain">plain</p></main>';
    const box = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 } as DOMRect;
    const open = document.getElementById('o')!;
    const shadow = open.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<span>CANARY-SHADOW</span>';
    document.getElementById('c')!.attachShadow({ mode: 'closed' }); // unreadable from outside: cover the whole element
    for (const el of document.querySelectorAll('main, main *, main *')) (el as HTMLElement).getBoundingClientRect = () => box;
    for (const el of shadow.querySelectorAll('*')) (el as HTMLElement).getBoundingClientRect = () => box;
    const texts = new Set<string>();
    Range.prototype.getClientRects = function (this: Range) { texts.add(this.toString()); return [box] as unknown as DOMRectList; };
    const rects = coverRects(document.body, { width: 800, height: 600 });
    expect(texts.has('CANARY-SHADOW')).toBe(true); // read through the open shadow root
    expect(texts.has('plain')).toBe(true);
    // shadow text, the closed element, the background box, and the plain paragraph's text: at least four boxes
    expect(rects.length).toBeGreaterThanOrEqual(4);
  });

  it('a picture that is not this page, or cannot be covered, is refused and the original is never handed back', async () => {
    const png = new Blob(['x'], { type: 'image/png' });
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async () => ({ width: 400, height: 400, close() {} });
    await expect(prepareShot(png, { crop: null, cover: [], outline: null, page: { width: 1280, height: 800 } })).rejects.toThrow(/does not match/);
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async () => ({ width: 10, height: 10, close() {} });
    await expect(prepareShot(png, { crop: null, cover: [], outline: null, page: { width: 10, height: 10 } })).rejects.toThrow(/empty/);
  });

  it('every place the page shows a thread title is marked private, so a picture covers it by default', async () => {
    const { readFileSync } = await import('node:fs');
    const need: [string, RegExp][] = [
      ['src/ui/Threads.tsx', /<div className="op-h3" data-redact>\{name\}<\/div>/], // the attention rows
      ['src/ui/Threads.tsx', /className="op-focus-title"[^>]*data-redact/], // the selected thread's title
      ['src/ui/Threads.tsx', /<div className="op-h3" data-redact>\{s\.title\}<\/div>/],
      ['src/ui/Overview.tsx', /op-ellipsis" data-redact>/],
      ['src/ui/ChangeCard.tsx', /<div data-redact>\s*<ChangeLines/],
      ['src/ui/OptimusAsk.tsx', /<caption[^>]*data-redact>/],
      ['src/ui/Logs.tsx', /className="op-link" data-redact/],
    ];
    for (const [f, re] of need) expect(readFileSync(f, 'utf8'), `${f} ${re}`).toMatch(re);
  });

  it('pointing: Enter picks the highlighted element, arrows move it, Escape cancels, and the layer is always removed', async () => {
    document.body.innerHTML = '<main><section id="a"><p id="p1">one</p><p id="p2">two</p></section></main>';
    for (const el of document.querySelectorAll('main, main *')) (el as HTMLElement).getBoundingClientRect = () => ({ left: 5, top: 5, width: 50, height: 20 }) as DOMRect;
    const key = (k: string) => document.querySelector('.op-pick-layer')!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    let picked = pickElement();
    key('ArrowDown'); // main -> section
    key('ArrowDown'); // section -> p1
    key('ArrowRight'); // p1 -> p2
    key('Enter');
    expect((await picked)!.id).toBe('p2');
    expect(document.querySelector('.op-pick-layer')).toBeNull();
    picked = pickElement();
    key('ArrowDown');
    key('ArrowUp');
    key('Escape');
    expect(await picked).toBeNull();
    expect(document.querySelector('.op-pick-layer')).toBeNull();
  });
});

describe('what must never ride along', () => {
  it('names a region only by a fixed test id, never by a label or an id built from data', () => {
    document.body.innerHTML = '<div role="region" aria-label="Acme payroll"><div data-testid="key-acme-prod"><button role="Acme">x</button></div></div>';
    expect(describeElement(document.querySelector('button')!)).toBe('button');
    document.body.innerHTML = '<div data-testid="optimus-threads"><div role="region" aria-label="Acme payroll"><button>x</button></div></div>';
    expect(describeElement(document.querySelector('button')!)).toBe('button in optimus-threads');
  });

  it('names no test id outside the fixed list', () => {
    document.body.innerHTML = '<div data-testid="optimus-payroll"><button>x</button></div>';
    expect(describeElement(document.querySelector('button')!)).toBe('button');
  });

  it('knows its own page from another tab by the random squares', () => {
    const mark = placeMark();
    const at = (x: number) => mark.colours[Math.floor(x / 32)]!;
    expect(showsMark((x) => at(x), mark.colours, 2)).toBe(true);
    expect(showsMark(() => [20, 24, 33], mark.colours, 2)).toBe(false);
    expect(showsMark((x) => at(x).map((v) => (v > 127 ? 0 : 255)), mark.colours, 2)).toBe(false);
    mark.remove();
    expect(document.querySelector('[data-capture-mark]')).toBeNull();
  });
});
