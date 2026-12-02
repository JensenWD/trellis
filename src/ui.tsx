// Shared UI plumbing: app context, dialogs, context menus, toasts, formatting.
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CircleCheck, X } from 'lucide-react';
import type { GraphFilter } from './filter.ts';
import type { DiffSpec, FileTab, PullRequests, Queued, Snapshot, Workspaces } from './types.ts';

/** `1 file`, `3 files`. */
export const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** A remembered value from local storage, or `fallback`. */
export function readJson<T>(key: string, fallback: T): T {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

/** Remembers a value in local storage (silently not, when it is unavailable). */
export function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: it just won't be remembered */
  }
}

export const LANE_COLORS = [
  '#5eead4',
  '#f0a35e',
  '#8ab4ff',
  '#f47fa4',
  '#b79cff',
  '#9bd66b',
  '#ffd166',
  '#5cc8f0',
];
export const laneColor = (n: number) => LANE_COLORS[n % LANE_COLORS.length];

export interface Field {
  name: string;
  label: string;
  /** `checklist`: pick any number of `options`; its answer is the picked values. */
  type?: 'text' | 'textarea' | 'checkbox' | 'select' | 'checklist';
  value?: string | boolean | string[];
  placeholder?: string;
  options?: { value: string; label: string; detail?: string }[];
  optional?: boolean;
}

export interface AskConfig {
  title: string;
  message?: ReactNode;
  fields?: Field[];
  confirmLabel?: string;
  danger?: boolean;
}

export type Answers = Record<string, string | boolean | string[]>;

export interface MenuItem {
  label?: string;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  /** A toggle: shows a check mark when true. */
  checked?: boolean;
  /** A keyboard shortcut, shown dimmed on the right. */
  hint?: string;
}

export interface OpResult {
  ok: boolean;
  error?: string;
  /** On failure: what failed, in words ("Couldn't merge x into main"). */
  failed?: string;
  /** The action went into the undo history. */
  recorded?: boolean;
  /** Anything else the operation handed back (a created workspace's path). */
  data?: Record<string, unknown>;
}

/** The commit message being written. `loaded` is the previous commit's
 * message while it is the text that ticking Amend filled in. */
export interface Draft {
  message: string;
  amend: boolean;
  loaded?: string;
  /** Credited with `Co-authored-by` trailers. */
  coAuthors?: CoAuthor[];
  /** Commit with `--no-verify`. */
  noVerify?: boolean;
}

export interface CoAuthor {
  name: string;
  email: string;
}

export interface Ctx {
  snap: Snapshot;
  busy: boolean;
  selected: string | null;
  draft: Draft;
  setDraft(draft: Draft): void;
  /** Runs an operation, says what happened, then reloads (unless `refresh`
   *  is false). `root`: run it in another worktree of this repository
   *  (pushing a workspace's branch). `quiet`: the caller says what a failure
   *  means, from the result's `failed` (the op's own words) and `error`. */
  op(op: string, params?: Record<string, unknown>, opts?: { quiet?: boolean; root?: string; refresh?: boolean }): Promise<OpResult>;
  ask(config: AskConfig): Promise<Answers | null>;
  menu(e: MouseEvent, items: MenuItem[]): void;
  select(id: string | null, reveal?: boolean): void;
  /** Shows a diff over the graph; `null` closes whatever covers it. */
  /** `siblings`: the list the file was opened from, to step through. */
  openDiff(spec: DiffSpec | null, siblings?: DiffSpec[]): void;
  /** The file whose diff is open, for the list it came from to mark. */
  viewing: DiffSpec | null;
  /** A workspace's file list changed while one of its diffs is open: the
   *  diff steps through the new list, and re-reads its file from it. */
  syncDiff(root: string, siblings: DiffSpec[]): void;
  openConflict(path: string): void;
  /** File history or blame, at `rev` (null: HEAD / the working copy). */
  openFile(path: string, tab: FileTab, rev?: string | null): void;
  /** Selects a commit in the graph if it is loaded; says so if not. */
  showCommit(sha: string): void;
  /** Refs hidden or soloed in this repository's graph. */
  filter: GraphFilter;
  setFilter(filter: GraphFilter): void;
  /** A notification at the top of the window: a title saying what happened
   *  (or what failed) and the details under it; plain text is the title. */
  toast(message: ToastMessage, kind?: 'info' | 'error'): void;
  /** Open pull requests on GitHub, once loaded (`repo` null: not on GitHub). */
  prs: PullRequests | null;
  /** Reads them again; without `force`, at most once a minute. */
  loadPrs(force?: boolean): Promise<void>;
  openPr(number: number): void;
  /** Every worktree's state and agent, once read (see `watchWorkspaces`). */
  workspaces: Workspaces | null;
  /** Reads them again; without `force`, not within two seconds of the last read. */
  loadWorkspaces(force?: boolean): Promise<void>;
  /** Keeps them fresh (a slow poll) until the returned function is called. */
  watchWorkspaces(): () => void;
  /** This repository's agents in the attention queue (read app-wide, always). */
  queue: Queued[];
  openRepo(path: string): Promise<void>;
  copy(text: string, what?: string): void;
}

