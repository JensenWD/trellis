// Movement that needs measuring: where something was before an update and
// where it is after (files travelling between the staging lists, queue rows
// changing places, commits arriving in the graph, the HEAD mark sliding).
// The CSS-only motion lives at the end of styles.css.
//
// Everything here goes through play(), which does nothing when the system
// asks for reduced motion: the stylesheet's media queries don't reach
// animations started from script.
import { Component, useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');

/** --ease and --dur-3 in styles.css. */
export const EASE = 'cubic-bezier(0.2, 0, 0, 1)';
export const DUR = 200;
/** A slight overshoot, for something popping into place. */
export const SPRING = 'cubic-bezier(0.3, 1.5, 0.5, 1)';

export const motionOff = () => reduce.matches;

/** Starts an animation, named so that a later one can take over from it
 *  (and so that the browser tests can find it). */
export function play(el: Element, id: string, frames: Keyframe[], options: KeyframeAnimationOptions = {}): Animation | null {
  if (motionOff() || typeof el.animate !== 'function') return null;
  return el.animate(frames, { duration: DUR, easing: EASE, ...options, id });
}

/** Ends an element's animations of one name where they stand. */
export function stop(el: Element, id: string) {
  if (typeof el.getAnimations !== 'function') return;
  for (const a of el.getAnimations()) if (a.id === id) a.cancel();
}

/** Laid out and in the tab being shown: a tab in the background keeps its
 *  layout (visibility: hidden under `.app[hidden]`), so it still has a box. */
export const onScreen = (el: Element) => el.getClientRects().length > 0 && !el.closest('[hidden]');

/** Runs `take` just before React changes the page and hands what it
 *  returned to `apply` just after: the one place in React where the old
 *  layout can still be measured. Rendered beside what it measures; draws
 *  nothing. */
export class Before<T> extends Component<{ take: () => T | null; apply: (before: T | null) => void }> {
  getSnapshotBeforeUpdate(): T | null {
    return this.props.take();
  }

  componentDidUpdate(_props: unknown, _state: unknown, before: T | null) {
    this.props.apply(before);
  }

  render() {
    return null;
  }
}

// ---- lists --------------------------------------------------------------------

interface Place {
  rect: DOMRect;
  /** Inside its list's box, not scrolled out of it. */
  seen: boolean;
}

export type Places = Map<string, Place>;

/** Past this many rows a list changes at once, without movement. */
const MAX_ROWS = 300;
/** Past this many rows leaving for another list (Stage all on a big change),
 *  they just appear there. */
const MAX_TRAVEL = 12;

const marked = (scope: Element) => [...scope.querySelectorAll<HTMLElement>('[data-flip]')];

/** Each list's box, read once per pass. */
type Boxes = Map<Element, DOMRect>;

function seenIn(rect: DOMRect, box: Element | null, boxes: Boxes): boolean {
  if (!box) return true;
  let b = boxes.get(box);
  if (!b) boxes.set(box, (b = box.getBoundingClientRect()));
  return rect.bottom > b.top && rect.top < b.bottom;
}

/** Where each marked row (`data-flip`) under `scope` is now. Nothing for a
 *  scope in a tab that is not shown, or too long. */
export function places(scope: Element | null): Places | null {
  if (!scope || motionOff() || !onScreen(scope)) return null;
  const rows = marked(scope);
  if (rows.length === 0 || rows.length > MAX_ROWS) return null;
  const map: Places = new Map();
  const boxes: Boxes = new Map();
  for (const el of rows) {
    const rect = el.getBoundingClientRect();
    map.set(el.dataset.flip!, { rect, seen: seenIn(rect, el.parentElement, boxes) });
  }
  return map;
}

/** Moves each marked row from where it was to where it is. A row that is
 *  new, names where it may have come from (`data-flip-from`), and whose
 *  source is gone, travels from there: across list boundaries, so as a
 *  copy above the page while the row itself waits. */
export function settle(scope: Element | null, before: Places | null) {
  if (!scope || !before || motionOff() || !onScreen(scope)) return;
  const rows = marked(scope);
  if (rows.length > MAX_ROWS) return;
  for (const el of rows) {
    stop(el, 'flip');
    lower(el);
  }
  // Everything is read first, then everything is started: reading a row's
  // place after starting another's animation would lay the page out again
  // for each row.
  const now = new Set(rows.map((el) => el.dataset.flip!));
  const boxes: Boxes = new Map();
  const at = rows.map((el) => {
    const to = el.getBoundingClientRect();
    return { el, to, seen: seenIn(to, el.parentElement, boxes) };
  });
  const slides: { el: HTMLElement; dx: number; dy: number }[] = [];
  const travellers: { el: HTMLElement; from: DOMRect; to: DOMRect }[] = [];
  for (const { el, to, seen } of at) {
    const was = before.get(el.dataset.flip!);
    if (was) {
      const dx = was.rect.left - to.left;
      const dy = was.rect.top - to.top;
      if ((dx || dy) && (was.seen || seen)) slides.push({ el, dx, dy });
      continue;
    }
    const source = el.dataset.flipFrom;
    const from = source && !now.has(source) ? before.get(source) : undefined;
    if (from?.seen && seen) travellers.push({ el, from: from.rect, to });
  }
  // Rows changing places cross: the ones on their way up pass over the rest.
  const crossing = slides.some((s) => s.dy < 0) && slides.some((s) => s.dy > 0);
  const behind = new Map(crossing ? slides.filter((s) => s.dy > 0).map((s) => [s.el, backdrop(s.el)] as const) : []);
  for (const { el, dx, dy } of slides) {
    const moving = play(el, 'flip', [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }]);
    const colour = behind.get(el);
    if (moving && colour !== undefined) raise(el, moving, colour);
  }
  if (travellers.length <= MAX_TRAVEL) for (const t of travellers) travel(t.el, t.from, t.to);
}

