// Agent workspaces: worktrees an agent works in, with what Trellis knows
// about each, and the actions to start, review, land or discard one.
import { Fragment, createElement, useEffect, useSyncExternalStore } from 'react';
import {
  CheckCheck,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  SquareTerminal,
  Trash2,
  Undo2,
} from 'lucide-react';
import { core, wakeAttention } from './api.ts';
import { Roll } from './motion.tsx';
import { reveal } from './actions.ts';
import { createPullRequest, prForRef } from './pulls.ts';
import type { Agent, AttentionBucket, PullRequest, Queued, RefInfo, WorkspaceLoss, WorkspaceState, Worktree } from './types.ts';
import type { Ctx, MenuItem, ToastMessage } from './ui.tsx';
import { baseName, plural } from './ui.tsx';

/** Selection key of a workspace (the detail panel shows it). */
export const wsKey = (path: string) => `ws:${path}`;
export const wsPath = (selected: string | null) => (selected?.startsWith('ws:') ? selected.slice(3) : null);

/** Errors the core starts with when discarding needs another yes. */
const AGENT_RUNNING = 'An agent is still running in this workspace: ';
const MORE_TO_LOSE = 'The workspace changed since you confirmed: ';

export const LIVENESS_LABEL: Record<string, string> = {
  live: 'Working',
  waiting: 'Needs you',
  idle: 'Idle',
  stale: 'Stale',
  done: 'Finished',
  failed: 'Failed',
  unknown: 'Unknown',
};

/** A workspace's state in words: `short` for a row in the queue, `long`
 *  for the status line of its panel. Said once, by one of these. */
export function stateWords(
  agent: Pick<Agent, 'liveness'> & Partial<Pick<Agent, 'reviewed' | 'unreadable'>> | null | undefined,
  bucket: AttentionBucket,
): { short: string; long: string } {
  const same = (words: string) => ({ short: words, long: words });
  switch (bucket) {
    case 'needs-you':
      return same('Needs you');
    case 'review':
      return { short: 'Review', long: 'Ready to review' };
    case 'trouble':
      if (agent?.unreadable) return { short: 'Unreadable', long: 'Agent record unreadable' };
      if (agent?.liveness === 'failed') return same('Failed');
      if (agent?.liveness === 'unknown') return { short: 'Unknown', long: 'Unknown state' };
      return { short: 'Stopped', long: 'Stopped without finishing' };
    case 'quiet':
      return same(agent?.reviewed ? 'Reviewed' : 'Finished');
    case 'working':
      return same(LIVENESS_LABEL[agent?.liveness ?? 'live'] ?? 'Working');
    default:
      return same(agent ? LIVENESS_LABEL[agent.liveness] ?? 'Unknown' : 'No agent');
  }
}

/** The attention queue, most urgent first. */
export const ATTENTION_ORDER: AttentionBucket[] = ['needs-you', 'review', 'trouble', 'working', 'quiet', 'none'];

/** Whether the agent is still there (working, idle or waiting for input). */
export const agentPresent = (agent: Agent | null | undefined) =>
  agent?.liveness === 'live' || agent?.liveness === 'idle' || agent?.liveness === 'waiting';

/** Whether the agent's session is over (finished, failed or crashed). */
export const agentFinished = (agent: Agent | null | undefined) =>
  agent?.liveness === 'done' || agent?.liveness === 'failed' || agent?.liveness === 'stale';

/** Whether its work can be marked reviewed (or already is). */
export const canMarkReviewed = (agent: Agent | null | undefined) =>
  !!agent && !agent.unreadable && (agentFinished(agent) || !!agent.reviewed);

/** Where a worktree stands in the attention queue: from its full reading,
 *  else from the queue across repositories, else nowhere. */
export function attentionOf(ctx: Ctx, path: string): AttentionBucket {
  const ws = stateOf(ctx, path);
  if (ws && !ws.pending) return ws.attention;
  return ctx.queue.find((q) => q.path === path)?.attention ?? ws?.attention ?? 'none';
}

