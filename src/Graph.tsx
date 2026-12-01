// The commit graph: a virtualised list of rows, each with ref badges, the
// lane drawing computed by the Rust core, and commit metadata.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Archive, Check, Cloud, GitBranch, Search, Tag } from 'lucide-react';
import { branchMenu, checkoutRef, commitMenu } from './actions.ts';
import type { RefInfo, Row, Snapshot } from './types.ts';
import { formatDate, formatShortDate, laneColor, shortSha, useApp } from './ui.tsx';

export const ROW_H = 34;
const PAD = 14;
const MAX_GRAPH_W = 200;
const COL = { refs: 170, author: 130, date: 148, sha: 78, subjectMin: 180 };
const OVERSCAN = 12;

/** Lanes get narrower when a history has many parallel branches. */
const laneWidth = (lanes: number) => (lanes > 18 ? 10 : 16);

function refOrder(r: RefInfo): number {
  if (r.current) return 0;
  return r.kind === 'head' ? 1 : r.kind === 'remote' ? 2 : 3;
}

function GraphCell({
  row,
  width,
  laneW,
  isHead,
  hasRefs,
}: {
  row: Row;
  width: number;
  laneW: number;
  isHead: boolean;
  hasRefs: boolean;
}) {
  const laneX = (lane: number) => PAD + lane * laneW;
  const R = laneW / 2 - 1; // corner radius of lane turns
  const mid = ROW_H / 2;
  const xc = laneX(row.col);
  const color = laneColor(row.color);
  const dashed = row.kind !== 'commit';
  return (
    <svg className="graph-cell" width={width} height={ROW_H} aria-hidden="true">
      {hasRefs && <path d={`M0 ${mid}H${xc}`} stroke={color} strokeWidth={1} opacity={0.45} />}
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
      {row.kind === 'wip' ? (
        <circle cx={xc} cy={mid} r={5} className="node-hollow" stroke={color} strokeDasharray="2.5 2.5" />
      ) : row.kind === 'stash' ? (
        <rect x={xc - 4.5} y={mid - 4.5} width={9} height={9} rx={2} className="node-hollow" stroke={color} />
      ) : (
        <>
          {isHead && <circle cx={xc} cy={mid} r={8} className="node-hollow" stroke={color} />}
          <circle cx={xc} cy={mid} r={row.parents.length > 1 ? 3.5 : 5} fill={color} />
        </>
      )}
    </svg>
  );
}

function RefBadge({ r, color }: { r: RefInfo; color: string }) {
  const ctx = useApp();
  const Icon = r.kind === 'tag' ? Tag : r.kind === 'remote' ? Cloud : r.current ? Check : GitBranch;
  return (
    <span
      className={`ref-badge ${r.kind} ${r.current ? 'current' : ''}`}
      style={{ '--c': color } as React.CSSProperties}
      title={`${r.short}${r.current ? ' (checked out)' : ''} — double-click to check out`}
      onDoubleClick={(e) => {
        e.stopPropagation();
        void checkoutRef(ctx, r);
      }}
      onContextMenu={(e) => {
        e.stopPropagation();
        ctx.menu(e, branchMenu(ctx, r));
      }}
    >
      <Icon size={12} strokeWidth={2.4} />
      <span>{r.short}</span>
    </span>
  );
}

interface RowProps {
  row: Row;
  refs: RefInfo[] | undefined;
  graphWidth: number;
  laneW: number;
  selected: boolean;
  isHead: boolean;
  dim: boolean;
  fileCount: number;
}

const GraphRow = memo(function GraphRow({ row, refs, graphWidth, laneW, selected, isHead, dim, fileCount }: RowProps) {
  const ctx = useApp();
  const color = laneColor(row.color);
  const shown = refs?.slice(0, 2) ?? [];
  const extra = (refs?.length ?? 0) - shown.length;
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
      <div className="cell refs">
        {shown.map((r) => (
          <RefBadge key={r.name} r={r} color={color} />
        ))}
        {extra > 0 && (
          <span className="ref-more" title={refs!.slice(2).map((r) => r.short).join('\n')}>
            +{extra}
          </span>
        )}
      </div>
      <GraphCell row={row} width={graphWidth} laneW={laneW} isHead={isHead} hasRefs={shown.length > 0} />
      <div className="cell subject">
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
      <div className="cell author">{row.author}</div>
      <div className="cell date" title={formatDate(row.date)}>
        {formatShortDate(row.date)}
      </div>
      <div className="cell sha">{row.kind === 'wip' ? '' : shortSha(row.id)}</div>
    </div>
  );
});