export const AppContext = createContext<Ctx | null>(null);
export function useApp(): Ctx {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('AppContext missing');
  return ctx;
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
export const formatDate = (seconds: number) => (seconds ? dateFormat.format(seconds * 1000) : '');
const thisYearFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const otherYearFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const currentYear = new Date().getFullYear();
/** Compact date: time for this year's commits, year for older ones. */
export function formatCalendarDate(seconds: number): string {
  if (!seconds) return '';
  const date = new Date(seconds * 1000);
  return (date.getFullYear() === currentYear ? thisYearFormat : otherYearFormat).format(date);
}
/** Compact date for table columns: an age for the last week, then the date. */
export function formatShortDate(seconds: number, now = Date.now()): string {
  if (!seconds) return '';
  const date = new Date(seconds * 1000);
  // The last week reads as an age; the full date is in the tooltip.
  // `now` may be up to a minute old (see `useMinute`), so a commit made since
  // then is a little in the future: that is still just now.
  const age = Math.floor(now / 1000) - seconds;
  if (age > -120 && age < 7 * 86400) {
    if (age < 60) return 'Just now';
    if (age < 3600) return `${Math.floor(age / 60)}m ago`;
    if (age < 86400) return `${Math.floor(age / 3600)}h ago`;
    // Calendar days apart (rounded: a day is 23 or 25 hours when clocks change).
    const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
    // (and a 25-hour day can hold a commit that is a day old yet made today)
    if (days <= 0) return `${Math.floor(age / 3600)}h ago`;
    return days === 1 ? 'Yesterday' : `${days}d ago`;
  }
  return formatCalendarDate(seconds);
}
/** The time, re-read every minute: ages on screen (`5m ago`) stay true while
 *  the window sits open. */
export function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}
export const shortSha = (sha: string) => sha.slice(0, 7);
export const baseName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path;

export function Dialog({
  config,
  onClose,
}: {
  config: AskConfig;
  onClose: (answers: Answers | null) => void;
}) {
  const fields = config.fields ?? [];
  const [values, setValues] = useState<Answers>(() =>
    Object.fromEntries(
      fields.map((f) => [f.name, f.value ?? (f.type === 'checkbox' ? false : f.type === 'checklist' ? [] : '')]),
    ),
  );
  const first = useRef<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null>(null);
  const confirm = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (first.current) {
      first.current.focus();
      if (first.current instanceof HTMLInputElement && first.current.type === 'text') first.current.select();
    } else confirm.current?.focus();
  }, []);

  const missing = fields.some(
    (f) => !f.optional && f.type !== 'checkbox' && f.type !== 'checklist' && !String(values[f.name] ?? '').trim(),
  );
  const submit = () => !missing && onClose(values);

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose(null)}>
      <form
        className="dialog"
        role="dialog"
        aria-label={config.title}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose(null);
          // In a multi-line field Enter is a new line; ⌘/Ctrl+Enter submits.
          else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          }
        }}
      >
        <h2>{config.title}</h2>
        {config.message && <div className="dialog-message">{config.message}</div>}
        {fields.map((f, i) => {
          const ref = i === 0 ? first : undefined;
          if (f.type === 'checklist')
            return (
              <Checklist
                key={f.name}
                field={f}
                picked={(values[f.name] as string[]) ?? []}
                onChange={(picked) => setValues({ ...values, [f.name]: picked })}
              />
            );
          if (f.type === 'textarea')
            return (
              <label key={f.name} className="field">
                <span>{f.label}</span>
                <textarea
                  ref={ref as React.RefObject<HTMLTextAreaElement>}
                  rows={6}
                  spellCheck
                  placeholder={f.placeholder}
                  value={String(values[f.name])}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                />
              </label>
            );
          if (f.type === 'checkbox')
            return (
              <label key={f.name} className="check">
                <input
                  type="checkbox"
                  checked={Boolean(values[f.name])}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.checked })}
                />
                {f.label}
              </label>
            );
          return (
            <label key={f.name} className="field">
              <span>{f.label}</span>
              {f.type === 'select' ? (
                <select
                  ref={ref as React.RefObject<HTMLSelectElement>}
                  value={String(values[f.name])}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                >
                  {f.options?.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  ref={ref as React.RefObject<HTMLInputElement>}
                  type="text"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={f.placeholder}
                  value={String(values[f.name])}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                />
              )}
            </label>
          );
        })}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => onClose(null)}>
            Cancel
          </button>
          <button
            ref={confirm}
            type="submit"
            className={`btn ${config.danger ? 'danger' : 'primary'}`}
            disabled={missing}
          >
            {config.confirmLabel ?? 'OK'}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Pick any number of options; a filter appears for long lists. */
