// The window shell: repository tabs, the welcome screen and app-wide overlays.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FolderDown,
  FolderGit2,
  FolderOpen,
  Group as GroupIcon,
  Layers,
  ListX,
  LoaderCircle,
  LogOut,
  Pencil,
  Plus,
  RotateCcw,
  Ungroup,
  X,
} from 'lucide-react';
import { attentionRoots, core, inTauri, initialRepo, onAttention, onFolderDrop, pickDirectory } from './api.ts';
import { RepoView } from './RepoView.tsx';
import type { Shell } from './RepoView.tsx';
import type { Queued, Recents, RepoInfo } from './types.ts';
import { AttentionBadge, arrivalMessage, attentionWords } from './workspaces.ts';
import { ContextMenu, Dialog, IS_MAC, Toasts, Tooltips, baseName, keys, readJson, writeJson } from './ui.tsx';
import { DUR, FoldIn, Leaving, foldAcross, motionOff, play, useLeaving } from './motion.tsx';
import type { Answers, AskConfig, MenuItem, Toast, ToastMessage } from './ui.tsx';

const RECENT_KEY = 'trellis.recent';
const TABS_KEY = 'trellis.tabs';
/** Custom tab names: `{ [canonical repository root]: name }`. */
const ALIASES_KEY = 'trellis.aliases';
/** How far (px) a press must move before it drags a tab rather than clicks it. */
const DRAG_THRESHOLD = 4;
/** The ends of a group's header (px) that stand for the gaps before and
 *  after the group when a tab is dragged; the rest of it takes the tab in. */
const HEAD_EDGE = 6;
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
  /** The group it is in, if any. */
  group: number | null;
}

/** Tabs kept together under a name, say the repositories of one project.
 *  Collapsed, only its header shows, with its members' agents counted on it. */
interface Group {
  id: number;
  name: string;
  collapsed: boolean;
}

/** How a group is saved: its members by path. */
interface SavedGroup {
  name: string;
  collapsed: boolean;
  paths: string[];
}

/**
 * Keeps each group's tabs side by side (gathered where its first tab is),
 * drops a tab's group if that group is gone, and groups left without tabs.
 * Every change to the tabs passes through here.
 */
function tidy(list: Tab[], groups: Group[]): [Tab[], Group[]] {
  const known = new Set(groups.map((g) => g.id));
  const fixed = list.map((t) => (t.group !== null && !known.has(t.group) ? { ...t, group: null } : t));
  const out: Tab[] = [];
  const placed = new Set<number>();
  for (const t of fixed) {
    if (t.group === null) out.push(t);
    else if (!placed.has(t.group)) {
      placed.add(t.group);
      out.push(...fixed.filter((x) => x.group === t.group));
    }
  }
  return [out, groups.filter((g) => placed.has(g.id))];
}

/** Several repositories' agents as one list: a workspace listed under more
 *  than one of them (worktrees of one repository) counts once. */
