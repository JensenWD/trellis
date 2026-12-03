// The window shell: repository tabs, the welcome screen and app-wide overlays.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { ArrowLeft, ArrowRight, Copy, FolderDown, FolderGit2, FolderOpen, ListX, LoaderCircle, Pencil, Plus, RotateCcw, X } from 'lucide-react';
import { attentionRoots, core, inTauri, initialRepo, onAttention, onFolderDrop, pickDirectory } from './api.ts';
import { RepoView } from './RepoView.tsx';
import type { Shell } from './RepoView.tsx';
import type { Queued, Recents, RepoInfo } from './types.ts';
import { AttentionBadge, arrivalMessage, attentionWords } from './workspaces.ts';
import { ContextMenu, Dialog, IS_MAC, Toasts, Tooltips, baseName, keys, readJson, writeJson } from './ui.tsx';
import { Leaving, useLeaving } from './motion.tsx';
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
/** With no repository open, how often the recent ones have their agents
 *  read: slower than the queue, as nothing is announced from it. */
const RECENT_EVERY = 30_000;
const OPEN_KEYS = keys('⌘O', 'Ctrl+O');

/** A reading of the attention queue. The core decides what arrived and how
 *  many count on the badge, for the app shell and this page alike. */
interface Reading {
  items: Queued[];
  arrivals: Queued[];
  urgent: number;
  /** Passed back with the next request, to tell what is new. */
  seen?: unknown;
}

interface Tab {
  id: number;
  path: string;
  name: string;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];

const normalize = (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path);

