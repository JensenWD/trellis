// Left panel: branches, remotes, tags, stashes and worktrees.
import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Crosshair,
  Eye,
  EyeOff,
  FolderTree,
  GitBranch,
  Plus,
  Tag,
} from 'lucide-react';
import {
  addRemote,
  addWorktree,
  branchMenu,
  checkoutRef,
  createBranch,
  remoteMenu,
  stashChanges,
  stashMenu,
  worktreeMenu,
} from './actions.ts';
import type { RefInfo } from './types.ts';
import { isHidden, isShown, isSoloed, toggleHidden } from './filter.ts';
import { baseName, useApp } from './ui.tsx';

function Section({
  title,
  count,
  onAdd,
  addLabel,
  extra,
  children,
}: {
  title: string;
  count: number;
  onAdd?: () => void;
  addLabel?: string;
  /** More header buttons, before the add button. */
  extra?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section className="side-section">
      <header>
        <button className="side-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>{title}</span>
          <span className="count">{count}</span>
        </button>
        {extra}
        {onAdd && (
          <button className="icon-btn" aria-label={addLabel} title={addLabel} onClick={onAdd}>
            <Plus size={14} />
          </button>
        )}
      </header>
      {open && <div className="side-items">{children}</div>}
    </section>
  );
}

/** Sections start with this many items; the rest render on demand. */
const SECTION_PAGE = 80;

/** Renders the first items of a long list with a "show all" control. */
function Limited<T>({ items, children }: { items: T[]; children: (item: T) => ReactNode }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, SECTION_PAGE);
  return (
    <>
      {shown.map(children)}
      {shown.length < items.length && (
        <button className="side-item side-more" onClick={() => setAll(true)}>
          Show all {items.length}…
        </button>
      )}
    </>
  );
}

/** Shows or hides a whole group of refs (all tags, all remote branches). */
function GroupEye({ prefix, what }: { prefix: string; what: string }) {
  const ctx = useApp();
  const hidden = isHidden(ctx.filter, prefix);
  return (
    <button
      className={`icon-btn ${hidden ? 'on' : ''}`}
      aria-label={hidden ? `Show ${what} in graph` : `Hide ${what} in graph`}
      title={hidden ? `Show ${what} in graph` : `Hide ${what} in graph`}
      onClick={() => ctx.setFilter(toggleHidden(ctx.filter, prefix))}
    >
      {hidden ? <EyeOff size={13} /> : <Eye size={13} />}
    </button>
  );
}

