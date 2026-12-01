// Shared UI plumbing: app context, dialogs, context menus, toasts, formatting.
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { GraphFilter } from './filter.ts';
import type { DiffSpec, FileTab, Snapshot } from './types.ts';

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
  type?: 'text' | 'checkbox' | 'select';
  value?: string | boolean;
  placeholder?: string;
  options?: { value: string; label: string }[];
  optional?: boolean;
}

export interface AskConfig {
  title: string;
  message?: ReactNode;
  fields?: Field[];
  confirmLabel?: string;
  danger?: boolean;
}

export type Answers = Record<string, string | boolean>;

export interface MenuItem {
  label?: string;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
}

export interface OpResult {
  ok: boolean;
  error?: string;
}

export interface Ctx {
  snap: Snapshot;
  busy: boolean;
  selected: string | null;
  draft: { message: string; amend: boolean };
  setDraft(draft: { message: string; amend: boolean }): void;
  op(op: string, params?: Record<string, unknown>, opts?: { quiet?: boolean }): Promise<OpResult>;
  ask(config: AskConfig): Promise<Answers | null>;
  menu(e: MouseEvent, items: MenuItem[]): void;
  select(id: string | null, reveal?: boolean): void;
  /** Shows a diff over the graph; `null` closes whatever covers it. */
  openDiff(spec: DiffSpec | null): void;
  openConflict(path: string): void;
  /** File history or blame, at `rev` (null: HEAD / the working copy). */
  openFile(path: string, tab: FileTab, rev?: string | null): void;
  /** Selects a commit in the graph if it is loaded; says so if not. */
  showCommit(sha: string): void;
  /** Refs hidden or soloed in this repository's graph. */
  filter: GraphFilter;
  setFilter(filter: GraphFilter): void;
  toast(text: string, kind?: 'info' | 'error'): void;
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
/** Compact date for table columns: time for this year's commits, year for older ones. */
export function formatShortDate(seconds: number): string {
  if (!seconds) return '';
  const date = new Date(seconds * 1000);
  return (date.getFullYear() === currentYear ? thisYearFormat : otherYearFormat).format(date);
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
    Object.fromEntries(fields.map((f) => [f.name, f.value ?? (f.type === 'checkbox' ? false : '')])),
  );
  const first = useRef<HTMLInputElement | HTMLSelectElement | null>(null);
  const confirm = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (first.current) {
      first.current.focus();
      if (first.current instanceof HTMLInputElement && first.current.type === 'text') first.current.select();
    } else confirm.current?.focus();
  }, []);

  const missing = fields.some(
    (f) => !f.optional && f.type !== 'checkbox' && !String(values[f.name] ?? '').trim(),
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
        onKeyDown={(e) => e.key === 'Escape' && onClose(null)}
      >
        <h2>{config.title}</h2>
        {config.message && <div className="dialog-message">{config.message}</div>}
        {fields.map((f, i) => {
          const ref = i === 0 ? first : undefined;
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
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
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
    <div ref={ref} className="menu" role="menu" style={pos} onMouseDown={(e) => e.stopPropagation()}>
      {items.map((item, i) =>
        item.separator ? (
          <div key={i} className="menu-sep" />
        ) : (
          <button
            key={i}
            role="menuitem"
            className={`menu-item ${item.danger ? 'danger' : ''}`}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onClick?.();
            }}
          >
            {item.label}
          </button>
        ),
      )}
    </div>
  );
}

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
}

export function Toasts({ toasts, dismiss }: { toasts: Toast[]; dismiss: (id: number) => void }) {
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
          <pre>{t.text}</pre>
          <button className="icon-btn" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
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
    <span className={`status status-${status === '?' ? 'new' : status}`} title={STATUS_LABEL[status] ?? status}>
      {status === '?' ? 'A' : status}
    </span>
  );
}

export function FilePath({ path, orig }: { path: string; orig?: string | null }) {
  const cut = path.lastIndexOf('/');
  return (
    <span className="file-path" title={orig ? `${orig} → ${path}` : path}>
      <span className="file-name">{path.slice(cut + 1)}</span>
      {cut >= 0 && <span className="file-dir">{path.slice(0, cut)}</span>}
    </span>
  );
}
