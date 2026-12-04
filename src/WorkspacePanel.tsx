// Right panel for one workspace, led by its state: one status line, the task,
// one sentence on what happened, the one thing to do next (the rest behind
// •••), then everything it changed since its base, committed and uncommitted
// (click a file for its diff over the graph). The session's record and
// process are folded away under "Session details". Everything from the
// agent's record is shown as text.
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { CheckCheck, Clock, Copy, Eye, MoreHorizontal, SquareTerminal, ExternalLink, Undo2 } from 'lucide-react';
import { core } from './api.ts';
import { CiIcon } from './CiIcon.tsx';
import { Splitter } from './panes.tsx';
import { ciLabel } from './pulls.ts';
import type { Agent, AttentionBucket, DiffSpec, WorkspaceReview, WorkspaceState } from './types.ts';
import { FilePath, StatusBadge, baseName, formatDate, plural, shortSha, useApp } from './ui.tsx';
import {
  STATUS_LABEL,
  ago,
  attentionOf,
  canMarkReviewed,
  branchRef,
  markReviewed,
  openTerminal,
  staleTip,
  stateOf,
  stateWords,
  workspaceItems,
  workspacePr,
  workspaceStale,
} from './workspaces.ts';

const OP_LABEL: Record<string, string> = { merge: 'A merge', rebase: 'A rebase', 'cherry-pick': 'A cherry-pick', revert: 'A revert' };