export function Graph({
  snap,
  revealRequest,
  onLoadMore,
}: {
  snap: Snapshot;
  revealRequest: { id: string; n: number } | null;
  onLoadMore: () => void;
}) {
  const ctx = useApp();
  const scroller = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [size, setSize] = useState({ w: 900, h: 600 });
  const height = size.h;
  const [query, setQuery] = useState('');
  const [matchAt, setMatchAt] = useState(0);
  const { rows } = snap;

  const refsBySha = useMemo(() => {
    const map = new Map<string, RefInfo[]>();
    for (const r of snap.refs) {
      const list = map.get(r.sha);
      if (list) list.push(r);
      else map.set(r.sha, [r]);
    }
    for (const list of map.values()) list.sort((a, b) => refOrder(a) - refOrder(b));
    return map;
  }, [snap.refs]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const hits: number[] = [];
    rows.forEach((r, i) => {
      if (
        r.subject.toLowerCase().includes(q) ||
        r.author.toLowerCase().includes(q) ||
        r.id.toLowerCase().startsWith(q) ||
        refsBySha.get(r.id)?.some((ref) => ref.short.toLowerCase().includes(q))
      )
        hits.push(i);
    });
    return hits;
  }, [query, rows, refsBySha]);
  const matchSet = useMemo(() => (matches ? new Set(matches) : null), [matches]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);

  const scrollToIndex = (index: number) => {
    const el = scroller.current;
    if (!el || index < 0) return;
    const top = index * ROW_H;
    if (top < el.scrollTop || top + ROW_H > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, top - el.clientHeight / 2 + ROW_H / 2);
    }
  };

  useEffect(() => {
    if (revealRequest) scrollToIndex(rows.findIndex((r) => r.id === revealRequest.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealRequest]);

  const jump = (delta: number) => {
    if (!matches?.length) return;
    const next = (matchAt + delta + matches.length) % matches.length;
    setMatchAt(next);
    scrollToIndex(matches[next]);
    ctx.select(rows[matches[next]].id);
  };

  const laneW = laneWidth(snap.maxLanes);
  const graphWidth = Math.min(MAX_GRAPH_W, Math.max(56, PAD * 2 + (snap.maxLanes - 1) * laneW));
  // Drop the least important columns when the panel is too narrow for the message.
  const room = size.w - COL.refs - graphWidth - COL.sha - COL.subjectMin;
  const showDate = room >= COL.date;
  const showAuthor = room >= COL.date + COL.author;
  const cols = [
    `${COL.refs}px`,
    `${graphWidth}px`,
    'minmax(0, 1fr)',
    ...(showAuthor ? [`${COL.author}px`] : []),
    ...(showDate ? [`${COL.date}px`] : []),
    `${COL.sha}px`,
  ].join(' ');
  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW_H) + OVERSCAN);
  const style = { '--cols': cols, '--row-h': `${ROW_H}px` } as React.CSSProperties;

  return (
    <div className={`graph ${showAuthor ? '' : 'no-author'} ${showDate ? '' : 'no-date'}`} style={style}>
      <div className="graph-head" role="row">
        <div className="cell">Branch / Tag</div>
        <div className="cell">Graph</div>
        <div className="cell search">
          <Search size={13} />
          <input
            type="search"
            aria-label="Search commits"
            placeholder="Search commits, authors, hashes…"
            value={query}
            spellCheck={false}
            onChange={(e) => {
              setQuery(e.target.value);
              setMatchAt(-1);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') jump(e.shiftKey ? -1 : 1);
              if (e.key === 'Escape') setQuery('');
            }}
          />
          {matches && <span className="match-count">{matches.length} found</span>}
        </div>
        <div className="cell author">Author</div>
        <div className="cell date">Date</div>
        <div className="cell">Hash</div>
      </div>
      <div
        className="graph-scroll"
        ref={scroller}
        role="grid"
        aria-label="Commit history"
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      >
        <div style={{ height: rows.length * ROW_H + (snap.hasMore ? 44 : 0), position: 'relative' }}>
          <div style={{ transform: `translateY(${first * ROW_H}px)` }}>
            {rows.slice(first, last).map((row, i) => (
              <GraphRow
                key={row.id}
                row={row}
                refs={refsBySha.get(row.id)}
                graphWidth={graphWidth}
                laneW={laneW}
                selected={ctx.selected === row.id}
                isHead={row.id === snap.head}
                dim={matchSet !== null && !matchSet.has(first + i)}
                fileCount={snap.files.length}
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
    </div>
  );
}
