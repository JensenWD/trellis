// The window shell: repository tabs, the welcome screen and app-wide overlays.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { FolderGit2, FolderOpen, Plus, X } from 'lucide-react';
import { initialRepo, pickDirectory } from './api.ts';
import { RepoView } from './RepoView.tsx';
import type { Shell } from './RepoView.tsx';
import type { RepoInfo } from './types.ts';
import { ContextMenu, Dialog, Toasts, Tooltips, baseName } from './ui.tsx';
import type { Answers, AskConfig, MenuItem, Toast } from './ui.tsx';

const RECENT_KEY = 'trellis.recent';
const TABS_KEY = 'trellis.tabs';

interface Tab {
  id: number;
  path: string;
  name: string;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: tabs and recents just won't persist */
  }
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];

const normalize = (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path);

export function App() {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [recent, setRecent] = useState<string[]>(() => strings(readJson(RECENT_KEY, [])));
  const [booted, setBooted] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dialog, setDialog] = useState<{ config: AskConfig; resolve: (a: Answers | null) => void } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);

  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const activeRef = useRef<number | null>(null);
  activeRef.current = activeId;
  const nextId = useRef(1);
  const toastId = useRef(0);

  const toast = useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, text, kind }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 9000 : 3500);
  }, []);

  const ask = useCallback(
    (config: AskConfig) => new Promise<Answers | null>((resolve) => setDialog({ config, resolve })),
    [],
  );

  const showMenu = useCallback((e: MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    if (items.length) setMenu({ x: e.clientX, y: e.clientY, items });
  }, []);

  const openRepo = useCallback(async (path: string) => {
    const wanted = normalize(path);
    const existing = tabsRef.current.find((t) => t.path === wanted);
    if (existing) {
      setActiveId(existing.id);
      return;
    }
    const tab = { id: nextId.current++, path: wanted, name: baseName(wanted) };
    tabsRef.current = [...tabsRef.current, tab];
    setTabs(tabsRef.current);
    setActiveId(tab.id);
  }, []);

  const closeTab = useCallback((id: number) => {
    const list = tabsRef.current;
    const index = list.findIndex((t) => t.id === id);
    if (index < 0) return;
    const next = list.filter((t) => t.id !== id);
    tabsRef.current = next;
    setTabs(next);
    if (activeRef.current === id) setActiveId((next[index] ?? next[index - 1])?.id ?? null);
  }, []);

  /** A tab finished loading: record the canonical path, merging duplicates. */
  const loaded = useCallback(
    (id: number, info: RepoInfo) => {
      const twin = tabsRef.current.find((t) => t.id !== id && t.path === info.root);
      if (twin) {
        // The same repository was opened through another path (e.g. a symlink).
        closeTab(id);
        setActiveId(twin.id);
        return;
      }
      tabsRef.current = tabsRef.current.map((t) => (t.id === id ? { ...t, path: info.root, name: info.name } : t));
      setTabs(tabsRef.current);
      setRecent((list) => {
        const next = [info.root, ...list.filter((p) => p !== info.root)].slice(0, 12);
        writeJson(RECENT_KEY, next);
        return next;
      });
    },
    [closeTab],
  );

  const chooseRepo = useCallback(async () => {
    const path = await pickDirectory('Open a Git repository');
    if (path) await openRepo(path);
  }, [openRepo]);

  const repoMenu = useCallback(
    (e: MouseEvent, current: string | null) => {
      const open = new Set(tabsRef.current.map((t) => t.path));
      const others = recent.filter((p) => p !== current && !open.has(p));
      showMenu(e, [
        { label: 'Open repository in new tab…', onClick: () => void chooseRepo() },
        ...(others.length ? [{ separator: true }] : []),
        ...others.map((p) => ({ label: `${baseName(p)}  —  ${p}`, onClick: () => void openRepo(p) })),
      ]);
    },
    [recent, showMenu, chooseRepo, openRepo],
  );

  // Startup: restore the previous session's tabs, plus any repository given
  // on the command line / URL (which becomes the active tab).
  useEffect(() => {
    void (async () => {
      const saved = readJson<{ paths?: unknown; active?: unknown }>(TABS_KEY, {});
      let paths = strings(saved.paths);
      if (paths.length === 0) paths = strings(readJson(RECENT_KEY, [])).slice(0, 1);
      const restored = paths.map((p) => ({ id: nextId.current++, path: normalize(p), name: baseName(p) }));
      tabsRef.current = restored;
      setTabs(restored);
      const initial = await initialRepo().catch(() => null);
      if (initial) await openRepo(initial);
      else setActiveId((restored.find((t) => t.path === saved.active) ?? restored[0])?.id ?? null);
      setBooted(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!booted) return;
    writeJson(TABS_KEY, { paths: tabs.map((t) => t.path), active: tabs.find((t) => t.id === activeId)?.path ?? null });
  }, [booted, tabs, activeId]);

  // Tab shortcuts: ⌘/Ctrl+T opens, ⌘/Ctrl+1…9 jumps, Ctrl+Tab cycles.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const list = tabsRef.current;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 't') {
        e.preventDefault();
        void chooseRepo();
      } else if (mod && /^[1-9]$/.test(e.key)) {
        const tab = e.key === '9' ? list[list.length - 1] : list[Number(e.key) - 1];
        if (tab) {
          e.preventDefault();
          setActiveId(tab.id);
        }
      } else if (e.ctrlKey && e.key === 'Tab' && list.length > 1) {
        e.preventDefault();
        const at = list.findIndex((t) => t.id === activeRef.current);
        setActiveId(list[(at + (e.shiftKey ? -1 : 1) + list.length) % list.length].id);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [chooseRepo]);

  const shell = useMemo<Shell>(
    () => ({ toast, ask, menu: showMenu, openRepo, repoMenu }),
    [toast, ask, showMenu, openRepo, repoMenu],
  );

  // Tabs mount when first shown, so restoring many tabs costs nothing up front.
  const [visited, setVisited] = useState<Set<number>>(new Set());
  useEffect(() => {
    if (activeId !== null && !visited.has(activeId)) setVisited(new Set(visited).add(activeId));
  }, [activeId, visited]);

  // Two tabs can share a folder name; show the parent folder to tell them apart.
  const label = (tab: Tab) =>
    tabs.some((t) => t.id !== tab.id && t.name === tab.name)
      ? `${tab.name} — ${baseName(tab.path.slice(0, tab.path.lastIndexOf('/')))}`
      : tab.name;

  return (
    <div className="shell">
      {tabs.length > 0 && (
        <div className="tabs" role="tablist" aria-label="Open repositories">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              role="tab"
              tabIndex={0}
              aria-selected={tab.id === activeId}
              className={`tab ${tab.id === activeId ? 'active' : ''}`}
              data-tip={tab.path}
              onClick={() => setActiveId(tab.id)}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setActiveId(tab.id)}
              onAuxClick={(e) => e.button === 1 && closeTab(tab.id)}
              onContextMenu={(e) =>
                showMenu(e, [
                  { label: 'Close tab', onClick: () => closeTab(tab.id) },
                  {
                    label: 'Close other tabs',
                    disabled: tabs.length < 2,
                    onClick: () => tabs.filter((t) => t.id !== tab.id).forEach((t) => closeTab(t.id)),
                  },
                  { separator: true },
                  {
                    label: 'Copy path',
                    onClick: () => void navigator.clipboard.writeText(tab.path).then(() => toast('Path copied')),
                  },
                ])
              }
            >
              <FolderGit2 size={14} />
              <span className="tab-name">{label(tab)}</span>
              <button
                className="icon-btn tab-close"
                aria-label={`Close ${tab.name}`}
                data-tip="Close tab"
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(tab.id);
                }}
              >
                <X size={13} />
              </button>
            </div>
          ))}
          <button
            className="icon-btn tab-add"
            aria-label="Open repository in new tab"
            data-tip="Open repository in new tab"
            onClick={(e) => repoMenu(e, null)}
          >
            <Plus size={16} />
          </button>
        </div>
      )}
      <div className="views">
        {tabs
          .filter((tab) => visited.has(tab.id) || tab.id === activeId)
          .map((tab) => (
            <RepoView
              key={tab.id}
              path={tab.path}
              active={tab.id === activeId}
              shell={shell}
              onLoaded={(info) => loaded(tab.id, info)}
              onFailed={() => closeTab(tab.id)}
            />
          ))}
        {booted && tabs.length === 0 && (
          <div className="welcome">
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
          </div>
        )}
      </div>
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
      <Tooltips />
    </div>
  );
}
