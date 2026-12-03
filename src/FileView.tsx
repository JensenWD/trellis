// One file's history (the commits that changed it, following renames, with
// the diff at each) and blame (who last changed each line). Shown over the
// graph; clicking a commit selects it there.
import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { restoreFile } from './actions.ts';
import { core } from './api.ts';
import { DiffView } from './DiffView.tsx';
import { languageOf, lineHtml, loadHighlighter } from './highlight.ts';
import type { Highlighter } from './highlight.ts';
import type { Blame, BlameCommit, DiffSpec, FileHistory, FileTab } from './types.ts';
import { StatusBadge, formatCalendarDate, formatDate, formatShortDate, shortSha, useApp, useMinute } from './ui.tsx';

/** Files longer than this are blamed without highlighting. */
const MAX_HIGHLIGHT_LINES = 5000;
const MAX_HIGHLIGHT_LINE = 1000;

function HistoryPane({
  path,
  rev,
  onBlame,
}: {
  path: string;
  rev: string | null;
  onBlame: (path: string, rev: string) => void;
}) {
  const ctx = useApp();
  useMinute(); // ages in the list stay current
  const root = ctx.snap.repo.root;
  const [history, setHistory] = useState<FileHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState(0);

  useEffect(() => {
    let live = true;
    core<FileHistory>('fileHistory', { root, path, rev })
      .then((h) => {
        if (!live) return;
        setHistory(h);
        setAt(Math.max(0, h.commits.findIndex((c) => c.sha === rev)));
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [root, path, rev]);

  const entry = history?.commits[at];
  // A stable spec: the diff refetches whenever its spec object changes.
  const spec = useMemo<DiffSpec | null>(
    () =>
      entry
        ? { kind: 'commit', sha: entry.sha, parent: entry.parents[0] ?? null, path: entry.path, orig: entry.orig }
        : null,
    [entry],
  );

  if (error) return <div className="empty">{error}</div>;
  if (!history) return <div className="empty">Loading history…</div>;
  if (!history.commits.length) return <div className="empty">No commits have changed {path} yet.</div>;

  const blameAt = (i: number) => {
    const c = history.commits[i];
    // A commit that deleted the file: blame the version just before it.
    if (c.status === 'D') {
      if (c.parents[0]) onBlame(c.path, c.parents[0]);
    } else onBlame(c.path, c.sha);
  };

  return (
    <div className="file-history">
      <div
        className="history-list"
        role="listbox"
        aria-label={`Commits that changed ${path}`}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setAt((i) => Math.min(history.commits.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1))));
          }
        }}
      >
        {history.commits.map((c, i) => (
          <div
            key={c.sha}
            role="option"
            aria-selected={i === at}
            className={`history-item ${i === at ? 'active' : ''}`}
            onClick={() => setAt(i)}
            onContextMenu={(e) =>
              ctx.menu(e, [
                { label: 'Show in graph', onClick: () => ctx.showCommit(c.sha) },
                {
                  label: c.status === 'D' ? 'Blame before this commit' : 'Blame at this commit',
                  disabled: c.status === 'D' && !c.parents[0],
                  onClick: () => blameAt(i),
                },
                c.status === 'D'
                  ? {
                      label: 'Restore the version before this commit',
                      disabled: !c.parents[0],
                      onClick: () => void restoreFile(ctx, c.path, c.parents[0]),
                    }
                  : { label: 'Restore this version', onClick: () => void restoreFile(ctx, c.path, c.sha) },
                { separator: true },
                { label: 'Copy commit hash', onClick: () => ctx.copy(c.sha, 'Commit hash') },
              ])
            }
          >
            <div className="history-subject">
              <StatusBadge status={c.status || 'M'} />
              <span data-tip={c.subject}>{c.subject}</span>
            </div>
            <div className="history-meta" data-tip={formatDate(c.date)}>
              <span className="mono">{shortSha(c.sha)}</span> · {c.author} · {formatShortDate(c.date)}
            </div>
            {(c.orig || c.path !== path) && (
              <div className="history-path">{c.orig ? `${c.orig} → ${c.path}` : c.path}</div>
            )}
            {i === at && (
              <div className="history-actions">
                <button className="link" onClick={() => ctx.showCommit(c.sha)}>
                  Show in graph
                </button>
                <button className="link" disabled={c.status === 'D' && !c.parents[0]} onClick={() => blameAt(i)}>
                  {c.status === 'D' ? 'Blame before' : 'Blame'}
                </button>
              </div>
            )}
          </div>
        ))}
        {history.hasMore && <div className="side-empty">Showing the latest {history.commits.length} commits.</div>}
      </div>
      <div className="history-diff">{spec && <DiffView key={spec.sha} spec={spec} embedded />}</div>
    </div>
  );
}

