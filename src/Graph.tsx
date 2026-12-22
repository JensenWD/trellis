// The commit graph: a virtualised list of rows, each with ref badges, the
// lane drawing computed by the Rust core, and commit metadata. Columns have
// no header to read, only a thin strip above the rows: drag a border there to
// resize one, right-click it to move, show or hide one. Rows can be searched
// and filtered by author from the toolbar (non-matching rows are dimmed,
// never removed: lanes are laid out over the full list).
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { ArrowLeft, ArrowRight, Archive, Check, ChevronDown, ChevronUp, Cloud, GitBranch, Search, Tag, User, X } from 'lucide-react';
import { branchMenu, checkoutRef, commitMenu, remoteBranch, syncedBranchMenu } from './actions.ts';
import { Avatar, addGithubAvatars, avatarsEnabled, setAvatarsEnabled } from './Avatar.tsx';
import { core } from './api.ts';
import { NO_FILTER, isEmpty, isHidden, same as sameFilter } from './filter.ts';
import { Before, SPRING, motionOff, onScreen, play, stop } from './motion.tsx';
import type { RefInfo, Row, Snapshot } from './types.ts';
import { formatDate, formatShortDate, keys, laneColor, shortSha, useApp, useMinute } from './ui.tsx';

export const ROW_H = 34;
/** Room beside the outer lanes: the ring around HEAD's picture fits. */
const PAD = 17;
const OVERSCAN = 12;
/** Lanes the graph column shows unless it is made wider: the rest are
 *  reached by scrolling it sideways. */
const VISIBLE_LANES = 5;
/** How long an author GitHub gave no answer for waits before being asked again. */
const AVATAR_RETRY_MS = 60_000;
const AVATAR = 22;
const SEARCH_KEYS = keys('⌘F', 'Ctrl+F');

/** Lanes are wider when commits are drawn as pictures. */
const laneWidth = (avatars: boolean) => (avatars ? 26 : 16);

// ---- columns -------------------------------------------------------------------

type ColumnId = 'refs' | 'graph' | 'subject' | 'author' | 'date' | 'sha';

const COLUMNS: Record<ColumnId, { label: string; width: number; min: number }> = {
  refs: { label: 'Branch / Tag', width: 170, min: 70 },
  graph: { label: 'Graph', width: 0, min: 40 },
  subject: { label: 'Message', width: 0, min: 180 },
  author: { label: 'Author', width: 130, min: 70 },
  date: { label: 'Date', width: 124, min: 80 },
  sha: { label: 'Hash', width: 78, min: 60 },
};
const DEFAULT_ORDER: ColumnId[] = ['refs', 'graph', 'subject', 'author', 'date', 'sha'];
/** Hidden until shown from the header menu: the message gets the room. */
const DEFAULT_HIDDEN: ColumnId[] = ['sha'];
/** Bumped when the defaults change in a way saved settings should pick up. */
const PREFS_VERSION = 2;
/** Dropped first, in this order, when the panel is too narrow for the message. */
const AUTO_HIDE: ColumnId[] = ['date', 'author'];
/** Below this panel width (a window under about 1150px with both side
 *  panels open) the Branch / Tag column folds into the message, as badges
 *  ahead of it: the message is what shrinks last. It folds sooner when the
 *  shown columns leave the message no room: before any of them is dropped. */
const FOLD_REFS_BELOW = 560;
const COLUMNS_KEY = 'trellis.columns';

interface ColumnPrefs {
  version?: number;
  order: ColumnId[];
  /** Hidden by the user; wins over the automatic hiding for narrow panels. */
  hidden: ColumnId[];
  widths: Partial<Record<ColumnId, number>>;
}

const isColumn = (c: unknown): c is ColumnId => typeof c === 'string' && c in COLUMNS;

function loadColumns(): ColumnPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(COLUMNS_KEY) ?? 'null') as Partial<ColumnPrefs> | null;
    const order = Array.isArray(raw?.order) ? raw.order.filter(isColumn) : [];
    const valid = order.length === DEFAULT_ORDER.length && new Set(order).size === order.length;
    const widths: ColumnPrefs['widths'] = {};
    for (const [c, w] of Object.entries(raw?.widths ?? {})) {
      if (isColumn(c) && typeof w === 'number' && Number.isFinite(w)) widths[c] = Math.max(COLUMNS[c].min, Math.round(w));
    }
    if (!raw) return defaultColumns();
    let hidden = (Array.isArray(raw.hidden) ? raw.hidden.filter(isColumn) : []).filter((c) => c !== 'subject');
    // Settings saved before the hash column was hidden by default lose it once.
    if ((raw.version ?? 1) < 2 && !hidden.includes('sha')) hidden = [...hidden, 'sha'];
    return { version: PREFS_VERSION, order: valid ? order : DEFAULT_ORDER, hidden, widths };
  } catch {
    return defaultColumns();
  }
}

function defaultColumns(): ColumnPrefs {
  return { version: PREFS_VERSION, order: DEFAULT_ORDER, hidden: DEFAULT_HIDDEN, widths: {} };
}

