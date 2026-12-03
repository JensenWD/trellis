// One open repository: its data, selection and toolbar. Each tab owns one of
// these; inactive tabs stay mounted (keeping scroll and selection) but idle.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  FastForward,
  GitBranch,
  GitCompareArrows,
  GitPullRequest,
  MoreHorizontal,
  Redo2,
  RefreshCw,
  ShieldAlert,
  Undo2,
} from 'lucide-react';
import { createBranch, push, stashChanges } from './actions.ts';
import { core, onRepoChanged, watch } from './api.ts';
import { Detail } from './Detail.tsx';
import { ConflictView } from './ConflictView.tsx';
import { DiffView } from './DiffView.tsx';
import { FileView } from './FileView.tsx';
import { Graph } from './Graph.tsx';
import { loadFilter, normalize, prune, same, saveFilter } from './filter.ts';
import type { GraphFilter } from './filter.ts';
import { Sidebar } from './Sidebar.tsx';
import type { DiffSpec, FileTab, Overlay, PullRequests, Queued, RepoInfo, Snapshot, Workspaces } from './types.ts';
import { PrView } from './PrView.tsx';
import { Splitter, sideRoom } from './panes.tsx';
import { describeOp } from './describe.ts';
import { CiIcon } from './CiIcon.tsx';
import { Roll } from './motion.tsx';
import { checksSummary, ciLabel, createPullRequest, prForRef } from './pulls.ts';
import { AppContext, IS_MAC, keys } from './ui.tsx';
import type { Answers, AskConfig, Ctx, Draft, MenuItem, OpResult, ToastMessage } from './ui.tsx';

const PAGE = 3000;
/** Operations after which pull requests are read again. */
const REMOTE_OPS = new Set(['push', 'fetch', 'fetchRemote', 'pull']);
/** The toolbar button that says a remote operation is running. */
const toolbarOp = (op: string) => (op === 'fetchRemote' ? 'fetch' : (op as 'fetch' | 'pull' | 'push'));
/** How long the button shows that it worked. */
const REMOTE_DONE_MS = 600;
/** Rows requested for the first paint of a repository with no cache. */
const FIRST_PAGE = 400;
/** How often workspaces are read while they are shown, and how soon after
 *  the last read a reload may read them again. */
const WORKSPACE_POLL = 10_000;
const WORKSPACE_GAP = 2_000;
/** Below this window width the detail panel is a drawer over the graph,
 *  open while something is selected, instead of a third column. */
const DRAWER_QUERY = '(max-width: 1049px)';

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const change = () => setMatches(list.matches);
    change();
    list.addEventListener('change', change);
    return () => list.removeEventListener('change', change);
  }, [query]);
  return matches;
}

const UNDO_KEYS = keys('⌘Z', 'Ctrl+Z');
const REDO_KEYS = keys('⇧⌘Z', 'Ctrl+Shift+Z');

/** App-level services shared by every tab. */
export interface Shell {
  toast(message: ToastMessage, kind?: 'info' | 'error'): void;
  ask(config: AskConfig): Promise<Answers | null>;
  menu(e: MouseEvent, items: MenuItem[]): void;
  /** Opens a repository in a tab (or switches to the tab that has it). */
  openRepo(path: string): Promise<void>;
  repoMenu(e: MouseEvent, current: string | null): void;
}

/** A toolbar button: its icon with its label beside it, a count after the
 *  label, and optionally a second button with its options (`onMore`). With
 *  `menu`, the button itself opens a menu and says so with a chevron. */
function ToolButton({
  icon,
  label,
  title,
  badge,
  disabled,
  menu,
  remote,
  onClick,
  onMore,
  moreLabel,
}: {
  icon: ReactNode;
  label: string;
  title?: string;
  badge?: number;
  disabled?: boolean;
  menu?: boolean;
  /** Its remote operation is running (the icon spins), or has just worked. */
  remote?: 'running' | 'done';
  onClick: (e: MouseEvent) => void;
  onMore?: (e: MouseEvent) => void;
  moreLabel?: string;
}) {
  return (
    <div className="tool">
      <button
        className={`tool-btn ${onMore ? 'split' : ''} ${remote ?? ''}`}
        data-tip={title ?? label}
        // Its name when a narrow window hides the label.
        aria-label={label}
        aria-haspopup={menu ? 'menu' : undefined}
        aria-busy={remote === 'running' || undefined}
        disabled={disabled}
        onClick={onClick}
      >
        {remote === 'done' ? <Check size={15} className="tool-done" /> : icon}
        <span className="tool-label">{label}</span>
        {badge ? (
          <span className="tool-badge">
            <Roll value={badge} />
          </span>
        ) : null}
        {menu && <ChevronDown size={12} className="tool-chevron" />}
      </button>
      {onMore && (
        <button className="tool-more" aria-label={moreLabel} data-tip={moreLabel} disabled={disabled} onClick={onMore}>
          <ChevronDown size={12} />
        </button>
      )}
    </div>
  );
}