/** The badges on a tab, one per group with anything in it: agents waiting
 *  for you (amber, as their dot), work ready to review, agents at work
 *  (green). Nothing when no agent is there. */
const BADGES: [AttentionBucket, string][] = [
  ['needs-you', 'waiting for you'],
  ['review', 'ready to review'],
  ['working', 'working'],
];

/** The same groups in words, for a list of repositories: `1 waiting for you`. */
export function attentionWords(items: Queued[]): { bucket: AttentionBucket; text: string }[] {
  return BADGES.map(([bucket, words]) => ({ bucket, text: `${items.filter((q) => q.attention === bucket).length} ${words}` })).filter(
    (b) => !b.text.startsWith('0 '),
  );
}

export function AttentionBadge({ items }: { items: Queued[] }) {
  const badges = BADGES.map(([bucket, words]) => [bucket, items.filter((q) => q.attention === bucket).length, words] as const).filter(([, n]) => n > 0);
  if (!badges.length) return null;
  return createElement(
    Fragment,
    null,
    ...badges.map(([bucket, n, words]) =>
      createElement('span', { key: bucket, className: `attn-badge ${bucket}`, 'data-tip': `Workspaces: ${n} ${words}`, 'aria-label': `${n} ${words}` }, createElement(Roll, { value: n })),
    ),
  );
}

/** A queue entry in words, for a notification. */
export function arrivalMessage(q: Queued): { title: string; detail: string } {
  const where = baseName(q.path);
  const who = q.agent ?? 'An agent';
  const task = q.task && q.task !== 'Claude Code session' ? q.task : null;
  const branch = q.branch ? ` on ${q.branch}` : '';
  return q.attention === 'needs-you'
    ? { title: `${who} is waiting for you in ${where}`, detail: `${task ? `${task}\n` : ''}Answer it where the agent runs.${branch ? ` Workspace${branch}.` : ''}` }
    : {
        title: `${where} is ready to review`,
        detail: `${who} finished${task ? `: ${task}` : ''}.\nReview its changes in the Workspaces section, then merge, open a pull request or discard it.`,
      };
}

export const STATUS_LABEL: Record<string, string> = {
  working: 'working',
  waiting: 'waiting for input',
  done: 'done',
  failed: 'failed',
};


/** Compact age: `now`, `5m`, `3h`, `2d`. */
export function age(seconds: number | null | undefined): string {
  if (!seconds) return '';
  const d = Math.max(0, Date.now() / 1000 - seconds);
  if (d < 60) return 'now';
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return `${Math.floor(d / 86400)}d`;
}

/** Days without any movement after which a worktree or a pull request is stale. */
export const STALE_DAYS = 14;

/** Whole days since `seconds`, when that makes it stale; null otherwise. */
export function staleDays(seconds: number | null | undefined): number | null {
  if (!seconds) return null;
  const days = Math.floor((Date.now() / 1000 - seconds) / 86400);
  return days >= STALE_DAYS ? days : null;
}

/** A pull request's `updatedAt` (ISO 8601) as `staleDays` reads it. */
export const prStaleDays = (updatedAt: string | null | undefined) => {
  const t = updatedAt ? Date.parse(updatedAt) : NaN;
  return Number.isFinite(t) ? staleDays(t / 1000) : null;
};

/** How long, in words, for a tooltip: `No changes for 23 days`. ("Stale" is
 *  taken: it is what a crashed agent is called.) */
export const staleTip = (days: number, what: string) => `${what} for ${plural(days, 'day')}`;

/** Days a workspace has sat without changes, when that makes it stale: not
 *  the main worktree (the repository itself), nor one an agent is at. */
export const workspaceStale = (wt: Worktree, ws: WorkspaceState | undefined) =>
  wt.main || agentPresent(ws?.agent) ? null : staleDays(ws?.lastActivity);

/** Age in words: `just now`, `5 minutes ago`. */
export function ago(seconds: number | null | undefined): string {
  if (!seconds) return 'unknown';
  const d = Math.max(0, Date.now() / 1000 - seconds);
  if (d < 60) return 'just now';
  if (d < 3600) return `${plural(Math.floor(d / 60), 'minute')} ago`;
  if (d < 86400) return `${plural(Math.floor(d / 3600), 'hour')} ago`;
  return `${plural(Math.floor(d / 86400), 'day')} ago`;
}

