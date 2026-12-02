// The window shell: repository tabs, the welcome screen and app-wide overlays.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { FolderGit2, FolderOpen, Plus, X } from 'lucide-react';
import { attentionRoots, core, inTauri, initialRepo, onAttention, pickDirectory } from './api.ts';
import { RepoView } from './RepoView.tsx';
import type { Shell } from './RepoView.tsx';
import type { Queued, RepoInfo } from './types.ts';
import { arrivalMessage } from './workspaces.ts';
import { ContextMenu, Dialog, Toasts, Tooltips, baseName } from './ui.tsx';
import type { Answers, AskConfig, MenuItem, Toast, ToastMessage } from './ui.tsx';

const RECENT_KEY = 'trellis.recent';
const TABS_KEY = 'trellis.tabs';
/** Custom tab names: `{ [canonical repository root]: name }`. */
const ALIASES_KEY = 'trellis.aliases';
/** How far (px) a press must move before it drags a tab rather than clicks it. */
const DRAG_THRESHOLD = 4;
/** How often the attention queue is read where the app shell can't (a browser). */
const ATTENTION_EVERY = 10_000;
const NO_QUEUE: Queued[] = [];

/** The first two places in the attention queue: these count on the badge. */
const urgent = (q: Queued) => q.attention === 'needs-you' || q.attention === 'review';
const queueKey = (q: Queued) => `${q.path}\n${q.session ?? ''}`;

/** The workspaces that moved into the first two places since the last
 *  reading (as the app shell judges them, see src-tauri/src/main.rs). */
function arrivalsSince(before: Map<string, string>, roots: Set<string>, now: Queued[]): Queued[] {
  const seen = new Set<string>();
  return now.filter((q) => {
    if (!urgent(q) || seen.has(queueKey(q))) return false;
    seen.add(queueKey(q));
    const was = before.get(queueKey(q));
    return was === undefined ? roots.has(q.root) : was !== q.attention;
  });
}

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

function readAliases(): Record<string, string> {
  const value = readJson<unknown>(ALIASES_KEY, {});
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== ''),
  );
}

const aliasOf = (aliases: Record<string, string>, path: string): string | undefined =>
  Object.hasOwn(aliases, path) ? aliases[path] : undefined;

/**
 * The inline tab-name editor: Enter or leaving it saves, Escape cancels.
 * `refocus`: opened from the keyboard, so Enter / Escape go back to the tab.
 */
function RenameInput({
  initial,
  refocus,
  onDone,
}: {
  initial: string;
  refocus: boolean;
  onDone: (value: string | null) => void;
}) {
  const done = useRef(false);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  // Keep keys, clicks and presses inside the editor away from the tab (which
  // would activate, close, drag or re-edit it) and the app's shortcuts.
  const stop = (e: { stopPropagation(): void }) => e.stopPropagation();
  return (
    <input
      className="tab-rename"
      aria-label="Tab name"
      defaultValue={initial}
      autoFocus
      spellCheck={false}
      autoComplete="off"
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => finish(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key !== 'Enter' && e.key !== 'Escape') return;
        e.preventDefault();
        finish(e.key === 'Enter' ? e.currentTarget.value : null);
        // The blur this causes is ignored.
        if (refocus) e.currentTarget.closest<HTMLElement>('[role="tab"]')?.focus();
      }}
      onClick={stop}
      onDoubleClick={stop}
      onAuxClick={stop}
      onPointerDown={stop}
      onContextMenu={stop}
    />
  );
}