/** The colour showing behind a row: its own, or the nearest painted one. */
function backdrop(el: Element): string {
  for (let p: Element | null = el; p; p = p.parentElement) {
    const colour = getComputedStyle(p).backgroundColor;
    if (colour && colour !== 'transparent' && !/,\s*0\)$/.test(colour)) return colour;
  }
  return '';
}

/** Puts a row above its neighbours, on the colour behind it, while it moves. */
function raise(el: HTMLElement, moving: Animation, behind: string) {
  const { position, zIndex, backgroundColor } = el.style;
  raised.set(el, { moving, restore: { position, zIndex, backgroundColor } });
  Object.assign(el.style, { position: 'relative', zIndex: '1', backgroundColor: behind });
  // A cancelled animation says so later, perhaps after the row was raised
  // again: only the animation that raised it puts it back.
  moving.onfinish = moving.oncancel = () => {
    if (raised.get(el)?.moving === moving) lower(el);
  };
}

const raised = new WeakMap<HTMLElement, { moving: Animation; restore: Partial<CSSStyleDeclaration> }>();

function lower(el: HTMLElement) {
  const was = raised.get(el);
  if (!was) return;
  Object.assign(el.style, was.restore);
  raised.delete(el);
}

function travel(el: HTMLElement, from: DOMRect, to: DOMRect) {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.removeAttribute('data-flip');
  copy.removeAttribute('data-flip-from');
  copy.removeAttribute('tabindex');
  copy.setAttribute('aria-hidden', 'true');
  copy.classList.add('flip-copy');
  Object.assign(copy.style, {
    left: `${to.left}px`,
    top: `${to.top}px`,
    width: `${to.width}px`,
    height: `${to.height}px`,
  });
  document.body.append(copy);
  const moving = play(copy, 'travel', [
    { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` },
    { transform: 'none' },
  ]);
  if (!moving) {
    copy.remove();
    return;
  }
  // The row holds its place, unseen, until its copy lands on it.
  // Under its own name: a later change to the lists must not show it early.
  const waiting = play(el, 'wait', [{ visibility: 'hidden' }, { visibility: 'hidden' }]);
  const done = () => {
    copy.remove();
    waiting?.cancel();
  };
  moving.onfinish = done;
  moving.oncancel = done;
}

// ---- counts -------------------------------------------------------------------

/** A count that rolls to its new number when it changes (not when it first
 *  shows). The movement is the stylesheet's. */
export function Roll({ value }: { value: number }) {
  const first = useRef(value);
  const changed = useRef(false);
  if (value !== first.current) changed.current = true;
  return (
    <span key={value} className={changed.current ? 'roll' : undefined}>
      {value}
    </span>
  );
}

// ---- leaving ------------------------------------------------------------------

/** --dur-2 in styles.css: something small going away. */
export const DUR_LEAVE = 140;

/** A list as it was rendered, with the items that have since left it kept in
 *  their places (`gone`) until `forget` says they have finished leaving.
 *  With reduced motion they go at once, and so do those `atOnce` picks. */
export function useLeaving<T>(items: T[], key: (item: T) => string | number, atOnce?: (item: T) => boolean) {
  const shown = useRef<{ item: T; gone: boolean }[]>([]);
  const forgotten = useRef(new Set<string | number>());
  const [, redraw] = useState(0);
  const now = new Set(items.map(key));
  const out: { item: T; gone: boolean }[] = [];
  const placed = new Set<string | number>();
  let next = 0;
  const upTo = (k: string | number) => {
    while (next < items.length) {
      const item = items[next++];
      const at = key(item);
      if (placed.has(at)) continue;
      placed.add(at);
      out.push({ item, gone: false });
      if (at === k) return;
    }
  };
  for (const was of shown.current) {
    const k = key(was.item);
    if (now.has(k)) upTo(k);
    else if (!forgotten.current.has(k) && !motionOff() && !atOnce?.(was.item)) out.push({ item: was.item, gone: true });
  }
  upTo(NaN);
  // What has finished leaving is out of the list now, for good.
  forgotten.current.clear();
  shown.current = out;
  const forget = useCallback((k: string | number) => {
    forgotten.current.add(k);
    redraw((n) => n + 1);
  }, []);
  return [out, forget] as const;
}

/** Something that has left its list: it fades and folds up along `axis`
 *  (taking the gap after it with it), then calls `onDone`. It can't be
 *  reached meanwhile. */
export function Leaving({
  axis,
  onDone,
  className,
  children,
}: {
  axis: 'x' | 'y';
  onDone: () => void;
  className: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useLayoutEffect(() => {
    const el = ref.current!;
    const style = getComputedStyle(el);
    const list = el.parentElement ? getComputedStyle(el.parentElement) : null;
    const gap = parseFloat((axis === 'x' ? list?.columnGap : list?.rowGap) ?? '') || 0;
    const size = axis === 'x' ? el.offsetWidth : el.offsetHeight;
    const [min, max] = axis === 'x' ? ['minWidth', 'maxWidth'] : ['minHeight', 'maxHeight'];
    const sides = axis === 'x' ? ['Left', 'Right'] : ['Top', 'Bottom'];
    const from: Keyframe = { opacity: 1, [min]: `${size}px`, [max]: `${size}px` };
    const to: Keyframe = { opacity: 0, [min]: '0px', [max]: '0px' };
    for (const side of sides) {
      from[`padding${side}`] = style.getPropertyValue(`padding-${side.toLowerCase()}`);
      from[`border${side}Width`] = style.getPropertyValue(`border-${side.toLowerCase()}-width`);
      to[`padding${side}`] = '0px';
      to[`border${side}Width`] = '0px';
    }
    const after = `margin${sides[1]}`;
    from[after] = style.getPropertyValue(`margin-${sides[1].toLowerCase()}`);
    to[after] = `${-gap}px`;
    const leaving = play(el, 'leave', [from, to], { duration: DUR_LEAVE, fill: 'forwards' });
    if (!leaving) {
      done.current();
      return;
    }
    leaving.onfinish = () => done.current();
    return () => leaving.cancel();
  }, [axis]);
  return (
    <div ref={ref} className={`${className} leaving`} inert aria-hidden="true">
      {children}
    </div>
  );
}

// ---- folding along the tab strip ------------------------------------------------

/**
 * A tab folding shut along its row (`open` false: to nothing, and held
 * there until it is taken away), or opening out to its own width. `from`:
 * how wide it is now, if another fold had it part way; by default it starts
 * shut when opening and at its width when shutting. Its contents are cut
 * off meanwhile, not squeezed.
 */
export function foldAcross(el: HTMLElement, open: boolean, from?: number): Animation | null {
  if (motionOff() || typeof el.animate !== 'function') return null;
  const style = getComputedStyle(el);
  const list = el.parentElement ? getComputedStyle(el.parentElement) : null;
  const gap = parseFloat(list?.columnGap ?? '') || 0;
  const width = el.getBoundingClientRect().width;
  const full: Keyframe = { opacity: 1, minWidth: `${width}px`, maxWidth: `${width}px`, marginRight: style.marginRight };
  const shut: Keyframe = { opacity: 0, minWidth: '0px', maxWidth: '0px', marginRight: `${-gap}px` };
  for (const side of ['Left', 'Right']) {
    full[`padding${side}`] = style.getPropertyValue(`padding-${side.toLowerCase()}`);
    full[`border${side}Width`] = style.getPropertyValue(`border-${side.toLowerCase()}-width`);
    shut[`padding${side}`] = '0px';
    shut[`border${side}Width`] = '0px';
  }
  const start =
    from === undefined
      ? open
        ? shut
        : full
      : from <= 0
        ? shut
        : { ...full, minWidth: `${from}px`, maxWidth: `${from}px`, opacity: width ? Math.min(1, from / width) : 1 };
  el.style.overflow = 'hidden';
  const folding = play(el, 'fold', [start, open ? full : shut], { fill: open ? 'none' : 'forwards' });
  if (!folding) {
    el.style.overflow = '';
    return null;
  }
  // Another fold may have taken over by the time this one says it is done.
  folding.onfinish = folding.oncancel = () => {
    if (!el.getAnimations().some((a) => a.id === 'fold' && a !== folding && a.playState === 'running')) el.style.overflow = '';
  };
  return folding;
}

/**
 * Something beside a tab-strip label that opens out to its width when it
 * comes (`state` 'in') or folds away before it goes ('out'); with no state,
 * it just shows (a group restored collapsed).
 */
export function FoldIn({ state, className, children }: { state: 'in' | 'out' | null; className: string; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !state) return;
    const width = `${el.scrollWidth}px`;
    const shown: Keyframe = { maxWidth: width, opacity: 1 };
    const gone: Keyframe = { maxWidth: '0px', opacity: 0 };
    const moving = play(el, 'fold-in', state === 'in' ? [gone, shown] : [shown, gone], { fill: state === 'out' ? 'forwards' : 'none' });
    return () => moving?.cancel();
  }, [state]);
  return (
    <span ref={ref} className={className} aria-hidden={state === 'out' || undefined}>
      {children}
    </span>
  );
}
