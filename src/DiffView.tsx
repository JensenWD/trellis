// Unified diff viewer shown over the graph.
import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { core } from './api.ts';
import type { DiffSpec } from './types.ts';
import { shortSha, useApp } from './ui.tsx';

const MAX_LINES = 6000;

interface Line {
  type: 'hunk' | 'add' | 'del' | 'ctx' | 'note';
  text: string;
  oldNo?: number;
  newNo?: number;
}

function parse(diff: string): { lines: Line[]; binary: boolean; clipped: boolean } {
  const lines: Line[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  let binary = false;
  let clipped = false;
  for (const raw of diff.split('\n')) {
    if (lines.length >= MAX_LINES) {
      clipped = true;
      break;
    }
    if (raw.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
      }
      inHunk = true;
      lines.push({ type: 'hunk', text: raw });
    } else if (!inHunk) {
      if (raw.startsWith('Binary files') || raw.startsWith('GIT binary patch')) binary = true;
    } else if (raw.startsWith('diff --git')) {
      inHunk = false;
    } else if (raw.startsWith('+')) {
      lines.push({ type: 'add', text: raw.slice(1), newNo: newNo++ });
    } else if (raw.startsWith('-')) {
      lines.push({ type: 'del', text: raw.slice(1), oldNo: oldNo++ });
    } else if (raw.startsWith('\\')) {
      lines.push({ type: 'note', text: raw.slice(2) });
    } else if (raw !== '' || lines.length > 0) {
      lines.push({ type: 'ctx', text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  // A trailing newline in the diff yields one phantom context line.
  const tail = lines[lines.length - 1];
  if (tail && tail.type === 'ctx' && tail.text === '') lines.pop();
  return { lines, binary, clipped };
}

export function DiffView({ spec }: { spec: DiffSpec }) {
  const ctx = useApp();
  const { snap } = ctx;
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Working-tree diffs are re-read whenever the repository state refreshes.
  const version = spec.kind === 'commit' ? null : snap;
  useEffect(() => {
    let live = true;
    setError(null);
    core<string>('diff', { root: snap.repo.root, ...spec })
      .then((d) => live && setText(d))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec, version, snap.repo.root]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.overlay, .menu')) ctx.openDiff(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [ctx]);

  const parsed = useMemo(() => (text === null ? null : parse(text)), [text]);
  const file = snap.files.find((f) => f.path === spec.path);
  const stillThere =
    spec.kind === 'commit' ||
    (file && (spec.kind === 'staged' ? file.x !== '.' : file.y !== '.' || file.conflicted));
  const source =
    spec.kind === 'commit' ? shortSha(spec.sha ?? '') : spec.kind === 'staged' ? 'Staged' : 'Unstaged';

  return (
    <div className="diff">
      <header>
        <span className="chip">{source}</span>
        <span className="diff-path">{spec.orig ? `${spec.orig} → ${spec.path}` : spec.path}</span>
        <span className="spacer" />
        {spec.kind !== 'commit' && stillThere && (
          <button
            className="btn small"
            onClick={() => {
              const paths = spec.orig ? [spec.path, spec.orig] : [spec.path];
              void ctx.op(spec.kind === 'staged' ? 'unstage' : 'stage', { paths });
              ctx.openDiff(null);
            }}
          >
            {spec.kind === 'staged' ? 'Unstage file' : 'Stage file'}
          </button>
        )}
        <button className="icon-btn" aria-label="Close diff" title="Close (Esc)" onClick={() => ctx.openDiff(null)}>
          <X size={16} />
        </button>
      </header>
      <div className="diff-body">
        {error && <div className="empty">{error}</div>}
        {parsed && parsed.binary && <div className="empty">Binary file — no text diff to show.</div>}
        {parsed && !parsed.binary && parsed.lines.length === 0 && !error && (
          <div className="empty">No content changes (the file may be empty, or only its mode changed).</div>
        )}
        {parsed && parsed.lines.length > 0 && (
          <table>
            <tbody>
              {parsed.lines.map((l, i) => (
                <tr key={i} className={`dl ${l.type}`}>
                  <td className="ln">{l.oldNo ?? ''}</td>
                  <td className="ln">{l.newNo ?? ''}</td>
                  <td className="sign">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ''}</td>
                  <td className="code">{l.text || ' '}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {parsed?.clipped && <div className="empty">Diff clipped at {MAX_LINES} lines.</div>}
      </div>
    </div>
  );
}
