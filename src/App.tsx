import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronDown,
  FolderOpen,
  GitBranch,
  Redo2,
  RefreshCw,
  Undo2,
} from 'lucide-react';
import { createBranch, push, stashChanges } from './actions.ts';
import { core, initialRepo, onRepoChanged, pickDirectory, watch } from './api.ts';
import { Detail } from './Detail.tsx';
import { DiffView } from './DiffView.tsx';
import { Graph } from './Graph.tsx';
import { Sidebar } from './Sidebar.tsx';
import type { DiffSpec, RepoInfo, Snapshot } from './types.ts';
import { AppContext, ContextMenu, Dialog, Toasts, baseName } from './ui.tsx';
import type { Answers, AskConfig, Ctx, MenuItem, OpResult, Toast } from './ui.tsx';

const PAGE = 3000;
/** Rows requested for the first paint of a repository with no cache. */
const FIRST_PAGE = 400;
const RECENT_KEY = 'trellis.recent';

function loadRecent(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveRecent(list: string[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 12)));
  } catch {
    /* storage unavailable: recents just won't persist */
  }
}

function ToolButton({
  icon,
  label,
  title,
  badge,
  disabled,
  onClick,
  onMore,
  moreLabel,
}: {
  icon: ReactNode;
  label: string;
  title?: string;
  badge?: number;
  disabled?: boolean;
  onClick: () => void;
  onMore?: (e: MouseEvent) => void;
  moreLabel?: string;
}) {
  return (
    <div className="tool">
      <button className="tool-btn" title={title ?? label} disabled={disabled} onClick={onClick}>
        <span className="tool-icon">
          {icon}
          {badge ? <span className="tool-badge">{badge}</span> : null}
        </span>
        <span>{label}</span>
      </button>
      {onMore && (
        <button className="tool-more" aria-label={moreLabel} title={moreLabel} disabled={disabled} onClick={onMore}>
          <ChevronDown size={12} />
        </button>
      )}
    </div>
  );
}

