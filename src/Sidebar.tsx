// Left panel: branches, remotes, tags, stashes and worktrees. Sections start
// collapsed; names with slashes are grouped into folders (`astra/feature-101`
// sits in an `astra` folder). What is open is remembered per repository.
import { Fragment, createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Cloud,
  Crosshair,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderTree,
  GitBranch,
  MoreHorizontal,
  Plug,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  SquareTerminal,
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
} from './actions.ts';
import type { AttentionBucket, RefInfo, WorkspaceState, Worktree } from './types.ts';
import {
  ATTENTION_LABEL,
  ATTENTION_ORDER,
  AttentionBadge,
  LIVENESS_LABEL,
  age,
  ago,
  attentionOf,
  agentItems,
  connectAgent,
  newWorkspace,
  openTerminal,
  prStaleDays,
  staleTip,
  stateOf,
  useAgentSetups,
  workspaceItems,
  workspacePr,
  workspaceStale,
  wsKey,
} from './workspaces.ts';
import { CiIcon } from './CiIcon.tsx';
import { canCheckout, checkoutPr, checksSummary, ciLabel, createPullRequest, openLink, prForRef } from './pulls.ts';
import { isHidden, isShown, isSoloed, toggleHidden } from './filter.ts';
import { baseName, useApp } from './ui.tsx';
import type { Ctx } from './ui.tsx';

// ---- open / closed state ---------------------------------------------------------

const OPEN_KEY = (root: string) => `trellis.sidebar.${root}`;

function readOpen(root: string): Record<string, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(OPEN_KEY(root)) ?? 'null');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

interface Openness {
  isOpen(key: string, fallback: boolean): boolean;
  set(changes: Record<string, boolean>): void;
  /** While filtering, everything holding a match is open. */
  forced: boolean;
}

const OpenContext = createContext<Openness | null>(null);
const useOpen = () => useContext(OpenContext)!;

/** Each level of a tree indents by this much. */
const INDENT = 14;