/** `just now`, `5m ago`: short, for a row. */
const since = (seconds: number) => {
  const a = age(seconds);
  return a === 'now' ? 'just now' : `${a} ago`;
};

/** What a workspace has to show for itself: `2 commits, 3 uncommitted`;
 *  null while unknown. */
function progressWords(ws: WorkspaceState | undefined): string | null {
  if (!ws || ws.pending || (ws.ahead === null && ws.changed === null)) return null;
  const parts = [];
  if (ws.ahead) parts.push(plural(ws.ahead, 'commit'));
  if (ws.changed) parts.push(`${ws.changed} uncommitted`);
  return parts.length ? parts.join(', ') : null;
}

/** An agent's row in the queue, after its state word: who, then one short
 *  sentence on what it means. `claude-code · asked 5m ago`. */
export function queueLine(wt: Worktree, ws: WorkspaceState | undefined, name: string, agent: Agent | null, bucket: AttentionBucket): string {
  const last = ws?.lastActivity ?? agent?.written ?? null;
  const progress = progressWords(ws);
  let what: string | null = null;
  if (wt.prunable) what = 'its folder is missing';
  else if (ws?.opState) what = `${ws.opState} in progress`;
  else if (bucket === 'needs-you') {
    const asked = agent?.written ?? last;
    what = asked ? `asked ${since(asked)}` : 'waiting for your answer';
  } else if (bucket === 'review') what = progress ?? (agent?.ended ? `finished ${since(agent.ended)}` : null);
  else if (bucket === 'trouble') {
    if (agent?.unreadable) what = 'its record can’t be read';
    else if (agent?.liveness === 'failed') what = agent.ended ? `ended ${since(agent.ended)}` : null;
    else what = last ? `last seen ${since(last)}` : null;
  } else if (bucket === 'working') {
    if (agent?.liveness === 'idle') what = last ? `last active ${since(last)}` : null;
    else what = progress ?? (agent?.started ? `started ${since(agent.started)}` : null);
  } else if (bucket === 'quiet') what = agent?.reviewed ? `reviewed ${since(agent.reviewed)}` : 'nothing left to review';
  return what ? `${name} · ${what}` : name;
}

export function stateOf(ctx: Ctx, path: string): WorkspaceState | undefined {
  return ctx.workspaces?.list.find((w) => w.path === path);
}

/** The local branch checked out in a workspace. */
export function branchRef(ctx: Ctx, ws: { branch: string | null }): RefInfo | undefined {
  return ws.branch ? ctx.snap.refs.find((r) => r.kind === 'head' && r.short === ws.branch) : undefined;
}

export function workspacePr(ctx: Ctx, ws: { branch: string | null }): PullRequest | undefined {
  return prForRef(ctx, branchRef(ctx, ws));
}

