// Resizable panes. The sidebar, the detail panel and the dividers inside
// panels (unstaged / staged files, a workspace's commits / files, a pull
// request's description / checks) are dragged by a thin handle on their
// edge. A size is a CSS variable on the document (`--pane-<id>`), so every
// tab, open or not, shares it, and dragging never re-renders anything. Sizes
// are remembered; double-clicking a handle (or Home on it) restores the default.
import { useRef } from 'react';
import { readJson, writeJson } from './ui.tsx';
import type { KeyboardEvent, PointerEvent } from 'react';

interface Spec {
  /** Pixels, or a share of the space two panes split (`ratio`). */
  ratio?: boolean;
  def: number;
  min: number;
  max: number;
}

export const PANES = {
  side: { def: 264, min: 180, max: 560 },
  detail: { def: 384, min: 280, max: 820 },
  'pr-checks': { def: 320, min: 200, max: 640 },
  'ws-commits': { def: 170, min: 48, max: 900 },
  wip: { ratio: true, def: 0.5, min: 0.12, max: 0.88 },
} satisfies Record<string, Spec>;

export type PaneId = keyof typeof PANES;

const KEY = 'trellis.panes';
/** The graph always keeps at least this much width. */
const MIN_CENTER = 520;

function saved(): Partial<Record<PaneId, number>> {
  const raw = readJson<unknown>(KEY, {});
  return raw && typeof raw === 'object' ? raw : {};
}

function save(id: PaneId, value: number | null) {
  const all = saved();
  if (value === null) delete all[id];
  else all[id] = value;
  writeJson(KEY, all);
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

function apply(id: PaneId, value: number | null) {
  const style = document.documentElement.style;
  const spec: Spec = PANES[id];
  if (value === null) {
    style.removeProperty(`--pane-${id}`);
    style.removeProperty(`--pane-${id}-rest`);
  } else if (spec.ratio) {
    // Two variables: flex-grow can't always compute `1 - x` itself.
    style.setProperty(`--pane-${id}`, String(value));
    style.setProperty(`--pane-${id}-rest`, String(1 - value));
  } else {
    style.setProperty(`--pane-${id}`, `${Math.round(value)}px`);
  }
}

/** The size pane `id` is set to: what a drag or a key press starts from.
 *  Never the size measured on screen, which a narrow window or a short list
 *  makes smaller than the setting without the user having chosen it. */
function current(id: PaneId): number {
  const set = parseFloat(document.documentElement.style.getPropertyValue(`--pane-${id}`));
  return Number.isFinite(set) ? set : PANES[id].def;
}

/** Puts the remembered sizes in place; called once at startup. */
export function applySavedPanes() {
  for (const [id, value] of Object.entries(saved())) {
    const spec: Spec | undefined = PANES[id as PaneId];
    if (spec && typeof value === 'number' && Number.isFinite(value)) apply(id as PaneId, clamp(value, spec.min, spec.max));
  }
}

/** The width of the sidebar or the detail panel of the window `el` is in
 *  (0 when it isn't shown). */
export function paneWidth(el: HTMLElement, pane: 'side' | 'detail'): number {
  const found = el.closest('.main')?.querySelector(pane === 'side' ? ':scope > .sidebar' : ':scope > .detail-slot > .detail');
  return found?.getBoundingClientRect().width ?? 0;
}

/** The widest a side pane may be now, leaving the graph its room. */
export function sideRoom(el: HTMLElement, other: 'side' | 'detail'): number {
  const main = el.closest('.main')?.getBoundingClientRect().width ?? window.innerWidth;
  return main - paneWidth(el, other) - MIN_CENTER;
}

/** A drag handle that resizes pane `id`. `total` reads, for a ratio, the
 *  space the two panes share; `dir` is -1 when the pane grows as the pointer
 *  moves left or up; `room` caps it. */
export function Splitter({
  id,
  axis,
  dir = 1,
  total,
  room,
  className = '',
  label,
}: {
  id: PaneId;
  axis: 'x' | 'y';
  dir?: 1 | -1;
  total?: (handle: HTMLElement) => number;
  room?: (handle: HTMLElement) => number;
  className?: string;
  label: string;
}) {
  const spec: Spec = PANES[id];
  const drag = useRef<(Measured & { from: number; value: number; moved: boolean }) | null>(null);

  /** The pane's size (in pixels, from the size that is set: see `current`)
   *  and how far it may go, in the stored unit (pixels, or a share of `scale`
   *  pixels): read once per drag or key press, since the layout around it
   *  doesn't change meanwhile. */
  interface Measured {
    size: number;
    lo: number;
    hi: number;
    scale: number;
  }
  const measure = (el: HTMLElement): Measured => {
    const scale = spec.ratio && total ? total(el) || 1 : 1;
    const hi = spec.ratio ? spec.max : Math.min(spec.max, room ? room(el) : Infinity);
    return { size: current(id) * scale, lo: spec.min, hi, scale };
  };

  const start = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const m = measure(el);
    drag.current = { ...m, from: axis === 'x' ? e.clientX : e.clientY, value: m.size / m.scale, moved: false };
    document.body.classList.add('pane-dragging', `pane-dragging-${axis}`);
  };

  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const moved = ((axis === 'x' ? e.clientX : e.clientY) - d.from) * dir;
    if (!moved && !d.moved) return;
    d.moved = true;
    d.value = clamp((d.size + moved) / d.scale, d.lo, d.hi);
    apply(id, d.value);
  };

  const end = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    document.body.classList.remove('pane-dragging', `pane-dragging-${axis}`);
    // A click on the handle is not a choice of size.
    if (d.moved) save(id, d.value);
  };

  const reset = () => {
    apply(id, null);
    save(id, null);
  };

  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    const grow = axis === 'x' ? { ArrowRight: 1, ArrowLeft: -1 } : { ArrowDown: 1, ArrowUp: -1 };
    if (e.key === 'Home') {
      e.preventDefault();
      reset();
      return;
    }
    const sign = grow[e.key as keyof typeof grow];
    if (!sign) return;
    e.preventDefault();
    const { size: now, lo, hi, scale } = measure(e.currentTarget);
    const value = clamp((now + sign * dir * step) / scale, lo, hi);
    apply(id, value);
    save(id, value);
  };

  return (
    <div
      className={`pane-split ${axis} ${className}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={label}
      tabIndex={0}
      data-pane={id}
      data-tip={`${label}: drag to resize, double-click to reset`}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={reset}
      onKeyDown={key}
    />
  );
}