function saveColumns(prefs: ColumnPrefs) {
  try {
    localStorage.setItem(COLUMNS_KEY, JSON.stringify(prefs));
  } catch {
    /* not remembered */
  }
}

function refOrder(r: RefInfo): number {
  if (r.current) return 0;
  return r.kind === 'head' ? 1 : r.kind === 'remote' ? 2 : 3;
}

/** One badge in the graph: a ref, plus the remote branches of the same name
 *  folded into it when a local branch and its remote copies are at the same
 *  commit (`main` and `origin/main` show as one `main` with both icons). */
export interface Pill {
  ref: RefInfo;
  synced: RefInfo[];
}

/** The refs of one commit as badges, in display order. A remote branch folds
 *  into the local branch of the same name on the same commit. */
export function pills(refs: RefInfo[]): Pill[] {
  const sorted = [...refs].sort((a, b) => refOrder(a) - refOrder(b));
  const heads = new Map<string, Pill>();
  const out: Pill[] = [];
  for (const r of sorted) {
    const target = remoteBranch(r);
    const local = target && heads.get(target.branch);
    if (local) {
      local.synced.push(r);
      continue;
    }
    const pill = { ref: r, synced: [] };
    if (r.kind === 'head') heads.set(r.short, pill);
    out.push(pill);
  }
  return out;
}

// ---- rows ----------------------------------------------------------------------