/** The folder holding `path`. */
const parentOf = (path: string) => {
  const cut = normalize(path).lastIndexOf('/');
  return cut > 0 ? path.slice(0, cut) : '/';
};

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
    if (!items.length) return;
    // A click made by the keyboard has no place of its own: under its button.
    const box = e.type === 'click' && e.detail === 0 ? e.currentTarget?.getBoundingClientRect?.() : null;
    setMenu(box ? { x: box.left, y: box.bottom + 2, items } : { x: e.clientX, y: e.clientY, items });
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

  /** Asks for an address and a folder, clones there, and opens the clone in a tab. */
  const [cloning, setCloning] = useState(false);
  const cloneRepo = useCallback(async () => {
    // Beside the last repository opened, or in the home folder.
    const latest = strings(readJson(RECENT_KEY, []))[0];
    const home = latest ? null : await core<Recents>('recents', { paths: [] }).then((r) => r.home, () => null);
    const answers = await ask({
      title: 'Clone repository',
      fields: [
        { name: 'url', label: 'Repository address', placeholder: 'https://github.com/owner/repo.git' },
        { name: 'parent', label: 'Into a new folder in', type: 'folder', value: latest ? parentOf(latest) : (home ?? '') },
      ],
      confirmLabel: 'Clone',
    });
    if (!answers) return;
    const url = String(answers.url).trim();
    setCloning(true);
    if (tabsRef.current.length) toast({ title: `Cloning ${url}…`, detail: 'It opens in a tab when it is done.' });
    try {
      const done = await core<{ root: string; name: string }>('clone', { url, parent: String(answers.parent) });
      toast({ title: `Cloned ${done.name}`, detail: done.root });
      await openRepo(done.root);
    } catch (e) {
      toast({ title: `Couldn't clone ${url}`, detail: (e as Error).message }, 'error');
    } finally {
      setCloning(false);
    }
  }, [ask, toast, openRepo]);

  const repoMenu = useCallback(
    (e: MouseEvent, current: string | null) => {
      const open = new Set(tabsRef.current.map((t) => t.path));
      const others = recent.filter((p) => p !== current && !open.has(p));
      showMenu(e, [
        { label: 'Open repository in new tab…', icon: FolderOpen, hint: OPEN_KEYS, onClick: () => void chooseRepo() },
        { label: 'Clone repository…', icon: FolderDown, disabled: cloning, onClick: () => void cloneRepo() },
        ...(others.length ? [{ separator: true }] : []),
        ...others.map((p) => ({ label: `${aliasOf(aliases, p) ?? baseName(p)}  —  ${p}`, icon: FolderGit2, onClick: () => void openRepo(p) })),
      ]);
    },
    [recent, aliases, showMenu, chooseRepo, cloneRepo, cloning, openRepo],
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

  // A folder dropped on the window opens in a tab (the desktop app only).
  // Not under a dialog, which the drop was not aimed at.
  useEffect(
    () =>
      onFolderDrop((paths) => {
        // Nor before the last session's tabs are back, which would replace it.
        if (!booted || document.querySelector('.overlay')) return;
        // Only what is a repository opens; anything else is said once.
        void Promise.all(
          paths.slice(0, 4).map((p) =>
            core('resolve', { path: p }).then(
              () => p,
              () => null,
            ),
          ),
        ).then((found) => {
          const repos = found.filter((p): p is string => p !== null);
          for (const p of repos) void openRepo(p);
          if (!repos.length)
            toast({ title: 'Nothing to open', detail: 'Drop the folder of a Git repository to open it in a tab.' }, 'error');
        });
      }),
    [openRepo, booted, toast],
  );

  // Tab shortcuts: ⌘/Ctrl+T or O opens, ⌘/Ctrl+1…9 jumps, Ctrl+Tab cycles.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const list = tabsRef.current;
      const mod = e.metaKey || e.ctrlKey;
      // Some synthetic key events (autofill) carry no key.
      const letter = (e.key ?? '').toLowerCase();
      // Open: ⌘O on a Mac (where Ctrl+O belongs to text fields), Ctrl+O elsewhere.
      const open = letter === 'o' && !e.shiftKey && !e.altKey && (IS_MAC ? e.metaKey : e.ctrlKey);
      if ((mod && letter === 't') || open) {
        e.preventDefault();
        if (!e.repeat && !document.querySelector('.overlay')) void chooseRepo();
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

  // The welcome screen shows the recent repositories' agents. Read apart
  // from the attention queue: they are not open, so they neither count on
  // the badge nor announce arrivals.
  // Each also says where it is and what is checked out there.
  const [recentQueue, setRecentQueue] = useState<Map<string, Queued[]>>(new Map());
  const [recentInfo, setRecentInfo] = useState<Recents | null>(null);
  const welcoming = booted && tabs.length === 0;
  const watched = recent.join('\n');
  useEffect(() => {
    if (!welcoming || !watched) {
      setRecentQueue((old) => (old.size ? new Map() : old));
      return;
    }
    let live = true;
    const read = () => {
      const roots = watched.split('\n');
      void core<Reading>('attention', { roots })
        .then((r) => {
          if (!live) return;
          const next = new Map<string, Queued[]>();
          for (const q of r.items) next.set(q.root, [...(next.get(q.root) ?? []), q]);
          setRecentQueue(next);
        })
        .catch(() => undefined);
      void core<Recents>('recents', { paths: roots })
        .then((r) => live && setRecentInfo(r))
        .catch(() => undefined);
    };
    read();
    const timer = window.setInterval(read, RECENT_EVERY);
    window.addEventListener('focus', read);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', read);
    };
  }, [welcoming, watched]);

  const shell = useMemo<Shell>(
    () => ({ toast, ask, menu: showMenu, openRepo, repoMenu }),
    [toast, ask, showMenu, openRepo, repoMenu],
  );

  // The attention queue: every open repository's agents, read all the time
  // (the app shell does it on a thread of its own, and sets the dock badge;
  // in a browser, a timer here). Arrivals are announced while the window has
  // focus; otherwise the dock icon bounces.
  // Each repository's entries, kept as the same array while they don't
  // change, so a change in one repository re-renders only its tab.
  const [queueByRoot, setQueueByRoot] = useState<Map<string, Queued[]>>(new Map());
  const roots = useMemo(() => [...new Set(tabs.map((t) => t.path))], [tabs]);
  const rootsKey = roots.join('\n');
  const seen = useRef<unknown>(undefined);
  const reading = useCallback(
    ({ items, arrivals, urgent }: Reading) => {
      setQueueByRoot((old) => {
        const next = new Map<string, Queued[]>();
        for (const q of items) {
          const list = next.get(q.root);
          if (list) list.push(q);
          else next.set(q.root, [q]);
        }
        let changed = next.size !== old.size;
        for (const [root, list] of next) {
          const was = old.get(root);
          if (was && JSON.stringify(was) === JSON.stringify(list)) next.set(root, was);
          else changed = true;
        }
        return changed ? next : old;
      });
      document.documentElement.dataset.attention = String(urgent);
      document.title = urgent ? `Trellis (${urgent})` : 'Trellis';
      if (document.hasFocus()) for (const q of arrivals.slice(0, 3)) toast(arrivalMessage(q));
    },
    [toast],
  );
  useEffect(() => onAttention((r) => reading(r as unknown as Reading)), [reading]);
  useEffect(() => {
    if (!booted) return;
    const list = rootsKey ? rootsKey.split('\n') : [];
    if (inTauri) {
      attentionRoots(list);
      // Coming back to the window, or something changed here: read again now
      // rather than at the next tick.
      const onFocus = () => attentionRoots(list);
      window.addEventListener('focus', onFocus);
      window.addEventListener('trellis-attention', onFocus);
      return () => {
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('trellis-attention', onFocus);
      };
    }
    let stop = false;
    let timer = 0;
    const read = async () => {
      const r = await core<Reading>('attention', { roots: list, since: seen.current }).catch(() => null);
      if (stop || !r) return;
      seen.current = r.seen;
      reading(r);
    };
    const tick = async () => {
      await read();
      if (!stop) timer = window.setTimeout(() => void tick(), ATTENTION_EVERY);
    };
    void tick();
    const onFocus = () => void read();
    window.addEventListener('focus', onFocus);
    window.addEventListener('trellis-attention', onFocus);
    return () => {
      stop = true;
      window.clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('trellis-attention', onFocus);
    };
  }, [booted, rootsKey, reading]);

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

  // The last tab goes with the strip, at once: the welcome screen is already there.
  const [shownTabs, forgetTab] = useLeaving(tabs, (t) => t.id, () => tabs.length === 0);

  return (
    <div className="shell">
      {shownTabs.length > 0 && (
        <div
          ref={barRef}
          className={`tabs ${drag ? 'reordering' : ''}`}
          role="tablist"
          aria-label="Open repositories"
        >
          {shownTabs.map(({ item: tab, gone }) => {
            const alias = aliasOf(aliases, tab.path);
            const name = label(tab);
            // A closed tab folds away, and the ones after it close up.
            if (gone)
              return (
                <Leaving key={tab.id} axis="x" className="tab" onDone={() => forgetTab(tab.id)}>
                  <FolderGit2 size={14} />
                  <span className="tab-name">{name}</span>
                  <span className="icon-btn tab-close">
                    <X size={13} />
                  </span>
                </Leaving>
              );
            const index = tabs.indexOf(tab);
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
                    { label: 'Close tab', icon: X, onClick: () => closeTab(tab.id) },
                    {
                      label: 'Close other tabs',
                      icon: ListX,
                      disabled: tabs.length < 2,
                      onClick: () => tabs.filter((t) => t.id !== tab.id).forEach((t) => closeTab(t.id)),
                    },
                    { separator: true },
                    // F2 renames the tab that has the focus.
                    { label: 'Rename tab…', icon: Pencil, hint: 'F2', onClick: () => setEditing({ id: tab.id, keyboard: false }) },
                    ...(alias ? [{ label: 'Reset name', icon: RotateCcw, onClick: () => renamed(tab.id, '') }] : []),
                    { separator: true },
                    { label: 'Move tab left', icon: ArrowLeft, disabled: index === 0, onClick: () => moveBy(tab.id, -1) },
                    { label: 'Move tab right', icon: ArrowRight, disabled: index === tabs.length - 1, onClick: () => moveBy(tab.id, 1) },
                    { separator: true },
                    {
                      label: 'Copy path',
                      icon: Copy,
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
                <AttentionBadge items={queueByRoot.get(tab.path) ?? NO_QUEUE} />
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
          {/* The rest of the strip moves the window (it is the title bar). */}
          <div className="tab-drag" data-tauri-drag-region />
        </div>
      )}
      {tabs.length === 0 && <div className="titlebar-drag" data-tauri-drag-region />}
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
              <div className="welcome-start">
                <h1>Trellis</h1>
                <p>See your history, and what your agents are waiting on.</p>
                <div className="welcome-actions">
                  <button className="btn primary" onClick={() => void chooseRepo()}>
                    <FolderOpen size={15} /> Open repository… <kbd>{OPEN_KEYS}</kbd>
                  </button>
                  <button className="btn" disabled={cloning} onClick={() => void cloneRepo()}>
                    {cloning ? <LoaderCircle size={15} className="spin" /> : <FolderDown size={15} />}
                    {cloning ? 'Cloning…' : 'Clone…'}
                  </button>
                </div>
                {inTauri && <p className="welcome-drop">Or drop a folder anywhere in this window.</p>}
              </div>
              {recent.length > 0 && (
                <div className="recent">
                  <h2>Recent</h2>
                  {recent.map((p) => {
                    const info = recentInfo?.repos.find((r) => r.path === p);
                    return (
                    <button key={p} className="recent-item" data-path={p} data-tip={p} onClick={() => void openRepo(p)}>
                      <strong>{aliasOf(aliases, p) ?? baseName(p)}</strong>
                      {/* Where it is, with the home folder as ~, and its branch. */}
                      <span className="recent-where">
                        <span className="recent-path">{info?.display ?? p}</span>
                        {(info?.head || info?.missing) && <span className="recent-head"> · {info.head ?? 'not found'}</span>}
                      </span>
                      {/* The most pressing group only. */}
                      {attentionWords(recentQueue.get(p) ?? NO_QUEUE)
                        .slice(0, 1)
                        .map((b) => (
                        <em key={b.bucket} className={`chip recent-attn ${b.bucket}`}>
                          {b.text}
                        </em>
                      ))}
                    </button>
                    );
                  })}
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
