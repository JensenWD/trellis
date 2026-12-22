// Diff viewer shown over the graph, inline or side by side, with syntax
// highlighting and word-level changes. Working-tree diffs of ordinary tracked
// files can be staged, unstaged or discarded one hunk, or a few selected
// lines, at a time.
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { core } from './api.ts';
import { languageOf, lineHtml, loadHighlighter, wordDiff } from './highlight.ts';
import type { Highlighter, Range, Segment } from './highlight.ts';
import type { CommitDetail, DiffSpec } from './types.ts';
import { baseName, plural, readJson, shortSha, useApp, writeJson } from './ui.tsx';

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
  /** Body lines shown, over all hunks. */
  count: number;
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
  return { hunks, count, binary, clipped, wholeFile };
}

const keyOf = (l: { hunk: number; body: number }) => `${l.hunk}:${l.body}`;
const isChange = (l: Line) => l.type === 'add' || l.type === 'del';

type Layout = 'inline' | 'split';
const LAYOUT_KEY = 'trellis.diffLayout';
/** Set once the line-picking hint has been shown: from then on the line
 *  numbers' tooltip says it. */
const PICK_HINT_KEY = 'trellis.pickHintSeen';
const PICK_TIP = 'Click to pick this line: shift-click or drag for a range';

function savedLayout(): Layout {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'split' ? 'split' : 'inline';
  } catch {
    return 'inline';
  }
}

/** Larger diffs are shown as plain text: no highlighting, no word changes. */
const PLAIN_OVER_LINES = 5000;
const PLAIN_OVER_CHARS = 600_000;
/** Longer lines are never highlighted; word changes stop sooner. */
const MAX_HIGHLIGHT_LINE = 1000;
const MAX_WORD_LINE = 500;

/** Change blocks (removals then additions) of a hunk, with the notes that
 *  follow a block. Removed and added lines pair up by position. */
function blocks(h: Hunk): { ctx?: Line; dels: Line[]; adds: Line[]; notes: Line[] }[] {
  const out: { ctx?: Line; dels: Line[]; adds: Line[]; notes: Line[] }[] = [];
  let cur = { dels: [] as Line[], adds: [] as Line[], notes: [] as Line[] };
  const flush = () => {
    if (cur.dels.length || cur.adds.length || cur.notes.length) out.push(cur);
    cur = { dels: [], adds: [], notes: [] };
  };
  for (const l of h.lines) {
    if (l.type === 'del') {
      if (cur.adds.length) flush();
      cur.dels.push(l);
    } else if (l.type === 'add') cur.adds.push(l);
    else if (l.type === 'note') cur.notes.push(l);
    else {
      flush();
      out.push({ ctx: l, dels: [], adds: [], notes: [] });
    }
  }
  flush();
  return out;
}

/** HTML for each line that gets highlighting or word changes, by line key.
 *  Each side of a hunk is tokenized as one text, so constructs spanning
 *  several lines (comments, strings) are coloured correctly. */
function decorate(parsed: Parsed, hl: Highlighter | null, language: string | null): Map<string, string> {
  const words = new Map<string, Range[]>();
  for (const h of parsed.hunks) {
    for (const b of blocks(h)) {
      for (let i = 0; i < Math.min(b.dels.length, b.adds.length); i++) {
        const [d, a] = [b.dels[i], b.adds[i]];
        if (d.text.length > MAX_WORD_LINE || a.text.length > MAX_WORD_LINE) continue;
        const diff = wordDiff(d.text, a.text);
        if (diff) {
          words.set(keyOf(d), diff[0]);
          words.set(keyOf(a), diff[1]);
        }
      }
    }
  }
  const tokens = new Map<string, Segment[]>();
  if (hl && language) {
    for (const h of parsed.hunks) {
      for (const side of ['del', 'add'] as const) {
        const lines = h.lines.filter((l) => l.type === 'ctx' || l.type === side);
        const short = (l: Line) => l.text.length <= MAX_HIGHLIGHT_LINE;
        const result = hl.lines(lines.map((l) => (short(l) ? l.text : '')).join('\n'), language);
        lines.forEach((l, i) => {
          if (short(l) && !(side === 'add' && l.type === 'ctx')) tokens.set(keyOf(l), result[i] ?? []);
        });
      }
    }
  }
  const out = new Map<string, string>();
  for (const h of parsed.hunks) {
    for (const l of h.lines) {
      const k = keyOf(l);
      const segs = tokens.get(k);
      const ranges = words.get(k);
      if (l.type !== 'note' && (segs || ranges)) out.set(k, lineHtml(segs ?? [{ text: l.text, cls: '' }], ranges ?? []));
    }
  }
  return out;
}