function GraphCell({
  row,
  width,
  lanesWidth,
  laneW,
  isHead,
  connect,
  avatar,
}: {
  row: Row;
  /** The column's width, and that of all the lanes: more, when it scrolls. */
  width: number;
  lanesWidth: number;
  laneW: number;
  isHead: boolean;
  /** Draw the line from the ref badges (directly to the left) to the node. */
  connect: boolean;
  /** Draw the commit as its author's picture (merges stay small dots). */
  avatar: boolean;
}) {
  const laneX = (lane: number) => PAD + lane * laneW;
  const R = laneW / 2 - 1; // corner radius of lane turns
  const mid = ROW_H / 2;
  const xc = laneX(row.col);
  const color = laneColor(row.color);
  const dashed = row.kind !== 'commit';
  const picture = avatar && row.kind === 'commit' && row.parents.length <= 1;
  const svg = (
    <svg className="graph-cell" width={lanesWidth} height={ROW_H} aria-hidden="true">
      {connect && <path d={`M0 ${mid}H${xc}`} stroke={color} strokeWidth={1} opacity={0.45} />}
      {row.through.map(([lane, c]) => (
        <path key={`t${lane}`} d={`M${laneX(lane)} 0V${ROW_H}`} stroke={laneColor(c)} />
      ))}
      {row.ins.map(([lane, c]) => {
        const x = laneX(lane);
        if (lane === row.col) return <path key={`i${lane}`} d={`M${x} 0V${mid}`} stroke={laneColor(c)} />;
        const dir = xc > x ? 1 : -1;
        return (
          <path
            key={`i${lane}`}
            d={`M${x} 0V${mid - R}Q${x} ${mid} ${x + dir * R} ${mid}H${xc}`}
            stroke={laneColor(c)}
          />
        );
      })}
      {row.outs.map(([lane, c]) => {
        const x = laneX(lane);
        const dash = dashed ? '3 3' : undefined;
        if (lane === row.col)
          return <path key={`o${lane}`} d={`M${x} ${mid}V${ROW_H}`} stroke={laneColor(c)} strokeDasharray={dash} />;
        const dir = x > xc ? 1 : -1;
        return (
          <path
            key={`o${lane}`}
            d={`M${xc} ${mid}H${x - dir * R}Q${x} ${mid} ${x} ${mid + R}V${ROW_H}`}
            stroke={laneColor(c)}
            strokeDasharray={dash}
          />
        );
      })}
      {/* One group, so the node can pop as a whole when its commit arrives. */}
      <g className="node">
        {row.kind === 'wip' ? (
          <circle cx={xc} cy={mid} r={5} className="node-hollow" stroke={color} strokeDasharray="2.5 2.5" />
        ) : row.kind === 'stash' ? (
          <rect x={xc - 4.5} y={mid - 4.5} width={9} height={9} rx={2} className="node-hollow" stroke={color} />
        ) : picture ? (
          <>
            {isHead && <circle cx={xc} cy={mid} r={AVATAR / 2 + 4.5} className="node-hollow node-head" stroke={color} />}
            <circle cx={xc} cy={mid} r={AVATAR / 2 + 1.5} className="node-ring" stroke={color} />
          </>
        ) : (
          <>
            {isHead && <circle cx={xc} cy={mid} r={8} className="node-hollow node-head" stroke={color} />}
            <circle cx={xc} cy={mid} r={row.parents.length > 1 ? 3.5 : 5} fill={color} />
          </>
        )}
      </g>
    </svg>
  );
  return (
    <div className={`graph-cell-wrap ${lanesWidth > width ? 'more' : ''}`} style={{ width, '--lane': color } as React.CSSProperties}>
      <div className="graph-lanes-view">
        <div className="graph-lanes" style={{ width: lanesWidth }}>
          {svg}
          {picture && (
            <Avatar
              email={row.email}
              name={row.author}
              size={AVATAR}
              style={{ position: 'absolute', left: xc - AVATAR / 2, top: mid - AVATAR / 2 }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function RefBadge({ pill, color }: { pill: Pill; color: string }) {
  const ctx = useApp();
  const { ref: r, synced } = pill;
  const Icon = r.kind === 'tag' ? Tag : r.kind === 'remote' ? Cloud : r.current ? Check : GitBranch;
  const tip = synced.length
    ? `${r.short}: the local branch and ${synced.map((s) => s.short).join(' and ')} are at this commit`
    : undefined;
  return (
    <span
      className={`ref-badge ${r.kind} ${r.current ? 'current' : ''} ${synced.length ? 'synced' : ''}`}
      style={{ '--c': color } as React.CSSProperties}
      data-ref={r.name}
      data-synced={synced.map((s) => s.name).join(' ') || undefined}
      data-tip={tip}
      onDoubleClick={(e) => {
        e.stopPropagation();
        void checkoutRef(ctx, r);
      }}
      onContextMenu={(e) => {
        e.stopPropagation();
        ctx.menu(e, synced.length ? syncedBranchMenu(ctx, r, synced) : branchMenu(ctx, r));
      }}
    >
      <Icon size={12} strokeWidth={2.4} aria-label={r.kind === 'head' ? 'Local branch' : undefined} />
      {synced.length > 0 && <Cloud size={12} strokeWidth={2.4} className="synced-icon" aria-label="On the remote too" />}
      <span>{r.short}</span>
    </span>
  );
}

interface RowProps {
  row: Row;
  refs: Pill[] | undefined;
  columns: ColumnId[];
  graphWidth: number;
  lanesWidth: number;
  laneW: number;
  connect: boolean;
  avatar: boolean;
  selected: boolean;
  isHead: boolean;
  dim: boolean;
  fileCount: number;
  /** The Branch / Tag column is folded: its badges lead the message. */
  inlineRefs: boolean;
  /** The date column's text: an age for recent commits, so it changes with time. */
  when: string;
}

const GraphRow = memo(function GraphRow({
  row,
  refs,
  columns,
  graphWidth,
  lanesWidth,
  laneW,
  connect,
  avatar,
  selected,
  isHead,
  dim,
  fileCount,
  when,
  inlineRefs,
}: RowProps) {
  const ctx = useApp();
  const color = laneColor(row.color);
  const shown = refs?.slice(0, 2) ?? [];
  const extra = (refs?.length ?? 0) - shown.length;
  // Hovering truncated badges (or "+N") expands them in place, over the
  // graph, to their full names.
  const [expanded, setExpanded] = useState(false);
  const cell = (c: ColumnId) => {
    switch (c) {
      case 'refs':
        return (
          <div
            key={c}
            className={`cell refs ${expanded ? 'expanded' : ''}`}
            onMouseEnter={(e) => {
              const clipped = [...e.currentTarget.querySelectorAll('.ref-badge > span')].some(
                (el) => el.scrollWidth > el.clientWidth,
              );
              if (clipped || extra > 0) setExpanded(true);
            }}
            onMouseLeave={() => setExpanded(false)}
          >
            {shown.map((p) => (
              <RefBadge key={p.ref.name} pill={p} color={color} />
            ))}
            {extra > 0 && <span className="ref-more">+{extra}</span>}
            {expanded && (
              <div className="refs-full">
                {refs!.map((p) => (
                  <RefBadge key={p.ref.name} pill={p} color={color} />
                ))}
              </div>
            )}
          </div>
        );
      case 'graph':
        return (
          <GraphCell
            key={c}
            row={row}
            width={graphWidth}
            lanesWidth={lanesWidth}
            laneW={laneW}
            isHead={isHead}
            connect={connect && shown.length > 0}
            avatar={avatar}
          />
        );
      case 'subject':
        return (
          <div key={c} className={`cell subject ${inlineRefs && refs?.length ? 'with-refs' : ''}`}>
            {inlineRefs && !!refs?.length && (
              <span className="inline-refs" data-tip={refs.length > 1 ? refs.map((p) => p.ref.short).join('\n') : undefined}>
                <RefBadge pill={refs[0]} color={color} />
                {refs.length > 1 && <span className="ref-more">+{refs.length - 1}</span>}
              </span>
            )}
            {row.kind === 'wip' ? (
              <span className="wip-label">
                Uncommitted changes <span className="count">{fileCount}</span>
              </span>
            ) : row.kind === 'stash' ? (
              <span className="stash-label">
                <Archive size={12} /> {row.subject}
              </span>
            ) : (
              row.subject
            )}
          </div>
        );
      case 'author':
        return (
          <div key={c} className="cell author">
            {row.author}
          </div>
        );
      case 'date':
        return (
          <div key={c} className="cell date" data-tip={formatDate(row.date)}>
            {when}
          </div>
        );
      case 'sha':
        return (
          <div key={c} className="cell sha">
            {row.kind === 'wip' ? '' : shortSha(row.id)}
          </div>
        );
    }
  };
  return (
    <div
      className={`row ${selected ? 'selected' : ''} ${dim ? 'dim' : ''} ${row.kind}`}
      role="row"
      aria-selected={selected}
      data-id={row.id}
      onClick={() => ctx.select(row.id)}
      onContextMenu={(e) => {
        ctx.select(row.id);
        ctx.menu(e, commitMenu(ctx, row));
      }}
    >
      {columns.map(cell)}
    </div>
  );
});

// ---- movement ------------------------------------------------------------------
// Rows are a fixed height and painted in isolation (contain: strict), so a
// row only ever moves by transform, and what crosses rows (the HEAD mark)
// is drawn above them.

/** Past this many commits arriving at once (a long pull, a rebase), the
 *  graph changes without movement. */
const MAX_ARRIVALS = 12;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface GraphBefore {
  snap: Snapshot;
  /** The checked-out branch's badge and the ring around HEAD's node, where
   *  they are on screen: measured from the top left of the rows. */
  badge: Box | null;
  ring: Box | null;
}

function boxIn(content: Element, selector: string): { el: HTMLElement; box: Box } | null {
  const el = content.querySelector<HTMLElement>(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const c = content.getBoundingClientRect();
  return { el, box: { x: r.left - c.left, y: r.top - c.top, w: r.width, h: r.height } };
}

// Not the copies in an expanded badge list.
const CURRENT_BADGE = '.row > .cell.refs > .ref-badge.current, .inline-refs > .ref-badge.current';
const HEAD_RING = '.node-head';

/** The ring around HEAD's node, unless it is scrolled out of the column. */
function ringIn(content: Element) {
  const ring = boxIn(content, HEAD_RING);
  const cell = ring?.el.closest('.graph-cell-wrap')?.getBoundingClientRect();
  if (!ring || !cell) return null;
  const middle = ring.box.x + ring.box.w / 2 + content.getBoundingClientRect().left;
  return middle >= cell.left && middle <= cell.right ? ring : null;
}

function graphBefore(content: HTMLElement | null, snap: Snapshot): GraphBefore | null {
  if (!content || motionOff() || !onScreen(content)) return null;
  return { snap, badge: boxIn(content, CURRENT_BADGE)?.box ?? null, ring: ringIn(content)?.box ?? null };
}

function graphAfter(content: HTMLElement | null, before: GraphBefore, snap: Snapshot) {
  if (!content || motionOff() || !onScreen(content)) return;
  const old = before.snap;
  // Only what git did: not the first full load, a filter, or another page.
  if (old.partial || snap.partial || old.repo.root !== snap.repo.root || !sameFilter(old.filter, snap.filter)) return;
  // The HEAD mark first: it measures where things are, before rows move.
  slideHead(content, before, snap);
  arrive(content, old, snap);
}

/** New commits open where they land and their nodes pop; the rows they
 *  push aside slide to their new places. */
function arrive(content: HTMLElement, old: Snapshot, snap: Snapshot) {
  const was = new Map(old.rows.map((r, i) => [r.id, i]));
  const at = new Map(snap.rows.map((r, i) => [r.id, i]));
  // Older commits loaded at the end are not arrivals.
  let lastKept = -1;
  snap.rows.forEach((r, i) => {
    if (was.has(r.id)) lastKept = i;
  });
  // Any new row: the uncommitted-changes row and a stash open the same way,
  // or the rows they push aside would start on top of them.
  const arrived = snap.rows.filter((r, i) => i < lastKept && !was.has(r.id));
  if (arrived.length > MAX_ARRIVALS) return;
  const fresh = new Set(arrived.map((r) => r.id));
  for (const el of content.querySelectorAll<HTMLElement>('.row[data-id]')) {
    const id = el.dataset.id!;
    stop(el, 'row');
    if (fresh.has(id)) {
      play(el, 'row', [{ opacity: 0, clipPath: 'inset(0 0 100% 0)' }, { opacity: 1, clipPath: 'inset(0)' }]);
      for (const node of el.querySelectorAll('.node, .graph-cell-wrap .avatar')) {
        play(node, 'node', [{ transform: 'scale(0.3)', opacity: 0 }, { transform: 'none', opacity: 1 }], {
          duration: 320,
          delay: 80,
          easing: SPRING,
          fill: 'backwards',
        });
      }
      continue;
    }
    const from = was.get(id);
    const to = at.get(id);
    if (from === undefined || to === undefined || from === to) continue;
    // From further than this the row would cross the whole view.
    if (Math.abs(from - to) > MAX_ARRIVALS) continue;
    play(el, 'row', [{ transform: `translateY(${(from - to) * ROW_H}px)` }, { transform: 'none' }]);
  }
}

/** On a checkout the filled badge and the ring around the node leave the
 *  old commit for the new one: a copy of each crosses the rows, and the
 *  real ones show as it lands. Only when both ends are on screen. */
function slideHead(content: HTMLElement, before: GraphBefore, snap: Snapshot) {
  if (before.snap.head === snap.head && before.snap.branch === snap.branch) return;
  const pairs = [
    [before.badge, boxIn(content, CURRENT_BADGE), 'background-color'],
    [before.ring, ringIn(content), 'stroke'],
  ] as const;
  for (const [from, to, paint] of pairs) {
    if (!from || !to) continue;
    // A commit or a pull mostly lands HEAD on the row it was on: no rows to cross.
    if (Math.abs(from.y + from.h / 2 - (to.box.y + to.box.h / 2)) < ROW_H / 2) continue;
    const look = getComputedStyle(to.el);
    const ghost = document.createElement('div');
    ghost.className = 'head-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    if (paint === 'stroke') {
      ghost.style.border = `1.6px solid ${look.stroke}`;
      ghost.style.borderRadius = '50%';
    } else {
      ghost.style.background = look.backgroundColor;
      ghost.style.borderRadius = look.borderRadius;
    }
    // It sits where it will land and is carried there from where it was:
    // a transform, so that crossing the rows lays nothing out again.
    const at = to.box;
    Object.assign(ghost.style, { left: `${at.x}px`, top: `${at.y}px`, width: `${at.w}px`, height: `${at.h}px` });
    const sx = at.w ? from.w / at.w : 1;
    const sy = at.h ? from.h / at.h : 1;
    content.append(ghost);
    const moving = play(ghost, 'head', [
      { transform: `translate(${from.x - at.x}px, ${from.y - at.y}px) scale(${sx}, ${sy})`, opacity: 1 },
      { transform: 'none', opacity: 1, offset: 0.7 },
      { transform: 'none', opacity: 0 },
    ]);
    if (!moving) {
      ghost.remove();
      continue;
    }
    stop(to.el, 'head');
    play(to.el, 'head', [{ opacity: 0 }, { opacity: 0, offset: 0.7 }, { opacity: 1 }]);
    moving.onfinish = moving.oncancel = () => ghost.remove();
  }
}

// ---- graph ---------------------------------------------------------------------

export function Graph({
  snap,
  searchSlot,
  revealRequest,
  compact,
  onLoadMore,
}: {
  snap: Snapshot;
  /** A narrow window: the Branch / Tag column folds into the message
   *  whatever room the graph has (a drawer may cover part of it). */
  compact: boolean;
  /** Where the commit search goes: the toolbar's right edge. */
  searchSlot: HTMLElement | null;
  revealRequest: { id: string; n: number } | null;
  onLoadMore: () => void;
}) {
  const ctx = useApp();
  const now = useMinute();
  const scroller = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [size, setSize] = useState({ w: 900, h: 600 });
  const height = size.h;
  const [query, setQuery] = useState('');
  const [author, setAuthor] = useState<string | null>(null);
  const [matchAt, setMatchAt] = useState(-1);
  const [prefs, setPrefs] = useState<ColumnPrefs>(loadColumns);
  const [avatars, setAvatars] = useState(avatarsEnabled);
  const { rows } = snap;
  const filter = ctx.filter ?? NO_FILTER;

  const updatePrefs = (next: ColumnPrefs) => {
    setPrefs(next);
    saveColumns(next);
  };

  // Badges: refs hidden from the graph lose theirs (the checked-out branch
  // always keeps its badge).
  const refsBySha = useMemo(() => {
    const map = new Map<string, RefInfo[]>();
    for (const r of snap.refs) {
      if (!r.current && isHidden(filter, r.name)) continue;
      const list = map.get(r.sha);
      if (list) list.push(r);
      else map.set(r.sha, [r]);
    }
    // Folded after the filter: a hidden remote branch leaves a plain local badge.
    return new Map([...map].map(([sha, list]) => [sha, pills(list)]));
  }, [snap.refs, filter]);

  const authors = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) if (r.kind === 'commit') counts.set(r.author, (counts.get(r.author) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [rows]);

  // Rows matching both the search text and the author filter; the rest dim.
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q && author === null) return null;
    const hits: number[] = [];
    rows.forEach((r, i) => {
      if (author !== null && (r.kind !== 'commit' || r.author !== author)) return;
      if (
        !q ||
        r.subject.toLowerCase().includes(q) ||
        r.author.toLowerCase().includes(q) ||
        r.id.toLowerCase().startsWith(q) ||
        refsBySha.get(r.id)?.some((p) => [p.ref, ...p.synced].some((ref) => ref.short.toLowerCase().includes(q)))
      )
        hits.push(i);
    });
    return hits;
  }, [query, author, rows, refsBySha]);
  const matchSet = useMemo(() => (matches ? new Set(matches) : null), [matches]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    // Not while its tab is in the background (it keeps its layout there, and
    // would re-render on every window resize); measured again when shown.
    const measure = () => {
      if (!ctx.active) return;
      const [w, h] = [el.clientWidth, el.clientHeight];
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [ctx.active]);

  /** Set below, once the column's width is known. */
  const showLaneRef = useRef<(row: Row | undefined) => void>(() => undefined);
  const scrollToIndex = (index: number) => {
    const el = scroller.current;
    if (!el || index < 0) return;
    const top = index * ROW_H;
    if (top < el.scrollTop || top + ROW_H > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, top - el.clientHeight / 2 + ROW_H / 2);
    }
  };

  useEffect(() => {
    if (!revealRequest) return;
    const at = rows.findIndex((r) => r.id === revealRequest.id);
    scrollToIndex(at);
    showLaneRef.current(rows[at]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealRequest]);

  const jump = (delta: number) => {
    if (!matches?.length) return;
    const next = matchAt < 0 && delta < 0 ? matches.length - 1 : (matchAt + delta + matches.length) % matches.length;
    setMatchAt(next);
    scrollToIndex(matches[next]);
    showLaneRef.current(rows[matches[next]]);
    ctx.select(rows[matches[next]].id);
  };

  // Ask (through the core) which GitHub accounts made the commits on screen,
  // after each complete load. The core answers for each author it could look
  // up, with a picture or with "no account"; those are settled for this
  // repository. The rest (no pushed commit yet, GitHub unreachable, over the
  // core's per-call limit) are asked about again later, a while after the
  // last try.
  const answered = useRef(new Set<string>());
  const asking = useRef(new Set<string>());
  const lastTry = useRef(new Map<string, number>());
  useEffect(() => {
    if (!avatars || snap.partial) return;
    const now = Date.now();
    const seen = new Set<string>();
    const authors: { key: string; email: string; sha: string }[] = [];
    for (const r of snap.rows) {
      const key = r.email.trim().toLowerCase();
      if (r.kind !== 'commit' || !key || seen.has(key)) continue;
      seen.add(key); // rows are newest first: this is the author's newest commit
      if (answered.current.has(key) || asking.current.has(key)) continue;
      if (now - (lastTry.current.get(key) ?? -Infinity) < AVATAR_RETRY_MS) continue;
      authors.push({ key, email: r.email, sha: r.id });
    }
    const root = snap.repo.root;
    const ask = async (list: typeof authors): Promise<void> => {
      for (const a of list) asking.current.add(a.key);
      try {
        const found = await core<Record<string, string | null>>('avatars', {
          root,
          authors: list.map(({ email, sha }) => ({ email, sha })),
        });
        for (const key of Object.keys(found)) answered.current.add(key);
        addGithubAvatars(found);
      } finally {
        const at = Date.now();
        for (const a of list) {
          asking.current.delete(a.key);
          lastTry.current.set(a.key, at);
        }
      }
      // The core looks up a limited number per call: go on while it gets somewhere.
      const rest = list.filter((a) => !answered.current.has(a.key));
      if (rest.length && rest.length < list.length) await ask(rest);
    };
    if (authors.length) ask(authors).catch(() => undefined);
  }, [avatars, snap]);
  const laneW = laneWidth(avatars);
  const lanes = (n: number) => PAD * 2 + (n - 1) * laneW;
  // With more to scroll to, the next lane shows by half, fading out.
  const autoGraph = Math.max(56, snap.maxLanes > VISIBLE_LANES ? lanes(VISIBLE_LANES) + laneW / 2 : lanes(snap.maxLanes));
  const width = (c: ColumnId) => prefs.widths[c] ?? (c === 'graph' ? autoGraph : COLUMNS[c].width);
  const graphWidth = width('graph');
  const lanesWidth = Math.max(graphWidth, lanes(snap.maxLanes));

  // Columns the user shows, then the automatic folding and hiding for
  // narrow panels: the refs fold into the message, then date, then author
  // go, until the message has room. A column the user hid stays hidden
  // however wide the panel is. Memoized so rows only re-render when the
  // columns really change.
  const shown = prefs.order.filter((c) => !prefs.hidden.includes(c));
  const fixed = (l: ColumnId[]) => l.filter((c) => c !== 'subject').reduce((sum, c) => sum + width(c), 0);
  // The refs fold before anything is dropped: also above the fixed width,
  // when the message would otherwise lose the date first.
  const inlineRefs = shown.includes('refs') && (compact || size.w < FOLD_REFS_BELOW || size.w - fixed(shown) < COLUMNS.subject.min);
  const columnKey = (() => {
    let list = inlineRefs ? shown.filter((c) => c !== 'refs') : shown;
    for (const c of AUTO_HIDE) {
      if (size.w - fixed(list) >= COLUMNS.subject.min) break;
      list = list.filter((x) => x !== c);
    }
    return list.join(',');
  })();
  const columns = useMemo(() => columnKey.split(',') as ColumnId[], [columnKey]);
  // The badge-to-node line assumes the badges sit directly left of the graph.
  const connect = columns.indexOf('refs') >= 0 && columns.indexOf('refs') + 1 === columns.indexOf('graph');
  const template = columns.map((c) => (c === 'subject' ? 'minmax(0, 1fr)' : `${width(c)}px`)).join(' ');

  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW_H) + OVERSCAN);
  const style = { '--cols': template, '--row-h': `${ROW_H}px` } as React.CSSProperties;

  // Sideways, only the lanes move: the bar under the column holds how far, and
  // every row follows through one CSS variable, without rendering again.
  const xbar = useRef<HTMLDivElement | null>(null);
  const graphEl = useRef<HTMLDivElement | null>(null);
  const graphScrolls = columns.includes('graph') && lanesWidth > graphWidth;
  const followBar = () => graphEl.current?.style.setProperty('--graph-x', `${xbar.current?.scrollLeft ?? 0}px`);
  useLayoutEffect(followBar, [graphScrolls, lanesWidth, graphWidth]);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !graphScrolls) return;
    const onWheel = (e: WheelEvent) => {
      const by = e.deltaX || (e.shiftKey ? e.deltaY : 0);
      if (!xbar.current || Math.abs(by) <= (e.shiftKey ? 0 : Math.abs(e.deltaY))) return;
      if (!(e.target as Element).closest('.graph-cell-wrap')) return;
      e.preventDefault();
      xbar.current.scrollLeft += by;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [graphScrolls]);
  /** Scrolls the lanes, if need be, until the commit's own is in view. */
  const showLane = (row: Row | undefined) => {
    const bar = xbar.current;
    if (!bar || !row) return;
    const x = PAD + row.col * laneW;
    if (x - PAD < bar.scrollLeft || x + PAD + laneW / 2 > bar.scrollLeft + graphWidth) bar.scrollLeft = x - graphWidth / 2;
  };
  showLaneRef.current = showLane;

  const startResize = (e: ReactPointerEvent, c: ColumnId) => {
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = width(c);
    let latest = prefs;
    const move = (ev: PointerEvent) => {
      const w = Math.max(COLUMNS[c].min, Math.round(startW + ev.clientX - startX));
      latest = { ...prefs, widths: { ...prefs.widths, [c]: w } };
      setPrefs(latest);
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      saveColumns(latest);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  /** Swaps a column with its neighbour on screen (hidden ones are skipped). */
  const move = (c: ColumnId, by: -1 | 1) => {
    const other = columns[columns.indexOf(c) + by];
    if (!other) return;
    const order = [...prefs.order];
    const [i, j] = [order.indexOf(c), order.indexOf(other)];
    [order[i], order[j]] = [order[j], order[i]];
    updatePrefs({ ...prefs, order });
  };

  const columnMenu = (e: React.MouseEvent, at?: ColumnId) =>
    ctx.menu(e, [
      ...(at
        ? [
            {
              label: `Move ${COLUMNS[at].label} column left`,
              icon: ArrowLeft,
              disabled: columns.indexOf(at) <= 0,
              onClick: () => move(at, -1),
            },
            {
              label: `Move ${COLUMNS[at].label} column right`,
              icon: ArrowRight,
              disabled: columns.indexOf(at) >= columns.length - 1,
              onClick: () => move(at, 1),
            },
            { separator: true },
          ]
        : []),
      ...DEFAULT_ORDER.filter((c) => c !== 'subject').map((c) => {
        const hidden = prefs.hidden.includes(c);
        return {
          label: `${hidden ? 'Show' : 'Hide'} ${COLUMNS[c].label} column`,
          onClick: () =>
            updatePrefs({ ...prefs, hidden: hidden ? prefs.hidden.filter((x) => x !== c) : [...prefs.hidden, c] }),
        };
      }),
      { separator: true },
      {
        label: avatars ? 'Hide author pictures' : 'Show author pictures',
        onClick: () => {
          setAvatarsEnabled(!avatars);
          setAvatars(!avatars);
        },
      },
      { separator: true },
      { label: 'Reset columns', onClick: () => updatePrefs(defaultColumns()) },
    ]);

  const authorMenu = (e: React.MouseEvent) =>
    ctx.menu(e, [
      { label: author === null ? '✓ All authors' : 'All authors', onClick: () => setAuthor(null) },
      { separator: true },
      ...authors.slice(0, 40).map(([name, count]) => ({
        label: `${name === author ? '✓ ' : ''}${name} (${count})`,
        onClick: () => {
          setAuthor(name);
          setMatchAt(-1);
        },
      })),
    ]);

  // The date column's text, worked out once per date and minute, not for
  // every row on every scroll.
  const whenOf = useMemo(() => {
    const said = new Map<number, string>();
    return (date: number) => {
      let text = said.get(date);
      if (text === undefined) said.set(date, (text = formatShortDate(date, now)));
      return text;
    };
  }, [now]);

  // What the graph showed before a new snapshot, to move from there to here.
  const shownSnap = useRef(snap);
  const content = useRef<HTMLDivElement | null>(null);

  const soloNames = filter.solo.map((n) => snap.refs.find((r) => r.name === n)?.short ?? n);

  return (
    <div className="graph" style={style} ref={graphEl}>
      {!isEmpty(filter) && (
        <div className="graph-filter" role="status">
          {filter.solo.length ? (
            <span>
              Showing only <strong>{soloNames.join(', ')}</strong>
            </span>
          ) : (
            <span>
              {filter.hide.length} hidden from the graph:{' '}
              <span className="dim">{filter.hide.map((h) => h.replace(/^refs\/(heads|remotes|tags)\//, '').replace(/^refs\//, '') || 'all').join(', ')}</span>
            </span>
          )}
          <span className="spacer" />
          <button className="btn small" onClick={() => ctx.setFilter(NO_FILTER)}>
            Show all
          </button>
        </div>
      )}
      {/* Column names for assistive technology; on screen, a strip to grab. */}
      <div className="graph-head" role="row" onContextMenu={(e) => columnMenu(e)}>
        {columns.map((c) => (
          <div
            key={c}
            className={`cell head-${c}`}
            role="columnheader"
            data-tip="Drag a border to resize; right-click to move, show or hide columns"
            onContextMenu={(e) => {
              e.stopPropagation();
              columnMenu(e, c);
            }}
          >
            <span className="head-label">{COLUMNS[c].label}</span>
            {c !== 'subject' && (
              <span
                className="col-resize"
                role="separator"
                aria-orientation="vertical"
                aria-label={`Resize ${COLUMNS[c].label} column`}
                onPointerDown={(e) => startResize(e, c)}
                onDoubleClick={() => {
                  const widths = { ...prefs.widths };
                  delete widths[c];
                  updatePrefs({ ...prefs, widths });
                }}
              />
            )}
          </div>
        ))}
      </div>
      {searchSlot &&
        createPortal(
          <div className="search">
            <Search size={13} />
            <input
              type="search"
              aria-label="Search commits"
              placeholder="Search commits"
              value={query}
              spellCheck={false}
              onChange={(e) => {
                setQuery(e.target.value);
                setMatchAt(-1);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') jump(e.shiftKey ? -1 : 1);
                if (e.key === 'Escape') {
                  // The search's own: a diff or file open over the graph stays.
                  e.stopPropagation();
                  if (query) setQuery('');
                  else e.currentTarget.blur();
                }
              }}
            />
            {!query && author === null && <kbd className="search-keys">{SEARCH_KEYS}</kbd>}
            {author !== null && (
              <span className="chip author-chip" data-tip={`Only commits by ${author} are highlighted`}>
                by {author}
                <button aria-label="Clear author filter" onClick={() => setAuthor(null)}>
                  <X size={11} />
                </button>
              </span>
            )}
            {matches && (
              <>
                <span className="match-count">
                  {matchAt >= 0 && matches.length ? `${matchAt + 1} of ${matches.length}` : `${matches.length} found`}
                </span>
                <button className="icon-btn" aria-label="Previous match" disabled={!matches.length} onClick={() => jump(-1)}>
                  <ChevronUp size={14} />
                </button>
                <button className="icon-btn" aria-label="Next match" disabled={!matches.length} onClick={() => jump(1)}>
                  <ChevronDown size={14} />
                </button>
              </>
            )}
            <button
              className={`icon-btn ${author !== null ? 'on' : ''}`}
              aria-label="Filter by author"
              data-tip="Filter by author"
              onClick={authorMenu}
            >
              <User size={14} />
            </button>
          </div>,
          searchSlot,
        )}
      <div className="graph-body">
        <div
          className="graph-scroll"
          ref={scroller}
          role="grid"
          aria-label="Commit history"
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        >
          <Before<GraphBefore>
            take={() => (shownSnap.current === snap ? null : graphBefore(content.current, shownSnap.current))}
            apply={(before) => {
              shownSnap.current = snap;
              if (before) graphAfter(content.current, before, snap);
            }}
          />
          <div ref={content} style={{ height: rows.length * ROW_H + (snap.hasMore ? 44 : 0), position: 'relative' }}>
            <div style={{ transform: `translateY(${first * ROW_H}px)` }}>
              {rows.slice(first, last).map((row, i) => (
                <GraphRow
                  key={row.id}
                  row={row}
                  refs={refsBySha.get(row.id)}
                  columns={columns}
                  graphWidth={graphWidth}
                  lanesWidth={lanesWidth}
                  laneW={laneW}
                  connect={connect}
                  avatar={avatars}
                  selected={ctx.selected === row.id}
                  isHead={row.id === snap.head}
                  dim={matchSet !== null && !matchSet.has(first + i)}
                  fileCount={snap.files.length}
                  inlineRefs={inlineRefs}
                  when={whenOf(row.date)}
                />
              ))}
            </div>
            {snap.hasMore && (
              <button className="btn load-more" style={{ top: rows.length * ROW_H + 8 }} onClick={onLoadMore}>
                Load older commits
              </button>
            )}
          </div>
          {rows.length === 0 && <div className="empty">No commits yet. Stage some files and make the first one.</div>}
        </div>
        {graphScrolls && (
          <div className="graph-xbar" aria-hidden="true">
            <div ref={xbar} style={{ gridColumn: columns.indexOf('graph') + 1 }} onScroll={followBar}>
              <div style={{ width: lanesWidth }} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
