import { useRealtime, useRpc } from '@cloudroom-dev/plugin-sdk/app';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { rpcContract } from '../../server.js';
import type { MachineRef } from '../core/machines.js';

export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

export function useGov(): Rpc {
  return useRpc<typeof rpcContract>();
}

/**
 * Load something from the plugin and keep it current: again on every change the governor
 * announces, and every `everyMs` as a backstop. A load already in flight is not repeated.
 */
export function useLive<T>(load: () => Promise<T>, deps: unknown[], everyMs = 15_000): { data: T | null; error: string | null; reload: () => void; loading: boolean } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const busy = useRef(false);
  const again = useRef(false);
  const alive = useRef(true);
  const run = useCallback(load, deps);
  // The newest loader: a read queued while another runs must use what is asked now, not what was
  // asked when the running one started (a page that changed its machine or mode meanwhile).
  const latest = useRef(run);
  latest.current = run;
  const reload = useCallback(() => {
    if (busy.current) {
      again.current = true;
      return;
    }
    busy.current = true;
    latest.current()
      .then((d) => {
        if (!alive.current) return;
        setData(d);
        setError(null);
      })
      .catch((err: unknown) => alive.current && setError(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        busy.current = false;
        if (alive.current) setLoading(false);
        if (again.current) {
          again.current = false;
          reload();
        }
      });
  }, [run]);
  useEffect(() => {
    alive.current = true;
    reload();
    const t = everyMs > 0 ? setInterval(reload, everyMs) : null;
    return () => {
      alive.current = false;
      if (t) clearInterval(t);
    };
  }, [reload, everyMs]);
  useRealtime('changed', reload);
  return { data, error, reload, loading };
}

/** Light or dark, from the colour the host paints behind the page. */
export function useHostTheme(ref: RefObject<HTMLElement | null>): 'light' | 'dark' {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof window === 'undefined' || typeof getComputedStyle !== 'function') return;
    const read = () => {
      let node: HTMLElement | null = el.parentElement;
      while (node) {
        const bg = getComputedStyle(node).backgroundColor;
        const m = bg.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/);
        if (m && (m[4] === undefined || Number(m[4]) > 0.5)) {
          const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
          setTheme(lum < 128 ? 'dark' : 'light');
          return;
        }
        node = node.parentElement;
      }
      const root = document.documentElement;
      const dark =
        root.classList.contains('dark') ||
        root.dataset.theme === 'dark' ||
        (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches && !root.classList.contains('light'));
      setTheme(dark ? 'dark' : 'light');
    };
    read();
    if (typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver(read);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    if (document.body) mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    return () => mo.disconnect();
  }, [ref]);
  return theme;
}

export function Pill({ tone = 'quiet', children }: { tone?: 'ok' | 'warn' | 'bad' | 'accent' | 'quiet'; children: ReactNode }) {
  return <span className={`op-pill${tone === 'quiet' ? '' : ` op-pill-${tone}`}`}>{children}</span>;
}

export function Card({ children, className = '', label, id }: { children: ReactNode; className?: string; label?: string; id?: string }) {
  return (
    <section className={`op-card ${className}`} aria-labelledby={label} id={id}>
      {children}
    </section>
  );
}

export function ErrorNote({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return (
    <div className="op-error" role="alert">
      {error}
    </div>
  );
}

export function Loading({ lines = 3 }: { lines?: number }) {
  return (
    <div className="op-stack" role="status" aria-busy="true" aria-label="Loading">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="op-skeleton" style={{ width: `${90 - i * 18}%` }} />
      ))}
    </div>
  );
}

/** The bar on the overview: used, forecast to the reset, and the pace line. All 0..1. */
export function UsageBar({ used, forecast, pace, label }: { used: number; forecast: number | null; pace: number | null; label: string }) {
  const w = (x: number) => `${Math.max(0, Math.min(1, x)) * 100}%`;
  const over = pace !== null && used > pace + 0.005;
  return (
    <div className="op-bar" role="img" aria-label={label}>
      {forecast !== null && <div className="op-bar-fore" style={{ width: w(forecast) }} />}
      <div className={`op-bar-used${over ? ' op-over' : ''}`} style={{ width: w(used) }} />
      {pace !== null && <div className="op-bar-pace" style={{ left: `calc(${w(pace)} - 1px)` }} />}
    </div>
  );
}

export type Go = (subPath: string) => void;

// Shared with Wall-E (qwickapps/cloudroom-cleaner): measure the plugin's own panel, never the window.
export type Layout = 'phone' | 'tablet' | 'desktop';

export function layoutFor(width: number): Layout {
  return width < 760 ? 'phone' : width < 1100 ? 'tablet' : 'desktop';
}

/** How the Ask panel shows: docked beside the page, over its right side, or as a sheet. */
export type AskMode = 'docked' | 'overlay' | 'sheet';

/** Wide enough to dock Ask beside the page and leave the page at least a tablet's width. */
export const DOCK_MIN_WIDTH = 1180;