function BlameTag({ commit }: { commit: BlameCommit }) {
  const ctx = useApp();
  if (commit.uncommitted) return <span className="blame-tag uncommitted">Not committed yet</span>;
  return (
    <button
      className="blame-tag"
      data-tip={`${commit.summary}\n${commit.author} <${commit.email}>, ${formatDate(commit.date)}${commit.path ? `\n${commit.path}` : ''}\nClick to select it in the graph`}
      onClick={() => ctx.showCommit(commit.sha)}
    >
      <span className="sha">{shortSha(commit.sha)}</span>
      <span className="who">{commit.author}</span>
      {/* A date, not an age: the margin is not re-rendered as time passes. */}
      <span className="when">{formatCalendarDate(commit.date)}</span>
      <span className="what">{commit.summary}</span>
    </button>
  );
}

function BlamePane({ path, rev }: { path: string; rev: string | null }) {
  const ctx = useApp();
  const { snap } = ctx;
  const [blame, setBlame] = useState<Blame | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Blame of the working copy follows the repository as it changes.
  const version = rev ? null : snap;
  useEffect(() => {
    let live = true;
    setError(null);
    core<Blame>('blame', { root: snap.repo.root, path, rev })
      .then((b) => live && setBlame(b))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, rev, version, snap.repo.root]);

  const language = languageOf(path);
  const small = !!blame && blame.lines.length <= MAX_HIGHLIGHT_LINES;
  const [hl, setHl] = useState<Highlighter | null>(null);
  useEffect(() => {
    if (!language || !small || hl) return;
    let live = true;
    loadHighlighter()
      .then((h) => live && setHl(h))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [language, small, hl]);

  const html = useMemo(() => {
    if (!blame || !hl || !language || !small) return null;
    const short = (t: string) => t.length <= MAX_HIGHLIGHT_LINE;
    const segments = hl.lines(blame.lines.map((l) => (short(l.text) ? l.text : '')).join('\n'), language);
    return blame.lines.map((l, i) => (short(l.text) ? lineHtml(segments[i] ?? [], []) : null));
  }, [blame, hl, language, small]);

  const commits = useMemo(() => new Map((blame?.commits ?? []).map((c) => [c.sha, c])), [blame]);

  if (error) return <div className="empty">{error}</div>;
  if (!blame) return <div className="empty">Loading blame…</div>;
  if (!blame.lines.length) return <div className="empty">The file is empty.</div>;

  let group = 0;
  return (
    <div className="diff-body blame-body">
      <table className="blame">
        <tbody>
          {blame.lines.map((l, i) => {
            const first = i === 0 || blame.lines[i - 1].sha !== l.sha;
            if (first) group++;
            const commit = commits.get(l.sha);
            const code = html?.[i];
            return (
              <tr key={i} className={`bl ${group % 2 ? 'odd' : ''} ${first ? 'first' : ''}`}>
                <td className="blame-who">{first && commit && <BlameTag commit={commit} />}</td>
                <td className="ln">{l.line}</td>
                {code != null ? (
                  <td className="code" dangerouslySetInnerHTML={{ __html: code || ' ' }} />
                ) : (
                  <td className="code">{l.text || ' '}</td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function FileView({ path, rev, tab: initial }: { path: string; rev: string | null; tab: FileTab }) {
  const ctx = useApp();
  const [tab, setTab] = useState<FileTab>(initial);
  const [blameAt, setBlameAt] = useState<{ path: string; rev: string | null }>({ path, rev });

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ctx.active && !e.defaultPrevented && !document.querySelector('.overlay, .menu')) ctx.openDiff(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [ctx]);

  const shown = tab === 'blame' ? blameAt : { path, rev };
  const where = shown.rev ? `at ${/^[0-9a-f]{40}$/.test(shown.rev) ? shortSha(shown.rev) : shown.rev}` : tab === 'blame' ? 'working copy' : '';

  return (
    <div className="diff file-view">
      <header>
        <span className="chip">{tab === 'history' ? 'History' : 'Blame'}</span>
        <span className="diff-path">{shown.path}</span>
        {where && <span className="dim diff-count">{where}</span>}
        <span className="spacer" />
        <div className="segmented" role="group" aria-label="File view">
          {(['history', 'blame'] as const).map((t) => (
            <button key={t} aria-pressed={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t === 'history' ? 'History' : 'Blame'}
            </button>
          ))}
        </div>
        <button className="icon-btn" aria-label="Close file view" data-tip="Close (Esc)" onClick={() => ctx.openDiff(null)}>
          <X size={16} />
        </button>
      </header>
      {tab === 'history' ? (
        <HistoryPane
          path={path}
          rev={rev}
          onBlame={(p, r) => {
            setBlameAt({ path: p, rev: r });
            setTab('blame');
          }}
        />
      ) : (
        <BlamePane key={`${blameAt.path}@${blameAt.rev}`} path={blameAt.path} rev={blameAt.rev} />
      )}
    </div>
  );
}