export function App() {
  const [root, setRoot] = useState<string | null>(null);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [recent, setRecent] = useState<string[]>(loadRecent);
  const [selected, setSelected] = useState<string | null>(null);
  const [revealRequest, setRevealRequest] = useState<{ id: string; n: number } | null>(null);
  const [diff, setDiff] = useState<DiffSpec | null>(null);
  const [busy, setBusy] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dialog, setDialog] = useState<{ config: AskConfig; resolve: (a: Answers | null) => void } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [draft, setDraft] = useState({ message: '', amend: false });
  const [booted, setBooted] = useState(false);

  const rootRef = useRef<string | null>(null);
  const limitRef = useRef(PAGE);
  const loading = useRef(false);
  const again = useRef(false);
  const openSeq = useRef(0);
  const opening = useRef<{ started: number; source: string; data: number; name: string } | null>(null);
  const toastId = useRef(0);

  const toast = useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, text, kind }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 9000 : 3500);
  }, []);

  const refreshRef = useRef<() => Promise<void>>(async () => undefined);
  const refresh = useCallback(async () => {
    const target = rootRef.current;
    if (!target) return;
    if (loading.current) {
      again.current = true;
      return;
    }
    loading.current = true;
    try {
      do {
        again.current = false;
        const next = await core<Snapshot>('snapshot', { root: target, limit: limitRef.current });
        if (rootRef.current === target) setSnap(next);
      } while (again.current && rootRef.current === target);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      loading.current = false;
      // The repository was switched while this load was running.
      if (rootRef.current && rootRef.current !== target) void refreshRef.current();
    }
  }, [toast]);
  refreshRef.current = refresh;

  const openRepo = useCallback(
    async (path: string) => {
      // First paint comes from the fastest source available, then a complete
      // snapshot replaces it:
      //   1. the on-disk cache from the last visit (one file read, no git), or
      //   2. a reduced snapshot that skips status and ahead/behind counts.
      const seq = ++openSeq.current;
      const started = performance.now();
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
        }
        if (!first) {
          source = 'git';
          first = await core<Snapshot>('snapshot', { root: path, limit: FIRST_PAGE, fast: true });
        }
      } catch (e) {
        toast((e as Error).message, 'error');
        return;
      }
      if (seq !== openSeq.current) return;
      const info: RepoInfo = first.repo;
      rootRef.current = info.root;
      limitRef.current = PAGE;
      setSelected(null);
      setDiff(null);
      setDraft({ message: '', amend: false });
      setRoot(info.root);
      setSnap(first);
      setRecent((list) => {
        const next = [info.root, ...list.filter((p) => p !== info.root)];
        saveRecent(next);
        return next;
      });
      watch(info.commonDir);
      opening.current = { started, source, data: performance.now() - started, name: info.name };
      await refresh();
    },
    [refresh, toast],
  );

  const chooseRepo = useCallback(async () => {
    const path = await pickDirectory('Open a Git repository');
    if (path) await openRepo(path);
  }, [openRepo]);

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

  // Startup: a path from the command line / URL, else the last repository.
  useEffect(() => {
    void (async () => {
      const initial = (await initialRepo().catch(() => null)) ?? loadRecent()[0];
      if (initial) await openRepo(initial);
      setBooted(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    const off = onRepoChanged(() => void refresh());
    return () => {
      window.removeEventListener('focus', onFocus);
      off();
    };
  }, [refresh]);

  const op = useCallback(
    async (name: string, params: Record<string, unknown> = {}, opts: { quiet?: boolean } = {}): Promise<OpResult> => {
      const target = rootRef.current;
      if (!target) return { ok: false, error: 'No repository open' };
      setBusy((n) => n + 1);
      try {
        const res = await core<{ message: string | null }>('op', { root: target, op: name, params });
        if (res.message) toast(res.message);
        return { ok: true };
      } catch (e) {
        const error = (e as Error).message;
        if (!opts.quiet) toast(error, 'error');
        return { ok: false, error };
      } finally {
        await refresh();
        setBusy((n) => n - 1);
      }
    },
    [refresh, toast],
  );

  const ask = useCallback(
    (config: AskConfig) => new Promise<Answers | null>((resolve) => setDialog({ config, resolve })),
    [],
  );

  const showMenu = useCallback((e: MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    if (items.length) setMenu({ x: e.clientX, y: e.clientY, items });
  }, []);

  const select = useCallback((id: string | null, reveal = false) => {
    setSelected(id);
    setDiff(null);
    if (id && reveal) setRevealRequest((r) => ({ id, n: (r?.n ?? 0) + 1 }));
  }, []);

  const copy = useCallback(
    (text: string, what = 'Text') => {
      navigator.clipboard.writeText(text).then(
        () => toast(`${what} copied`),
        () => toast('Could not access the clipboard', 'error'),
      );
    },
    [toast],
  );

  // Drop a selection that no longer exists (e.g. an undone commit).
  useEffect(() => {
    if (!snap || !selected) return;
    const exists = selected === 'WIP' ? snap.files.length > 0 : snap.rows.some((r) => r.id === selected);
    if (!exists && !snap.hasMore) setSelected(null);
  }, [snap, selected]);

  const ctx = useMemo<Ctx | null>(
    () =>
      snap && {
        snap,
        busy: busy > 0 || snap.partial,
        selected,
        draft,
        setDraft,
        op,
        ask,
        menu: showMenu,
        select,
        openDiff: setDiff,
        toast,
        openRepo,
        copy,
      },
    [snap, busy, selected, draft, op, ask, showMenu, select, toast, openRepo, copy],
  );

  // Undo / redo shortcuts, except while typing.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select') || dialog) return;
      e.preventDefault();
      void op(e.shiftKey ? 'redo' : 'undo');
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [op, dialog]);

  const repoMenu = (e: MouseEvent) =>
    showMenu(e, [
      { label: 'Open repository…', onClick: () => void chooseRepo() },
      ...(recent.filter((p) => p !== root).length ? [{ separator: true }] : []),
      ...recent
        .filter((p) => p !== root)
        .map((p) => ({ label: `${baseName(p)}  —  ${p}`, onClick: () => void openRepo(p) })),
    ]);

  const overlays = (
    <>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {dialog && (
        <Dialog
          config={dialog.config}
          onClose={(answers) => {
            dialog.resolve(answers);
            setDialog(null);
          }}
        />
      )}
      <Toasts toasts={toasts} dismiss={(id) => setToasts((t) => t.filter((x) => x.id !== id))} />
    </>
  );

  if (!snap || !ctx) {
    return (
      <div className="welcome">
        {booted && !root && (
          <div className="welcome-card">
            <h1>Trellis</h1>
            <p>A fast visual Git client. Open a repository to see its history.</p>
            <button className="btn primary" onClick={() => void chooseRepo()}>
              <FolderOpen size={15} /> Open repository…
            </button>
            {recent.length > 0 && (
              <div className="recent">
                <h2>Recent</h2>
                {recent.map((p) => (
                  <button key={p} className="recent-item" onClick={() => void openRepo(p)}>
                    <strong>{baseName(p)}</strong>
                    <span>{p}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {overlays}
      </div>
    );
  }

  const isBusy = busy > 0 || snap.partial;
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
      <div className="app">
        <div className="toolbar">
          <button className="repo-btn" title={snap.repo.root} onClick={repoMenu}>
            <span className="repo-label">Repository</span>
            <span className="repo-name">
              {snap.repo.name} <ChevronDown size={13} />
            </span>
          </button>
          <div className="repo-btn static" title={snap.upstream ? `Tracking ${snap.upstream}` : 'No upstream branch'}>
            <span className="repo-label">Branch</span>
            <span className="repo-name">
              <GitBranch size={13} />
              {snap.branch ?? `detached at ${snap.head?.slice(0, 7) ?? '—'}`}
              {snap.behind > 0 && <span className="chip">↓{snap.behind}</span>}
              {snap.ahead > 0 && <span className="chip">↑{snap.ahead}</span>}
            </span>
          </div>
          <div className="tool-group">
            <ToolButton
              icon={<Undo2 size={18} />}
              label="Undo"
              title={snap.journal.undo ? `Undo: ${snap.journal.undo}` : 'Nothing to undo'}
              disabled={isBusy || !snap.journal.undo}
              onClick={() => void op('undo')}
            />
            <ToolButton
              icon={<Redo2 size={18} />}
              label="Redo"
              title={snap.journal.redo ? `Redo: ${snap.journal.redo}` : 'Nothing to redo'}
              disabled={isBusy || !snap.journal.redo}
              onClick={() => void op('redo')}
            />
          </div>
          <div className="tool-group">
            <ToolButton
              icon={<RefreshCw size={18} />}
              label="Fetch"
              title="Fetch all remotes"
              disabled={isBusy || snap.remotes.length === 0}
              onClick={() => void op('fetch')}
            />
            <ToolButton
              icon={<ArrowDownToLine size={18} />}
              label="Pull"
              title="Pull (fast-forward if possible, otherwise merge)"
              badge={snap.behind}
              disabled={isBusy || noBranch || snap.remotes.length === 0}
              onClick={() => void op('pull', { mode: 'ff' })}
              moreLabel="Pull options"
              onMore={(e) =>
                showMenu(e, [
                  { label: 'Pull (fast-forward if possible)', onClick: () => void op('pull', { mode: 'ff' }) },
                  { label: 'Pull (fast-forward only)', onClick: () => void op('pull', { mode: 'ff-only' }) },
                  { label: 'Pull (rebase)', onClick: () => void op('pull', { mode: 'rebase' }) },
                ])
              }
            />
            <ToolButton
              icon={<ArrowUpFromLine size={18} />}
              label="Push"
              title={snap.upstream ? `Push to ${snap.upstream}` : 'Publish this branch'}
              badge={snap.ahead}
              disabled={isBusy || noBranch || snap.remotes.length === 0}
              onClick={() => void push(ctx)}
              moreLabel="Push options"
              onMore={(e) =>
                showMenu(e, [
                  { label: 'Push', onClick: () => void push(ctx) },
                  { label: 'Force push (with lease)…', danger: true, onClick: () => void push(ctx, true) },
                ])
              }
            />
          </div>
          <div className="tool-group">
            <ToolButton
              icon={<GitBranch size={18} />}
              label="Branch"
              title="Create a branch at HEAD"
              disabled={isBusy || !snap.head}
              onClick={() => void createBranch(ctx)}
            />
            <ToolButton
              icon={<Archive size={18} />}
              label="Stash"
              title="Stash uncommitted changes"
              disabled={isBusy || snap.files.length === 0}
              onClick={() => void stashChanges(ctx)}
            />
            <ToolButton
              icon={<ArchiveRestore size={18} />}
              label="Pop"
              title="Pop the latest stash"
              disabled={isBusy || snap.stashes.length === 0}
              onClick={() => void op('stashPop')}
            />
          </div>
          <span className="spacer" />
          <div className={`progress ${isBusy ? 'on' : ''}`} aria-hidden="true" />
        </div>
        {snap.opState && (
          <div className="banner" role="status">
            <strong>{opNames[snap.opState]} in progress.</strong>
            <span>
              {conflicts > 0
                ? `Resolve ${conflicts} conflicted file${conflicts === 1 ? '' : 's'}, stage ${conflicts === 1 ? 'it' : 'them'}, then continue.`
                : 'All conflicts are resolved.'}
            </span>
            <span className="spacer" />
            <button className="btn small" disabled={isBusy || conflicts > 0} onClick={() => void op('continue')}>
              Continue
            </button>
            <button className="btn small danger" disabled={isBusy} onClick={() => void op('abort')}>
              Abort
            </button>
          </div>
        )}
        <div className="main">
          <Sidebar />
          <div className="center">
            <Graph
              snap={snap}
              revealRequest={revealRequest}
              onLoadMore={() => {
                limitRef.current += PAGE;
                void refresh();
              }}
            />
            {diff && <DiffView spec={diff} />}
          </div>
          <Detail />
        </div>
      </div>
      {overlays}
    </AppContext.Provider>
  );
}