/** Creates a worktree on a new branch for an agent, then shows its path. */
export async function newWorkspace(ctx: Ctx) {
  const { snap } = ctx;
  const heads = snap.refs.filter((r) => r.kind === 'head');
  const remotes = snap.refs.filter((r) => r.kind === 'remote');
  const fallback = ctx.workspaces?.defaultBranch ?? snap.branch;
  const start = heads.some((r) => r.short === fallback) || remotes.some((r) => r.short === fallback) ? fallback! : 'HEAD';
  const main = snap.worktrees.find((w) => w.main);
  const a = await ctx.ask({
    title: 'New agent workspace',
    message: 'A new worktree on a new branch, for an agent to work in. Trellis gives you its folder; it does not start the agent.',
    fields: [
      { name: 'branch', label: 'New branch', placeholder: 'agent/short-task-name' },
      {
        name: 'start',
        label: 'Start from',
        type: 'select',
        value: start,
        options: [
          { value: 'HEAD', label: `HEAD (${snap.branch ?? `detached ${snap.head?.slice(0, 7) ?? ''}`})` },
          ...heads.map((r) => ({ value: r.short, label: r.short })),
          ...remotes.map((r) => ({ value: r.short, label: r.short })),
        ],
      },
      {
        name: 'path',
        label: 'Folder',
        optional: true,
        placeholder: main ? `Beside ${baseName(main.path)}: ${baseName(main.path)}-<branch>` : 'Beside the repository',
      },
    ],
    confirmLabel: 'Create workspace',
  });
  if (!a) return;
  const res = await ctx.op('workspaceCreate', {
    branch: String(a.branch).trim(),
    startPoint: a.start === 'HEAD' ? undefined : a.start,
    path: String(a.path).trim() || undefined,
  });
  const path = typeof res.data?.path === 'string' ? res.data.path : null;
  if (!res.ok || !path) return;
  ctx.select(wsKey(path));
  void ctx.loadWorkspaces(true);
  wakeAttention();
  await ctx.ask({
    title: 'Workspace ready',
    message: createElement(
      'div',
      { className: 'ws-ready' },
      createElement('p', null, `Start your agent in this folder (branch ${String(a.branch).trim()}):`),
      createElement('code', { className: 'ws-path-box', 'data-ws-path': path }, path),
      createElement(
        'div',
        { className: 'ws-ready-actions' },
        createElement('button', { type: 'button', className: 'btn small', onClick: () => ctx.copy(path, 'Path') }, 'Copy path'),
        createElement(
          'button',
          { type: 'button', className: 'btn small', onClick: () => ctx.copy(`cd ${shellQuote(path)}`, 'Command') },
          'Copy cd command',
        ),
      ),
    ),
    confirmLabel: 'Done',
  });
}

