// Words for notifications: what an operation did, or what failed, named with
// the branches, commits and files it was about. The core's own message wins
// when it gives one (it knows things the UI doesn't, such as which upstream
// was pushed to); these fill in for every operation that gives none, and
// title every failure, with git's own words underneath.
import type { Snapshot } from './types.ts';
import { shortSha } from './ui.tsx';

export interface OpWords {
  /** Past tense, for a success; `null`: no notice, either because the core
   *  always words it, or because the result is plain to see where it happened. */
  done: string | null;
  /** For a failure: "Couldn't …". */
  failed: string;
  /** For a stop on conflicts: "Merging … stopped on conflicts". */
  conflict?: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const short = (v: unknown) => str(v).replace(/^refs\/(heads|remotes|tags)\//, '');
const sha7 = (v: unknown) => shortSha(str(v));
const quote = (s: string, max = 60) => `“${s.length > max ? `${s.slice(0, max - 1)}…` : s}”`;

function files(p: Record<string, unknown>, all = 'all changes'): string {
  // Most operations name their files `paths`; a discard, `tracked` and `untracked`.
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const paths = [...list(p.paths), ...list(p.tracked), ...list(p.untracked)];
  if (!paths.length) return all;
  return paths.length === 1 ? paths[0] : `${paths.length} files`;
}

/** What `op` with `params` does, in words, for the repository in `snap`. */
export function describeOp(op: string, p: Record<string, unknown>, snap: Snapshot | null): OpWords {
  const branch = snap?.branch ?? (snap?.head ? `detached HEAD (${snap.head.slice(0, 7)})` : 'HEAD');
  const stash = (sha: unknown) => {
    const s = snap?.stashes.find((x) => x.sha === sha);
    return s ? `stash ${quote(s.message)}` : sha ? 'the stash' : 'the latest stash';
  };
  const running = snap?.opState ?? 'operation';
  const w = (done: string | null, failed: string): OpWords => ({ done, failed });
  const stops = (words: OpWords, doing: string): OpWords => ({ ...words, conflict: `${doing} stopped on conflicts` });
  switch (op) {
    case 'undo':
      return w(null, `Couldn't undo ${snap?.journal.undo ? quote(snap.journal.undo) : 'the last action'}`);
    case 'redo':
      return w(null, `Couldn't redo ${snap?.journal.redo ? quote(snap.journal.redo) : 'the last undone action'}`);
    case 'stage':
      return w(null, `Couldn't stage ${files(p)}`);
    case 'unstage':
      return w(null, `Couldn't unstage ${files(p)}`);
    case 'discard':
      return w(`Discarded changes to ${files(p, 'the files')}`, `Couldn't discard changes to ${files(p, 'the files')}`);
    case 'discardAll':
      return w('Discarded all uncommitted changes', "Couldn't discard all uncommitted changes");
    case 'applyLines':
      return w(null, "Couldn't apply the selected lines");
    case 'resolveConflict':
      return w(null, `Couldn't save the resolution of ${str(p.path)}`);
    case 'takeSide':
      return w(
        `Resolved ${str(p.path)} with ${p.side === 'ours' ? 'our' : 'their'} version`,
        `Couldn't resolve ${str(p.path)}`,
      );
    case 'commit': {
      const subject = str(p.message).split('\n')[0].trim();
      return p.amend
        ? w(`Amended the last commit on ${branch}: ${quote(subject)}`, `Couldn't amend the last commit on ${branch}`)
        : w(`Committed to ${branch}: ${quote(subject)}`, `Couldn't commit to ${branch}`);
    }
    case 'restoreFile':
      return w(null, `Couldn't restore ${str(p.path)}`);
    case 'ignore':
      return w(null, `Couldn't ignore ${files(p, 'the files')}`);
    case 'untrack':
      return w(null, `Couldn't stop tracking ${files(p, 'the files')}`);
    case 'checkout':
      return w(`Checked out ${short(p.ref)}`, `Couldn't check out ${short(p.ref)}`);
    case 'checkoutCommit':
      return w(`Checked out commit ${sha7(p.sha)} (detached HEAD)`, `Couldn't check out commit ${sha7(p.sha)}`);
    case 'checkoutRemote':
      return w(`Checked out ${str(p.local)} from ${short(p.ref)}`, `Couldn't check out ${short(p.ref)} as ${str(p.local)}`);
    case 'createBranch': {
      const at = p.startPoint ? ` at ${sha7(p.startPoint)}` : '';
      return w(
        `Created branch ${str(p.name)}${at}${p.checkout ? ' and checked it out' : ''}`,
        `Couldn't create branch ${str(p.name)}${at}`,
      );
    }
    case 'deleteBranch':
      return w(`Deleted branch ${str(p.name)}`, `Couldn't delete branch ${str(p.name)}`);
    case 'renameBranch':
      return w(`Renamed branch ${str(p.name)} to ${str(p.to)}`, `Couldn't rename branch ${str(p.name)} to ${str(p.to)}`);
    case 'merge': {
      const what = short(p.ref) || sha7(p.ref);
      return stops(w(`Merged ${what} into ${branch}`, `Couldn't merge ${what} into ${branch}`), `Merging ${what} into ${branch}`);
    }
    case 'rebase':
      return stops(
        w(`Rebased ${branch} onto ${short(p.onto)}`, `Couldn't rebase ${branch} onto ${short(p.onto)}`),
        `Rebasing ${branch} onto ${short(p.onto)}`,
      );
    case 'cherryPick':
      return stops(
        w(`Cherry-picked ${sha7(p.sha)} onto ${branch}`, `Couldn't cherry-pick ${sha7(p.sha)} onto ${branch}`),
        `Cherry-picking ${sha7(p.sha)} onto ${branch}`,
      );
    case 'revert':
      return stops(w(`Reverted ${sha7(p.sha)} on ${branch}`, `Couldn't revert ${sha7(p.sha)} on ${branch}`), `Reverting ${sha7(p.sha)} on ${branch}`);
    case 'reset':
      return w(`Reset ${branch} to ${sha7(p.sha)} (${str(p.mode)})`, `Couldn't reset ${branch} to ${sha7(p.sha)}`);
    case 'continue':
      return stops(w(`Finished the ${running}`, `Couldn't continue the ${running}`), `The ${running}`);
    case 'abort':
      return w(`Aborted the ${running}; ${branch} is back where it was`, `Couldn't abort the ${running}`);
    case 'fetch':
      return w(
        `Fetched ${snap && snap.remotes.length === 1 ? snap.remotes[0] : 'all remotes'}`,
        `Couldn't fetch ${snap && snap.remotes.length === 1 ? snap.remotes[0] : 'from the remotes'}`,
      );
    case 'fetchRemote':
      return w(null, `Couldn't fetch ${str(p.remote)}`);
    case 'pull':
      return stops(w(null, `Couldn't pull into ${branch}`), `Pulling into ${branch}`);
    case 'push': {
      const to = p.remote ? ` to ${str(p.remote)}` : snap?.upstream ? ` to ${snap.upstream}` : '';
      return w(null, `Couldn't ${p.force ? 'force-push' : 'push'} ${branch}${to}`);
    }
    case 'remoteAdd':
      return w(null, `Couldn't add remote ${str(p.name)}`);
    case 'remoteRename':
      return w(`Renamed remote ${str(p.name)} to ${str(p.to)}`, `Couldn't rename remote ${str(p.name)}`);
    case 'remoteRemove':
      return w(null, `Couldn't remove remote ${str(p.name)}`);
    case 'remoteSetUrl':
      return w(`Changed the URL of ${str(p.name)} to ${str(p.url)}`, `Couldn't change the URL of ${str(p.name)}`);
    case 'setUpstream':
      return w(`${str(p.branch)} now tracks ${short(p.upstream)}`, `Couldn't make ${str(p.branch)} track ${short(p.upstream)}`);
    case 'unsetUpstream':
      return w(`${str(p.branch)} no longer tracks a remote branch`, `Couldn't stop ${str(p.branch)} tracking its upstream`);
    case 'pushTag':
      return w(null, `Couldn't push tag ${str(p.tag)} to ${str(p.remote)}`);
    case 'deleteRemoteBranch':
      return w(null, `Couldn't delete ${str(p.branch)} from ${str(p.remote)}`);
    case 'deleteRemoteTag':
      return w(null, `Couldn't delete tag ${str(p.tag)} from ${str(p.remote)}`);
    case 'stashPush': {
      const what = files(p, 'all uncommitted changes');
      return w(`Stashed ${what}${p.message ? ` as ${quote(str(p.message))}` : ''}`, `Couldn't stash ${what}`);
    }
    case 'stashApply':
      return stops(w(`Applied ${stash(p.sha)}; it is kept`, `Couldn't apply ${stash(p.sha)}`), `Applying ${stash(p.sha)}`);
    case 'stashPop':
      return stops(w(`Applied and removed ${stash(p.sha)}`, `Couldn't pop ${stash(p.sha)}`), `Popping ${stash(p.sha)}`);
    case 'stashApplyFile':
      return w(null, `Couldn't apply ${str(p.path)} from ${stash(p.sha)}`);
    case 'stashDrop':
      return w(`Dropped ${stash(p.sha)}`, `Couldn't drop ${stash(p.sha)}`);
    case 'createTag':
      return w(`Created tag ${str(p.name)} at ${sha7(p.sha)}`, `Couldn't create tag ${str(p.name)}`);
    case 'deleteTag':
      return w(`Deleted tag ${str(p.name)}`, `Couldn't delete tag ${str(p.name)}`);
    case 'worktreeAdd': {
      const b = str(p.branch) || str(p.newBranch);
      return w(`Added a worktree for ${b} at ${str(p.path)}`, `Couldn't add a worktree for ${b}`);
    }
    case 'worktreeRemove':
      return w(`Removed the worktree at ${str(p.path)}`, `Couldn't remove the worktree at ${str(p.path)}`);
    case 'worktreePrune':
      return w('Pruned worktrees whose folders are gone', "Couldn't prune worktrees");
    case 'workspaceCreate':
      return w(null, `Couldn't create a workspace on ${str(p.branch)}`);
    case 'workspaceDiscard':
      return w(null, `Couldn't discard the workspace at ${str(p.path)}`);
    case 'workspaceReviewed':
      return w(null, `Couldn't mark the workspace at ${str(p.path)} as reviewed`);
    default:
      return w(null, `Couldn't ${op.replace(/([A-Z])/g, ' $1').toLowerCase()}`);
  }
}