function Checklist({ field, picked, onChange }: { field: Field; picked: string[]; onChange: (picked: string[]) => void }) {
  const [q, setQ] = useState('');
  const options = field.options ?? [];
  const query = q.trim().toLowerCase();
  const shown = query
    ? options.filter((o) => `${o.label} ${o.detail ?? ''}`.toLowerCase().includes(query))
    : options;
  const toggle = (value: string) =>
    onChange(picked.includes(value) ? picked.filter((v) => v !== value) : [...picked, value]);
  return (
    <div className="field checklist">
      <span>{field.label}</span>
      {options.length > 8 && (
        <input
          type="search"
          placeholder="Filter…"
          aria-label={`Filter ${field.label}`}
          spellCheck={false}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      )}
      <div className="checklist-items" role="group" aria-label={field.label}>
        {shown.map((o) => (
          <label key={o.value} className="check checklist-item">
            <input type="checkbox" checked={picked.includes(o.value)} onChange={() => toggle(o.value)} />
            <span className="checklist-label">{o.label}</span>
            {o.detail && <span className="checklist-detail">{o.detail}</span>}
          </label>
        ))}
        {shown.length === 0 && <div className="side-empty">{options.length ? 'No matches' : 'Nothing to choose from'}</div>}
      </div>
    </div>
  );
}

export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // The laid-out size: the menu scales in, so its drawn box starts smaller.
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - el.offsetWidth - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - el.offsetHeight - 4)),
    });
  }, [x, y]);
  useEffect(() => {
    const close = () => onClose();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', key);
    };
  }, [onClose]);
  return (
    <div
      ref={ref}
      // A menu with toggles leaves room for their check marks on every item.
      className={`menu ${items.some((i) => i.checked !== undefined) ? 'with-checks' : ''}`}
      role="menu"
      style={pos}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {items.map((item, i) =>
        item.separator ? (
          <div key={i} className="menu-sep" />
        ) : (
          <button
            key={i}
            role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={item.checked}
            className={`menu-item ${item.danger ? 'danger' : ''} ${item.checked !== undefined || item.hint ? 'rich' : ''}`}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onClick?.();
            }}
          >
            {item.checked === undefined && !item.hint ? (
              item.label
            ) : (
              <>
                {item.checked !== undefined && <span className="menu-check">{item.checked ? '✓' : ''}</span>}
                <span className="menu-label">{item.label}</span>
                {item.hint && <span className="menu-hint">{item.hint}</span>}
              </>
            )}
          </button>
        ),
      )}
    </div>
  );
}

export type ToastMessage = string | { title: string; detail?: string | null };

export interface Toast {
  id: number;
  title: string;
  detail: string | null;
  kind: 'info' | 'error';
  /** How many times the same notification came in a row. */
  count: number;
}

/** Notifications, newest first, at the top of the visible tab's graph area
 *  (under its toolbar, between its side panels, whatever their widths), or of
 *  the window when no repository is open. Hovering one keeps it until the
 *  mouse leaves. */
