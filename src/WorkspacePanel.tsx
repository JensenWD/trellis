// Right panel for one workspace: its agent and Trellis's verdict on it, its
// state, everything it changed since its base (committed and uncommitted;
// click a file for its diff over the graph), and the actions to land or
// throw away its work. Everything from the agent's record is shown as text.
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { CheckCheck, Clock, Copy, ExternalLink, GitMerge, GitPullRequest, MessageCircleQuestion, SquareTerminal, Trash2, Undo2 } from 'lucide-react';
import { core } from './api.ts';
import { CiIcon } from './CiIcon.tsx';
import { Splitter } from './panes.tsx';
import { ciLabel } from './pulls.ts';
import type { AttentionBucket, DiffSpec, WorkspaceReview, Worktree } from './types.ts';
import { FilePath, StatusBadge, baseName, formatDate, plural, shortSha, useApp } from './ui.tsx';
import {
  LIVENESS_LABEL,
  STATUS_LABEL,
  ago,
  attentionOf,
  canMarkReviewed,
  branchRef,
  discardWorkspace,
  markReviewed,
  mergeWorkspace,
  openTerminal,
  staleTip,
  stateOf,
  workspacePr,
  workspacePullRequest,
  workspaceStale,
} from './workspaces.ts';

const OP_LABEL: Record<string, string> = { merge: 'A merge', rebase: 'A rebase', 'cherry-pick': 'A cherry-pick', revert: 'A revert' };

/** What the workspace needs from you, in words, with the one thing to do
 *  about it here (answering an agent happens where it runs). */
function AttentionBanner({ wt, attention }: { wt: Worktree; attention: AttentionBucket }) {
  const ctx = useApp();
  const agent = stateOf(ctx, wt.path)?.agent ?? null;
  const mark = (reviewed: boolean, label: ReactNode) => (
    <button className="btn small" disabled={ctx.busy} onClick={() => void markReviewed(ctx, wt, reviewed)}>
      {label}
    </button>
  );
  const banner = (kind: string, icon: ReactNode, text: ReactNode, action?: ReactNode) => (
    <div className={`ws-attention ${kind}`} role="status">
      {icon}
      <span>{text}</span>
      {action}
    </div>
  );
  if (attention === 'needs-you')
    return banner(
      'needs-you',
      <MessageCircleQuestion size={15} />,
      <>
        <strong>{agent?.name ?? 'The agent'} is waiting for you.</strong> Answer it where it runs (its terminal or app); Trellis can't
        reply for you.
      </>,
      <button className="btn small" onClick={() => void openTerminal(ctx, wt)}>
        <SquareTerminal size={13} /> Go to its tab
      </button>,
    );
  if (attention === 'review')
    return banner(
      'review',
      <CheckCheck size={15} />,
      <>
        <strong>Finished, ready to review.</strong> Look through the changes below, then merge, open a pull request or discard.
      </>,
      mark(true, 'Mark reviewed'),
    );
  if (attention === 'trouble' && canMarkReviewed(agent))
    return banner(
      'trouble',
      null,
      <>
        <strong>{agent?.liveness === 'failed' ? 'The agent failed.' : 'The agent stopped without finishing.'}</strong> Check what it
        left below.
      </>,
      mark(true, 'Mark reviewed'),
    );
  if (agent?.reviewed)
    return banner(
      'quiet',
      null,
      <>Reviewed {ago(agent.reviewed)}.</>,
      mark(
        false,
        <>
          <Undo2 size={13} /> Put back in review
        </>,
      ),
    );
  return null;
}

/** The diffs of a workspace's changed files, in the order they are listed. */
function reviewSpecs(path: string, review: WorkspaceReview, base: string | null): DiffSpec[] {
  return review.files.map((f) =>
    f.untracked
      ? { kind: 'untracked', root: path, path: f.path, label: 'Untracked' }
      : { kind: 'base', root: path, sha: review.from, path: f.path, orig: f.orig, label: base ? `Since ${base}` : 'Uncommitted' },
  );
}