function Section({
  id,
  title,
  count,
  onAdd,
  addLabel,
  extra,
  badge,
  children,
}: {
  /** Key for remembering whether it is open. */
  id: string;
  title: string;
  count: number;
  /** Shown after the count, open or not. */
  badge?: ReactNode;
  onAdd?: () => void;
  addLabel?: string;
  /** More header buttons, before the add button. */
  extra?: ReactNode;
  children: ReactNode;
}) {
  const state = useOpen();
  const key = `section:${id}`;
  // Sections start collapsed; a filter opens the ones with matches.
  const open = (state.forced && count > 0) || state.isOpen(key, false);
  return (
    <section className="side-section">
      <header>
        <button
          className="side-toggle"
          aria-expanded={open}
          data-section={id}
          onClick={() => state.set({ [key]: !open })}
        >
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>{title}</span>
          <span className="count">{count}</span>
          {badge}
        </button>
        {extra}
        {onAdd && (
          <button className="icon-btn" aria-label={addLabel} data-tip={addLabel} onClick={onAdd}>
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

// ---- folders ----------------------------------------------------------------------

interface FolderNode {
  kind: 'folder';
  name: string;
  /** Path below the section, without a trailing slash: `astra/deep`. */
  path: string;
  children: TreeNode[];
  count: number;
  /** Holds the checked-out branch. */
  current: boolean;
}

interface LeafNode {
  kind: 'ref';
  ref: RefInfo;
  label: string;
}

type TreeNode = FolderNode | LeafNode;

/** Groups refs into folders by the slashes in `nameOf(ref)`. Folders come
 *  first (by name); refs keep their order. */
function buildTree(refs: RefInfo[], nameOf: (r: RefInfo) => string): TreeNode[] {
  const root: FolderNode = { kind: 'folder', name: '', path: '', children: [], count: 0, current: false };
  for (const ref of refs) {
    const parts = nameOf(ref).split('/');
    let at = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join('/');
      let next = at.children.find((c): c is FolderNode => c.kind === 'folder' && c.path === path);
      if (!next) {
        next = { kind: 'folder', name: parts[i], path, children: [], count: 0, current: false };
        at.children.push(next);
      }
      next.count++;
      next.current ||= ref.current;
      at = next;
    }
    at.children.push({ kind: 'ref', ref, label: parts[parts.length - 1] });
  }
  const sort = (folder: FolderNode) => {
    folder.children.sort((a, b) =>
      a.kind === b.kind ? (a.kind === 'folder' ? a.name.localeCompare((b as FolderNode).name) : 0) : a.kind === 'folder' ? -1 : 1,
    );
    for (const c of folder.children) if (c.kind === 'folder') sort(c);
  };
  sort(root);
  return root.children;
}

function folderKeys(nodes: TreeNode[], scope: string): string[] {
  return nodes.flatMap((n) => (n.kind === 'folder' ? [`${scope}:${n.path}/`, ...folderKeys(n.children, scope)] : []));
}

interface TreeProps {
  nodes: TreeNode[];
  depth: number;
  /** Key prefix for remembering folders: `local`, `remote:origin`, `tag`. */
  scope: string;
  /** Full ref prefix of this tree, for hiding a folder in the graph. */
  refPrefix: string;
  /** Every folder key of the whole tree, for "expand / collapse all". */
  allKeys: string[];
}

function RefTree(props: TreeProps) {
  return (
    <Limited items={props.nodes}>
      {(node) =>
        node.kind === 'ref' ? (
          <RefItem key={node.ref.name} r={node.ref} label={node.label} depth={props.depth} />
        ) : (
          <FolderItem key={node.path} folder={node} {...props} />
        )
      }
    </Limited>
  );
}

function FolderItem({ folder, depth, scope, refPrefix, allKeys }: TreeProps & { folder: FolderNode }) {
  const ctx = useApp();
  const state = useOpen();
  const key = `${scope}:${folder.path}/`;
  // Folders start collapsed, except the one holding the checked-out branch.
  const open = state.forced || state.isOpen(key, folder.current);
  const prefix = `${refPrefix}${folder.path}/`;
  const hidden = isHidden(ctx.filter, prefix);
  const toggleHide = () => ctx.setFilter(toggleHidden(ctx.filter, prefix));
  return (
    <>
      <button
        className={`side-item side-folder ${hidden ? 'filtered' : ''}`}
        style={{ paddingLeft: 10 + depth * INDENT }}
        aria-expanded={open}
        data-folder={key}
        data-tip={`${folder.path}/ — ${folder.count} ${folder.count === 1 ? 'item' : 'items'}${hidden ? ' (hidden from the graph)' : ''}`}
        onClick={() => state.set({ [key]: !open })}
        onContextMenu={(e) =>
          ctx.menu(e, [
            { label: open ? 'Collapse' : 'Expand', onClick: () => state.set({ [key]: !open }) },
            { label: 'Expand all folders', onClick: () => state.set(Object.fromEntries(allKeys.map((k) => [k, true]))) },
            { label: 'Collapse all folders', onClick: () => state.set(Object.fromEntries(allKeys.map((k) => [k, false]))) },
            { separator: true },
            { label: hidden ? `Show ${folder.path}/ in graph` : `Hide ${folder.path}/ in graph`, onClick: toggleHide },
          ])
        }
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {open ? <FolderOpen size={13} /> : <Folder size={13} />}
        <span className="side-label">{folder.name}</span>
        {folder.current && !open && <Check size={11} className="folder-current" aria-label="Holds the checked-out branch" />}
        <span className="count">{folder.count}</span>
        <span
          className={`side-eye ${hidden ? 'on' : ''}`}
          aria-hidden="true"
          data-tip={hidden ? 'Show in graph' : 'Hide in graph'}
          onClick={(e) => {
            e.stopPropagation();
            toggleHide();
          }}
        >
          {hidden ? <EyeOff size={12} /> : <Eye size={12} />}
        </span>
      </button>
      {open && (
        <RefTree nodes={folder.children} depth={depth + 1} scope={scope} refPrefix={refPrefix} allKeys={allKeys} />
      )}
    </>
  );
}

/** A section's refs as a folder tree. */
function Refs({ refs, nameOf, scope, refPrefix, depth = 0 }: { refs: RefInfo[]; nameOf: (r: RefInfo) => string; scope: string; refPrefix: string; depth?: number }) {
  const nodes = useMemo(() => buildTree(refs, nameOf), [refs, nameOf]);
  const allKeys = useMemo(() => folderKeys(nodes, scope), [nodes, scope]);
  return <RefTree nodes={nodes} depth={depth} scope={scope} refPrefix={refPrefix} allKeys={allKeys} />;
}

const shortName = (r: RefInfo) => r.short;

/** The item picked in the sidebar shows as the selection (`active`); others
 *  at the same commit are only marked as related to it. */
const selectionClass = (ctx: Ctx, sha: string, name: string) =>
  ctx.selected !== sha ? '' : ctx.selectedFrom === name ? 'active' : 'related';

/** Shows or hides a whole group of refs (all tags, all remote branches). */
function GroupEye({ prefix, what }: { prefix: string; what: string }) {
  const ctx = useApp();
  const hidden = isHidden(ctx.filter, prefix);
  return (
    <button
      className={`icon-btn ${hidden ? 'on' : ''}`}
      aria-label={hidden ? `Show ${what} in graph` : `Hide ${what} in graph`}
      data-tip={hidden ? `Show ${what} in graph` : `Hide ${what} in graph`}
      onClick={() => ctx.setFilter(toggleHidden(ctx.filter, prefix))}
    >
      {hidden ? <EyeOff size={13} /> : <Eye size={13} />}
    </button>
  );
}

function RefItem({ r, label, depth = 0 }: { r: RefInfo; label?: string; depth?: number }) {
  const ctx = useApp();
  const Icon = r.kind === 'tag' ? Tag : r.kind === 'remote' ? Cloud : r.current ? Check : GitBranch;
  const hidden = !r.current && isHidden(ctx.filter, r.name);
  const soloed = isSoloed(ctx.filter, r.name);
  const pr = r.kind === 'head' ? prForRef(ctx, r) : undefined;
  return (
    <button
      className={`side-item ${r.current ? 'current' : ''} ${selectionClass(ctx, r.sha, r.name)} ${isShown(ctx.filter, r) ? '' : 'filtered'}`}
      style={depth ? { paddingLeft: 28 + depth * INDENT } : undefined}
      data-ref={r.name}
      data-tip={`${r.worktree ? `${r.short} — checked out in ${r.worktree}` : r.short}${hidden ? ' (hidden from the graph)' : ''}${soloed ? ' (soloed)' : ''}`}
      onClick={() => ctx.select(r.sha, true, r.name)}
      onDoubleClick={() => void checkoutRef(ctx, r)}
      onContextMenu={(e) => ctx.menu(e, branchMenu(ctx, r))}
    >
      <Icon size={13} />
      <span className="side-label">{label ?? r.short}</span>
      {r.worktree && <FolderTree size={11} className="dim-icon" />}
      {r.gone && <span className="chip warn">gone</span>}
      {r.behind > 0 && <span className="chip">↓{r.behind}</span>}
      {r.ahead > 0 && <span className="chip">↑{r.ahead}</span>}
      {pr && (
        <span
          className="side-pr"
          aria-hidden="true"
          data-tip={`Pull request #${pr.number}: ${ciLabel[pr.ci]}`}
          onClick={(e) => {
            e.stopPropagation();
            ctx.openPr(pr.number);
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <CiIcon state={pr.ci} size={12} />
        </span>
      )}
      {soloed && <Crosshair size={12} className="solo-mark" aria-label="Soloed" />}
      {!r.current && (
        // Quick toggle; the context menu offers the same (and solo) by keyboard.
        <span
          className={`side-eye ${hidden ? 'on' : ''}`}
          aria-hidden="true"
          data-tip={hidden ? 'Show in graph' : 'Hide in graph'}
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

  const root = snap.repo.root;
  const [opened, setOpened] = useState<{ root: string; map: Record<string, boolean> }>(() => ({
    root,
    map: readOpen(root),
  }));
  const map = opened.root === root ? opened.map : readOpen(root);
  const openness: Openness = {
    isOpen: (key, fallback) => map[key] ?? fallback,
    set: (changes) => {
      const next = { ...map, ...changes };
      setOpened({ root, map: next });
      try {
        localStorage.setItem(OPEN_KEY(root), JSON.stringify(next));
      } catch {
        /* not remembered */
      }
    },
    forced: q !== '',
  };

  const heads = snap.refs.filter((r) => r.kind === 'head' && match(r.short));
  const remoteRefs = snap.refs.filter((r) => r.kind === 'remote' && match(r.short));
  const tags = snap.refs.filter((r) => r.kind === 'tag' && match(r.short)).reverse();
  const stashes = snap.stashes.filter((s) => match(s.message));

  return (
    <OpenContext.Provider value={openness}>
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
          <Section id="local" title="Local" count={heads.length} onAdd={() => void createBranch(ctx)} addLabel="Create branch">
            <Refs refs={heads} nameOf={shortName} scope="local" refPrefix="refs/heads/" />
          </Section>
          <Section
            id="remote"
            title="Remote"
            count={remoteRefs.length}
            onAdd={() => void addRemote(ctx)}
            addLabel="Add remote"
            extra={<GroupEye prefix="refs/remotes/" what="remote branches" />}
          >
            {snap.remotes.map((remote) => (
              <RemoteGroup
                key={remote}
                remote={remote}
                refs={remoteRefs.filter((r) => r.remote === remote)}
                hideIfEmpty={!!q && !match(remote)}
              />
            ))}
            {snap.remotes.length === 0 && <div className="side-empty">No remotes</div>}
          </Section>
          {ctx.prs?.repo && <PullRequestSection match={match} />}
          <Section id="tags" title="Tags" count={tags.length} extra={<GroupEye prefix="refs/tags/" what="tags" />}>
            <Refs refs={tags} nameOf={shortName} scope="tag" refPrefix="refs/tags/" />
          </Section>
          <Section
            id="stashes"
            title="Stashes" count={stashes.length} onAdd={() => void stashChanges(ctx)} addLabel="Stash changes">
            {stashes.map((s) => (
              <button
                key={s.sha}
                className={`side-item ${selectionClass(ctx, s.sha, s.name)}`}
                data-tip={`${s.name}: ${s.message}`}
                onClick={() => ctx.select(s.sha, true, s.name)}
                onContextMenu={(e) => ctx.menu(e, stashMenu(ctx, s))}
              >
                <Archive size={13} />
                <span className="side-label">{s.message}</span>
              </button>
            ))}
          </Section>
          <WorkspaceSection match={match} />
        </div>
      </aside>
    </OpenContext.Provider>
  );
}

/** One remote: a collapsible group (open by default) with its branches as a
 *  folder tree. Right-click for fetch, edit, rename, remove. */
function RemoteGroup({ remote, refs, hideIfEmpty }: { remote: string; refs: RefInfo[]; hideIfEmpty: boolean }) {
  const ctx = useApp();
  const state = useOpen();
  const nameOf = useMemo(() => (r: RefInfo) => r.short.slice(remote.length + 1), [remote]);
  if (!refs.length && hideIfEmpty) return null;
  const key = `remote:${remote}`;
  const open = state.forced || state.isOpen(key, true);
  const prefix = `refs/remotes/${remote}/`;
  const hidden = isHidden(ctx.filter, prefix);
  return (
    <div>
      <button
        className={`side-item side-folder side-remote ${hidden ? 'filtered' : ''}`}
        style={{ paddingLeft: 10 }}
        aria-expanded={open}
        data-remote={remote}
        data-tip={`${remote}: right-click to fetch, edit, rename, remove or hide`}
        onClick={() => state.set({ [key]: !open })}
        onContextMenu={(e) => ctx.menu(e, remoteMenu(ctx, remote))}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Server size={13} />
        <span className="side-label">{remote}</span>
        <span className="count">{refs.length}</span>
        <span
          className={`side-eye ${hidden ? 'on' : ''}`}
          aria-hidden="true"
          data-tip={hidden ? 'Show in graph' : 'Hide in graph'}
          onClick={(e) => {
            e.stopPropagation();
            ctx.setFilter(toggleHidden(ctx.filter, prefix));
          }}
        >
          {hidden ? <EyeOff size={12} /> : <Eye size={12} />}
        </span>
      </button>
      {open && <Refs refs={refs} nameOf={nameOf} scope={key} refPrefix={prefix} depth={1} />}
    </div>
  );
}

/** Open pull requests on GitHub, with their checks. Shown only for
 *  repositories with a GitHub remote. */
function PullRequestSection({ match }: { match: (text: string) => boolean }) {
  const ctx = useApp();
  const info = ctx.prs!;
  const list = info.prs.filter((p) => match(`#${p.number} ${p.title} ${p.head} ${p.author}`));
  const [loading, setLoading] = useState(false);
  const reload = () => {
    setLoading(true);
    void ctx.loadPrs(true).finally(() => setLoading(false));
  };
  return (
    <Section
      id="prs"
      title="Pull requests"
      count={list.length}
      onAdd={() => void createPullRequest(ctx)}
      addLabel="Create pull request for the current branch"
      extra={
        <button className={`icon-btn ${loading ? 'spinning' : ''}`} aria-label="Refresh pull requests" data-tip={`Refresh (${info.repo})`} onClick={reload}>
          <RefreshCw size={13} />
        </button>
      }
    >
      {info.error && <div className="side-empty side-error">{info.error}</div>}
      {!info.error && info.prs.length === 0 && <div className="side-empty">No open pull requests</div>}
      {list.map((p) => {
        const stale = prStaleDays(p.updatedAt);
        return (
        <button
          key={p.number}
          className="side-item side-pr-item"
          data-pr={p.number}
          data-stale={stale !== null || undefined}
          data-tip={`#${p.number} ${p.title}\n${p.head} → ${p.base} · ${p.author}\n${checksSummary(p)}${stale !== null ? `\n${staleTip(stale, 'No updates')}` : ''}`}
          onClick={() => ctx.openPr(p.number)}
          onContextMenu={(e) =>
            ctx.menu(e, [
              { label: 'Show pull request', onClick: () => ctx.openPr(p.number) },
              { label: 'Open on GitHub', onClick: () => openLink(ctx, p.url) },
              { label: 'Check out branch', disabled: !canCheckout(ctx, p), onClick: () => void checkoutPr(ctx, p) },
              { separator: true },
              { label: 'Copy link', onClick: () => ctx.copy(p.url, 'Link') },
            ])
          }
        >
          <CiIcon state={p.ci} />
          <span className="side-label">
            <span className="pr-number">#{p.number}</span> {p.title}
          </span>
          {p.draft && <span className="chip">draft</span>}
          {stale !== null && (
            <span className="chip inactive">
              <Clock size={10} />
              {stale}d
            </span>
          )}
        </button>
        );
      })}
    </Section>
  );
}

// ---- workspaces ----------------------------------------------------------------

/** Every worktree, as a place an agent may be working: its agent (from the
 *  session record) and Trellis's verdict on it, commits ahead of and behind
 *  its base, uncommitted files, last activity and pull request. */
function WorkspaceSection({ match }: { match: (text: string) => boolean }) {
  const ctx = useApp();
  const [loading, setLoading] = useState(false);
  // An attention queue: what needs you first, then work ready to review,
  // failed or crashed agents, agents at work, and the rest (in git's order
  // within each group: the sort is stable).
  const rank = (b: AttentionBucket) => ATTENTION_ORDER.indexOf(b);
  const items = ctx.snap.worktrees
    .filter((w) => {
      const agent = stateOf(ctx, w.path)?.agent;
      return [w.path, w.branch ?? '', agent?.task ?? '', agent?.name ?? ''].some(match);
    })
    .map((wt) => ({ wt, bucket: attentionOf(ctx, wt.path) }))
    .sort((a, b) => rank(a.bucket) - rank(b.bucket));
  const reload = () => {
    setLoading(true);
    void ctx.loadWorkspaces(true).finally(() => setLoading(false));
  };
  // Known while the section is closed too: its menu offers to connect or disconnect.
  const setups = useAgentSetups();
  return (
    <Section
      id="worktrees"
      title="Workspaces"
      count={items.length}
      onAdd={() => void newWorkspace(ctx)}
      addLabel="New agent workspace"
      badge={<AttentionBadge items={ctx.queue} />}
      extra={
        <>
          <button className={`icon-btn ${loading ? 'spinning' : ''}`} aria-label="Refresh workspaces" data-tip="Refresh workspaces" onClick={reload}>
            <RefreshCw size={13} />
          </button>
          <button
            className="icon-btn"
            aria-label="More worktree actions"
            data-tip="More"
            onClick={(e) =>
              ctx.menu(e, [
                { label: 'New agent workspace…', onClick: () => void newWorkspace(ctx) },
                { label: 'Add worktree for a branch…', onClick: () => void addWorktree(ctx) },
                { separator: true },
                ...agentItems(ctx, setups),
                { separator: true },
                { label: 'Prune missing worktrees', onClick: () => void ctx.op('worktreePrune') },
              ])
            }
          >
            <MoreHorizontal size={14} />
          </button>
        </>
      }
    >
      <WorkspaceList items={items} />
    </Section>
  );
}

/** Mounted only while the section is open: that is when workspaces are polled. */
function WorkspaceList({ items }: { items: { wt: Worktree; bucket: AttentionBucket }[] }) {
  const ctx = useApp();
  const { watchWorkspaces } = ctx;
  useEffect(() => watchWorkspaces(), [watchWorkspaces]);
  // Read again each time the section opens.
  const setups = useAgentSetups();
  // Until an agent is connected, the list has no agents to show: say how to
  // get them. Hooks that need repairing are said too.
  const outdated = setups?.filter((s) => s.state === 'outdated') ?? [];
  const one = outdated.length === 1 ? outdated[0] : null;
  const connect = setups && (outdated.length > 0 || !setups.some((s) => s.state === 'connected')) && (
    <button
      className="side-item ws-connect"
      data-tip={
        outdated.length
          ? `The Trellis hooks in the ${outdated.map((s) => s.name).join(' and ')} settings need repairing: sessions may not show up here`
          : 'Have every coding agent session show up here with what it is doing'
      }
      onClick={(e) => (one ? void connectAgent(ctx, one) : ctx.menu(e, agentItems(ctx, outdated.length ? outdated : setups)))}
    >
      <Plug size={13} />
      <span className="side-label">{one ? `Reconnect ${one.name}…` : outdated.length ? 'Reconnect agents…' : 'Connect agents…'}</span>
    </button>
  );
  if (!items.length) return <>{connect}<div className="side-empty">No worktrees</div></>;
  // Group headings once any agent is listed; plain worktrees need none.
  const grouped = items.some((x) => x.bucket !== 'none');
  const counts = new Map<AttentionBucket, number>();
  for (const { bucket } of items) counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  return (
    <>
      {connect}
      {items.map(({ wt, bucket }, i) => (
        <Fragment key={wt.path}>
          {grouped && bucket !== items[i - 1]?.bucket && (
            <div className={`ws-group ws-group-${bucket}`} role="heading" aria-level={3}>
              {ATTENTION_LABEL[bucket]}
              <span className="count">{counts.get(bucket)}</span>
            </div>
          )}
          <WorkspaceItem wt={wt} bucket={bucket} />
        </Fragment>
      ))}
    </>
  );
}

const OP_CHIP: Record<string, string> = { merge: 'merging', rebase: 'rebasing', 'cherry-pick': 'cherry-picking', revert: 'reverting' };

/** A workspace in words, for its tooltip. */
function workspaceTip(wt: Worktree, ws: WorkspaceState | undefined): string {
  const lines = [wt.path];
  const where = wt.branch ? `On ${wt.branch}` : wt.head ? `Detached at ${wt.head.slice(0, 7)}` : 'Bare';
  lines.push(ws?.base && ws.ahead !== null ? `${where}: ${ws.ahead} ahead of ${ws.base}, ${ws.behind ?? 0} behind` : where);
  if (ws?.pending) lines.push('Reading…');
  else if (ws) {
    const parts = [];
    if (ws.changed !== null) parts.push(ws.changed ? `${ws.changed} uncommitted file${ws.changed === 1 ? '' : 's'}` : 'No uncommitted changes');
    if (ws.opState) parts.push(`${ws.opState} in progress${ws.conflicted ? ` (${ws.conflicted} conflicted)` : ''}`);
    if (parts.length) lines.push(parts.join(' · '));
    if (ws.lastActivity) lines.push(`Last activity ${ago(ws.lastActivity)}`);
    const stale = workspaceStale(wt, ws);
    if (stale !== null) lines.push(`Inactive: ${staleTip(stale, 'no changes')}`);
    if (ws.error) lines.push(`Could not read everything: ${ws.error}`);
  }
  const agent = ws?.agent;
  if (agent) {
    lines.push(`Agent ${agent.name ?? '(unnamed)'}: ${LIVENESS_LABEL[agent.liveness]}. ${agent.reason}`);
    if (agent.task) lines.push(`Task: ${agent.task}`);
    if (ws?.attention === 'review') lines.push('Finished, with work to review: merge, open a pull request, discard, or mark it reviewed.');
    if (agent.reviewed) lines.push(`Reviewed ${ago(agent.reviewed)}`);
  }
  lines.push(wt.current ? 'Open in this tab' : 'Click to review, double-click to open in a tab');
  return lines.join('\n');
}

function WorkspaceItem({ wt, bucket }: { wt: Worktree; bucket: AttentionBucket }) {
  const ctx = useApp();
  const ws = stateOf(ctx, wt.path);
  const agent = ws?.agent ?? null;
  const stale = workspaceStale(wt, ws);
  const pr = workspacePr(ctx, wt);
  const folder = baseName(wt.path);
  const where = wt.branch ?? (wt.head ? `detached ${wt.head.slice(0, 7)}` : 'bare');
  const title = agent?.task ?? folder;
  const sub = agent ? `${agent.name ?? 'Agent'} · ${agent.task ? folder : where}` : where;
  const key = wsKey(wt.path);
  return (
    <button
      className={`side-item worktree ws-item ${wt.current ? 'current' : ''} ${ctx.selected === key ? 'active' : ''}`}
      data-worktree={wt.path}
      data-liveness={agent?.liveness ?? 'none'}
      data-attention={bucket}
      data-stale={stale !== null || undefined}
      data-tip={workspaceTip(wt, ws)}
      onClick={() => ctx.select(key)}
      onDoubleClick={() => !wt.current && !wt.prunable && void ctx.openRepo(wt.path)}
      onContextMenu={(e) => ctx.menu(e, workspaceItems(ctx, wt))}
    >
      {agent ? (
        <span className={`ws-dot ws-${agent.liveness}`} role="img" aria-label={LIVENESS_LABEL[agent.liveness]} />
      ) : wt.current ? (
        <Check size={13} />
      ) : (
        <FolderTree size={13} />
      )}
      <span className="ws-text">
        <span className="ws-line">
          <span className="side-label ws-title">{title}</span>
          {agent?.liveness === 'waiting' && <span className="chip ws-state needs-you">needs you</span>}
          {!wt.prunable && (
            <span
              className="ws-term"
              role="button"
              aria-label="Open in Ghostty"
              data-tip={agent ? 'Go to its Ghostty tab' : 'Open in Ghostty'}
              onClick={(e) => {
                e.stopPropagation();
                void openTerminal(ctx, wt);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <SquareTerminal size={12} />
            </span>
          )}
          {pr && (
            <span
              className="side-pr ws-pr"
              aria-hidden="true"
              data-tip={`Pull request #${pr.number}: ${ciLabel[pr.ci]}`}
              onClick={(e) => {
                e.stopPropagation();
                ctx.openPr(pr.number);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <CiIcon state={pr.ci} size={12} />#{pr.number}
            </span>
          )}
        </span>
        <span className="ws-line ws-meta">
          <span className="ws-sub">{sub}</span>
          {wt.prunable && <span className="chip warn">missing</span>}
          {wt.locked && <span className="chip">locked</span>}
          {ws?.pending && <span className="ws-age">…</span>}
          {ws && !ws.pending && ws.changed === null && !wt.prunable && <span className="chip warn">unknown</span>}
          {ws?.opState && <span className="chip warn">{OP_CHIP[ws.opState] ?? ws.opState}</span>}
          {!!ws?.ahead && <span className="chip">↑{ws.ahead}</span>}
          {!!ws?.behind && <span className="chip">↓{ws.behind}</span>}
          {!!ws?.changed && (
            <span className="chip ws-changed">
              <Pencil size={9} />
              {ws.changed}
            </span>
          )}
          {agent?.reviewed ? <span className="chip">reviewed</span> : null}
          {stale !== null ? (
            <span className="ws-age inactive">
              <Clock size={10} />
              {age(ws!.lastActivity)}
            </span>
          ) : ws?.lastActivity ? (
            <span className="ws-age">{age(ws.lastActivity)}</span>
          ) : null}
        </span>
      </span>
    </button>
  );
}
