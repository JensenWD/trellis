// Resizable panes. The sidebar, the detail panel and the dividers inside
// panels (unstaged / staged files, a workspace's commits / files, a pull
// request's description / checks) are dragged by a thin handle on their
// edge. A size is a CSS variable on the document (`--pane-<id>`), so every
// tab, open or not, shares it, and dragging never re-renders anything. Sizes
// are remembered; double-clicking a handle (or Home on it) restores the default.
import { useRef } from 'react';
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
const MIN_CENTER = 360;

function saved(): Partial<Record<PaneId, number>> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function save(id: PaneId, value: number | null) {
  try {
    const all = saved();
    if (value === null) delete all[id];
    else all[id] = value;
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* not remembered */
  }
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

/** The widest a side pane may be now, leaving the graph its room. */
export function sideRoom(el: HTMLElement, other: 'side' | 'detail'): number {
  const main = el.closest('.main');
  const pane = main?.querySelector(other === 'side' ? ':scope > .sidebar' : ':scope > .detail');
  const used = pane instanceof HTMLElement ? pane.getBoundingClientRect().width : 0;
  return (main?.getBoundingClientRect().width ?? window.innerWidth) - used - MIN_CENTER;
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
  const drag = useRef<{ from: number; size: number; total: number; value: number; moved: boolean } | null>(null);

  const limits = (el: HTMLElement, totalPx: number) => {
    if (spec.ratio) return { lo: spec.min, hi: spec.max, scale: totalPx || 1 };
    return { lo: spec.min, hi: Math.min(spec.max, room ? room(el) : Infinity), scale: 1 };
  };

  const set = (value: number) => {
    apply(id, value);
    if (drag.current) drag.current.value = value;
  };

  const start = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const t = total ? total(el) : 0;
    const value = current(id);
    drag.current = { from: axis === 'x' ? e.clientX : e.clientY, size: spec.ratio ? value * (t || 1) : value, total: t, value, moved: false };
    document.body.classList.add('pane-dragging', `pane-dragging-${axis}`);
  };

  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const { lo, hi, scale } = limits(e.currentTarget, d.total);
    const moved = ((axis === 'x' ? e.clientX : e.clientY) - d.from) * dir;
    if (!moved && !d.moved) return;
    d.moved = true;
    set(clamp((d.size + moved) / scale, lo, hi));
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
    const el = e.currentTarget;
    const t = total ? total(el) : 0;
    const { lo, hi, scale } = limits(el, t);
    const value = clamp((current(id) * scale + sign * dir * step) / scale, lo, hi);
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