function RefItem({ r, label }: { r: RefInfo; label?: string }) {
  const ctx = useApp();
  const Icon = r.kind === 'tag' ? Tag : r.kind === 'remote' ? Cloud : r.current ? Check : GitBranch;
  const hidden = !r.current && isHidden(ctx.filter, r.name);
  const soloed = isSoloed(ctx.filter, r.name);
  return (
    <button
      className={`side-item ${r.current ? 'current' : ''} ${ctx.selected === r.sha ? 'active' : ''} ${isShown(ctx.filter, r) ? '' : 'filtered'}`}
      title={`${r.worktree ? `${r.short} — checked out in ${r.worktree}` : r.short}${hidden ? ' (hidden from the graph)' : ''}${soloed ? ' (soloed)' : ''}`}
      onClick={() => ctx.select(r.sha, true)}
      onDoubleClick={() => void checkoutRef(ctx, r)}
      onContextMenu={(e) => ctx.menu(e, branchMenu(ctx, r))}
    >
      <Icon size={13} />
      <span className="side-label">{label ?? r.short}</span>
      {r.worktree && <FolderTree size={11} className="dim-icon" />}
      {r.gone && <span className="chip warn">gone</span>}
      {r.behind > 0 && <span className="chip">↓{r.behind}</span>}
      {r.ahead > 0 && <span className="chip">↑{r.ahead}</span>}
      {soloed && <Crosshair size={12} className="solo-mark" aria-label="Soloed" />}
      {!r.current && (
        // Quick toggle; the context menu offers the same (and solo) by keyboard.
        <span
          className={`side-eye ${hidden ? 'on' : ''}`}
          aria-hidden="true"
          title={hidden ? 'Show in graph' : 'Hide in graph'}
          onClick={(e) => {
            e.stopPropagation();
            ctx.setFilter(toggleHidden(ctx.filter, r.name));
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {hidden ? <EyeOff size={12} /> : <Eye size={12} />}
        </span>
      )}
    </button>
  );
}

export function Sidebar() {
  const ctx = useApp();
  const { snap } = ctx;
  const [filter, setFilter] = useState('');
  const q = filter.trim().toLowerCase();
  const match = (text: string) => !q || text.toLowerCase().includes(q);

  const heads = snap.refs.filter((r) => r.kind === 'head' && match(r.short));
  const remoteRefs = snap.refs.filter((r) => r.kind === 'remote' && match(r.short));
  const tags = snap.refs.filter((r) => r.kind === 'tag' && match(r.short)).reverse();
  const stashes = snap.stashes.filter((s) => match(s.message));
  const worktrees = snap.worktrees.filter((w) => match(w.path) || match(w.branch ?? ''));

  return (
    <aside className="sidebar">
      <input
        className="side-filter"
        type="search"
        aria-label="Filter branches, tags, stashes and worktrees"
        placeholder="Filter…"
        value={filter}
        spellCheck={false}
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="side-scroll">
        <Section title="Local" count={heads.length} onAdd={() => void createBranch(ctx)} addLabel="Create branch">
          <Limited items={heads}>{(r) => <RefItem key={r.name} r={r} />}</Limited>
        </Section>
        <Section
          title="Remote"
          count={remoteRefs.length}
          onAdd={() => void addRemote(ctx)}
          addLabel="Add remote"
          extra={<GroupEye prefix="refs/remotes/" what="remote branches" />}
        >
          {snap.remotes.map((remote) => {
            const items = remoteRefs.filter((r) => r.remote === remote);
            if (!items.length && q && !match(remote)) return null;
            return (
              <div key={remote}>
                <button
                  className={`side-group ${isHidden(ctx.filter, `refs/remotes/${remote}/`) ? 'filtered' : ''}`}
                  title={`${remote}: click for fetch, edit, rename, remove and hide`}
                  onContextMenu={(e) => ctx.menu(e, remoteMenu(ctx, remote))}
                  onClick={(e) => ctx.menu(e, remoteMenu(ctx, remote))}
                >
                  {remote}
                </button>
                <Limited items={items}>
                  {(r) => <RefItem key={r.name} r={r} label={r.short.slice(remote.length + 1)} />}
                </Limited>
              </div>
            );
          })}
          {snap.remotes.length === 0 && <div className="side-empty">No remotes</div>}
        </Section>
        <Section title="Tags" count={tags.length} extra={<GroupEye prefix="refs/tags/" what="tags" />}>
          <Limited items={tags}>{(r) => <RefItem key={r.name} r={r} />}</Limited>
        </Section>
        <Section title="Stashes" count={stashes.length} onAdd={() => void stashChanges(ctx)} addLabel="Stash changes">
          {stashes.map((s) => (
            <button
              key={s.sha}
              className={`side-item ${ctx.selected === s.sha ? 'active' : ''}`}
              title={`${s.name}: ${s.message}`}
              onClick={() => ctx.select(s.sha, true)}
              onContextMenu={(e) => ctx.menu(e, stashMenu(ctx, s))}
            >
              <Archive size={13} />
              <span className="side-label">{s.message}</span>
            </button>
          ))}
        </Section>
        <Section title="Worktrees" count={worktrees.length} onAdd={() => void addWorktree(ctx)} addLabel="Add worktree">
          {worktrees.map((w) => (
            <button
              key={w.path}
              className={`side-item worktree ${w.current ? 'current' : ''}`}
              title={`${w.path}${w.current ? ' (open)' : ' — double-click to open'}`}
              onClick={() => w.head && ctx.select(w.head, true)}
              onDoubleClick={() => !w.current && !w.prunable && void ctx.openRepo(w.path)}
              onContextMenu={(e) => ctx.menu(e, worktreeMenu(ctx, w))}
            >
              {w.current ? <Check size={13} /> : <FolderTree size={13} />}
              <span className="side-label">
                {baseName(w.path)}
                <span className="side-sub">{w.branch ?? (w.head ? `detached ${w.head.slice(0, 7)}` : 'bare')}</span>
              </span>
              {w.prunable && <span className="chip warn">missing</span>}
              {w.locked && <span className="chip">locked</span>}
            </button>
          ))}
        </Section>
      </div>
    </aside>
  );
}