export function WorkspacePanel({ path }: { path: string }) {
  const ctx = useApp();
  const { snap, watchWorkspaces } = ctx;
  const wt = snap.worktrees.find((w) => w.path === path);
  const ws = stateOf(ctx, path);
  useEffect(() => watchWorkspaces(), [watchWorkspaces]);

  // Read again whenever the workspace or this repository changes.
  const [review, setReview] = useState<WorkspaceReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const version = ws ? `${ws.head}|${ws.changed}|${ws.lastActivity}|${ws.ahead}|${ws.behind}` : '';
  const missing = !wt || wt.prunable;
  useEffect(() => {
    if (missing) return;
    let live = true;
    core<WorkspaceReview>('workspaceReview', { root: snap.repo.root, path })
      .then((r) => {
        if (!live) return;
        setReview(r);
        setError(null);
      })
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [path, version, missing, snap]);
  // An open diff of this workspace follows the list as the agent changes it.
  const { syncDiff } = ctx;
  const specBase = review?.base ?? ws?.base ?? null;
  const specs = useMemo(() => (review ? reviewSpecs(path, review, specBase) : []), [path, review, specBase]);
  useEffect(() => {
    if (review) syncDiff(path, specs);
  }, [syncDiff, path, review, specs]);

  if (!wt) {
    return (
      <div className="detail">
        <div className="empty">This workspace no longer exists.</div>
      </div>
    );
  }
  const agent = ws?.agent ?? null;
  const pr = workspacePr(ctx, wt);
  const ref = branchRef(ctx, wt);
  const unpushed = ref?.upstream && ref.ahead > 0 ? ref.ahead : 0;
  const current = snap.branch;
  const files = review?.files ?? [];
  const base = review?.base ?? ws?.base ?? null;
  const attention = attentionOf(ctx, path);
  const stale = workspaceStale(wt, ws);

  return (
    <div className="detail ws-panel" data-workspace={path}>
      <div className="detail-title">
        <h2>Workspace</h2>
        {agent && (
          <span className={`chip ws-pill`} data-liveness={agent.liveness} data-tip={agent.reason}>
            <span className={`ws-dot ws-${agent.liveness}`} />
            {LIVENESS_LABEL[agent.liveness]}
          </span>
        )}
        {stale !== null && (
          <span className="chip inactive">
            <Clock size={11} />
            {staleTip(stale, 'No changes')}
          </span>
        )}
      </div>
      <div className="ws-heading">
        <div className="commit-subject">{agent?.task ?? baseName(path)}</div>
        <button className="ws-path" data-tip="Copy path" onClick={() => ctx.copy(path, 'Path')}>
          <span>{path}</span> <Copy size={11} />
        </button>
      </div>
      <div className="stash-actions ws-actions">
        <button className="btn small" disabled={wt.current || missing} onClick={() => void ctx.openRepo(path)}>
          <ExternalLink size={13} /> Open in tab
        </button>
        <button
          className="btn small"
          disabled={missing}
          data-tip={agent ? 'Bring forward the Ghostty tab its agent runs in' : 'Open a Ghostty tab in its folder'}
          onClick={() => void openTerminal(ctx, wt)}
        >
          <SquareTerminal size={13} /> Ghostty
        </button>
        <button
          className="btn small"
          disabled={!wt.head || !snap.rows.some((r) => r.id === wt.head)}
          data-tip="Select its latest commit in the graph"
          onClick={() => wt.head && ctx.showCommit(wt.head)}
        >
          Show in graph
        </button>
        <button
          className="btn small"
          disabled={ctx.busy || wt.current || !current || !wt.head}
          data-tip={current ? `Merge its commits into ${current} (undoable)` : 'Check out a branch to merge into'}
          onClick={() => void mergeWorkspace(ctx, wt)}
        >
          <GitMerge size={13} /> Merge into {current ?? 'current branch'}
        </button>
        {ctx.prs?.repo && wt.branch && !wt.current && (
          <button className="btn small" disabled={ctx.busy} onClick={() => void workspacePullRequest(ctx, wt)}>
            <GitPullRequest size={13} /> {pr ? `Pull request #${pr.number}` : 'Create pull request'}
          </button>
        )}
        <button
          className="btn small danger"
          disabled={ctx.busy || wt.main || wt.current}
          data-tip={wt.main ? 'The main worktree cannot be discarded' : wt.current ? 'Open in this tab' : 'Remove the worktree (and optionally its branch)'}
          onClick={() => void discardWorkspace(ctx, wt)}
        >
          <Trash2 size={13} /> Discard…
        </button>
      </div>

      <AttentionBanner wt={wt} attention={attention} />

      {agent && (
        <div className="ws-agent">
          <p className={`ws-reason ws-reason-${agent.liveness}`}>{agent.reason}</p>
          {!agent.unreadable && (
            <dl className="meta">
              <dt>Agent</dt>
              <dd>{agent.name ?? <span className="dim">not named</span>}</dd>
              <dt>Its record says</dt>
              <dd>
                {agent.status ? STATUS_LABEL[agent.status] : <span className="dim">no status</span>}
                {agent.written ? <span className="dim"> · written {ago(agent.written)}</span> : null}
              </dd>
              {agent.started ? (
                <>
                  <dt>Started</dt>
                  <dd>{formatDate(agent.started)}</dd>
                </>
              ) : null}
              {agent.ended ? (
                <>
                  <dt>Ended</dt>
                  <dd>
                    {formatDate(agent.ended)} <span className="dim">({ago(agent.ended)})</span>
                  </dd>
                </>
              ) : null}
              {agent.session && (
                <>
                  <dt>Session</dt>
                  <dd>
                    <button className="link mono ws-session" data-tip="Copy session id" onClick={() => ctx.copy(agent.session!, 'Session id')}>
                      {agent.session}
                    </button>
                  </dd>
                </>
              )}
              {agent.pid ? (
                <>
                  <dt>Process</dt>
                  <dd className="mono">{agent.pid}</dd>
                </>
              ) : null}
            </dl>
          )}
          {agent.problems.length > 0 && (
            <div className="ws-problems">
              {agent.unreadable ? 'The agent record ' : 'Left out of the agent record: '}
              {agent.problems.join('; ')}.
            </div>
          )}
        </div>
      )}

      <dl className="meta">
        <dt>Branch</dt>
        <dd>{wt.branch ?? <span className="dim">detached at {wt.head ? shortSha(wt.head) : '—'}</span>}</dd>
        <dt>Base</dt>
        <dd>
          {base ?? <span className="dim">none</span>}
          {ws?.ahead !== null && ws?.ahead !== undefined && (
            <span className="dim">
              {' '}
              · {ws.ahead} ahead, {ws.behind ?? 0} behind
            </span>
          )}
        </dd>
        {unpushed > 0 && (
          <>
            <dt>Unpushed</dt>
            <dd>
              {plural(unpushed, 'commit')} not on {ref!.upstream}
            </dd>
          </>
        )}
        <dt>Changes</dt>
        <dd>
          {ws?.pending ? (
            <span className="dim">reading…</span>
          ) : ws?.changed === null || ws?.changed === undefined ? (
            <span className="dim">unknown{ws?.error ? `: ${ws.error}` : ''}</span>
          ) : ws.changed ? (
            plural(ws.changed, 'uncommitted file')
          ) : (
            'none uncommitted'
          )}
          {ws?.opState && (
            <div className="ws-op">
              {OP_LABEL[ws.opState] ?? ws.opState} is in progress there{ws.conflicted ? ` (${plural(ws.conflicted, 'conflicted file')})` : ''}.
            </div>
          )}
        </dd>
        <dt>Last activity</dt>
        <dd>{ws?.lastActivity ? `${ago(ws.lastActivity)} (${formatDate(ws.lastActivity)})` : <span className="dim">unknown</span>}</dd>
        {pr && (
          <>
            <dt>Pull request</dt>
            <dd>
              <button className={`chip pr-chip ci-${pr.ci}`} data-tip={ciLabel[pr.ci]} onClick={() => ctx.openPr(pr.number)}>
                <CiIcon state={pr.ci} size={12} />#{pr.number}
              </button>{' '}
              {pr.title}
            </dd>
          </>
        )}
      </dl>

      {review && review.commits.length > 0 && (
        <div className="file-group ws-commits">
          <header>
            <span>
              {review.moreCommits ? `${review.commits.length}+` : review.commits.length} commit{review.commits.length === 1 ? '' : 's'}
              {base ? ` since ${base}` : ''}
            </span>
          </header>
          <div className="file-list">
            {review.commits.map((c) => (
              <div
                key={c.sha}
                className="file-row ws-commit"
                role="button"
                tabIndex={0}
                data-tip={`${c.subject}\n${c.author}, ${formatDate(c.date)}`}
                onClick={() => ctx.showCommit(c.sha)}
                onKeyDown={(e) => e.key === 'Enter' && ctx.showCommit(c.sha)}
              >
                <span className="mono dim">{shortSha(c.sha)}</span>
                <span className="ws-commit-subject">{c.subject}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {review && review.commits.length > 0 && (
        <Splitter
          id="ws-commits"
          axis="y"
          className="between"
          label="Commits and changed files"
        />
      )}

      <div className="file-group grow">
        <header>
          <span>
            {review ? plural(files.length, 'changed file') : 'Changed files'}
            {base ? <span className="dim"> since {base}, committed or not</span> : <span className="dim"> not committed</span>}
          </span>
        </header>
        <div className="file-list" aria-label="Workspace changes">
          {error && <div className="side-empty side-error">{error}</div>}
          {missing && <div className="side-empty">The workspace's folder is missing.</div>}
          {review &&
            files.map((f, i) => {
              const open = () => ctx.openDiff(specs[i], specs);
              return (
                <div
                  key={f.path}
                  className="file-row"
                  role="button"
                  tabIndex={0}
                  data-path={f.path}
                  onClick={open}
                  onKeyDown={(e) => e.key === 'Enter' && open()}
                  onContextMenu={(e) => ctx.menu(e, [{ label: 'Copy path', onClick: () => ctx.copy(f.path, 'Path') }])}
                >
                  <StatusBadge status={f.status} />
                  <FilePath path={f.path} orig={f.orig} />
                  {f.uncommitted && (
                    <span className="ws-uncommitted" role="img" aria-label="Uncommitted" data-tip="Has uncommitted changes" />
                  )}
                </div>
              );
            })}
          {review && files.length === 0 && <div className="side-empty">No changes{base ? ` since ${base}` : ''}</div>}
        </div>
      </div>
    </div>
  );
}
