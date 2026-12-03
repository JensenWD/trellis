// Left panel: the agents queue, pinned at the top, then branches, worktrees,
// pull requests, remotes, tags and stashes. Sections start collapsed; names
// with slashes are grouped into folders (`astra/feature-101` sits in an
// `astra` folder). What is open is remembered per repository.
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import {
  Archive,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Copy,
  Cloud,
  Crosshair,
  Eraser,
  ExternalLink,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitPullRequest,
  LogIn,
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
import type { AttentionBucket, PullRequest, RefInfo, WorkspaceState, Worktree } from './types.ts';
import {
  ATTENTION_ORDER,
  LIVENESS_LABEL,
  age,
  ago,
  attentionOf,
  agentItems,
  connectAgent,
  newWorkspace,
  openTerminal,
  prStaleDays,
  queueLine,
  refreshAgentSetups,
  staleTip,
  stateOf,
  stateWords,
  useAgentSetupsLive,
  workspaceItems,
  workspacePr,
  workspaceStale,
  wsKey,
} from './workspaces.ts';
import { CiIcon } from './CiIcon.tsx';
import { canCheckout, checkoutPr, checksSummary, ciLabel, createPullRequest, openLink, prForRef } from './pulls.ts';
import { isHidden, isShown, isSoloed, toggleHidden } from './filter.ts';
import { Before, motionOff, places, settle } from './motion.tsx';
import type { Places } from './motion.tsx';
import { baseName, plural, useApp } from './ui.tsx';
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

/** How long a section takes to fold open or shut (styles.css). */
const FOLD_MS = 180;

/** Each level of a tree indents by this much. */
const INDENT = 14;

function Section({
  id,
  was,
  title,
  count,
  onAdd,
  addLabel,
  extra,
  children,
}: {
  /** Key for remembering whether it is open. */
  id: string;
  /** A section now part of this one: open if that one was left open. */
  was?: string;
  title: string;
  count: number;
  onAdd?: () => void;
  addLabel?: string;
  /** More header buttons, before the add button. */
  extra?: ReactNode;
  children: ReactNode;
}) {
  const state = useOpen();
  const key = `section:${id}`;
  // Sections start collapsed; a filter opens the ones with matches.
  const open = (state.forced && count > 0) || state.isOpen(key, was ? state.isOpen(`section:${was}`, false) : false);
  // Opening and closing fold the items' height (the stylesheet's), so a
  // closing section keeps them until they have folded away.
  const [fold, setFold] = useState<'' | 'unfolding' | 'folding'>('');
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setFold(motionOff() ? '' : open ? 'unfolding' : 'folding');
  }
  useEffect(() => {
    if (!fold) return;
    // In case the animation never ends (a tab in the background).
    const t = window.setTimeout(() => setFold(''), FOLD_MS + 100);
    return () => window.clearTimeout(t);
  }, [fold]);
  return (
    <section className="side-section">
      <header>
        <button
          className="side-toggle"
          aria-expanded={open}
          data-section={id}
          onClick={() => state.set({ [key]: !open })}
        >
          <ChevronRight className="side-chevron" size={13} />
          <span>{title}</span>
          <span className="count">{count}</span>
        </button>
        {extra}
        {onAdd && (
          <button className="icon-btn" aria-label={addLabel} data-tip={addLabel} onClick={onAdd}>
            <Plus size={14} />
          </button>
        )}
      </header>
      {(open || fold === 'folding') && (
        <div
          className={`side-fold ${fold}`}
          inert={!open}
          onAnimationEnd={(e) => {
            if (e.target === e.currentTarget) setFold('');
          }}
        >
          <div className="side-items">{children}</div>
        </div>
      )}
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
            { label: open ? 'Collapse' : 'Expand', icon: open ? Folder : FolderOpen, onClick: () => state.set({ [key]: !open }) },
            { label: 'Expand all folders', icon: ChevronsUpDown, onClick: () => state.set(Object.fromEntries(allKeys.map((k) => [k, true]))) },
            { label: 'Collapse all folders', icon: ChevronsDownUp, onClick: () => state.set(Object.fromEntries(allKeys.map((k) => [k, false]))) },
            { separator: true },
            { label: hidden ? `Show ${folder.path}/ in graph` : `Hide ${folder.path}/ in graph`, icon: hidden ? Eye : EyeOff, onClick: toggleHide },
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

/** A pull request on a branch's or a workspace's row: its number, its
 *  checks' state. */
function PrChip({ pr, className = '' }: { pr: PullRequest; className?: string }) {
  const ctx = useApp();
  return (
    <span
      className={`chip pr-chip side-pr ci-${pr.ci} ${className}`}
      aria-hidden="true"
      data-tip={`Pull request #${pr.number}${pr.draft ? ' (draft)' : ''}: ${ciLabel[pr.ci]}`}
      onClick={(e) => {
        e.stopPropagation();
        ctx.openPr(pr.number);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <CiIcon state={pr.ci} size={11} />#{pr.number}
      {pr.draft && ' draft'}
    </span>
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
      {pr && <PrChip pr={pr} />}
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
        <AgentQueue />
        <input
          className="side-filter"
          type="search"
          aria-label="Filter branches, worktrees, tags and stashes"
          placeholder="Filter…"
          value={filter}
          spellCheck={false}
          onChange={(e) => setFilter(e.target.value)}
        />
        <div className="side-scroll">
          <Section id="local" title="Branches" count={heads.length} onAdd={() => void createBranch(ctx)} addLabel="Create branch">
            <Refs refs={heads} nameOf={shortName} scope="local" refPrefix="refs/heads/" />
          </Section>
          <WorktreeSection match={match} />
          {ctx.prs?.repo && <PullRequestSection match={match} />}
          <Section
            id="remote"
            title="Remotes"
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
          {/* Kept for later rather than worked on: one quiet section. */}
          <Section
            id="tags"
            was="stashes"
            title="Tags and stashes"
            count={tags.length + stashes.length}
            onAdd={() => void stashChanges(ctx)}
            addLabel="Stash changes"
            extra={<GroupEye prefix="refs/tags/" what="tags" />}
          >
            {stashes.length > 0 && tags.length > 0 && <div className="side-heading">Stashes</div>}
            {stashes.map((s) => (
              <button
                key={s.sha}
                // By its commit: its name (stash@{1}) shifts when another is dropped.
                className={`side-item ${selectionClass(ctx, s.sha, s.sha)}`}
                data-tip={`${s.name}: ${s.message}`}
                onClick={() => ctx.select(s.sha, true, s.sha)}
                onContextMenu={(e) => ctx.menu(e, stashMenu(ctx, s))}
              >
                <Archive size={13} />
                <span className="side-label">{s.message}</span>
              </button>
            ))}
            {stashes.length > 0 && tags.length > 0 && <div className="side-heading">Tags</div>}
            <Refs refs={tags} nameOf={shortName} scope="tag" refPrefix="refs/tags/" />
          </Section>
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
              { label: 'Show pull request', icon: GitPullRequest, onClick: () => ctx.openPr(p.number) },
              { label: 'Open on GitHub', icon: ExternalLink, onClick: () => openLink(ctx, p.url) },
              { label: 'Check out branch', icon: LogIn, disabled: !canCheckout(ctx, p), onClick: () => void checkoutPr(ctx, p) },
              { separator: true },
              { label: 'Copy link', icon: Copy, onClick: () => ctx.copy(p.url, 'Link') },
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

// ---- agents and worktrees ---------------------------------------------------------

const rank = (b: AttentionBucket) => ATTENTION_ORDER.indexOf(b);

/** Keeps every worktree's full reading fresh while mounted. */
function WatchWorkspaces() {
  const { watchWorkspaces } = useApp();
  useEffect(() => watchWorkspaces(), [watchWorkspaces]);
  return null;
}

/** The agents in this repository's worktrees, most urgent first, pinned at
 *  the top of the sidebar: each says its state in a word and what that
 *  means in one sentence. Worktrees without an agent have a section of their own. */
function AgentQueue() {
  const ctx = useApp();
  const [loading, setLoading] = useState(false);
  // The order is stable within a state: git's order of the worktrees.
  const agents = ctx.snap.worktrees
    .map((wt) => ({ wt, bucket: attentionOf(ctx, wt.path) }))
    .filter((x) => x.bucket !== 'none')
    .sort((a, b) => rank(a.bucket) - rank(b.bucket));
  // Rows slide to their new places when the order changes.
  const list = useRef<HTMLDivElement | null>(null);
  const order = agents.map((a) => a.wt.path).join('\n');
  const shownOrder = useRef(order);
  const setups = useAgentSetupsLive();
  const reload = () => {
    setLoading(true);
    void refreshAgentSetups();
    void ctx.loadWorkspaces(true).finally(() => setLoading(false));
  };
  // Until an agent is connected, sessions don't show up here: say how to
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
  return (
    <section className="agent-queue" aria-label="Agents">
      <header>
        <h2 className="queue-title">Agents</h2>
        <span className="count">{agents.length}</span>
        <span className="queue-tools">
          <button className="icon-btn" aria-label="New agent workspace" data-tip="New agent workspace" onClick={() => void newWorkspace(ctx)}>
            <Plus size={14} />
          </button>
          <button className={`icon-btn ${loading ? 'spinning' : ''}`} aria-label="Refresh workspaces" data-tip="Refresh workspaces" onClick={reload}>
            <RefreshCw size={13} />
          </button>
          <button
            className="icon-btn"
            aria-label="More worktree actions"
            data-tip="More"
            onClick={(e) =>
              ctx.menu(e, [
                { label: 'New agent workspace…', icon: Bot, onClick: () => void newWorkspace(ctx) },
                { label: 'Add worktree for a branch…', icon: FolderTree, onClick: () => void addWorktree(ctx) },
                { separator: true },
                ...agentItems(ctx, setups),
                { separator: true },
                { label: 'Prune missing worktrees', icon: Eraser, onClick: () => void ctx.op('worktreePrune') },
              ])
            }
          >
            <MoreHorizontal size={14} />
          </button>
        </span>
      </header>
      <Before<Places>
        take={() => (shownOrder.current === order ? null : places(list.current))}
        apply={(before) => {
          shownOrder.current = order;
          settle(list.current, before);
        }}
      />
      <div className="queue-items" ref={list}>
        {/* Hooks to repair come first: until then the queue may be wrong. */}
        {outdated.length > 0 && connect}
        {agents.length > 0 && <WatchWorkspaces />}
        {agents.map(({ wt, bucket }) => (
          <AgentItem key={wt.path} wt={wt} bucket={bucket} />
        ))}
        {!outdated.length && connect}
        {!agents.length && !connect && <div className="side-empty">No agents in this repository</div>}
      </div>
    </section>
  );
}

/** A workspace in words, for its tooltip. */
function workspaceTip(wt: Worktree, ws: WorkspaceState | undefined): string {
  const lines = [wt.path];
  const where = wt.branch ? `On ${wt.branch}` : wt.head ? `Detached at ${wt.head.slice(0, 7)}` : 'Bare';
  lines.push(ws?.base && ws.ahead !== null ? `${where}: ${ws.ahead} ahead of ${ws.base}, ${ws.behind ?? 0} behind` : where);
  if (ws?.pending) lines.push('Reading…');
  else if (ws) {
    const parts = [];
    if (ws.changed !== null) parts.push(ws.changed ? `${ws.changed} uncommitted file${ws.changed === 1 ? '' : 's'}` : 'No uncommitted changes');
    else if (!wt.prunable) parts.push('Its files could not be read');
    if (ws.opState) parts.push(`${ws.opState} in progress${ws.conflicted ? ` (${ws.conflicted} conflicted)` : ''}`);
    if (parts.length) lines.push(parts.join(' · '));
    if (ws.lastActivity) lines.push(`Last activity ${ago(ws.lastActivity)}`);
    const stale = workspaceStale(wt, ws);
    if (stale !== null) lines.push(`Inactive: ${staleTip(stale, 'no changes')}`);
    if (ws.error) lines.push(`Could not read everything: ${ws.error}`);
  }
  if (wt.prunable) lines.push('Its folder is missing: prune it from the ••• menu');
  if (wt.locked) lines.push('Locked');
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

/** The Ghostty button on a workspace's row: shown on hover, and while its
 *  agent waits for you. */
function TermButton({ wt, agent }: { wt: Worktree; agent: boolean }) {
  const ctx = useApp();
  if (wt.prunable) return null;
  return (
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
  );
}

/** What every workspace row shares: selecting it shows its panel, a double
 *  click opens it in a tab, a right click its actions. */
function workspaceRow(ctx: Ctx, wt: Worktree, bucket: AttentionBucket, liveness: string, ws: WorkspaceState | undefined) {
  const key = wsKey(wt.path);
  return {
    'data-worktree': wt.path,
    'data-liveness': liveness,
    'data-attention': bucket,
    'data-stale': workspaceStale(wt, ws) !== null || undefined,
    'data-tip': workspaceTip(wt, ws),
    onClick: () => ctx.select(key),
    onDoubleClick: () => !wt.current && !wt.prunable && void ctx.openRepo(wt.path),
    onContextMenu: (e: MouseEvent) => ctx.menu(e, workspaceItems(ctx, wt)),
  };
}

/** As long as the dot's two rings take (styles.css), and a little more. */
const CALL_MS = 1500;

function AgentItem({ wt, bucket }: { wt: Worktree; bucket: AttentionBucket }) {
  const ctx = useApp();
  const ws = stateOf(ctx, wt.path);
  // Before the full reading, what the queue across tabs knows.
  const queued = ctx.queue.find((q) => q.path === wt.path);
  const agent = ws?.agent ?? null;
  const liveness = agent?.liveness ?? queued?.liveness ?? 'unknown';
  const name = agent?.name ?? queued?.agent ?? 'Agent';
  const title = agent?.task ?? queued?.task ?? baseName(wt.path);
  const word = stateWords(agent ?? { liveness }, bucket).short;
  const pr = workspacePr(ctx, wt);
  // An agent that starts waiting for you says so once: the row tints and its
  // dot rings, then rests. Not for a row that arrives already waiting.
  const was = useRef(bucket);
  const [called, setCalled] = useState(0);
  useEffect(() => {
    if (was.current !== bucket && bucket === 'needs-you') setCalled((n) => n + 1);
    was.current = bucket;
  }, [bucket]);
  // Taken away once played.
  useEffect(() => {
    if (!called) return;
    const timer = window.setTimeout(() => setCalled(0), CALL_MS);
    return () => window.clearTimeout(timer);
  }, [called]);
  return (
    <button
      className={`side-item ws-item agent-item ${ctx.selected === wsKey(wt.path) ? 'active' : ''}`}
      data-flip={wt.path}
      {...workspaceRow(ctx, wt, bucket, liveness, ws)}
    >
      {called > 0 && <span key={called} className="ws-call" aria-hidden="true" />}
      <span className={`ws-dot ws-${liveness}`} role="img" aria-label={LIVENESS_LABEL[liveness]}>
        {called > 0 && <span key={called} className="ws-ring" />}
      </span>
      <span className="ws-text">
        <span className="ws-line">
          <span className="side-label ws-title">{title}</span>
          <span className="ws-state" data-attention={bucket}>
            {word}
          </span>
        </span>
        <span className="ws-line ws-meta">
          <span className="ws-sub">{queueLine(wt, ws, name, agent, bucket)}</span>
          {pr && <PrChip pr={pr} className="ws-pr" />}
          <TermButton wt={wt} agent />
        </span>
      </span>
    </button>
  );
}

/** Worktrees without an agent: places a branch is checked out, beside the
 *  branches. Shown once the repository has more than one worktree. */
function WorktreeSection({ match }: { match: (text: string) => boolean }) {
  const ctx = useApp();
  const plain = ctx.snap.worktrees.filter((wt) => attentionOf(ctx, wt.path) === 'none');
  if (ctx.snap.worktrees.length < 2 || !plain.length) return null;
  const items = plain.filter((wt) => [wt.path, wt.branch ?? ''].some(match));
  return (
    <Section id="worktrees" title="Worktrees" count={items.length} onAdd={() => void addWorktree(ctx)} addLabel="Add worktree for a branch">
      <WatchWorkspaces />
      {items.map((wt) => (
        <WorktreeItem key={wt.path} wt={wt} />
      ))}
    </Section>
  );
}

const OP_CHIP: Record<string, string> = { merge: 'merging', rebase: 'rebasing', 'cherry-pick': 'cherry-picking', revert: 'reverting' };

function WorktreeItem({ wt }: { wt: Worktree }) {
  const ctx = useApp();
  const ws = stateOf(ctx, wt.path);
  const stale = workspaceStale(wt, ws);
  const pr = workspacePr(ctx, wt);
  const where = wt.branch ?? (wt.head ? `detached ${wt.head.slice(0, 7)}` : 'bare');
  return (
    <button
      className={`side-item ws-item worktree ${wt.current ? 'current' : ''} ${ctx.selected === wsKey(wt.path) ? 'active' : ''}`}
      {...workspaceRow(ctx, wt, 'none', 'none', ws)}
    >
      {wt.current ? <Check size={13} /> : <FolderTree size={13} />}
      <span className="side-label">
        {baseName(wt.path)}
        <span className="side-sub">{where}</span>
      </span>
      {wt.prunable && <span className="chip warn">missing</span>}
      {ws?.opState && <span className="chip warn">{OP_CHIP[ws.opState] ?? ws.opState}</span>}
      {!!ws?.changed && (
        <span className="ws-changed" aria-label={plural(ws.changed, 'uncommitted file')}>
          <Pencil size={10} />
          {ws.changed}
        </span>
      )}
      {stale !== null && (
        <span className="ws-age inactive">
          <Clock size={10} />
          {age(ws!.lastActivity)}
        </span>
      )}
      {pr && <PrChip pr={pr} className="ws-pr" />}
      <TermButton wt={wt} agent={false} />
    </button>
  );
}