export function Toasts({ toasts, dismiss }: { toasts: Toast[]; dismiss: (id: number) => void }) {
  const [host, setHost] = useState<Element | null>(null);
  // Looked for after each render: switching tabs moves them along.
  useLayoutEffect(() => {
    const found = document.querySelector('.app:not([hidden]) .center');
    if (found !== host) setHost(found);
  });
  const list = (
    <div className={`toasts ${host ? 'in-graph' : ''}`} aria-live="polite">
      {[...toasts].reverse().map((t) => (
        <div key={t.id} data-toast={t.id} className={`toast ${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
          <span className="toast-icon" aria-hidden="true">
            {t.kind === 'error' ? <AlertCircle size={16} /> : <CircleCheck size={16} />}
          </span>
          <div className="toast-text">
            <div className="toast-title">
              {t.title}
              {t.count > 1 && <span className="toast-count"> ×{t.count}</span>}
            </div>
            {t.detail && <pre className="toast-detail">{t.detail}</pre>}
          </div>
          <button className="icon-btn" aria-label="Dismiss" data-tip="Dismiss" onClick={() => dismiss(t.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
  return host ? createPortal(list, host) : list;
}

const STATUS_LABEL: Record<string, string> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  '?': 'Untracked',
  U: 'Conflicted',
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`status status-${status === '?' ? 'new' : status}`} data-tip={STATUS_LABEL[status] ?? status}>
      {status === '?' ? 'A' : status}
    </span>
  );
}

export function FilePath({ path, orig }: { path: string; orig?: string | null }) {
  const cut = path.lastIndexOf('/');
  return (
    <span className="file-path" data-tip={orig ? `${orig} → ${path}` : path}>
      <span className="file-name">{path.slice(cut + 1)}</span>
      {cut >= 0 && <span className="file-dir">{path.slice(0, cut)}</span>}
    </span>
  );
}

/** Delay before a tooltip appears. */
const TIP_DELAY = 300;

/**
 * Hover tooltips for every element with a `data-tip` attribute. The macOS
 * webview never shows native `title` tooltips, so the app draws its own;
 * this is how a truncated branch name, path or message can be read in full.
 */
export function Tooltips() {
  const [tip, setTip] = useState<{ text: string; x: number; y: number; above: boolean } | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const [left, setLeft] = useState(0);

  useEffect(() => {
    let target: Element | null = null;
    let timer = 0;
    const hide = () => {
      window.clearTimeout(timer);
      target = null;
      setTip(null);
    };
    const over = (e: globalThis.MouseEvent) => {
      const el = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
      if (el === target) return;
      window.clearTimeout(timer);
      setTip(null);
      target = el;
      if (!el || e.buttons) return;
      timer = window.setTimeout(() => {
        const text = el.getAttribute('data-tip');
        if (!el.isConnected || !text) return;
        const r = el.getBoundingClientRect();
        const above = r.bottom + 60 > window.innerHeight;
        setTip({ text, x: r.left, y: above ? r.top - 6 : r.bottom + 6, above });
      }, TIP_DELAY);
    };
    const out = (e: globalThis.MouseEvent) => {
      if (!e.relatedTarget) hide();
    };
    document.addEventListener('mouseover', over);
    document.addEventListener('mouseout', out);
    window.addEventListener('mousedown', hide, true);
    window.addEventListener('wheel', hide, { capture: true, passive: true });
    window.addEventListener('keydown', hide, true);
    window.addEventListener('blur', hide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('mouseover', over);
      document.removeEventListener('mouseout', out);
      window.removeEventListener('mousedown', hide, true);
      window.removeEventListener('wheel', hide, true);
      window.removeEventListener('keydown', hide, true);
      window.removeEventListener('blur', hide);
    };
  }, []);

  // Keep it on screen horizontally once its width is known.
  useLayoutEffect(() => {
    if (!tip || !box.current) return;
    const width = box.current.getBoundingClientRect().width;
    setLeft(Math.max(6, Math.min(tip.x, window.innerWidth - width - 6)));
  }, [tip]);

  if (!tip) return null;
  return (
    <div
      ref={box}
      className="tooltip"
      role="tooltip"
      style={{ left, top: tip.y, transform: tip.above ? 'translateY(-100%)' : undefined }}
    >
      {tip.text}
    </div>
  );
}
