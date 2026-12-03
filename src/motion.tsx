// Movement that needs measuring: where something was before an update and
// where it is after (files travelling between the staging lists, queue rows
// changing places, commits arriving in the graph, the HEAD mark sliding).
// The CSS-only motion lives at the end of styles.css.
//
// Everything here goes through play(), which does nothing when the system
// asks for reduced motion: the stylesheet's media queries don't reach
// animations started from script.
import { Component, useRef } from 'react';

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

function seenIn(rect: DOMRect, box: Element | null): boolean {
  if (!box) return true;
  const b = box.getBoundingClientRect();
  return rect.bottom > b.top && rect.top < b.bottom;
}

/** Where each marked row (`data-flip`) under `scope` is now. Nothing for a
 *  scope in a tab that is not shown, or too long. */
export function places(scope: Element | null): Places | null {
  if (!scope || motionOff() || !onScreen(scope)) return null;
  const rows = marked(scope);
  if (rows.length === 0 || rows.length > MAX_ROWS) return null;
  const map: Places = new Map();
  for (const el of rows) {
    const rect = el.getBoundingClientRect();
    map.set(el.dataset.flip!, { rect, seen: seenIn(rect, el.parentElement) });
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
  const now = new Set(rows.map((el) => el.dataset.flip!));
  const travellers: { el: HTMLElement; from: DOMRect; to: DOMRect }[] = [];
  const up: { el: HTMLElement; moving: Animation }[] = [];
  let down = false;
  for (const el of rows) {
    const to = el.getBoundingClientRect();
    const was = before.get(el.dataset.flip!);
    if (was) {
      const dx = was.rect.left - to.left;
      const dy = was.rect.top - to.top;
      if ((dx || dy) && (was.seen || seenIn(to, el.parentElement))) {
        const moving = play(el, 'flip', [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }]);
        if (moving && dy > 0) up.push({ el, moving });
        if (dy < 0) down = true;
      }
      continue;
    }
    const source = el.dataset.flipFrom;
    const from = source && !now.has(source) ? before.get(source) : undefined;
    if (from?.seen && seenIn(to, el.parentElement)) travellers.push({ el, from: from.rect, to });
  }
  // Rows changing places cross: the ones on their way up pass over the rest.
  if (down) for (const { el, moving } of up) raise(el, moving);
  if (travellers.length <= MAX_TRAVEL) for (const t of travellers) travel(t.el, t.from, t.to);
}

/** Puts a row above its neighbours, on the colour behind it, while it moves. */
function raise(el: HTMLElement, moving: Animation) {
  let behind = '';
  for (let p: Element | null = el; p && !behind; p = p.parentElement) {
    const colour = getComputedStyle(p).backgroundColor;
    if (colour && colour !== 'transparent' && !/,\s*0\)$/.test(colour)) behind = colour;
  }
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