/** Single-quotes a path for a POSIX shell. */
export const shellQuote = (s: string) => (/^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Merges a workspace's branch into the checked-out branch, through the
 *  ordinary (undoable) merge. */
export async function mergeWorkspace(ctx: Ctx, wt: Worktree) {
  const current = ctx.snap.branch;
  const ws = stateOf(ctx, wt.path);
  if (!current) {
    ctx.toast({ title: `Can't merge workspace ${baseName(wt.path)}`, detail: 'HEAD is detached here. Check out the branch to merge into first.' }, 'error');
    return;
  }
  const what = wt.branch ?? wt.head?.slice(0, 7);
  if (!what) return;
  const notes: string[] = [];
  if (ws?.changed) notes.push(`Its ${plural(ws.changed, 'uncommitted file')} ${ws.changed === 1 ? 'is' : 'are'} not included: only commits are merged.`);
  if (agentPresent(ws?.agent))
    notes.push('The agent is still there; anything it commits later is not included.');
  const finished = agentFinished(ws?.agent) && !ws?.agent?.reviewed;
  if (finished) notes.push('Its work leaves the review queue.');
  const ok = await ctx.ask({
    title: `Merge ${what} into ${current}?`,
    message: [`Merges the workspace's commits into ${current}. You can undo this.`, ...notes].join('\n\n'),
    confirmLabel: 'Merge',
  });
  if (!ok) return;
  // The full ref name, so a tag with the branch's name is never taken instead.
  const res = await ctx.op('merge', { ref: wt.branch ? `refs/heads/${wt.branch}` : wt.head });
  // Merged: the agent's finished work has been dealt with.
  // (Refused, quietly, if the agent went back to work meanwhile.)
  if (res.ok && finished) await markReviewed(ctx, wt, true, true);
  else if (res.ok) wakeAttention();
}

/** Takes a finished agent's work out of the review queue, or puts it back. */
export async function markReviewed(ctx: Ctx, wt: Worktree, reviewed: boolean, quiet = false) {
  // Only the record changes: no need to read the repository again.
  const res = await ctx.op('workspaceReviewed', { path: wt.path, reviewed }, { quiet, refresh: false });
  if (!res.ok) return;
  void ctx.loadWorkspaces(true);
  wakeAttention();
}

/** Pushes a workspace's branch from the workspace itself; returns the remote. */
async function pushWorkspace(ctx: Ctx, wt: Worktree): Promise<string | null> {
  const { remotes } = ctx.snap;
  if (!remotes.length) {
    ctx.toast({ title: `Can't push ${wt.branch ?? 'the workspace'}: this repository has no remotes`, detail: 'Add one in the Remotes section first.' }, 'error');
    return null;
  }
  const ref = branchRef(ctx, wt);
  const tracked = ref?.upstream && remotes.filter((r) => ref.upstream!.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  let remote = tracked || (remotes.includes('origin') ? 'origin' : remotes[0]);
  if (!tracked && remotes.length > 1) {
    const a = await ctx.ask({
      title: `Publish ${wt.branch}`,
      fields: [{ name: 'remote', label: 'Remote', type: 'select', value: remote, options: remotes.map((r) => ({ value: r, label: r })) }],
      confirmLabel: 'Push',
    });
    if (!a) return null;
    remote = String(a.remote);
  }
  const res = await ctx.op('push', { remote }, { root: wt.path });
  return res.ok ? remote : null;
}

/** Shows the workspace branch's pull request, or opens one (pushing first). */
export async function workspacePullRequest(ctx: Ctx, wt: Worktree) {
  const ref = branchRef(ctx, wt);
  if (!ref) {
    ctx.toast({ title: `Can't open a pull request for ${baseName(wt.path)}`, detail: 'The workspace is not on a branch (its HEAD is detached).' }, 'error');
    return;
  }
  const pr = prForRef(ctx, ref);
  if (pr) ctx.openPr(pr.number);
  else await createPullRequest(ctx, ref, () => pushWorkspace(ctx, wt));
}

/** Removes a workspace, optionally with its branch. Says exactly what is
 *  lost first, and asks again while an agent is still running there. */
export async function discardWorkspace(ctx: Ctx, wt: Worktree) {
  const name = baseName(wt.path);
  let loss: WorkspaceLoss;
  try {
    loss = await core<WorkspaceLoss>('workspaceLoss', { root: ctx.snap.repo.root, path: wt.path });
  } catch (e) {
    ctx.toast({ title: `Couldn't check what discarding ${name} would lose`, detail: (e as Error).message }, 'error');
    return;
  }
  if (loss.main || wt.current) {
    ctx.toast(
      {
        title: `Can't discard ${name}`,
        detail: loss.main ? 'It is the main worktree.' : 'It is open in this tab. Open the repository from another worktree to discard it.',
      },
      'error',
    );
    return;
  }
  const running = agentPresent(loss.agent);
  const lines: string[] = [];
  lines.push(
    loss.changed
      ? `Lost for good: ${plural(loss.changed, 'uncommitted file')}${loss.untracked ? ` (${loss.untracked} untracked)` : ''} in ${loss.path}, and any ignored files there. This cannot be undone.`
      : `The folder ${loss.path} is deleted, with any ignored files in it. It has no uncommitted changes.`,
  );
  if (loss.branch) {
    lines.push(
      loss.unmerged
        ? `The branch ${loss.branch} is kept unless you tick the box. It has ${plural(loss.unmerged, 'commit')} on no other branch: deleting it deletes ${loss.unmerged === 1 ? 'that commit' : 'those commits'} too. Undo brings the branch back.`
        : `The branch ${loss.branch} is kept unless you tick the box. All its commits are on other branches too. Undo brings it back.`,
    );
  } else if (loss.unmerged) {
    lines.push(`Lost: ${plural(loss.unmerged, 'commit')} made on its detached HEAD that no branch holds.`);
  }
  if (running) lines.push(`An agent is still running here (${loss.agent?.reason}) You will be asked again.`);
  const a = await ctx.ask({
    title: `Discard workspace ${name}?`,
    message: lines.join('\n\n'),
    fields: loss.branch
      ? [
          {
            name: 'deleteBranch',
            label: loss.unmerged
              ? `Also delete branch ${loss.branch} and its ${plural(loss.unmerged, 'unmerged commit')}`
              : `Also delete branch ${loss.branch}`,
            type: 'checkbox',
            value: false,
          },
        ]
      : [],
    confirmLabel: 'Discard workspace',
    danger: true,
  });
  if (!a) return;
  const deleteBranch = !!a.deleteBranch;
  const params = {
    path: loss.path,
    deleteBranch,
    expectChanged: loss.changed,
    expectCommits: deleteBranch || !loss.branch ? loss.unmerged : 0,
    agentRunning: false,
  };
  const again = async (reason: string) =>
    ctx.ask({
      title: `An agent is still running in ${name}`,
      message: `${reason}\n\nDiscarding now deletes its folder while it works. Its uncommitted work is lost for good.`,
      confirmLabel: 'Discard anyway',
      danger: true,
    });
  if (running) {
    if (!(await again(loss.agent?.reason ?? ''))) return;
    params.agentRunning = true;
  }
  let res = await ctx.op('workspaceDiscard', params, { quiet: true });
  if (!res.ok && res.error?.startsWith(AGENT_RUNNING)) {
    if (!(await again(res.error.slice(AGENT_RUNNING.length)))) return;
    res = await ctx.op('workspaceDiscard', { ...params, agentRunning: true }, { quiet: true });
  }
  if (!res.ok) {
    const error = res.error ?? 'Unknown error';
    ctx.toast(
      error.startsWith(MORE_TO_LOSE)
        ? { title: `Nothing was discarded: ${name} changed since you confirmed`, detail: `${error.slice(MORE_TO_LOSE.length)}\nLook again before discarding.` }
        : { title: `Couldn't discard workspace ${name}`, detail: error },
      'error',
    );
    return;
  }
  if (wsPath(ctx.selected) === wt.path) ctx.select(null);
  void ctx.loadWorkspaces(true);
  wakeAttention();
}

/** Brings forward the Ghostty tab the workspace's agent runs in (or one in
 *  its folder), or opens a new tab there. */
export async function openTerminal(ctx: Ctx, wt: Worktree) {
  try {
    const done = await core<{ how: 'focused' | 'opened'; title: string | null }>('openTerminal', {
      path: wt.path,
      // Only an agent still there: a finished or crashed one's process id may be another program's now.
      pid: agentPresent(stateOf(ctx, wt.path)?.agent) ? stateOf(ctx, wt.path)?.agent?.pid ?? null : null,
      others: ctx.snap.worktrees.map((w) => w.path),
    });
    // A focused tab is its own answer: Ghostty comes forward.
    if (done.how === 'opened') ctx.toast(`Opened a Ghostty tab in ${baseName(wt.path)}`);
  } catch (e) {
    ctx.toast((e as Error).message, 'error');
  }
}

/** A workspace's actions. `inPanel`: for the ••• button of its own panel,
 *  which is already the review, and where the graph is a step away. */
export function workspaceItems(ctx: Ctx, wt: Worktree, inPanel = false): MenuItem[] {
  const ws = stateOf(ctx, wt.path);
  const pr = workspacePr(ctx, wt);
  const current = ctx.snap.branch;
  const drawn = !!wt.head && ctx.snap.rows.some((r) => r.id === wt.head);
  const items: MenuItem[] = [
    ...(inPanel ? [] : [{ label: 'Review changes', icon: Eye, onClick: () => ctx.select(wsKey(wt.path)) }]),
    { label: 'Open in a tab', icon: ExternalLink, disabled: wt.current || wt.prunable, onClick: () => void ctx.openRepo(wt.path) },
    { label: 'Open in Ghostty', icon: SquareTerminal, disabled: wt.prunable, onClick: () => void openTerminal(ctx, wt) },
    ...(inPanel ? [{ label: 'Show in graph', icon: GitCommitHorizontal, disabled: !drawn, onClick: () => wt.head && ctx.showCommit(wt.head) }] : []),
    { label: 'Show in file manager', icon: FolderOpen, disabled: wt.prunable, onClick: () => reveal(ctx, wt.path) },
    { label: 'Copy path', icon: Copy, onClick: () => ctx.copy(wt.path, 'Path') },
    { separator: true },
    {
      label: current ? `Merge ${wt.branch ?? 'its HEAD'} into ${current}…` : 'Merge into the current branch…',
      icon: GitMerge,
      disabled: ctx.busy || wt.current || !current || !wt.head,
      onClick: () => void mergeWorkspace(ctx, wt),
    },
  ];
  if (ctx.prs?.repo && wt.branch && !wt.current) {
    items.push(
      pr
        ? { label: `Show pull request #${pr.number}`, icon: GitPullRequest, onClick: () => ctx.openPr(pr.number) }
        : { label: 'Create pull request…', icon: GitPullRequest, disabled: ctx.busy, onClick: () => void workspacePullRequest(ctx, wt) },
    );
  }
  if (ws?.agent && canMarkReviewed(ws.agent)) {
    items.push(
      ws.agent.reviewed
        ? { label: 'Put back in the review queue', icon: Undo2, onClick: () => void markReviewed(ctx, wt, false) }
        : { label: 'Mark as reviewed', icon: CheckCheck, onClick: () => void markReviewed(ctx, wt, true) },
    );
  }
  if (ws?.agent?.session) items.push({ label: 'Copy session id', icon: Copy, onClick: () => ctx.copy(ws.agent!.session!, 'Session id') });
  items.push(
    { separator: true },
    { label: 'Discard workspace…', icon: Trash2, danger: true, disabled: ctx.busy || wt.main || wt.current, onClick: () => void discardWorkspace(ctx, wt) },
  );
  return items;
}

// ---- connecting agents ------------------------------------------------------------

/** Whether an agent's hooks sign its sessions in (the core's `Setup`). */
export interface AgentSetup {
  /** Its id (`claude-code`, `codex`, …), as its records name it. */
  agent: string;
  /** What it is called on screen. */
  name: string;
  state: 'connected' | 'outdated' | 'none';
  /** The file the hooks are in, or would go in. */
  settings: string;
  /** Where the previous settings file is kept; null when the hooks have a file of their own. */
  backup: string | null;
  /** Why connecting can't work, when it can't. */
  problem: string | null;
  /** Whether the agent's settings folder is on this computer. */
  installed: boolean;
  /** What is still to do once it is connected. */
  note: string | null;
}

// One answer for every tab: the settings are the computer's, not a repository's.
let agentSetups: AgentSetup[] | null = null;
let loadingSetup: Promise<void> | null = null;
const setupListeners = new Set<() => void>();
const subscribeSetup = (listener: () => void) => {
  setupListeners.add(listener);
  return () => void setupListeners.delete(listener);
};
const currentSetups = () => agentSetups;
function setAgentSetups(next: AgentSetup[] | null) {
  agentSetups = next;
  setupListeners.forEach((l) => l());
}

/** Reads them again; callers at the same moment share one read. */
function loadAgentSetups(): Promise<void> {
  loadingSetup ??= core<AgentSetup[]>('agentSetup', {})
    .then(setAgentSetups)
    // Not knowing shows nothing: the menu says it is still reading them.
    .catch(() => undefined)
    .finally(() => (loadingSetup = null));
  return loadingSetup;
}

/** Every agent Trellis can connect, read again whenever a component using
 *  them appears: the settings may have changed outside Trellis. */
export function useAgentSetups(): AgentSetup[] | null {
  useEffect(() => void loadAgentSetups(), []);
  return useSyncExternalStore(subscribeSetup, currentSetups);
}

/** Reads them again, for a component that stays: on refresh, and whenever
 *  the window comes back (the settings may have changed meanwhile). */
export function useAgentSetupsLive(): AgentSetup[] | null {
  useEffect(() => {
    const again = () => void loadAgentSetups();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, []);
  return useAgentSetups();
}

export const refreshAgentSetups = () => loadAgentSetups();

/** `Connect` or, when Trellis's hooks are there but need repairing, `Reconnect`. */
export const connectVerb = (setup: AgentSetup | null) => (setup?.state === 'outdated' ? 'Reconnect' : 'Connect');

/** One menu item per agent: connect, reconnect or disconnect it. Agents
 *  used on this computer come first. */
export function agentItems(ctx: Ctx, setups: AgentSetup[] | null): MenuItem[] {
  if (!setups) return [{ label: 'Reading agents…', disabled: true }];
  const used = (s: AgentSetup) => s.installed || s.state !== 'none';
  return [...setups.filter(used), ...setups.filter((s) => !used(s))].map((s) =>
    s.state === 'connected'
      ? { label: `Disconnect ${s.name}…`, onClick: () => void disconnectAgent(ctx, s) }
      : { label: `${connectVerb(s)} ${s.name}…`, hint: used(s) ? undefined : 'not set up here', onClick: () => void connectAgent(ctx, s) },
  );
}

const para = (...children: unknown[]) => createElement('p', null, ...(children as string[]));
const path = (text: string) => createElement('code', { className: 'ws-inline-path' }, text);

/** Changes the connection through the core and says how it went. */
async function applySetup(ctx: Ctx, cmd: 'agentConnect' | 'agentDisconnect', setup: AgentSetup, done: ToastMessage) {
  try {
    const next = await core<AgentSetup>(cmd, { agent: setup.agent });
    setAgentSetups((agentSetups ?? [setup]).map((s) => (s.agent === next.agent ? next : s)));
    ctx.toast(done);
  } catch (e) {
    ctx.toast((e as Error).message, 'error');
  }
}

/** `setup` as it is now: the settings may have changed since the menu was built. */
async function freshSetup(setup: AgentSetup): Promise<AgentSetup> {
  await loadAgentSetups();
  return agentSetups?.find((s) => s.agent === setup.agent) ?? setup;
}

/** Puts Trellis's hooks in an agent's settings, after saying exactly what that does. */
export async function connectAgent(ctx: Ctx, menuSetup: AgentSetup) {
  const setup = await freshSetup(menuSetup);
  const { name } = setup;
  if (setup.problem) {
    await ctx.ask({ title: `${name} can’t be connected`, message: setup.problem, confirmLabel: 'OK' });
    return;
  }
  const verb = connectVerb(setup);
  const a = await ctx.ask({
    title: `${verb} ${name}`,
    message: createElement(
      'div',
      { className: 'ws-connect-text' },
      para(`Every ${name} session will sign in to the worktree it works in, so it shows up under Workspaces with what it is doing: working, waiting for you, or gone.`),
      setup.backup
        ? para('Trellis adds its hooks to ', path(setup.settings), ' and keeps the previous file as ', path(setup.backup), '. Nothing else in it changes.')
        : para('Trellis puts its hooks in a file of their own, ', path(setup.settings), '. Nothing else changes.'),
      setup.state === 'outdated' ? para('The Trellis hooks already there are replaced: they are an older kind, incomplete, or run a copy of Trellis that is gone.') : null,
      para(
        'The hooks write a small record in the repository’s .git folder: the session, its process, whether it is working or waiting, and the first line of your latest prompt as its task. Nothing leaves this computer.',
      ),
      setup.note ? para(setup.note) : null,
      para('New sessions sign in from now on. One that is already running may need a restart.'),
    ),
    confirmLabel: verb,
  });
  if (!a) return;
  const done = `${name} is connected`;
  await applySetup(ctx, 'agentConnect', setup, setup.note ? { title: done, detail: setup.note } : `${done}. New sessions will show up under Workspaces.`);
}

export async function disconnectAgent(ctx: Ctx, menuSetup: AgentSetup) {
  const setup = await freshSetup(menuSetup);
  const { name } = setup;
  const a = await ctx.ask({
    title: `Disconnect ${name}?`,
    message: createElement(
      'div',
      { className: 'ws-connect-text' },
      setup.backup
        ? para('Trellis’s hooks are removed from ', path(setup.settings), '. Nothing else in it changes, and the previous file is kept as a backup.')
        : para('Trellis’s hook file, ', path(setup.settings), ', is removed.'),
      para('Sessions stop signing in. A session that is running now keeps its record until it ends.'),
    ),
    confirmLabel: 'Disconnect',
    danger: true,
  });
  if (a) await applySetup(ctx, 'agentDisconnect', setup, `${name} is disconnected.`);
}
