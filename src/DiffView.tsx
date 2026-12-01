// Unified diff viewer shown over the graph. Working-tree diffs of ordinary
// tracked files can be staged, unstaged or discarded one hunk, or a few
// selected lines, at a time.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { core } from './api.ts';
import type { DiffSpec } from './types.ts';
import { shortSha, useApp } from './ui.tsx';

const MAX_LINES = 6000;
/** Appended by the core when it cuts a diff short. */
const TRUNCATED = '\\ Diff truncated: too large to display in full.';

type Mode = 'stage' | 'unstage' | 'discard';

interface Line {
  type: 'add' | 'del' | 'ctx' | 'note';
  text: string;
  oldNo?: number;
  newNo?: number;
  /** Hunk index and position in that hunk's body, counted exactly as the core
   *  counts them (every line after the header, `\` markers included). */
  hunk: number;
  body: number;
}

interface Hunk {
  index: number;
  header: string;
  lines: Line[];
  /** False when truncation or clipping cut the hunk short. */
  complete: boolean;
}

interface Parsed {
  hunks: Hunk[];
  binary: boolean;
  clipped: boolean;
  /** The diff creates or deletes the file: whole hunks only. */
  wholeFile: boolean;
}

const HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)/;

export function parse(diff: string): Parsed {
  const raw = diff.split('\n');
  if (raw[raw.length - 1] === '') raw.pop();
  let truncated = false;
  if (raw[raw.length - 1] === TRUNCATED) {
    raw.pop();
    truncated = true;
  }
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  let binary = false;
  let wholeFile = false;
  let clipped = false;
  let count = 0;
  let oldNo = 0;
  let newNo = 0;
  for (const text of raw) {
    const m = text.startsWith('@@ ') ? HEADER.exec(text) : null;
    if (m) {
      oldNo = Number(m[1]);
      newNo = Number(m[2]);
      current = { index: hunks.length, header: text, lines: [], complete: true };
      hunks.push(current);
      continue;
    }
    if (!current) {
      if (text.startsWith('Binary files') || text.startsWith('GIT binary patch')) binary = true;
      if (text.startsWith('new file mode') || text.startsWith('deleted file mode')) wholeFile = true;
      continue;
    }
    if (text.startsWith('diff --git ')) {
      // A second file in the same output (commit diffs only).
      current = null;
      continue;
    }
    if (count >= MAX_LINES) {
      clipped = true;
      current.complete = false;
      break;
    }
    count++;
    const at = { hunk: current.index, body: current.lines.length };
    const sign = text[0];
    if (sign === '+') current.lines.push({ type: 'add', text: text.slice(1), newNo: newNo++, ...at });
    else if (sign === '-') current.lines.push({ type: 'del', text: text.slice(1), oldNo: oldNo++, ...at });
    else if (sign === '\\') current.lines.push({ type: 'note', text: text.slice(2), ...at });
    else current.lines.push({ type: 'ctx', text: text.slice(1), oldNo: oldNo++, newNo: newNo++, ...at });
  }
  if (truncated && hunks.length) hunks[hunks.length - 1].complete = false;
  return { hunks, binary, clipped, wholeFile };
}