function merged(lists: Queued[][]): Queued[] {
  const seen = new Set<string>();
  const out: Queued[] = [];
  for (const list of lists)
    for (const q of list)
      if (!seen.has(q.path)) {
        seen.add(q.path);
        out.push(q);
      }
  return out;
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
  label = 'Tab name',
  refocus,
  onDone,
}: {
  initial: string;
  label?: string;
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
      aria-label={label}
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
        if (refocus) e.currentTarget.closest<HTMLElement>('[role="tab"], .group-head')?.focus();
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
  const [groups, setGroups] = useState<Group[]>([]);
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
  /** The same for a group's name. */
  const [editingGroup, setEditingGroup] = useState<{ id: number; keyboard: boolean } | null>(null);
  /** A tab being dragged, and the gap (0…tabs.length) it would drop into; null: where it is. */
  /** `into`: the group it would join (another than its own), and `header`:
   *  over that group's header, so at the group's end rather than at `slot`. */
  const [drag, setDrag] = useState<{ id: number; slot: number | null; into: number | null; header: boolean } | null>(null);
  /** Groups whose tabs are folding shut or opening out (not with reduced motion). */
  const [folding, setFolding] = useState<Map<number, 'closing' | 'opening'>>(new Map());
  const barRef = useRef<HTMLDivElement | null>(null);
  /** Set for the click that ends a drag, so dropping a tab doesn't also select it. */
  const swallowClick = useRef(false);

  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = tabs;
  const activeRef = useRef<number | null>(null);
  activeRef.current = activeId;
  const groupsRef = useRef<Group[]>([]);
  groupsRef.current = groups;
  const nextId = useRef(1);
  const nextGroupId = useRef(1);
  const toastId = useRef(0);
  /** Tabs closed while out of sight (in a collapsed group): they leave at
   *  once rather than fold away, as they were never shown. Ids aren't reused. */
  const closedUnseen = useRef(new Set<number>());

  /** Sets the groups. One that collapses or opens folds its tabs shut or
   *  open (see the layout effect below). */
  const setGroupList = useCallback((next: Group[]) => {
    const before = new Map(groupsRef.current.map((g) => [g.id, g.collapsed]));
    groupsRef.current = next;
    setGroups(next);
    if (motionOff()) return;
    const turned = next.filter((g) => before.has(g.id) && before.get(g.id) !== g.collapsed);
    if (turned.length)
      setFolding((m) => {
        const n = new Map(m);
        for (const g of turned) n.set(g.id, g.collapsed ? 'closing' : 'opening');
        return n;
      });
  }, []);

  /** Sets the tabs (and groups), tidied: see `tidy`. */
  const apply = useCallback(
    (list: Tab[], groupList: Group[] = groupsRef.current) => {
      const [t, g] = tidy(list, groupList);
      tabsRef.current = t;
      setTabs(t);
      setGroupList(g);
    },
    [setGroupList],
  );

  /** Whether a tab is out of sight, in a collapsed group. */
  const hidden = useCallback(
    (tab: Tab) => tab.group !== null && groupsRef.current.some((g) => g.id === tab.group && g.collapsed),
    [],
  );

  /** Sets a group's fields. */
  const changeGroup = useCallback(
    (id: number, change: Partial<Omit<Group, 'id'>>) => setGroupList(groupsRef.current.map((g) => (g.id === id ? { ...g, ...change } : g))),
    [setGroupList],
  );

  /** If the tab in front is out of sight (in a collapsed group), the nearest
   *  tab in sight comes forward, after it or else before it. */
  const surface = useCallback(() => {
    const list = tabsRef.current;
    const at = list.findIndex((t) => t.id === activeRef.current);
    if (at < 0 || !hidden(list[at])) return;
    const seen = (l: Tab[]) => l.filter((t) => !hidden(t));
    const next = seen(list.slice(at + 1))[0] ?? seen(list.slice(0, at)).pop();
    if (next) setActiveId(next.id);
  }, [hidden]);

  /** Brings a tab to the front, opening the group it is in. */
  const select = useCallback(
    (id: number) => {
      const tab = tabsRef.current.find((t) => t.id === id);
      if (!tab) return;
      if (tab.group !== null && hidden(tab)) changeGroup(tab.group, { collapsed: false });
      setActiveId(id);
    },
    [hidden, changeGroup],
  );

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

  /** Puts a tab into group `group` (null: out of any), after the group's
   *  other tabs, and opens the group (unless `open` is false). */
  const intoGroup = useCallback(
    (id: number, group: number | null, open = true) => {
      const list = tabsRef.current;
      const tab = list.find((t) => t.id === id);
      if (!tab || tab.group === group) return;
      const rest = list.filter((t) => t.id !== id);
      // Into a group: after its last tab. Out of one: just past it (out of a
      // group of its own, where it is).
      const by = group ?? tab.group;
      let at = group === null ? list.indexOf(tab) : rest.length;
      for (let i = 0; i < rest.length; i++) if (rest[i].group === by) at = i + 1;
      rest.splice(at, 0, { ...tab, group });
      apply(
        rest,
        group === null || !open ? groupsRef.current : groupsRef.current.map((g) => (g.id === group ? { ...g, collapsed: false } : g)),
      );
    },
    [apply],
  );

  /** Opens a repository in a tab, or brings its tab forward. With `group`,
   *  the tab goes into that group. */
  const openRepo = useCallback(
    async (path: string, group: number | null = null) => {
      const wanted = normalize(path);
      const existing = tabsRef.current.find((t) => t.path === wanted);
      if (existing) {
        // Not into a group that went while the folder was being picked: the
        // tab would leave the group it is in for none.
        if (group !== null && groupsRef.current.some((g) => g.id === group)) intoGroup(existing.id, group);
        select(existing.id);
        return;
      }
      const tab: Tab = { id: nextId.current++, path: wanted, name: baseName(wanted), group: null };
      apply([...tabsRef.current, tab]);
      if (group !== null && groupsRef.current.some((g) => g.id === group)) intoGroup(tab.id, group);
      setActiveId(tab.id);
    },
    [apply, intoGroup, select],
  );

  /** Closes tabs. If the one in front goes, the next tab after it (or else
   *  before it) still in sight comes forward. */
  const closeTabs = useCallback(
    (ids: number[]) => {
      const gone = new Set(ids);
      const list = tabsRef.current;
      if (!list.some((t) => gone.has(t.id))) return;
      for (const t of list) if (gone.has(t.id) && hidden(t)) closedUnseen.current.add(t.id);
      apply(list.filter((t) => !gone.has(t.id)));
      const active = activeRef.current;
      if (active === null || !gone.has(active)) return;
      const at = list.findIndex((t) => t.id === active);
      const left = (l: Tab[]) => l.filter((t) => !gone.has(t.id));
      const near = [...left(list.slice(at + 1)), ...left(list.slice(0, at)).reverse()];
      const next = near.find((t) => !hidden(t)) ?? near[0];
      if (next) select(next.id);
      else setActiveId(null);
    },
    [apply, hidden, select],
  );
  const closeTab = useCallback((id: number) => closeTabs([id]), [closeTabs]);

  /**
   * Moves a tab into gap `gap` (0…tabs.length) of the tab order (which is
   * also the saved order). Dropped between two tabs of a group, it joins
   * that group; next to the tabs of its own group (or anywhere, if it is
   * its group's only tab), it stays in it; anywhere else it leaves its group.
   * `into`: dropped over a group's tabs, it joins that group whatever the gap.
   */
  const dropTab = useCallback(
    (id: number, gap: number, into: number | null = null) => {
      const list = tabsRef.current;
      const from = list.findIndex((t) => t.id === id);
      if (from < 0) return;
      const tab = list[from];
      const rest = list.filter((t) => t.id !== id);
      const to = Math.max(0, Math.min(rest.length, gap > from ? gap - 1 : gap));
      const [before, after] = [rest[to - 1], rest[to]];
      const alone = tab.group !== null && !rest.some((t) => t.group === tab.group);
      const group =
        into !== null
          ? into
          : before && after && before.group !== null && before.group === after.group
          ? before.group
          : tab.group !== null && (alone || before?.group === tab.group || after?.group === tab.group)
            ? tab.group
            : null;
      rest.splice(to, 0, { ...tab, group });
      apply(rest);
    },
    [apply],
  );

  /** Puts a tab into a new group of its own, and opens the group's name to edit. */
  const newGroup = useCallback(
    (id: number) => {
      const taken = new Set(groupsRef.current.map((g) => g.name));
      let n = 1;
      while (taken.has(`Group ${n}`)) n++;
      const group: Group = { id: nextGroupId.current++, name: `Group ${n}`, collapsed: false };
      apply(
        tabsRef.current.map((t) => (t.id === id ? { ...t, group: group.id } : t)),
        [...groupsRef.current, group],
      );
      setEditingGroup({ id: group.id, keyboard: false });
    },
    [apply],
  );

  /** Collapses or opens a group. Collapsing the group of the tab in front
   *  brings forward the nearest tab out of it, if there is one. */
  const toggleGroup = useCallback(
    (id: number) => {
      const group = groupsRef.current.find((g) => g.id === id);
      if (!group) return;
      changeGroup(id, { collapsed: !group.collapsed });
      surface();
    },
    [changeGroup, surface],
  );

  /** A tab dropped on a group's header: into the group, at its end. A
   *  collapsed group stays so (its header gives a nod), and if the tab was
   *  in front, the nearest tab in sight comes forward. */
  const dropInto = useCallback(
    (id: number, group: number) => {
      intoGroup(id, group, false);
      surface();
      const head = barRef.current?.querySelector(`.group-head[data-group="${group}"]`);
      if (head) play(head, 'took', [{ transform: 'scale(1)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }], { duration: 260 });
    },
    [intoGroup, surface],
  );

  // A group collapsing or opening folds its tabs shut or open: the tabs of
  // a collapsing one are still drawn (inert) until they have folded away.
  // However a fold ends (it finishes, is taken over by the opposite fold,
  // or its group goes), the group leaves `folding`, once.
  const lastCollapsed = useRef(new Map<number, boolean>());
  const folds = useRef(new Map<number, Animation[]>());
  const endFold = useCallback((id: number) => {
    folds.current.delete(id);
    setFolding((m) => {
      if (!m.has(id)) return m;
      const n = new Map(m);
      n.delete(id);
      return n;
    });
  }, []);
  useLayoutEffect(() => {
    // A group gone mid-fold (ungrouped, closed): its tabs, drawn anew outside
    // it or gone, take their animations with them; only its state is left.
    const known = new Set(groups.map((g) => g.id));
    for (const id of folding.keys()) if (!known.has(id)) endFold(id);
    for (const id of lastCollapsed.current.keys()) if (!known.has(id)) lastCollapsed.current.delete(id);
    for (const g of groups) {
      const was = lastCollapsed.current.get(g.id);
      lastCollapsed.current.set(g.id, g.collapsed);
      if (was === undefined) {
        // Turned before it was first drawn (a restored group opened as the
        // app starts): there was nothing to fold, so it is not folding.
        if (folding.has(g.id)) endFold(g.id);
        continue;
      }
      if (was === g.collapsed) continue;
      const members = [...(barRef.current?.querySelectorAll<HTMLElement>(`.tab[data-member="${g.id}"]`) ?? [])];
      const running = folds.current.get(g.id);
      // Part way through the other fold: from where it got to.
      const widths = running ? members.map((el) => el.getBoundingClientRect().width) : [];
      for (const a of running ?? []) a.cancel();
      const moving = members.flatMap((el, i) => foldAcross(el, !g.collapsed, running ? widths[i] : undefined) ?? []);
      if (!moving.length) {
        endFold(g.id);
        continue;
      }
      folds.current.set(g.id, moving);
      // Should one never settle (its tab taken out of the page), all the same.
      const late = window.setTimeout(() => done(), DUR * 5);
      const done = () => {
        window.clearTimeout(late);
        if (folds.current.get(g.id) === moving) endFold(g.id);
      };
      void Promise.allSettled(moving.map((a) => a.finished)).then(done);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, endFold]);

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
        // Opened into a group, the tab already open goes into it.
        const group = tabsRef.current.find((t) => t.id === id)?.group ?? null;
        if (group !== null && twin.group !== group) intoGroup(twin.id, group);
        closeTab(id);
        select(twin.id);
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
      apply(tabsRef.current.map((t) => (t.id === id ? { ...t, path: info.root, name: info.name } : t)));
      setRecent((list) => {
        const next = [info.root, ...list.filter((p) => p !== info.root)].slice(0, 12);
        writeJson(RECENT_KEY, next);
        return next;
      });
    },
    [closeTab, select, apply, intoGroup],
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
      const saved = readJson<{ paths?: unknown; active?: unknown; groups?: unknown }>(TABS_KEY, {});
      let paths = strings(saved.paths);
      if (paths.length === 0) paths = strings(readJson(RECENT_KEY, [])).slice(0, 1);
      // Each saved group, and which group each path was in.
      const groupOf = new Map<string, number>();
      const restoredGroups: Group[] = [];
      for (const g of Array.isArray(saved.groups) ? (saved.groups as Partial<SavedGroup>[]) : []) {
        if (typeof g !== 'object' || g === null || typeof g.name !== 'string') continue;
        const group = { id: nextGroupId.current++, name: g.name, collapsed: g.collapsed === true };
        restoredGroups.push(group);
        for (const p of strings(g.paths)) if (!groupOf.has(normalize(p))) groupOf.set(normalize(p), group.id);
      }
      const restored = paths.map((p) => ({
        id: nextId.current++,
        path: normalize(p),
        name: baseName(p),
        group: groupOf.get(normalize(p)) ?? null,
      }));
      apply(restored, restoredGroups);
      const initial = await initialRepo().catch(() => null);
      if (initial) await openRepo(initial);
      else {
        // The tab that was in front, if it is in sight; else the first that is.
        const front = tabsRef.current.find((t) => t.path === saved.active);
        const pick = front && !hidden(front) ? front : (tabsRef.current.find((t) => !hidden(t)) ?? front ?? tabsRef.current[0]);
        // Not `select`: a group left collapsed stays so, even around the tab in front.
        if (pick) setActiveId(pick.id);
      }
      setBooted(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!booted) return;
    writeJson(TABS_KEY, {
      paths: tabs.map((t) => t.path),
      active: tabs.find((t) => t.id === activeId)?.path ?? null,
      groups: groups.map(
        (g): SavedGroup => ({ name: g.name, collapsed: g.collapsed, paths: tabs.filter((t) => t.group === g.id).map((t) => t.path) }),
      ),
    });
  }, [booted, tabs, groups, activeId]);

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
  // The last two go through the tabs in sight (not those in collapsed groups).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const list = tabsRef.current.filter((t) => !hidden(t));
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
      } else if (e.ctrlKey && e.key === 'Tab' && list.length && (list.length > 1 || list[0].id !== activeRef.current)) {
        e.preventDefault();
        const at = list.findIndex((t) => t.id === activeRef.current);
        // From a tab out of sight, forward is the first tab, back the last.
        const from = at < 0 ? (e.shiftKey ? 0 : -1) : at;
        setActiveId(list[(from + (e.shiftKey ? -1 : 1) + list.length) % list.length].id);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [chooseRepo, hidden]);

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

  /** Whether a tab can move a step left (-1) or right (1): a tab in a group
   *  with others always can (out of it, at its ends). */
  const canMove = (id: number, delta: number) => {
    const at = tabs.findIndex((t) => t.id === id);
    if (at < 0) return false;
    const { group } = tabs[at];
    return (group !== null && tabs.some((t) => t.id !== id && t.group === group)) || at + delta in tabs;
  };

  /** Moves a tab a step left (-1) or right (1). Out of a group, it steps over
   *  a whole group; in one, a step past the group's end takes it out. */
  const moveBy = (id: number, delta: number) => {
    const list = tabsRef.current;
    const at = list.findIndex((t) => t.id === id);
    const tab = list[at];
    const next = list[at + delta];
    if (!tab) return;
    // A group's only tab moves as an ungrouped one would, taking its group along.
    const alone = tab.group !== null && !list.some((t) => t.id !== id && t.group === tab.group);
    if (tab.group !== null && !alone && next?.group !== tab.group) {
      // Out of its group, where it is: before or after the rest of it.
      apply(list.map((t) => (t.id === id ? { ...t, group: null } : t)));
      return;
    }
    if (!next) return;
    const rest = list.filter((t) => t.id !== id);
    let to = rest.indexOf(next) + (delta > 0 ? 1 : 0);
    if ((tab.group === null || alone) && next.group !== null && next.group !== tab.group) {
      const members = rest.flatMap((t, i) => (t.group === next.group ? [i] : []));
      to = delta > 0 ? members[members.length - 1] + 1 : members[0];
    }
    rest.splice(to, 0, tab);
    apply(rest);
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
  // The gaps are counted in the whole tab order, the tabs of collapsed groups
  // included: each tab in sight, and each collapsed group's header, stands for
  // the gap before it (`data-slot`: its first tab). Over another group's tabs
  // the tab joins that group where it drops; over a group's header (short of
  // its ends), at the group's end, the header lit to say so.
  const startDrag = (e: ReactPointerEvent<HTMLDivElement>, id: number) => {
    if (e.button !== 0 || tabsRef.current.length < 2) return;
    if (e.target instanceof Element && e.target.closest('button, input')) return;
    const el = e.currentTarget;
    const { pointerId } = e;
    const startX = e.clientX;
    let started = false;
    let cancelled = false;
    let slot: number | null = null;
    let into: number | null = null;
    let header = false;
    const index = () => tabsRef.current.findIndex((t) => t.id === id);
    // The gap (0…tabs.length) nearest the pointer.
    const gapAt = (x: number) => {
      const list = tabsRef.current;
      for (const t of barRef.current?.querySelectorAll<HTMLElement>('[data-slot]') ?? []) {
        const r = t.getBoundingClientRect();
        if (x <= r.left + r.width / 2) return list.findIndex((x) => x.id === Number(t.dataset.slot));
      }
      return list.length;
    };
    // The group the pointer is over: its header, or one of its tabs in sight.
    const groupAt = (x: number): { group: number; header: boolean } | null => {
      const bar = barRef.current;
      for (const h of bar?.querySelectorAll<HTMLElement>('.group-head') ?? []) {
        const r = h.getBoundingClientRect();
        if (x >= r.left + HEAD_EDGE && x <= r.right - HEAD_EDGE) return { group: Number(h.dataset.group), header: true };
      }
      for (const t of bar?.querySelectorAll<HTMLElement>('.tab[data-member]:not(.folding)') ?? []) {
        const r = t.getBoundingClientRect();
        if (x >= r.left && x <= r.right) return { group: Number(t.dataset.member), header: false };
      }
      return null;
    };
    /** Where a release at `x` would put the tab. */
    const target = (x: number) => {
      const at = index();
      const over = groupAt(x);
      // Joining another group; over its own group, it moves as any tab would.
      const joins = over && over.group !== tabsRef.current[at]?.group ? over : null;
      if (joins?.header) return { slot: null, into: joins.group, header: true };
      const gap = gapAt(x);
      // Where it is already: nothing to do, unless that joins a group.
      const still = gap < 0 || ((gap === at || gap === at + 1) && !joins);
      return { slot: still ? null : gap, into: joins?.group ?? null, header: false };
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
      const next = target(ev.clientX);
      if (first || next.slot !== slot || next.into !== into || next.header !== header) {
        ({ slot, into, header } = next);
        setDrag({ id, slot, into, header });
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
      if (cancelled || ev.type !== 'pointerup') return;
      if (header && into !== null) dropInto(id, into);
      else if (slot !== null) dropTab(id, slot, into);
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

  // The last tab goes with the strip, at once: the welcome screen is already
  // there. So does one closed out of sight, in a collapsed group.
  const [shownTabs, forgetTab] = useLeaving(tabs, (t) => t.id, (t) => tabs.length === 0 || closedUnseen.current.has(t.id));

  /** Where the bar marking a drag's drop goes: before or after a tab, or,
   *  at the edge of another group, before its header or after the group
   *  (its last tab, or its header if it is collapsed). */
  const dragged = drag ? tabs.find((t) => t.id === drag.id) : undefined;
  let mark: { tab?: number; group?: number; side: 'before' | 'after' } | null = null;
  if (drag && dragged && drag.slot !== null && tabs.length) {
    const end = drag.slot >= tabs.length;
    const side = end ? 'after' : 'before';
    const t = end ? tabs[tabs.length - 1] : tabs[drag.slot];
    const edge =
      t.group !== null && t.group !== dragged.group && t.group !== drag.into && (end || tabs[drag.slot - 1]?.group !== t.group);
    mark = edge && (side === 'before' || hidden(t)) ? { group: t.group!, side } : { tab: t.id, side };
  }

  /** Puts in or takes out of groups: for a tab's menu. */
  const groupItems = (tab: Tab): MenuItem[] => {
    const others = groups.filter((g) => g.id !== tab.group);
    return [
      { separator: true },
      { label: 'Add tab to new group', icon: GroupIcon, onClick: () => newGroup(tab.id) },
      ...(others.length
        ? [
            {
              label: tab.group === null ? 'Add tab to group' : 'Move tab to group',
              icon: Layers,
              items: others.map((g) => ({ label: g.name, icon: Layers, onClick: () => intoGroup(tab.id, g.id) })),
            },
          ]
        : []),
      ...(tab.group !== null ? [{ label: 'Remove from group', icon: LogOut, onClick: () => intoGroup(tab.id, null) }] : []),
    ];
  };

  const groupMenu = (g: Group): MenuItem[] => {
    const members = tabs.filter((t) => t.group === g.id);
    return [
      {
        label: g.collapsed ? 'Expand group' : 'Collapse group',
        icon: g.collapsed ? ChevronsUpDown : ChevronsDownUp,
        onClick: () => toggleGroup(g.id),
      },
      { label: 'Rename group…', icon: Pencil, hint: 'F2', onClick: () => setEditingGroup({ id: g.id, keyboard: false }) },
      {
        label: 'Open repository in group…',
        icon: FolderOpen,
        onClick: () => void pickDirectory('Open a Git repository').then((p) => {
            if (p) void openRepo(p, g.id);
          }),
      },
      { separator: true },
      { label: 'Ungroup', icon: Ungroup, onClick: () => apply(tabsRef.current.map((t) => (t.group === g.id ? { ...t, group: null } : t))) },
      {
        label: members.length === 1 ? 'Close group and its tab' : `Close group and its ${members.length} tabs`,
        icon: X,
        danger: true,
        onClick: () => closeTabs(members.map((t) => t.id)),
      },
    ];
  };

  /** A group's header: its name; collapsed, its tabs' agents counted on it. */
  const groupHead = (g: Group) => {
    const members = tabs.filter((t) => t.group === g.id);
    const holdsActive = members.some((t) => t.id === activeId);
    const classes = [
      'group-head',
      g.collapsed && 'collapsed',
      holdsActive && 'holds-active',
      mark?.group === g.id && `drop-${mark.side}`,
      drag?.into === g.id && 'drop-into',
    ];
    const fold = folding.get(g.id) ?? null;
    const agents = g.collapsed || fold === 'opening' ? merged(members.map((t) => queueByRoot.get(t.path) ?? NO_QUEUE)) : NO_QUEUE;
    return (
      <div
        className={classes.filter(Boolean).join(' ')}
        role="button"
        tabIndex={0}
        aria-expanded={!g.collapsed}
        data-group={g.id}
        // Collapsed, it stands for the gap before its tabs when one is dragged.
        data-slot={g.collapsed && members[0] ? members[0].id : undefined}
        data-tip={`${g.name}\n${members.map(label).join('\n')}`}
        onClick={() => toggleGroup(g.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleGroup(g.id);
          } else if (e.key === 'F2') {
            e.preventDefault();
            setEditingGroup({ id: g.id, keyboard: true });
          }
        }}
        onContextMenu={(e) => showMenu(e, groupMenu(g))}
      >
        <ChevronRight size={13} className="group-chevron" />
        {editingGroup?.id === g.id ? (
          <RenameInput
            initial={g.name}
            label="Group name"
            refocus={editingGroup.keyboard}
            onDone={(value) => {
              setEditingGroup(null);
              // An empty name keeps the one it had.
              const name = value?.trim();
              if (name) changeGroup(g.id, { name });
            }}
          />
        ) : (
          <span className="group-name">{g.name}</span>
        )}
        {/* Open, each tab shows its own: the header's fold in as the group
            collapses, and out as it opens. */}
        {agents.length > 0 && (
          <FoldIn className="group-badges" state={fold === 'closing' ? 'in' : fold === 'opening' ? 'out' : null}>
            <AttentionBadge items={agents} />
          </FoldIn>
        )}
      </div>
    );
  };

  /** A tab in the strip. `shutting`: in a group folding shut, so on its way
   *  out of sight, and out of reach meanwhile. */
  const renderTab = ({ item: tab, gone }: { item: Tab; gone: boolean }, shutting = false) => {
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
    const classes = [
      'tab',
      tab.group !== null && 'grouped',
      shutting && 'folding',
      tab.id === activeId && 'active',
      drag?.id === tab.id && 'dragging',
      mark?.tab === tab.id && `drop-${mark.side}`,
    ];
    return (
      <div
        key={tab.id}
        role="tab"
        tabIndex={0}
        aria-selected={tab.id === activeId}
        className={classes.filter(Boolean).join(' ')}
        inert={shutting || undefined}
        aria-hidden={shutting || undefined}
        data-slot={shutting ? undefined : tab.id}
        data-member={tab.group ?? undefined}
        data-tip={alias ? `${alias}\n${tab.path}` : tab.path}
        onPointerDown={(e) => startDrag(e, tab.id)}
        onClick={() => !swallowClick.current && select(tab.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') select(tab.id);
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
              onClick: () => closeTabs(tabs.filter((t) => t.id !== tab.id).map((t) => t.id)),
            },
            { separator: true },
            // F2 renames the tab that has the focus.
            { label: 'Rename tab…', icon: Pencil, hint: 'F2', onClick: () => setEditing({ id: tab.id, keyboard: false }) },
            ...(alias ? [{ label: 'Reset name', icon: RotateCcw, onClick: () => renamed(tab.id, '') }] : []),
            ...groupItems(tab),
            { separator: true },
            { label: 'Move tab left', icon: ArrowLeft, disabled: !canMove(tab.id, -1), onClick: () => moveBy(tab.id, -1) },
            { label: 'Move tab right', icon: ArrowRight, disabled: !canMove(tab.id, 1), onClick: () => moveBy(tab.id, 1) },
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
          <RenameInput initial={alias ?? tab.name} refocus={editing.keyboard} onDone={(value) => renamed(tab.id, value)} />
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
  };

  // The strip in runs: a group's tabs together after its header, the rest
  // one by one. A closed group's last tabs fold away on their own.
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const runs: { group: Group | null; items: typeof shownTabs }[] = [];
  for (const entry of shownTabs) {
    const group = entry.item.group === null ? null : (groupById.get(entry.item.group) ?? null);
    const last = runs[runs.length - 1];
    // A leaving tab whose group is gone stays in the run it sits in, so it
    // doesn't split a group in two.
    const orphan = entry.gone && entry.item.group !== null && !group;
    if (last && ((group && last.group === group) || orphan)) last.items.push(entry);
    else runs.push({ group, items: [entry] });
  }
  const headed = new Set<number>();

  return (
    <div className="shell">
      {shownTabs.length > 0 && (
        <div
          ref={barRef}
          className={`tabs ${drag ? 'reordering' : ''}`}
          role="tablist"
          aria-label="Open repositories"
        >
          {runs.map(({ group, items }) => {
            if (!group) return items.map((e) => renderTab(e));
            const first = !headed.has(group.id);
            headed.add(group.id);
            return (
              <div
                key={first ? `g${group.id}` : `g${group.id}-${items[0].item.id}`}
                className={`tab-group ${group.collapsed ? 'collapsed' : 'expanded'}`}
                role="group"
                aria-label={group.name}
              >
                {first && groupHead(group)}
                {/* Collapsed, its tabs show only while they fold shut, and a
                    tab closed just before while it folds away. */}
                {group.collapsed && folding.get(group.id) !== 'closing'
                  ? items.filter((e) => e.gone).map((e) => renderTab(e))
                  : items.map((e) => renderTab(e, group.collapsed))}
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