export function RepoView({
  path,
  alias,
  active,
  shell,
  queue,
  onLoaded,
  onFailed,
}: {
  path: string;
  /** This repository's agents in the attention queue. */
  queue: Queued[];
  /** The tab's custom name, shown in place of the repository's folder name. */
  alias?: string;
  active: boolean;
  shell: Shell;
  onLoaded: (info: RepoInfo) => void;
  onFailed: () => void;
}) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  /** The latest snapshot read, ahead of the render that shows it. */
  const snapRef = useRef<Snapshot | null>(null);
  snapRef.current = snap;
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedFrom, setSelectedFrom] = useState<string | null>(null);
  const [revealRequest, setRevealRequest] = useState<{ id: string; n: number } | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  // The drawer (narrow windows): opened by selecting, closed by Escape or a
  // click elsewhere. `selections` counts selections, to tell a click that
  // selected something (which shows it) from one that only went elsewhere.
  const narrow = useMedia(DRAWER_QUERY);
  const [drawer, setDrawer] = useState(false);
  const selections = useRef(0);
  const [busy, setBusy] = useState(0);
  const [remote, setRemote] = useState<{ name: 'fetch' | 'pull' | 'push'; done: boolean } | null>(null);
  const remoteTimer = useRef(0);
  // Which remote operation the toolbar shows: a later one takes it over, and
  // an earlier one finishing leaves it alone.
  const remoteRun = useRef(0);
  useEffect(() => () => window.clearTimeout(remoteTimer.current), []);
  const remoteState = (name: 'fetch' | 'pull' | 'push') => (remote?.name === name ? (remote.done ? 'done' : 'running') : undefined);
  const [draft, setDraft] = useState<Draft>({ message: '', amend: false });
  // Remembered per repository; read before the first snapshot so the first
  // paint is already filtered.
  const [filter, setFilterState] = useState<GraphFilter>(() => loadFilter(path));
  const filterRef = useRef(filter);

  const rootRef = useRef(path);
  const infoRef = useRef<RepoInfo | null>(null);
  const limitRef = useRef(PAGE);
  const loading = useRef(false);
  const again = useRef(false);
  const started = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const opening = useRef<{ started: number; source: string; data: number; name: string } | null>(null);
  const { toast, ask, menu } = shell;

  // One load at a time; a request during a load queues one more pass, and
  // every caller's promise settles when the data it asked for is on screen.
  const running = useRef<Promise<void> | null>(null);
  const refresh = useCallback((): Promise<void> => {
    if (!infoRef.current) return Promise.resolve();
    if (loading.current) {
      again.current = true;
      return running.current ?? Promise.resolve();
    }
    loading.current = true;
    running.current = (async () => {
      try {
        do {
          again.current = false;
          const next = await core<Snapshot>('snapshot', { root: rootRef.current, limit: limitRef.current, filter: filterRef.current });
          snapRef.current = next;
          setSnap(next);
        } while (again.current);
      } catch (e) {
        toast({ title: `Couldn't read ${infoRef.current?.name ?? 'the repository'}; showing what was last read`, detail: (e as Error).message }, 'error');
      } finally {
        loading.current = false;
        running.current = null;
      }
    })();
    return running.current;
  }, [toast]);

  // First paint comes from the fastest source available, then a complete
  // snapshot replaces it:
  //   1. the on-disk cache from the last visit (one file read, no git), or
  //   2. a reduced snapshot that skips status and ahead/behind counts.
  const load = useCallback(async () => {
    const begun = performance.now();
    let first: Snapshot | null = null;
    let source = 'cache';
    try {
      const text = await core<string | null>('cached', { path }).catch(() => null);
      if (text) {
        try {
          first = { ...(JSON.parse(text) as Snapshot), partial: true };
        } catch {
          first = null;
        }
        // A cache drawn with another filter would make the graph flip.
        if (first && !same(first.filter, filterRef.current)) first = null;
      }
      if (!first) {
        source = 'git';
        first = await core<Snapshot>('snapshot', { root: path, limit: FIRST_PAGE, fast: true, filter: filterRef.current });
      }
    } catch (e) {
      toast({ title: `Couldn't open ${path}`, detail: (e as Error).message }, 'error');
      onFailed();
      return;
    }
    infoRef.current = first.repo;
    rootRef.current = first.repo.root;
    setSnap(first);
    onLoaded(first.repo);
    if (activeRef.current) watch(first.repo.commonDir);
    opening.current = { started: begun, source, data: performance.now() - begun, name: first.repo.name };
    await refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, refresh, toast]);

  // A tab loads the first time it is shown; after that, showing it again
  // points the file watcher at it and picks up anything that changed meanwhile.
  useEffect(() => {
    if (!active) return;
    if (!started.current) {
      started.current = true;
      void load();
    } else if (infoRef.current) {
      watch(infoRef.current.commonDir);
      void refresh();
    }
  }, [active, load, refresh]);

  // Load timing: `rendered` is when the first snapshot is in the DOM (the
  // browser paints it on the next frame).
  useLayoutEffect(() => {
    const o = opening.current;
    if (!o || !snap) return;
    opening.current = null;
    const rendered = performance.now() - o.started;
    (window as unknown as { __trellisLoad: unknown }).__trellisLoad = { source: o.source, data: o.data, rendered };
    console.info(`Trellis: ${o.name} on screen in ${rendered.toFixed(1)} ms (data from ${o.source}: ${o.data.toFixed(1)} ms)`);
  }, [snap]);

  useEffect(() => {
    if (!active) return;
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    const off = onRepoChanged(() => void refresh());
    return () => {
      window.removeEventListener('focus', onFocus);
      off();
    };
  }, [active, refresh]);

  // Open pull requests on GitHub. Read in the background once the repository
  // is loaded, at most once a minute while it is in use, and right after
  // anything that talks to a remote. Repositories without a GitHub remote are
  // asked the same way (a remote's URL can change under its name): for them
  // it is one read of the remotes, and nothing goes out.
  const [prs, setPrs] = useState<PullRequests | null>(null);
  const prsAt = useRef<{ at: number; remotes: string } | null>(null);
  const prsLoading = useRef<Promise<void> | null>(null);
  const prsAgain = useRef(false);
  const prsFailed = useRef(0);
  const prsTimer = useRef(0);
  const prsText = useRef('');
  useEffect(() => () => window.clearTimeout(prsTimer.current), []);
  const loadPrs = useCallback((force = false): Promise<void> => {
    if (!infoRef.current) return Promise.resolve();
    // A forced load during another (say, one started before a push) reads
    // again once that one is done; its caller waits for the fresh answer.
    if (prsLoading.current) {
      if (force) prsAgain.current = true;
      return prsLoading.current;
    }
    const remotes = () => (snapRef.current?.remotes ?? []).join('\n');
    const last = prsAt.current;
    // Asked again after a minute, with or without a GitHub repository last
    // time: a remote's URL can change under the same name.
    if (!force && last && last.remotes === remotes() && Date.now() - last.at < 60_000) return Promise.resolve();
    prsLoading.current = (async () => {
      try {
        do {
          prsAgain.current = false;
          prsAt.current = { at: Date.now(), remotes: remotes() };
          try {
            const next = await core<PullRequests>('pullRequests', { root: rootRef.current });
            prsFailed.current = 0;
            // The same answer leaves the view alone.
            const text = JSON.stringify(next);
            if (text !== prsText.current) {
              prsText.current = text;
              setPrs(next);
            }
          } catch {
            // Keep what is shown, and ask again sooner than a minute: a
            // first answer that failed must not leave the tab without any.
            // A few times on a timer (while this tab is shown), each a
            // little later, and no more often than that with snapshots.
            const wait = 2000 * ++prsFailed.current;
            prsAt.current = { at: Date.now() - 60_000 + Math.min(wait, 60_000), remotes: remotes() };
            window.clearTimeout(prsTimer.current);
            if (prsFailed.current <= 3) prsTimer.current = window.setTimeout(() => activeRef.current && void loadPrs(), wait + 50);
          }
        } while (prsAgain.current);
      } finally {
        prsLoading.current = null;
      }
    })();
    return prsLoading.current;
  }, []);
  const prsRef = useRef<PullRequests | null>(null);
  prsRef.current = prs;
  useEffect(() => {
    if (active && snap && !snap.partial) void loadPrs();
  }, [active, snap, loadPrs]);

  // Every worktree's state and agent record. Read apart from the snapshot
  // (never slowing a load), only while something shows it: a slow poll
  // while the workspace list or a workspace's panel is open and this tab is
  // visible, plus a read after each complete snapshot (an operation, a
  // change on disk), at most every two seconds. Agents rewriting their
  // records never cause a reload: the file watcher ignores those files.
  const [workspaces, setWorkspaces] = useState<Workspaces | null>(null);
  const wsText = useRef('');
  const wsLoading = useRef<Promise<void> | null>(null);
  const wsAgain = useRef(false);
  const wsAt = useRef(0);
  const loadWorkspaces = useCallback((force = false): Promise<void> => {
    if (!infoRef.current) return Promise.resolve();
    if (wsLoading.current) {
      if (force) wsAgain.current = true;
      return wsLoading.current;
    }
    if (!force && Date.now() - wsAt.current < WORKSPACE_GAP) return Promise.resolve();
    wsLoading.current = (async () => {
      try {
        do {
          wsAgain.current = false;
          wsAt.current = Date.now();
          try {
            const next = await core<Workspaces>('workspaces', { root: rootRef.current });
            // Unchanged answers leave the view alone (no re-render every poll).
            const text = JSON.stringify(next);
            if (text !== wsText.current) {
              wsText.current = text;
              setWorkspaces(next);
            }
          } catch {
            /* keep what is shown */
          }
        } while (wsAgain.current);
      } finally {
        wsLoading.current = null;
      }
    })();
    return wsLoading.current;
  }, []);
  const [wsWatchers, setWsWatchers] = useState(0);
  const watchWorkspaces = useCallback(() => {
    setWsWatchers((n) => n + 1);
    let done = false;
    return () => {
      if (!done) setWsWatchers((n) => n - 1);
      done = true;
    };
  }, []);
  const wsWatched = wsWatchers > 0;
  useEffect(() => {
    if (!active || !wsWatched) return;
    let stop = false;
    let timer = 0;
    const tick = async () => {
      if (stop) return;
      if (document.visibilityState !== 'hidden') await loadWorkspaces(true);
      if (!stop) timer = window.setTimeout(() => void tick(), WORKSPACE_POLL);
    };
    void tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [active, wsWatched, loadWorkspaces]);
  useEffect(() => {
    if (active && wsWatched && snap && !snap.partial) void loadWorkspaces();
  }, [active, wsWatched, snap, loadWorkspaces]);
  // The attention queue saw an agent change: catch the full listing up.
  useEffect(() => {
    if (active && wsWatched) void loadWorkspaces();
  }, [active, wsWatched, queue, loadWorkspaces]);

  const op = useCallback(
    async (
      name: string,
      params: Record<string, unknown> = {},
      opts: { quiet?: boolean; root?: string; refresh?: boolean } = {},
    ): Promise<OpResult> => {
      setBusy((n) => n + 1);
      // Fetch, pull and push say on their buttons that they are running, then that they worked.
      const remote = REMOTE_OPS.has(name) && !(opts.root && opts.root !== rootRef.current) ? toolbarOp(name) : null;
      const run = remote ? ++remoteRun.current : 0;
      if (remote) {
        window.clearTimeout(remoteTimer.current);
        setRemote({ name: remote, done: false });
      }
      // Worded before it runs: afterwards the branch or stash may be gone.
      const before = snapRef.current;
      // In another worktree, with that worktree's branch: this tab's is not the one acted on.
      const elsewhere = opts.root && opts.root !== rootRef.current ? opts.root : null;
      const there = elsewhere ? before?.worktrees.find((w) => w.path === elsewhere) : null;
      const view = elsewhere && before ? { ...before, branch: there?.branch ?? null, head: there?.head ?? null, opState: null } : before;
      const words = describeOp(name, params, view);
      const where = elsewhere ? ` (in ${elsewhere})` : '';
      let result: OpResult;
      try {
        const res = await core<{ message: string | null; recorded?: boolean } & Record<string, unknown>>('op', {
          root: opts.root ?? rootRef.current,
          op: name,
          params,
        });
        const title = res.message ?? words.done;
        if (title) toast({ title: `${title}${where}`, detail: res.recorded ? 'Undo with ⌘Z.' : null });
        if (REMOTE_OPS.has(name) && prsRef.current?.repo) void loadPrs(true);
        const { message: _message, recorded, ...data } = res;
        result = { ok: true, recorded: !!recorded, data };
      } catch (e) {
        result = { ok: false, error: (e as Error).message, failed: `${words.failed}${where}` };
      }
      if (opts.refresh !== false) await refresh();
      if (remote && run === remoteRun.current) {
        setRemote(result.ok ? { name: remote, done: true } : null);
        if (result.ok) remoteTimer.current = window.setTimeout(() => setRemote(null), REMOTE_DONE_MS);
      }
      // `quiet`: the caller reads the error and says what it means.
      if (!result.ok && !opts.quiet) {
        // Stopped on conflicts, as the repository now shows (not git's words,
        // which vary with its version and language).
        const conflicted = (s: Snapshot | null) => !!s?.files.some((f) => f.conflicted);
        const stopped = !!words.conflict && !opts.root && conflicted(snapRef.current) && !conflicted(before);
        toast(
          stopped
            ? { title: words.conflict!, detail: `Resolve the conflicted files, then continue or abort.\n\n${result.error}` }
            : { title: result.failed!, detail: result.error },
          'error',
        );
      }
      setBusy((n) => n - 1);
      return result;
    },
    [refresh, toast, loadPrs],
  );

  const select = useCallback((id: string | null, reveal = false, from?: string) => {
    selections.current++;
    setDrawer(id !== null);
    setSelected(id);
    setSelectedFrom(from ?? null);
    setOverlay(null);
    if (id && reveal) setRevealRequest((r) => ({ id, n: (r?.n ?? 0) + 1 }));
  }, []);

  const openDiff = useCallback((spec: DiffSpec | null, siblings?: DiffSpec[]) => setOverlay(spec && { kind: 'diff', spec, siblings }), []);
  const viewing = overlay?.kind === 'diff' ? overlay.spec : null;
  const syncDiff = useCallback((root: string, siblings: DiffSpec[]) => {
    setOverlay((o) => {
      if (o?.kind !== 'diff' || o.spec.root !== root) return o;
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      // The open file as the list has it now (its base may have moved).
      const now = siblings.find((s) => s.path === o.spec.path);
      const spec = now && !same(now, o.spec) ? now : o.spec;
      return spec === o.spec && same(siblings, o.siblings) ? o : { ...o, spec, siblings };
    });
  }, []);
  const openConflict = useCallback((path: string) => setOverlay({ kind: 'conflict', path }), []);
  const openPr = useCallback((number: number) => setOverlay({ kind: 'pr', number }), []);
  const openFile = useCallback(
    (path: string, tab: FileTab, rev: string | null = null) => setOverlay({ kind: 'file', path, rev, tab }),
    [],
  );
  const showCommit = useCallback(
    (sha: string) => {
      if (snapRef.current?.rows.some((r) => r.id === sha)) select(sha, true);
      else
        toast(
          {
            title: `Can't show commit ${sha.slice(0, 7)} in the graph`,
            detail: 'It is not in the loaded history. Load older commits, or check the graph filters.',
          },
          'error',
        );
    },
    [select, toast],
  );

  const setFilter = useCallback(
    (next: GraphFilter) => {
      const tidy = normalize(next);
      filterRef.current = tidy;
      setFilterState(tidy);
      saveFilter(infoRef.current?.root ?? path, tidy);
      // Redrawing the graph is a load like any other: show progress.
      setBusy((n) => n + 1);
      void refresh().finally(() => setBusy((n) => n - 1));
    },
    [path, refresh],
  );

  // Forget hidden or soloed refs that no longer exist.
  useEffect(() => {
    if (!snap || snap.partial) return;
    const kept = prune(filterRef.current, snap.refs);
    if (!same(kept, filterRef.current)) {
      filterRef.current = normalize(kept);
      setFilterState(filterRef.current);
      saveFilter(snap.repo.root, filterRef.current);
    }
  }, [snap]);

  const copy = useCallback(
    (text: string, what = 'Text') => {
      const shown = text.length > 300 ? `${text.slice(0, 300)}…` : text;
      navigator.clipboard.writeText(text).then(
        () => toast({ title: `Copied ${what.toLowerCase()} to the clipboard`, detail: shown }),
        () => toast({ title: `Couldn't copy ${what.toLowerCase()}`, detail: 'The clipboard could not be accessed.' }, 'error'),
      );
    },
    [toast],
  );

  // Drop a selection that disappeared (e.g. an undone commit). A commit that
  // was never drawn (a hidden branch picked in the sidebar) stays selected.
  const drawn = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!snap) return;
    const ids = new Set(snap.rows.map((r) => r.id));
    const was = drawn.current;
    drawn.current = ids;
    if (!selected) return;
    const exists = selected === 'WIP' ? snap.files.length > 0 : ids.has(selected) || !was.has(selected);
    if (!exists && !snap.hasMore) {
      setSelected(null);
      // Nothing left to show in the drawer.
      setDrawer(false);
    }
  }, [snap, selected]);

  const ctx = useMemo<Ctx | null>(
    () =>
      snap && {
        snap,
        active,
        busy: busy > 0 || snap.partial,
        selected,
        selectedFrom,
        draft,
        setDraft,
        op,
        ask,
        menu,
        select,
        openDiff,
        viewing,
        syncDiff,
        openConflict,
        openFile,
        showCommit,
        prs,
        loadPrs,
        openPr,
        filter,
        setFilter,
        toast,
        workspaces,
        loadWorkspaces,
        watchWorkspaces,
        queue,
        openRepo: shell.openRepo,
        copy,
      },
    [
      workspaces,
      loadWorkspaces,
      watchWorkspaces,
      queue,
      snap,
      active,
      busy,
      selected,
      selectedFrom,
      draft,
      op,
      ask,
      menu,
      select,
      openDiff,
      viewing,
      syncDiff,
      openConflict,
      openFile,
      showCommit,
      prs,
      loadPrs,
      openPr,
      filter,
      setFilter,
      toast,
      shell.openRepo,
      copy,
    ],
  );

  // The toolbar's search box, filled by the graph (which owns the search).
  // Each tab has its own.
  const [searchSlot, setSearchSlot] = useState<HTMLDivElement | null>(null);

  // Shortcuts for the visible tab: undo and redo, except while typing, and
  // the commit search.
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const letter = (e.key ?? '').toLowerCase();
      if (letter === 'f' && !e.shiftKey) {
        // The platform's own modifier only: Ctrl+F on a Mac moves the caret.
        if (!(IS_MAC ? e.metaKey : e.ctrlKey)) return;
        const input = searchSlot?.querySelector('input');
        if (!input || document.querySelector('.overlay')) return;
        e.preventDefault();
        input.focus();
        input.select();
        return;
      }
      if (letter !== 'z') return;
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select') || document.querySelector('.overlay')) return;
      e.preventDefault();
      void op(e.shiftKey ? 'redo' : 'undo');
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [active, op, searchSlot]);

  // The drawer closes on Escape (unless something else used it: a field, a
  // menu, a selection of files to clear) and on a click outside it that
  // selects nothing. A diff or a pull request hides it until it is closed.
  const drawerShown = narrow && drawer && !overlay;
  useEffect(() => {
    if (!active || !drawerShown) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = e.target as HTMLElement;
      if (el.closest?.('input, textarea, select, [contenteditable]') || document.querySelector('.overlay, .menu')) return;
      // After every other listener has had the key.
      window.setTimeout(() => !e.defaultPrevented && setDrawer(false));
    };
    let mark: number | null = null;
    const down = (e: PointerEvent) => {
      const el = e.target as Element;
      // Dragging a pane or column border is not a click elsewhere.
      mark = el.closest?.('.detail-drawer, .menu, .overlay, .toast, .pane-split, .col-resize') ? null : selections.current;
    };
    const click = (e: globalThis.MouseEvent) => {
      // A click made by the keyboard (detail 0) had no press of its own: the
      // mark may be left from a press that never became a click.
      if (e.detail > 0 && mark !== null && selections.current === mark) setDrawer(false);
      mark = null;
    };
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('click', click);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('click', click);
    };
  }, [active, drawerShown]);

  if (!snap || !ctx) return <div className="app" hidden={!active} />;

  const isBusy = busy > 0 || snap.partial;
  const currentPr = prForRef(ctx, snap.refs.find((r) => r.current));
  const noBranch = !snap.branch;
  const opNames: Record<string, string> = {
    merge: 'Merge',
    rebase: 'Rebase',
    'cherry-pick': 'Cherry-pick',
    revert: 'Revert',
  };
  const conflicts = snap.files.filter((f) => f.conflicted).length;

  return (
    <AppContext.Provider value={ctx}>
      <div className="app" hidden={!active}>
        <div className="toolbar">
          <nav className="crumbs" aria-label="Repository and branch">
            <button className="repo-btn" data-tip={snap.repo.root} onClick={(e) => shell.repoMenu(e, snap.repo.root)}>
              <span className="repo-name">
                {alias ?? snap.repo.name} <ChevronDown size={13} />
              </span>
            </button>
            <span className="crumb-sep" aria-hidden="true">
              /
            </span>
            <div className="repo-btn static" data-tip={snap.upstream ? `Tracking ${snap.upstream}` : 'No upstream branch'}>
              <span className="repo-name">
                <GitBranch size={13} />
                <span className="repo-name-text">{snap.branch ?? `detached at ${snap.head?.slice(0, 7) ?? '—'}`}</span>
                {snap.behind > 0 && <span className="chip">↓{snap.behind}</span>}
                {snap.ahead > 0 && <span className="chip">↑{snap.ahead}</span>}
                {currentPr && (
                  <button
                    className={`chip pr-chip ci-${currentPr.ci}`}
                    data-tip={`#${currentPr.number} ${currentPr.title}\n${checksSummary(currentPr)}`}
                    aria-label={`Pull request #${currentPr.number}: ${ciLabel[currentPr.ci]}`}
                    onClick={() => openPr(currentPr.number)}
                  >
                    <CiIcon state={currentPr.ci} size={12} />#{currentPr.number}
                  </button>
                )}
              </span>
            </div>
          </nav>
          <span className="tool-rule" />
          <ToolButton
            icon={<RefreshCw size={15} />}
            label="Fetch"
            title="Fetch all remotes"
            remote={remoteState('fetch')}
            disabled={isBusy || snap.remotes.length === 0}
            onClick={() => void op('fetch')}
          />
          <ToolButton
            icon={<ArrowDownToLine size={15} />}
            label="Pull"
            title="Pull (fast-forward if possible, otherwise merge)"
            badge={snap.behind}
            remote={remoteState('pull')}
            disabled={isBusy || noBranch || snap.remotes.length === 0}
            onClick={() => void op('pull', { mode: 'ff' })}
            moreLabel="Pull options"
            onMore={(e) =>
              menu(e, [
                { label: 'Pull (fast-forward if possible)', icon: ArrowDownToLine, onClick: () => void op('pull', { mode: 'ff' }) },
                { label: 'Pull (fast-forward only)', icon: FastForward, onClick: () => void op('pull', { mode: 'ff-only' }) },
                { label: 'Pull (rebase)', icon: GitCompareArrows, onClick: () => void op('pull', { mode: 'rebase' }) },
              ])
            }
          />
          <ToolButton
            icon={<ArrowUpFromLine size={15} />}
            label="Push"
            title={snap.upstream ? `Push to ${snap.upstream}` : 'Publish this branch'}
            badge={snap.ahead}
            remote={remoteState('push')}
            disabled={isBusy || noBranch || snap.remotes.length === 0}
            onClick={() => void push(ctx)}
            moreLabel="Push options"
            onMore={(e) =>
              menu(e, [
                { label: 'Push', icon: ArrowUpFromLine, onClick: () => void push(ctx) },
                { label: 'Force push (with lease)…', icon: ShieldAlert, danger: true, onClick: () => void push(ctx, true) },
                ...(prs?.repo
                  ? [
                      { separator: true },
                      currentPr
                        ? { label: `Show pull request #${currentPr.number}`, icon: GitPullRequest, onClick: () => openPr(currentPr.number) }
                        : { label: 'Create pull request…', icon: GitPullRequest, onClick: () => void createPullRequest(ctx) },
                    ]
                  : []),
              ])
            }
          />
          <span className="tool-rule" />
          <ToolButton
            icon={<GitBranch size={15} />}
            label="Branch"
            title="Create a branch at HEAD"
            disabled={isBusy || !snap.head}
            onClick={() => void createBranch(ctx)}
          />
          <ToolButton
            icon={<Archive size={15} />}
            label="Stash"
            title="Stash changes, or pop the latest stash"
            menu
            disabled={isBusy || (snap.files.length === 0 && snap.stashes.length === 0)}
            onClick={(e) =>
              menu(e, [
                { label: 'Stash changes…', icon: Archive, disabled: snap.files.length === 0, onClick: () => void stashChanges(ctx) },
                {
                  label: 'Pop latest stash',
                  icon: ArchiveRestore,
                  detail: snap.stashes[0]?.message,
                  disabled: snap.stashes.length === 0,
                  onClick: () => void op('stashPop'),
                },
              ])
            }
          />
          {/* Undo and redo: ⌘Z and ⇧⌘Z, and here, where the next one is named. */}
          <button
            className="icon-btn tool-icon"
            aria-label="More actions"
            data-tip={snap.journal.undo ? `Undo: ${snap.journal.undo} (${UNDO_KEYS})` : 'Undo and redo'}
            onClick={(e) =>
              menu(e, [
                {
                  label: snap.journal.undo ? `Undo: ${snap.journal.undo}` : 'Nothing to undo',
                  icon: Undo2,
                  hint: UNDO_KEYS,
                  disabled: isBusy || !snap.journal.undo,
                  onClick: () => void op('undo'),
                },
                {
                  label: snap.journal.redo ? `Redo: ${snap.journal.redo}` : 'Nothing to redo',
                  icon: Redo2,
                  hint: REDO_KEYS,
                  disabled: isBusy || !snap.journal.redo,
                  onClick: () => void op('redo'),
                },
              ])
            }
          >
            <MoreHorizontal size={16} />
          </button>
          <span className="spacer" />
          <div className="tool-search" ref={setSearchSlot} />
          <div className={`progress ${isBusy ? 'on' : ''}`} aria-hidden="true" />
        </div>
        {snap.opState && (
          <div className="banner" role="status">
            <strong>{opNames[snap.opState]} in progress.</strong>
            <span>
              {conflicts > 0
                ? `Resolve ${conflicts} conflicted file${conflicts === 1 ? '' : 's'}, then continue.`
                : 'All conflicts are resolved.'}
            </span>
            <span className="spacer" />
            {conflicts > 0 && (
              <button
                className="btn small"
                onClick={() => openConflict(snap.files.find((f) => f.conflicted)!.path)}
              >
                Resolve…
              </button>
            )}
            <button className="btn small" disabled={isBusy || conflicts > 0} onClick={() => void op('continue')}>
              Continue
            </button>
            <button className="btn small danger" disabled={isBusy} onClick={() => void op('abort')}>
              Abort
            </button>
          </div>
        )}
        {/* A pull request takes the detail panel's room too. */}
        <div className={`main ${overlay?.kind === 'pr' ? 'wide' : ''} ${narrow ? 'narrow' : ''}`}>
          <Sidebar />
          <div className="center">
            <Splitter
              id="side"
              axis="x"
              className="edge-left"
              label="Sidebar width"
              room={(el) => sideRoom(el, 'detail')}
            />
            {overlay?.kind !== 'pr' && !narrow && (
              <Splitter
                id="detail"
                axis="x"
                dir={-1}
                className="edge-right"
                label="Detail panel width"
                room={(el) => sideRoom(el, 'side')}
              />
            )}
            <Graph
              snap={snap}
              searchSlot={searchSlot}
              revealRequest={revealRequest}
              compact={narrow}
              onLoadMore={() => {
                limitRef.current += PAGE;
                void refresh();
              }}
            />
            {overlay?.kind === 'diff' && <DiffView spec={overlay.spec} siblings={overlay.siblings} />}
            {overlay?.kind === 'conflict' && <ConflictView key={overlay.path} path={overlay.path} />}
            {overlay?.kind === 'pr' && <PrView key={overlay.number} number={overlay.number} />}
            {overlay?.kind === 'file' && (
              <FileView key={`${overlay.path}@${overlay.rev}`} path={overlay.path} rev={overlay.rev} tab={overlay.tab} />
            )}
          </div>
          {/* One element either way, so the panel keeps its state when the
              window crosses the drawer's width. As a drawer it stays mounted
              under a diff, as in a wide window (an open diff follows its list
              through the panel), but hidden. */}
          {overlay?.kind !== 'pr' && (!narrow || drawer) && (
            <div className={narrow ? 'detail-drawer' : 'detail-slot'} hidden={narrow && !drawerShown}>
              <Detail />
            </div>
          )}
        </div>
      </div>
    </AppContext.Provider>
  );
}