/** `embedded`: shown inside another view (file history), which owns closing.
 *  `siblings`: the list the file was opened from, to step through. */
export function DiffView({ spec, embedded = false, siblings }: { spec: DiffSpec; embedded?: boolean; siblings?: DiffSpec[] }) {
  const ctx = useApp();
  const { snap } = ctx;
  // The files to step through: the list it was opened from, or (for this
  // checkout's own changes) the staged or unstaged list as it is now.
  const files = useMemo<DiffSpec[]>(() => {
    if (embedded) return [];
    if (siblings) return siblings;
    if (spec.root || spec.kind === 'commit' || spec.kind === 'base') return [];
    return spec.kind === 'staged'
      ? snap.files.filter((f) => f.x !== '.' && !f.conflicted).map((f) => ({ kind: 'staged', path: f.path, orig: f.orig }))
      : snap.files
          .filter((f) => f.y !== '.' && !f.conflicted)
          .map((f) => ({ kind: f.untracked ? 'untracked' : 'unstaged', path: f.path, orig: null }));
  }, [embedded, siblings, spec.root, spec.kind, snap.files]);
  const at = files.findIndex((f) => f.path === spec.path);
  // Once the file leaves its list (its last change staged, say), the files
  // that were around it are still one step away.
  const lastAt = useRef(0);
  if (at >= 0) lastAt.current = at;
  const before = at >= 0 ? files[at - 1] : files[lastAt.current - 1];
  // What followed it has moved up into its place; after the last file there is none.
  const after = at >= 0 ? files[at + 1] : files[lastAt.current];
  const step = (to: DiffSpec | undefined) => to && ctx.openDiff(to, siblings);
  const [text, setText] = useState<string | null>(null);
  /** The file `text` is the diff of: stepping to another file leaves the last
   *  one on screen until the next arrives. */
  const [shown, setShown] = useState<DiffSpec | null>(null);
  const [error, setError] = useState<string | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  /** True once the text on screen is the answer to the latest request. */
  const [fresh, setFresh] = useState(false);
  const [acting, setActing] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const drag = useRef<{ add: boolean; base: Set<string> } | null>(null);
  // Latest diff text and freshness, readable after an await.
  const textRef = useRef<string | null>(null);
  textRef.current = text;
  const freshRef = useRef(false);
  freshRef.current = fresh;

  // Working-tree diffs are re-read whenever the repository state refreshes.
  // Positions only mean something for the exact text they were picked from:
  // the selection waits (locked) for the re-read, and stays if that says the
  // same. Another file being saved must not take away the lines picked here.
  const version = spec.kind === 'commit' ? null : snap;
  const readFor = useRef<{ spec: DiffSpec; root: string } | null>(null);
  useEffect(() => {
    let live = true;
    const again = readFor.current?.spec === spec && readFor.current.root === snap.repo.root;
    readFor.current = { spec, root: snap.repo.root };
    const unpick = () => {
      setSelected((s) => (s.size ? new Set() : s));
      anchor.current = null;
      drag.current = null;
    };
    setFresh(false);
    if (!again) {
      setError(null);
      unpick();
    }
    core<string>('diff', { root: snap.repo.root, ...spec })
      .then((d) => {
        if (!live) return;
        if (d !== textRef.current) unpick();
        setText(d);
        setShown(spec);
        setError(null);
        setFresh(true);
      })
      .catch((e) => {
        if (!live) return;
        unpick();
        setError(e.message);
        // Another file's diff must not stay under this one's name.
        setShown((was) => {
          if (was !== spec) setText(null);
          return was;
        });
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec, version, snap.repo.root]);

  const parsed = useMemo(() => (text === null ? null : parse(text)), [text]);

  // A commit's diff is named by its subject: from the graph when it is
  // loaded there, otherwise read.
  const sha = spec.kind === 'commit' ? spec.sha : undefined;
  const loadedSubject = useMemo(() => (sha ? snap.rows.find((r) => r.id === sha)?.subject : undefined), [sha, snap.rows]);
  const [readSubject, setReadSubject] = useState<{ sha: string; subject: string } | null>(null);
  useEffect(() => {
    if (!sha || loadedSubject !== undefined) return;
    let live = true;
    core<CommitDetail>('detail', { root: spec.root ?? snap.repo.root, sha })
      .then((d) => live && setReadSubject({ sha, subject: d.message.split('\n')[0] }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [sha, loadedSubject, spec.root, snap.repo.root]);
  const subject = loadedSubject ?? (readSubject?.sha === sha ? readSubject?.subject : undefined);
  // Each file starts at its top.
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [shown?.path, shown?.kind, shown?.sha, shown?.root]);
  // Lines added and removed, when the whole diff is on screen.
  const stat = useMemo(() => {
    if (!parsed || parsed.binary || parsed.clipped || !parsed.hunks.length || !parsed.hunks.every((h) => h.complete)) return null;
    const count = (type: Line['type']) => parsed.hunks.reduce((sum, h) => sum + h.lines.filter((l) => l.type === type).length, 0);
    return { add: count('add'), del: count('del') };
  }, [parsed]);
  const [layout, setLayout] = useState<Layout>(savedLayout);
  const changeLayout = (next: Layout) => {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      /* not remembered */
    }
  };

  // Highlighting loads on first use; until then (and for large diffs) lines
  // are plain text.
  const language = useMemo(() => languageOf(spec.path), [spec.path]);
  const plain = !parsed || parsed.count > PLAIN_OVER_LINES || (text?.length ?? 0) > PLAIN_OVER_CHARS;
  const [hl, setHl] = useState<Highlighter | null>(null);
  useEffect(() => {
    if (!language || plain || hl) return;
    let live = true;
    loadHighlighter()
      .then((h) => live && setHl(h))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [language, plain, hl]);
  const decor = useMemo(
    () => (parsed && !plain ? decorate(parsed, hl, language) : new Map<string, string>()),
    [parsed, plain, hl, language],
  );
  // A diff read in another worktree (a workspace's) is only ever looked
  // at: this window's files and operations belong to its own worktree.
  const foreign = !!spec.root;
  const file = foreign ? undefined : snap.files.find((f) => f.path === spec.path);
  const wip = !foreign && (spec.kind === 'staged' || spec.kind === 'unstaged');
  const stillThere =
    foreign ||
    spec.kind === 'commit' ||
    (file && (spec.kind === 'staged' ? file.x !== '.' : file.y !== '.' || file.conflicted));
  // Untracked, renamed and conflicted files are staged as a whole.
  const partial = wip && !spec.orig && !!file && !file.orig && !file.conflicted && !file.untracked && !!stillThere;
  const lineMode = partial && !!parsed && !parsed.wholeFile;
  const locked = ctx.busy || acting || !fresh;
  // How to pick lines is said once, in a row above the first diff that
  // allows it (and kept while that diff is open); after that, by the line
  // numbers' tooltip.
  const [pickHint] = useState(() => !readJson(PICK_HINT_KEY, false));
  const hinting = pickHint && lineMode && !!parsed && parsed.hunks.length > 0;
  useEffect(() => {
    if (hinting) writeJson(PICK_HINT_KEY, true);
  }, [hinting]);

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
      // Not a background tab's diff, and not a key the panel beside it used
      // (to clear its selection of files).
      if (e.key !== 'Escape' || !ctx.active || e.defaultPrevented || document.querySelector('.overlay, .menu')) return;
      if (selected.size) setSelected(new Set());
      else if (!embedded) ctx.openDiff(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [ctx, selected, embedded]);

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
      const shown = textRef.current;
      const ok = await ctx.ask({
        title: `Discard ${what} in ${spec.path}?`,
        message: 'The changes are removed from the working tree. You can undo this.',
        confirmLabel: 'Discard',
        danger: true,
      });
      if (!ok) return;
      // A re-read may be on its way (another file was saved): let it land.
      for (let i = 0; i < 40 && !freshRef.current; i++) await new Promise((done) => setTimeout(done, 50));
      // The positions were picked from the diff as it was when the dialog
      // opened; if it was re-read with different content since, they could
      // name other lines.
      if (!freshRef.current || textRef.current !== shown) {
        ctx.toast({ title: `Nothing was discarded from ${spec.path}`, detail: 'The file changed while the dialog was open. Pick the changes again.' }, 'error');
        return;
      }
    }
    setActing(true);
    setSelected(new Set());
    const ordered = [...targets].sort((a, b) => b.hunk.index - a.hunk.index);
    // Hunks discarded in one go are one undo step.
    const group = mode === 'discard' ? `${Date.now()}-${Math.random().toString(36).slice(2)}` : undefined;
    let done = 0;
    let recorded = true;
    let permanent = false;
    for (const t of ordered) {
      const params = {
        path: spec.path,
        mode,
        hunk: t.hunk.index,
        header: t.hunk.header,
        ...(t.lines ? { lines: t.lines } : {}),
        ...(group ? { group } : {}),
      };
      let res = await ctx.op('applyLines', { ...params, permanent }, { quiet: true });
      // The file can't be kept for undo: ask before discarding for good.
      if (!res.ok && mode === 'discard' && !permanent && res.error?.startsWith("Can't keep these changes for undo")) {
        const ok = await ctx.ask({
          title: 'Discard without undo?',
          message: `${res.error}. Going ahead is permanent.`,
          confirmLabel: 'Go ahead',
          danger: true,
        });
        if (!ok) break;
        permanent = true;
        res = await ctx.op('applyLines', { ...params, permanent }, { quiet: true });
      }
      recorded &&= !!res.recorded;
      if (!res.ok) {
        const verb = mode === 'stage' ? 'Staged' : mode === 'unstage' ? 'Unstaged' : 'Discarded';
        ctx.toast(
          {
            title: done
              ? `${verb} ${done} of ${ordered.length} changes in ${spec.path}, then stopped`
              : `Couldn't ${mode} the selected changes in ${spec.path}`,
            detail: res.error ?? 'Unknown error',
          },
          'error',
        );
        break;
      }
      done++;
    }
    if (mode === 'discard' && done === ordered.length && recorded) ctx.toast({ title: `Discarded ${what} in ${spec.path}`, detail: 'Undo with ⌘Z.' });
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

  /** The code cell: highlighted HTML (built from escaped text) when there
   *  is any, otherwise plain text. */
  const code = (l: Line, cls = '') => {
    const html = decor.get(keyOf(l));
    return html !== undefined ? (
      <td className={`code ${cls}`} dangerouslySetInnerHTML={{ __html: html || ' ' }} />
    ) : (
      <td className={`code ${cls}`}>{l.text || ' '}</td>
    );
  };

  const gutter = (l: Line) => ({
    onMouseDown: (e: React.MouseEvent) => pressLine(e, l),
    onMouseEnter: () => enterLine(l),
  });
  /** The line number cell's tooltip: how to pick it, where it can be. */
  const pickTip = (l: Line) => (pickable(l) ? PICK_TIP : undefined);

  const sign = (l: Line) => (l.type === 'add' ? '+' : l.type === 'del' ? '−' : '');

  const inlineRows = (h: Hunk) =>
    h.lines.map((l) => {
      const k = keyOf(l);
      const g = gutter(l);
      return (
        <tr key={k} className={`dl ${l.type} ${selected.has(k) ? 'sel' : ''} ${pickable(l) ? 'pick' : ''}`}>
          <td className="ln" data-tip={pickTip(l)} {...g}>
            {l.oldNo ?? ''}
          </td>
          <td className="ln" data-tip={pickTip(l)} {...g}>
            {l.newNo ?? ''}
          </td>
          <td className="sign" {...g}>
            {sign(l)}
          </td>
          {code(l)}
        </tr>
      );
    });

  /** One half of a side-by-side row: old (left) or new (right). */
  const half = (l: Line | null, side: 'old' | 'new'): ReactNode => {
    if (!l) {
      return (
        <>
          <td className="ln filler" />
          <td className="sign filler" />
          <td className="code filler" />
        </>
      );
    }
    const k = keyOf(l);
    const cls = `${l.type === 'ctx' ? '' : l.type} ${selected.has(k) ? 'sel' : ''} ${pickable(l) ? 'pick' : ''}`;
    const g = isChange(l) ? gutter(l) : {};
    return (
      <>
        <td className={`ln ${cls}`} data-tip={pickTip(l)} {...g}>
          {side === 'old' ? l.oldNo : l.newNo}
        </td>
        <td className={`sign ${cls}`} {...g}>
          {sign(l)}
        </td>
        {code(l, cls)}
      </>
    );
  };

  const splitRows = (h: Hunk) => {
    const rows: ReactNode[] = [];
    for (const b of blocks(h)) {
      if (b.ctx) {
        rows.push(
          <tr key={keyOf(b.ctx)} className="sl">
            {half(b.ctx, 'old')}
            {half(b.ctx, 'new')}
          </tr>,
        );
        continue;
      }
      for (let i = 0; i < Math.max(b.dels.length, b.adds.length); i++) {
        const [d, a] = [b.dels[i] ?? null, b.adds[i] ?? null];
        rows.push(
          <tr key={keyOf((d ?? a)!)} className="sl">
            {half(d, 'old')}
            {half(a, 'new')}
          </tr>,
        );
      }
      for (const n of b.notes) {
        rows.push(
          <tr key={keyOf(n)} className="dl note">
            <td colSpan={6}>{n.text}</td>
          </tr>,
        );
      }
    }
    return rows;
  };

  const source =
    spec.label ??
    (spec.kind === 'commit'
      ? (subject ?? shortSha(spec.sha ?? ''))
      : spec.kind === 'staged'
        ? 'Staged'
        : spec.kind === 'untracked'
          ? 'Untracked'
          : spec.kind === 'base'
            ? `Since ${shortSha(spec.sha ?? '')}`
            : 'Unstaged');
  const n = selected.size;
  const staged = spec.kind === 'staged';

  return (
    <div className="diff">
      <header>
        {/* Where this is: History › the commit (or the changes) › the file. */}
        <nav className="diff-crumbs" aria-label="Diff of">
          {!embedded && (
            <>
              <button className="diff-back" data-tip="Back to the history (Esc)" onClick={() => ctx.openDiff(null)}>
                History
              </button>
              <span className="crumb-sep" aria-hidden="true">
                ›
              </span>
            </>
          )}
          <span className="diff-source" data-tip={spec.kind === 'commit' && spec.sha ? `${source}\n${shortSha(spec.sha)}` : undefined}>
            {source}
          </span>
          <span className="crumb-sep" aria-hidden="true">
            ›
          </span>
          <span className="diff-path">{spec.orig ? `${spec.orig} → ${spec.path}` : spec.path}</span>
        </nav>
        {stat && shown === spec && (
          <span className="diff-stat" aria-label={`${plural(stat.add, 'line')} added, ${stat.del} removed`}>
            <span className="add">+{stat.add}</span>
            <span className="del">−{stat.del}</span>
          </span>
        )}
        <span className="spacer" />
        {(before || after) && (
          <div className="diff-nav">
            <button
              className="icon-btn"
              aria-label="Previous file"
              data-tip={before ? `Previous file: ${baseName(before.path)}` : 'Previous file'}
              disabled={!before || acting}
              onClick={() => step(before)}
            >
              <ChevronUp size={15} />
            </button>
            <span className="diff-nav-count">{at >= 0 ? `${at + 1} of ${files.length}` : `${files.length} left`}</span>
            <button
              className="icon-btn"
              aria-label="Next file"
              data-tip={after ? `Next file: ${baseName(after.path)}` : 'Next file'}
              disabled={!after || acting}
              onClick={() => step(after)}
            >
              <ChevronDown size={15} />
            </button>
          </div>
        )}
        <div className="segmented" role="group" aria-label="Diff layout">
          {(['inline', 'split'] as const).map((l) => (
            <button key={l} aria-pressed={layout === l} className={layout === l ? 'on' : ''} onClick={() => changeLayout(l)}>
              {l === 'inline' ? 'Inline' : 'Split'}
            </button>
          ))}
        </div>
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
            // Not while another file's diff is still on screen under this name.
            disabled={ctx.busy || shown !== spec}
            onClick={() => {
              const paths = spec.orig ? [spec.path, spec.orig] : [spec.path];
              void ctx.op(staged ? 'unstage' : 'stage', { paths });
              ctx.openDiff(null);
            }}
          >
            {staged ? 'Unstage file' : 'Stage file'}
          </button>
        )}
        {!embedded && (
          <button className="icon-btn" aria-label="Close diff" data-tip="Close (Esc)" onClick={() => ctx.openDiff(null)}>
            <X size={16} />
          </button>
        )}
      </header>
      {/* Stays put while lines are picked: a layout shift under a pressed
          mouse button would extend the selection by itself. */}
      {hinting && (
        <div className="diff-hint">
          Click line numbers to pick lines (shift-click or drag for a range{n ? '; Esc clears' : ''}).
        </div>
      )}
      <div className="diff-body" ref={body}>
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
          <table className={`${layout} ${lineMode ? 'pickable' : ''}`}>
            {layout === 'split' && (
              <colgroup>
                <col className="col-ln" />
                <col className="col-sign" />
                <col />
                <col className="col-ln" />
                <col className="col-sign" />
                <col />
              </colgroup>
            )}
            <tbody>
              {parsed.hunks.map((h) => (
                <Fragment key={h.index}>
                  <tr className="dl hunk">
                    <td colSpan={layout === 'split' ? 6 : 4}>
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
                  {layout === 'inline' ? inlineRows(h) : splitRows(h)}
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