export function App() {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [recent, setRecent] = useState<string[]>(() => strings(readJson(RECENT_KEY, [])));
  const [booted, setBooted] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dialog, setDialog] = useState<{ id: number; config: AskConfig; resolve: (a: Answers | null) => void } | null>(null);
  const dialogId = useRef(0);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [aliases, setAliases] = useState<Record<string, string>>(readAliases);
  /** The tab whose name is being edited inline, and whether that began from the keyboard. */
  const [editing, setEditing] = useState<{ id: number; keyboard: boolean } | null>(null);
  /** A tab being dragged, and the gap (0…tabs.length) it would drop into; null: where it is. */
  const [drag, setDrag] = useState<{ id: number; slot: number | null } | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  /** Set for the click that ends a drag, so dropping a tab doesn't also select it. */
  const swallowClick = useRef(false);

  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const activeRef = useRef<number | null>(null);
  activeRef.current = activeId;
  const nextId = useRef(1);
  const toastId = useRef(0);

  const toast = useCallback((message: ToastMessage, kind: 'info' | 'error' = 'info') => {
    const { title, detail = null } = typeof message === 'string' ? { title: message } : message;
    const id = ++toastId.current;
    setToasts((list) => {
      // The same notice again (say, one refused click after another) counts up
      // on the one shown rather than stacking copies.
      const same = list.find((t) => t.title === title && t.detail === detail && t.kind === kind);
      const rest = list.filter((t) => t !== same);
      return [...rest.slice(-3), { id, title, detail: detail || null, kind, count: (same?.count ?? 0) + 1 }];
    });
    const close = () => {
      // Kept while the mouse is over it (reading it, selecting its text).
      if (document.querySelector(`[data-toast="${id}"]:hover`)) window.setTimeout(close, 1500);
      else setToasts((t) => t.filter((x) => x.id !== id));
    };
    window.setTimeout(close, kind === 'error' ? 10_000 : detail ? 6000 : 4500);
  }, []);

  const ask = useCallback(
    // Each dialog gets its own id, so one asked right after another starts
    // with its own fields rather than the previous dialog's state.
    (config: AskConfig) =>
      new Promise<Answers | null>((resolve) => setDialog({ id: ++dialogId.current, config, resolve })),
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

  /** Moves a tab to `index` in the tab order (which is also the saved order). */
  const placeTab = useCallback((id: number, index: number) => {
    const list = [...tabsRef.current];
    const from = list.findIndex((t) => t.id === id);
    const to = Math.max(0, Math.min(list.length - 1, index));
    if (from < 0 || from === to) return;
    list.splice(to, 0, ...list.splice(from, 1));
    tabsRef.current = list;
    setTabs(list);
  }, []);

  /** Sets (or, with an empty name, removes) the custom name of a repository. */
  const setAlias = useCallback((path: string, name: string | null) => {
    setAliases((map) => {
      const next = { ...map };
      const clean = name?.trim();
      if (clean) next[path] = clean;
      else delete next[path];
      writeJson(ALIASES_KEY, next);
      return next;
    });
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
      // A name given before the tab knew its canonical root moves to that root.
      const before = tabsRef.current.find((t) => t.id === id)?.path;
      if (before && before !== info.root) {
        setAliases((map) => {
          if (!Object.hasOwn(map, before) || Object.hasOwn(map, info.root)) return map;
          const { [before]: alias, ...rest } = map;
          const next = { ...rest, [info.root]: alias };
          writeJson(ALIASES_KEY, next);
          return next;
        });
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
        ...others.map((p) => ({ label: `${aliasOf(aliases, p) ?? baseName(p)}  —  ${p}`, onClick: () => void openRepo(p) })),
      ]);
    },
    [recent, aliases, showMenu, chooseRepo, openRepo],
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

  // The attention queue: every open repository's agents, read all the time
  // (the app shell does it on a thread of its own, and sets the dock badge;
  // in a browser, a timer here). Arrivals are announced while the window has
  // focus; otherwise the dock icon bounces.
  const [queue, setQueue] = useState<Queued[]>(NO_QUEUE);
  const queueText = useRef('');
  const roots = useMemo(() => [...new Set(tabs.map((t) => t.path))], [tabs]);
  const rootsKey = roots.join('\n');
  const reading = useCallback(
    (items: Queued[], arrived: Queued[]) => {
      const text = JSON.stringify(items);
      if (text !== queueText.current) {
        queueText.current = text;
        setQueue(items);
      }
      // Two tabs on one repository list a worktree twice: count it once.
      const count = new Set(items.filter(urgent).map((q) => q.path)).size;
      document.documentElement.dataset.attention = String(count);
      document.title = count ? `Trellis (${count})` : 'Trellis';
      if (document.hasFocus()) for (const q of arrived.slice(0, 3)) toast(arrivalMessage(q));
    },
    [toast],
  );
  useEffect(() => onAttention(({ items, arrivals }) => reading(items as Queued[], arrivals as Queued[])), [reading]);
  useEffect(() => {
    if (!booted) return;
    const list = rootsKey ? rootsKey.split('\n') : [];
    if (inTauri) {
      attentionRoots(list);
      // Coming back to the window: read again now rather than at the next tick.
      const onFocus = () => attentionRoots(list);
      window.addEventListener('focus', onFocus);
      return () => window.removeEventListener('focus', onFocus);
    }
    let before: Map<string, string> | null = null;
    let beforeRoots = new Set<string>();
    let stop = false;
    let timer = 0;
    const read = async () => {
      const items = await core<Queued[]>('attention', { roots: list }).catch(() => null);
      if (stop || !items) return;
      const arrived = before ? arrivalsSince(before, beforeRoots, items) : [];
      before = new Map(items.map((q) => [queueKey(q), q.attention]));
      beforeRoots = new Set(list);
      reading(items, arrived);
    };
    const tick = async () => {
      await read();
      if (!stop) timer = window.setTimeout(() => void tick(), ATTENTION_EVERY);
    };
    void tick();
    const onFocus = () => void read();
    window.addEventListener('focus', onFocus);
    return () => {
      stop = true;
      window.clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [booted, rootsKey, reading]);
  const queueByRoot = useMemo(() => {
    const map = new Map<string, Queued[]>();
    for (const q of queue) map.set(q.root, [...(map.get(q.root) ?? []), q]);
    return map;
  }, [queue]);

  // Tabs mount when first shown, so restoring many tabs costs nothing up front.
  const [visited, setVisited] = useState<Set<number>>(new Set());
  useEffect(() => {
    if (activeId !== null && !visited.has(activeId)) setVisited(new Set(visited).add(activeId));
  }, [activeId, visited]);

  // A tab's custom name is shown as given. Two tabs without one can share a
  // folder name; show the parent folder to tell them apart.
  const label = (tab: Tab) =>
    aliasOf(aliases, tab.path) ??
    (tabs.some((t) => t.id !== tab.id && t.name === tab.name && !aliasOf(aliases, t.path))
      ? `${tab.name} — ${baseName(tab.path.slice(0, tab.path.lastIndexOf('/')))}`
      : tab.name);

  const moveBy = (id: number, delta: number) => {
    const at = tabsRef.current.findIndex((t) => t.id === id);
    if (at >= 0) placeTab(id, at + delta);
  };

  /** Saves what the inline editor of tab `id` ended with (null: cancelled). */
  const renamed = (id: number, value: string | null) => {
    setEditing(null);
    // Looked up now: the tab's path becomes its canonical root once it loads.
    const tab = tabsRef.current.find((t) => t.id === id);
    if (value === null || !tab) return;
    const name = value.trim();
    setAlias(tab.path, name === tab.name ? null : name);
  };

  // Reordering: a press that moves a few pixels sideways drags the tab (until
  // then it is still a click, double-click or middle-click). The tab captures
  // the pointer and dims, a bar marks the gap it would drop into, and the order
  // changes only on release, so nothing moves under the pointer mid-drag.
  const startDrag = (e: ReactPointerEvent<HTMLDivElement>, id: number) => {
    if (e.button !== 0 || tabsRef.current.length < 2) return;
    if (e.target instanceof Element && e.target.closest('button, input')) return;
    const el = e.currentTarget;
    const { pointerId } = e;
    const startX = e.clientX;
    let started = false;
    let cancelled = false;
    let slot: number | null = null;
    const index = () => tabsRef.current.findIndex((t) => t.id === id);
    // The gap (0…tabs.length) nearest the pointer, or null where the tab already is.
    const slotAt = (x: number) => {
      let gap = 0;
      for (const t of barRef.current?.querySelectorAll('[role="tab"]') ?? []) {
        const r = t.getBoundingClientRect();
        if (x > r.left + r.width / 2) gap++;
      }
      const at = index();
      return gap === at || gap === at + 1 ? null : gap;
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId || cancelled) return;
      const first = !started;
      if (first) {
        if (Math.abs(ev.clientX - startX) < DRAG_THRESHOLD) return;
        started = true;
        try {
          el.setPointerCapture(pointerId);
        } catch {
          /* the pointer is already gone */
        }
        // Capture lost without a release (the window lost focus, the tab
        // closed): give up. A normal release detaches this first.
        el.addEventListener('lostpointercapture', end);
      }
      // Near either end of a tab bar too narrow for its tabs, scroll it along.
      const bar = barRef.current;
      if (bar && bar.scrollWidth > bar.clientWidth) {
        const box = bar.getBoundingClientRect();
        if (ev.clientX < box.left + 32) bar.scrollLeft -= 12;
        else if (ev.clientX > box.right - 32) bar.scrollLeft += 12;
      }
      const next = slotAt(ev.clientX);
      if (first || next !== slot) {
        slot = next;
        setDrag({ id, slot });
      }
    };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('keydown', key, true);
      el.removeEventListener('lostpointercapture', end);
      if (!started) return;
      setDrag(null);
      swallowClick.current = true;
      window.setTimeout(() => (swallowClick.current = false));
      if (cancelled || ev.type !== 'pointerup' || slot === null) return;
      placeTab(id, slot > index() ? slot - 1 : slot);
    };
    // Escape puts the tab back; the release that follows is then ignored.
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !started || cancelled) return;
      ev.preventDefault();
      ev.stopPropagation();
      cancelled = true;
      setDrag(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('keydown', key, true);
  };

  return (
    <div className="shell">
      {tabs.length > 0 && (
        <div
          ref={barRef}
          className={`tabs ${drag ? 'reordering' : ''}`}
          role="tablist"
          aria-label="Open repositories"
        >
          {tabs.map((tab, index) => {
            const alias = aliasOf(aliases, tab.path);
            const name = label(tab);
            const classes = [
              'tab',
              tab.id === activeId && 'active',
              drag?.id === tab.id && 'dragging',
              drag?.slot === index && 'drop-before',
              drag?.slot === tabs.length && index === tabs.length - 1 && 'drop-after',
            ];
            return (
              <div
                key={tab.id}
                role="tab"
                tabIndex={0}
                aria-selected={tab.id === activeId}
                className={classes.filter(Boolean).join(' ')}
                data-tip={alias ? `${alias}\n${tab.path}` : tab.path}
                onPointerDown={(e) => startDrag(e, tab.id)}
                onClick={() => !swallowClick.current && setActiveId(tab.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') setActiveId(tab.id);
                  else if (e.key === 'F2') {
                    e.preventDefault();
                    setEditing({ id: tab.id, keyboard: true });
                  }
                }}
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
                    { label: 'Rename tab…', onClick: () => setEditing({ id: tab.id, keyboard: false }) },
                    ...(alias ? [{ label: 'Reset name', onClick: () => renamed(tab.id, '') }] : []),
                    { separator: true },
                    { label: 'Move tab left', disabled: index === 0, onClick: () => moveBy(tab.id, -1) },
                    { label: 'Move tab right', disabled: index === tabs.length - 1, onClick: () => moveBy(tab.id, 1) },
                    { separator: true },
                    {
                      label: 'Copy path',
                      onClick: () =>
                        void navigator.clipboard.writeText(tab.path).then(
                          () => toast({ title: 'Copied the repository path to the clipboard', detail: tab.path }),
                          () => toast({ title: "Couldn't copy the repository path", detail: 'The clipboard could not be accessed.' }, 'error'),
                        ),
                    },
                  ])
                }
              >
                <FolderGit2 size={14} />
                <TabAttention items={queueByRoot.get(tab.path) ?? NO_QUEUE} />
                {editing?.id === tab.id ? (
                  <RenameInput
                    initial={alias ?? tab.name}
                    refocus={editing.keyboard}
                    onDone={(value) => renamed(tab.id, value)}
                  />
                ) : (
                  <span className="tab-name" onDoubleClick={() => setEditing({ id: tab.id, keyboard: false })}>
                    {name}
                  </span>
                )}
                <button
                  className="icon-btn tab-close"
                  aria-label={`Close ${name}`}
                  data-tip="Close tab"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.id);
                  }}
                >
                  <X size={13} />
                </button>
              </div>
            );
          })}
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
        {/* In the order the tabs were opened, not the tab order: reordering tabs
            must not move these (large) views around in the document. */}
        {[...tabs]
          .sort((a, b) => a.id - b.id)
          .filter((tab) => visited.has(tab.id) || tab.id === activeId)
          .map((tab) => (
            <RepoView
              key={tab.id}
              path={tab.path}
              alias={aliasOf(aliases, tab.path)}
              active={tab.id === activeId}
              shell={shell}
              queue={queueByRoot.get(tab.path) ?? NO_QUEUE}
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
                      <strong>{aliasOf(aliases, p) ?? baseName(p)}</strong>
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
          key={dialog.id}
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

/** A tab's count of workspaces that need you or are ready to review. */
function TabAttention({ items }: { items: Queued[] }) {
  const needs = items.filter((q) => q.attention === 'needs-you').length;
  const review = items.filter((q) => q.attention === 'review').length;
  if (!needs && !review) return null;
  const parts = [needs && `${needs} waiting for you`, review && `${review} ready to review`].filter(Boolean);
  return (
    <span className={`tab-attention ${needs ? 'needs-you' : 'review'}`} data-tip={`Workspaces: ${parts.join(', ')}`}>
      {needs + review}
    </span>
  );
}