/** What happened, in one plain sentence, and what it asks of you. */
function summary(agent: Agent | null, attention: AttentionBucket, ws: WorkspaceState | undefined): string {
  const who = agent?.name ?? 'The agent';
  const last = ws?.lastActivity ?? agent?.written ?? null;
  // The queue can know of an agent before this repository's reading has it.
  if (!agent)
    return attention === 'none'
      ? 'No agent works here: a worktree of this repository.'
      : attention === 'needs-you'
        ? "The agent is waiting for your answer. Reply where it runs: Trellis can't answer for you."
        : 'Reading what the agent last did…';
  if (agent.unreadable) return agent.reason;
  switch (attention) {
    case 'needs-you':
      return `${who} is waiting for your answer. Reply where it runs: Trellis can't answer for you.`;
    case 'review':
      return `${who} finished${agent.ended ? ` ${ago(agent.ended)}` : ''}. Look through what it changed, then merge it, open a pull request or discard it.`;
    case 'trouble':
      if (agent.liveness === 'failed') return `${who} says it failed. Check what it left below.`;
      if (agent.liveness === 'stale')
        return `${who} went quiet${last ? ` ${ago(last)}` : ''} without saying it was done. Its process is no longer running.`;
      return agent.reason;
    case 'quiet':
      return agent.reviewed
        ? `${who} finished, and its work was reviewed ${ago(agent.reviewed)}.`
        : `${who} finished, with nothing left to review.`;
    default:
      return agent.liveness === 'idle'
        ? `${who} is there, but nothing has changed for a while.`
        : `${who} is at work${last ? `; the last change was ${ago(last)}` : ''}.`;
  }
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
  const files = review?.files ?? [];
  const base = review?.base ?? ws?.base ?? null;
  const attention = attentionOf(ctx, path);
  const stale = workspaceStale(wt, ws);
  const words = wt.prunable ? 'Missing' : stateWords(agent, attention).long;
  const where = wt.branch ?? (wt.head ? `detached at ${shortSha(wt.head)}` : 'bare');
  const counts = ws?.ahead !== null && ws?.ahead !== undefined ? `${ws.ahead} ahead, ${ws.behind ?? 0} behind` : null;

  // The diff of one changed file, since the base (or as it is, untracked),
  // with the others to step through.
  const openFile = (i: number) => specs[i] && ctx.openDiff(specs[i], specs);

  // The one thing to do next, chosen by the state; the rest is behind •••.
  const terminal = (primary: boolean) => (
    <button
      className={`btn small ${primary ? 'primary' : ''}`}
      disabled={missing}
      data-tip={agent ? 'Bring forward the Ghostty tab its agent runs in' : 'Open a Ghostty tab in its folder'}
      onClick={() => void openTerminal(ctx, wt)}
    >
      <SquareTerminal size={13} /> Open in Ghostty
    </button>
  );
  const mark = (reviewed: boolean) => (
    <button className="btn small" disabled={ctx.busy} onClick={() => void markReviewed(ctx, wt, reviewed)}>
      {reviewed ? (
        <>
          <CheckCheck size={13} /> Mark reviewed
        </>
      ) : (
        <>
          <Undo2 size={13} /> Put back in review
        </>
      )}
    </button>
  );
  let actions: ReactNode = null;
  if (missing) actions = null;
  // Nothing to review (or the changes could not be read): the terminal is
  // the way on, not a button that cannot be pressed.
  else if (attention === 'review' && (files.length > 0 || (!review && !error)))
    actions = (
      <>
        <button className="btn small primary" disabled={!files.length} data-tip="Open the first changed file's diff" onClick={() => openFile(0)}>
          <Eye size={13} /> Review changes
        </button>
        {canMarkReviewed(agent) && mark(true)}
      </>
    );
  else if (!agent && attention === 'none')
    actions = (
      <>
        <button className="btn small primary" disabled={wt.current} data-tip={wt.current ? 'Open in this tab' : undefined} onClick={() => void ctx.openRepo(path)}>
          <ExternalLink size={13} /> Open in tab
        </button>
        {terminal(false)}
      </>
    );
  else
    actions = (
      <>
        {terminal(true)}
        {(attention === 'trouble' || attention === 'review') && canMarkReviewed(agent) && mark(true)}
        {agent?.reviewed ? mark(false) : null}
      </>
    );

  return (
    <div className="detail ws-panel" data-workspace={path} data-attention={attention}>
      <div className="ws-status">
        <span className="ws-pill" data-attention={attention} data-tip={agent?.reason}>
          <span className={`ws-dot ws-${wt.prunable ? 'unknown' : agent?.liveness ?? ctx.queue.find((q) => q.path === path)?.liveness ?? 'none'}`} />
          {words}
        </span>
        {stale !== null && (
          <span className="chip inactive">
            <Clock size={11} />
            {staleTip(stale, 'No changes')}
          </span>
        )}
        <span className="spacer" />
        <span className="ws-where" data-tip={base && counts ? `${where}: ${counts} ${base}` : where}>
          {where}
          {counts && <span className="dim"> · {counts}</span>}
        </span>
        {pr && (
          <button className={`chip pr-chip ci-${pr.ci}`} data-tip={`#${pr.number} ${pr.title}\n${ciLabel[pr.ci]}`} onClick={() => ctx.openPr(pr.number)}>
            <CiIcon state={pr.ci} size={12} />#{pr.number}
          </button>
        )}
      </div>
      <div className="ws-heading">
        <h2 className="commit-subject">{agent?.task ?? baseName(path)}</h2>
        <p className="ws-summary">{wt.prunable ? "The workspace's folder is missing. Prune it, or discard it." : summary(agent, attention, ws)}</p>
        {ws?.opState && (
          <p className="ws-op">
            {OP_LABEL[ws.opState] ?? ws.opState} is in progress there{ws.conflicted ? ` (${plural(ws.conflicted, 'conflicted file')})` : ''}.
          </p>
        )}
        {agent && agent.problems.length > 0 && !agent.unreadable && (
          <p className="ws-problems">Left out of the agent record: {agent.problems.join('; ')}.</p>
        )}
      </div>
      <div className="ws-actions">
        {actions}
        <button
          className="btn small ws-more"
          aria-label="More workspace actions"
          data-tip="Merge, pull request, discard and more"
          onClick={(e) => ctx.menu(e, workspaceItems(ctx, wt, true))}
        >
          <MoreHorizontal size={14} />
        </button>
      </div>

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
          {review &&
            files.map((f, i) => {
              const open = () => openFile(i);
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

      <details className="ws-details">
        <summary>{agent ? 'Session details' : 'Details'}</summary>
        <dl className="meta">
          <dt>Path</dt>
          <dd>
            <button className="link mono ws-path" data-tip="Copy path" onClick={() => ctx.copy(path, 'Path')}>
              {path} <Copy size={11} />
            </button>
          </dd>
          <dt>Base</dt>
          <dd>{base ?? <span className="dim">none</span>}</dd>
          {unpushed > 0 && (
            <>
              <dt>Unpushed</dt>
              <dd>
                {plural(unpushed, 'commit')} not on {ref!.upstream}
              </dd>
            </>
          )}
          <dt>Uncommitted</dt>
          <dd>
            {ws?.pending ? (
              <span className="dim">reading…</span>
            ) : ws?.changed === null || ws?.changed === undefined ? (
              <span className="dim">unknown{ws?.error ? `: ${ws.error}` : ''}</span>
            ) : ws.changed ? (
              plural(ws.changed, 'file')
            ) : (
              'none'
            )}
          </dd>
          <dt>Last activity</dt>
          <dd>{ws?.lastActivity ? `${ago(ws.lastActivity)} (${formatDate(ws.lastActivity)})` : <span className="dim">unknown</span>}</dd>
          {agent && (
            <>
              <dt>Agent</dt>
              <dd>{agent.name ?? <span className="dim">not named</span>}</dd>
              <dt>Trellis says</dt>
              <dd>{agent.reason}</dd>
            </>
          )}
          {agent && !agent.unreadable && (
            <>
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
            </>
          )}
          {agent?.unreadable && agent.problems.length > 0 && (
            <>
              <dt>Problems</dt>
              <dd>{agent.problems.join('; ')}</dd>
            </>
          )}
        </dl>
      </details>
    </div>
  );
}