export function askModeFor(panelWidth: number, embedded: boolean): AskMode {
  if (panelWidth < 760) return 'sheet';
  return !embedded && panelWidth >= DOCK_MIN_WIDTH ? 'docked' : 'overlay';
}

/** The nearest ancestor that scrolls, whose visible height is the panel's. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  if (typeof getComputedStyle !== 'function') return null;
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const o = getComputedStyle(node).overflowY;
    if (o === 'auto' || o === 'scroll' || o === 'overlay') return node;
    node = node.parentElement;
  }
  return null;
}

export interface PanelBox {
  /** The content's layout, from the width the page itself has (the main column, not the whole panel). */
  layout: Layout;
  /** Ask's mode, from the whole panel's width (so opening Ask never flips it). */
  askMode: AskMode;
  /** The panel's width and the visible height of the area it scrolls in, in px (0 when unknown). */
  width: number;
  viewHeight: number;
}

/**
 * The space Optimus really has, measured on its own elements: Cloudroom may show the page in a narrow
 * panel beside others, whatever the window's size. `shell` is the whole panel (Ask's mode and size),
 * `main` the page column beside a docked Ask (the content's layout). The window is used only where
 * the browser can't measure (no layout yet).
 */
export function usePanelBox(shell: RefObject<HTMLElement | null>, main: RefObject<HTMLElement | null>, embedded = false): PanelBox {
  const fallback = () => (typeof window === 'undefined' ? 1280 : window.innerWidth);
  const measure = (): PanelBox => {
    const shellW = shell.current?.clientWidth || 0;
    const mainW = main.current?.clientWidth || 0;
    const panel = shellW || fallback();
    const scroller = shell.current ? scrollParent(shell.current) : null;
    const viewHeight = (scroller ? scroller.clientHeight : typeof window === 'undefined' ? 0 : window.innerHeight) || 0;
    return { layout: layoutFor(mainW || panel), askMode: askModeFor(panel, embedded), width: shellW, viewHeight };
  };
  const [box, setBox] = useState<PanelBox>(() => {
    const w = fallback();
    return { layout: layoutFor(w), askMode: askModeFor(w, embedded), width: 0, viewHeight: 0 };
  });
  useLayoutEffect(() => {
    const update = () =>
      setBox((old) => {
        const next = measure();
        return old.layout === next.layout && old.askMode === next.askMode && old.width === next.width && old.viewHeight === next.viewHeight ? old : next;
      });
    update();
    window.addEventListener('resize', update);
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    if (ro) {
      if (shell.current) ro.observe(shell.current);
      if (main.current) ro.observe(main.current);
      const scroller = shell.current ? scrollParent(shell.current) : null;
      if (scroller) ro.observe(scroller);
    }
    return () => {
      window.removeEventListener('resize', update);
      ro?.disconnect();
    };
    // Measured from the elements; the refs themselves do not change.
  }, [shell, main, embedded]);
  return box;
}

/**
 * Open one of Cloudroom's own pages, such as Settings → Agents ('/settings/providers'). Cloudroom's
 * app routes on the browser's history (react-router's browser history), so a pushed entry and a
 * popstate event move it there without reloading, as its own links do.
 */
export function openCloudroomPage(path: string): void {
  const h = window.history;
  const idx = (h.state as { idx?: unknown } | null)?.idx;
  h.pushState({ usr: null, key: Math.random().toString(36).slice(2, 10), idx: typeof idx === 'number' ? idx + 1 : 0 }, '', path);
  window.dispatchEvent(new PopStateEvent('popstate', { state: h.state }));
}

/** Cloudroom's Settings → Agents, where agents (harnesses) are connected and their models set up. */
export const CLOUDROOM_AGENTS_SETTINGS = '/settings/providers';

/** Cloudroom's machines by name, for machineName(): ids stay internal. Read once a minute; null until read. */
export function useMachineRefs(): readonly MachineRef[] | null {
  const rpc = useGov();
  return useLive(async () => ((await rpc.call('machines.names', null)) as { machines: MachineRef[] }).machines, [rpc], 60_000).data;
}

/**
 * A row's Details button and the panel it shows: closed at first, a native button (Enter and Space
 * work), aria-expanded says whether it is open and aria-controls names the panel. The button and
 * the panel are placed apart (the panel takes its own line under the row).
 */
export function useDetails(about: string, lines: string[]): { button: ReactNode; panel: ReactNode } {
  const [open, setOpen] = useState(false);
  const id = useId();
  return {
    button: (
      <button type="button" className="op-link op-details-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        <svg className="op-details-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 6l6 6-6 6" />
        </svg>
        Details<span className="op-sr-only"> about {about}</span>
      </button>
    ),
    panel: (
      <div id={id} className="op-details" hidden={!open}>
        {lines.map((l) => (
          <p key={l}>{l}</p>
        ))}
      </div>
    ),
  };
}