const keyOf = (l: { hunk: number; body: number }) => `${l.hunk}:${l.body}`;
const isChange = (l: Line) => l.type === 'add' || l.type === 'del';
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function DiffView({ spec }: { spec: DiffSpec }) {
  const ctx = useApp();
  const { snap } = ctx;
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** True once the text on screen is the answer to the latest request. */
  const [fresh, setFresh] = useState(false);
  const [acting, setActing] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const drag = useRef<{ add: boolean; base: Set<string> } | null>(null);

  // Working-tree diffs are re-read whenever the repository state refreshes.
  // Every re-read clears the selection: positions only mean something for
  // the exact text they were picked from.
  const version = spec.kind === 'commit' ? null : snap;
  useEffect(() => {
    let live = true;
    setFresh(false);
    setSelected(new Set());
    anchor.current = null;
    core<string>('diff', { root: snap.repo.root, ...spec })
      .then((d) => {
        if (!live) return;
        setText(d);
        setError(null);
        setFresh(true);
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec, version, snap.repo.root]);

  const parsed = useMemo(() => (text === null ? null : parse(text)), [text]);
  const file = snap.files.find((f) => f.path === spec.path);
  const wip = spec.kind === 'staged' || spec.kind === 'unstaged';
  const stillThere =
    spec.kind === 'commit' ||
    (file && (spec.kind === 'staged' ? file.x !== '.' : file.y !== '.' || file.conflicted));
  // Untracked, renamed and conflicted files are staged as a whole.
  const partial = wip && !spec.orig && !!file && !file.orig && !file.conflicted && !file.untracked && !!stillThere;
  const lineMode = partial && !!parsed && !parsed.wholeFile;
  const locked = ctx.busy || acting || !fresh;

  // Changed lines in display order, for range selection.
  const order = useMemo(() => {
    const keys: string[] = [];
    for (const h of parsed?.hunks ?? []) if (h.complete) for (const l of h.lines) if (isChange(l)) keys.push(keyOf(l));
    return keys;
  }, [parsed]);
  const position = useMemo(() => new Map(order.map((k, i) => [k, i])), [order]);

  const range = useCallback(
    (from: string, to: string) => {
      const a = position.get(from) ?? 0;
      const b = position.get(to) ?? 0;
      return order.slice(Math.min(a, b), Math.max(a, b) + 1);
    },
    [order, position],
  );

  useEffect(() => {
    const up = () => (drag.current = null);
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, []);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('.overlay, .menu')) return;
      if (selected.size) setSelected(new Set());
      else ctx.openDiff(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [ctx, selected]);

  const pickable = (l: Line) => lineMode && !locked && isChange(l) && position.has(keyOf(l));

  const pressLine = (e: React.MouseEvent, l: Line) => {
    if (!pickable(l) || e.button !== 0) return;
    e.preventDefault();
    const k = keyOf(l);
    if (e.shiftKey && anchor.current && position.has(anchor.current)) {
      setSelected(new Set([...selected, ...range(anchor.current, k)]));
      return;
    }
    const add = !selected.has(k);
    const next = new Set(selected);
    if (add) next.add(k);
    else next.delete(k);
    anchor.current = k;
    drag.current = { add, base: selected };
    setSelected(next);
  };

  const enterLine = (l: Line) => {
    const d = drag.current;
    if (!d || !anchor.current || !pickable(l)) return;
    const next = new Set(d.base);
    for (const k of range(anchor.current, keyOf(l))) {
      if (d.add) next.add(k);
      else next.delete(k);
    }
    setSelected(next);
  };

  /** Applies whole hunks or line selections, last hunk first: changing a
   *  later hunk never moves an earlier one, so their headers stay valid. */
  const apply = async (mode: Mode, targets: { hunk: Hunk; lines: number[] | null }[], what: string) => {
    if (!targets.length || locked) return;
    if (mode === 'discard') {
      const ok = await ctx.ask({
        title: `Discard ${what} in ${spec.path}?`,
        message: 'The changes are removed from the working tree. This cannot be undone.',
        confirmLabel: 'Discard',
        danger: true,
      });
      if (!ok) return;
    }
    setActing(true);
    setSelected(new Set());
    const ordered = [...targets].sort((a, b) => b.hunk.index - a.hunk.index);
    let done = 0;
    for (const t of ordered) {
      const res = await ctx.op(
        'applyLines',
        {
          path: spec.path,
          mode,
          hunk: t.hunk.index,
          header: t.hunk.header,
          ...(t.lines ? { lines: t.lines } : {}),
        },
        { quiet: true },
      );
      if (!res.ok) {
        const verb = mode === 'stage' ? 'Staged' : mode === 'unstage' ? 'Unstaged' : 'Discarded';
        ctx.toast(
          done ? `${verb} ${done} of ${ordered.length} hunks, then stopped:\n${res.error}` : (res.error ?? 'Failed'),
          'error',
        );
        break;
      }
      done++;
    }
    setActing(false);
  };

  /** The selection grouped by hunk; a fully selected hunk is sent whole. */
  const selectionTargets = () => {
    const byHunk = new Map<number, number[]>();
    for (const k of selected) {
      const [h, b] = k.split(':').map(Number);
      byHunk.set(h, [...(byHunk.get(h) ?? []), b]);
    }
    return [...byHunk].map(([h, lines]) => {
      const hunk = parsed!.hunks[h];
      const all = hunk.lines.filter(isChange).length === lines.length;
      return { hunk, lines: all ? null : lines.sort((a, b) => a - b) };
    });
  };

  const source =
    spec.kind === 'commit' ? shortSha(spec.sha ?? '') : spec.kind === 'staged' ? 'Staged' : 'Unstaged';
  const n = selected.size;
  const staged = spec.kind === 'staged';

  return (
    <div className="diff">
      <header>
        <span className="chip">{source}</span>
        <span className="diff-path">{spec.orig ? `${spec.orig} → ${spec.path}` : spec.path}</span>
        <span className="spacer" />
        {n > 0 && (
          <>
            <span className="dim diff-count">{plural(n, 'line')} selected</span>
            <button className="btn small" onClick={() => setSelected(new Set())}>
              Clear
            </button>
            {!staged && (
              <button className="btn small danger" disabled={locked} onClick={() => void apply('discard', selectionTargets(), plural(n, 'selected line'))}>
                Discard {plural(n, 'line')}…
              </button>
            )}
            <button
              className="btn small primary"
              disabled={locked}
              onClick={() => void apply(staged ? 'unstage' : 'stage', selectionTargets(), plural(n, 'line'))}
            >
              {staged ? 'Unstage' : 'Stage'} {plural(n, 'line')}
            </button>
          </>
        )}
        {n === 0 && wip && stillThere && (
          <button
            className="btn small"
            disabled={ctx.busy}
            onClick={() => {
              const paths = spec.orig ? [spec.path, spec.orig] : [spec.path];
              void ctx.op(staged ? 'unstage' : 'stage', { paths });
              ctx.openDiff(null);
            }}
          >
            {staged ? 'Unstage file' : 'Stage file'}
          </button>
        )}
        <button className="icon-btn" aria-label="Close diff" title="Close (Esc)" onClick={() => ctx.openDiff(null)}>
          <X size={16} />
        </button>
      </header>
      {lineMode && parsed && n === 0 && parsed.hunks.length > 0 && (
        <div className="diff-hint">Click line numbers to pick lines (shift-click or drag for a range).</div>
      )}
      <div className="diff-body">
        {error && <div className="empty">{error}</div>}
        {parsed && parsed.binary && <div className="empty">Binary file — no text diff to show.</div>}
        {parsed && !parsed.binary && parsed.hunks.length === 0 && !error && (
          <div className="empty">
            {wip && !stillThere
              ? `No ${staged ? 'staged' : 'unstaged'} changes left in this file.`
              : 'No content changes (the file may be empty, or only its mode changed).'}
          </div>
        )}
        {parsed && parsed.hunks.length > 0 && (
          <table className={lineMode ? 'pickable' : undefined}>
            <tbody>
              {parsed.hunks.map((h) => (
                <Fragment key={h.index}>
                  <tr className="dl hunk">
                    <td colSpan={4}>
                      <div className="hunk-bar">
                        <span className="hunk-header">{h.header}</span>
                        {partial && (
                          <span className="hunk-actions">
                            {!h.complete && <span className="dim">Partly shown: stage the file instead</span>}
                            {h.complete && !staged && (
                              <button
                                className="btn small danger"
                                disabled={locked}
                                onClick={() => void apply('discard', [{ hunk: h, lines: null }], 'this hunk')}
                              >
                                Discard hunk
                              </button>
                            )}
                            {h.complete && (
                              <button
                                className="btn small"
                                disabled={locked}
                                onClick={() => void apply(staged ? 'unstage' : 'stage', [{ hunk: h, lines: null }], 'this hunk')}
                              >
                                {staged ? 'Unstage hunk' : 'Stage hunk'}
                              </button>
                            )}
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                  {h.lines.map((l) => {
                    const k = keyOf(l);
                    const on = selected.has(k);
                    const gutter = {
                      onMouseDown: (e: React.MouseEvent) => pressLine(e, l),
                      onMouseEnter: () => enterLine(l),
                    };
                    return (
                      <tr key={k} className={`dl ${l.type} ${on ? 'sel' : ''} ${pickable(l) ? 'pick' : ''}`}>
                        <td className="ln" {...gutter}>
                          {l.oldNo ?? ''}
                        </td>
                        <td className="ln" {...gutter}>
                          {l.newNo ?? ''}
                        </td>
                        <td className="sign" {...gutter}>
                          {l.type === 'add' ? '+' : l.type === 'del' ? '−' : ''}
                        </td>
                        <td className="code">{l.text || ' '}</td>
                      </tr>
                    );
                  })}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
        {parsed?.clipped && <div className="empty">Diff clipped at {MAX_LINES} lines.</div>}
      </div>
    </div>
  );
}
