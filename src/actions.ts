// User-facing actions: prompts and confirmations in front of core operations.
import {
  Archive,
  ArchiveRestore,
  Cherry,
  Cloud,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  FileCheck,
  GitBranchPlus,
  GitCompareArrows,
  GitMerge,
  GitPullRequest,
  Hash,
  Link,
  LogIn,
  MessageSquareText,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Tag,
  Trash2,
  Undo2,
} from 'lucide-react';
import { pickDirectory, core } from './api.ts';
import { isHidden, isSoloed, toggleHidden, toggleSolo } from './filter.ts';
import { createPullRequest, prForRef } from './pulls.ts';
import type { FileStatus, RefInfo, Row, Stash } from './types.ts';
import type { CoAuthor, Ctx, MenuItem, OpResult } from './ui.tsx';
import { baseName, shortSha } from './ui.tsx';

const sep: MenuItem = { separator: true };

export async function checkoutRef(ctx: Ctx, ref: RefInfo) {
  if (ref.kind === 'head') {
    if (ref.current) return;
    if (ref.worktree) {
      ctx.toast(
        { title: `Can't check out ${ref.short} here`, detail: `It is checked out in the worktree at ${ref.worktree}. Open that worktree instead.` },
        'error',
      );
      return;
    }
    await ctx.op('checkout', { ref: ref.short });
  } else if (ref.kind === 'remote') {
    const local = ref.remote ? ref.short.slice(ref.remote.length + 1) : ref.short;
    await ctx.op('checkoutRemote', { ref: ref.short, local });
  } else {
    await ctx.op('checkoutCommit', { sha: ref.sha });
  }
}

export async function createBranch(ctx: Ctx, sha?: string) {
  const a = await ctx.ask({
    title: sha ? `Create branch at ${shortSha(sha)}` : 'Create branch',
    fields: [
      { name: 'name', label: 'Branch name', placeholder: 'feature/my-change' },
      { name: 'checkout', label: 'Check out the new branch', type: 'checkbox', value: true },
    ],
    confirmLabel: 'Create branch',
  });
  if (a) await ctx.op('createBranch', { name: a.name, startPoint: sha, checkout: a.checkout });
}

export async function deleteBranch(ctx: Ctx, ref: RefInfo) {
  const ok = await ctx.ask({
    title: `Delete branch ${ref.short}?`,
    message: 'The branch is removed locally. You can undo this.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  const res = await ctx.op('deleteBranch', { name: ref.short }, { quiet: true });
  if (res.ok) return;
  if (res.error?.includes('not fully merged')) {
    const force = await ctx.ask({
      title: `${ref.short} is not fully merged`,
      message: 'It has commits that are not on any other branch. Delete it anyway?',
      confirmLabel: 'Delete anyway',
      danger: true,
    });
    if (force) await ctx.op('deleteBranch', { name: ref.short, force: true });
  } else if (res.error) ctx.toast({ title: res.failed!, detail: res.error }, 'error');
}

export async function renameBranch(ctx: Ctx, ref: RefInfo) {
  const a = await ctx.ask({
    title: `Rename ${ref.short}`,
    fields: [{ name: 'to', label: 'New name', value: ref.short }],
    confirmLabel: 'Rename',
  });
  if (a && a.to !== ref.short) await ctx.op('renameBranch', { name: ref.short, to: a.to });
}

export async function resetTo(ctx: Ctx, sha: string, mode: 'soft' | 'mixed' | 'hard') {
  const branch = ctx.snap.branch ?? 'HEAD';
  if (mode === 'hard') {
    // Untracked files are left alone, as git's own hard reset does.
    const dirty = ctx.snap.files.some((f) => !f.untracked);
    const ok = await ctx.ask({
      title: `Hard reset ${branch} to ${shortSha(sha)}?`,
      message: !dirty
        ? 'The branch and working tree move to this commit. You can undo this.'
        : keptAsideBlocker(ctx)
          ? `Your uncommitted changes will be permanently discarded: they cannot be kept for undo ${keptAsideBlocker(ctx)}.`
          : 'Your uncommitted changes are discarded too. You can undo this, which brings them back.',
      confirmLabel: 'Hard reset',
      danger: true,
    });
    if (!ok) return;
  }
  await ctx.op('reset', { sha, mode });
}

export async function createTag(ctx: Ctx, sha: string) {
  const a = await ctx.ask({
    title: `Create tag at ${shortSha(sha)}`,
    fields: [
      { name: 'name', label: 'Tag name', placeholder: 'v1.0.0' },
      { name: 'message', label: 'Message (makes an annotated tag)', optional: true },
    ],
    confirmLabel: 'Create tag',
  });
  if (a) await ctx.op('createTag', { name: a.name, sha, message: a.message });
}

/** The paths to hand git for `files`. Unstaging a staged rename needs its
 *  old path too; staging or stashing it must not name the old path, which
 *  no longer exists. */
export const filePaths = (files: FileStatus[], unstage = false) => [
  ...new Set(files.flatMap((f) => (unstage && f.orig ? [f.path, f.orig] : [f.path]))),
];

/** The start of a core error: what would be overwritten can't be kept for undo. */
const CANNOT_KEEP = "Can't keep these changes for undo: ";

/** Runs an action that keeps what it overwrites for undo. When that can't be
 *  kept, asks before doing it permanently. */
export async function keepingUndo(ctx: Ctx, op: string, params: Record<string, unknown>, what: string): Promise<OpResult> {
  const res = await ctx.op(op, params, { quiet: true });
  if (res.ok || !res.error?.startsWith(CANNOT_KEEP)) {
    if (res.error) ctx.toast({ title: res.failed!, detail: res.error }, 'error');
    return res;
  }
  const ok = await ctx.ask({
    title: `${what} without undo?`,
    message: `Trellis can't keep a copy to undo this: ${res.error.slice(CANNOT_KEEP.length)}. Going ahead is permanent.`,
    confirmLabel: 'Go ahead',
    danger: true,
  });
  if (!ok) return { ok: false };
  return ctx.op(op, { ...params, permanent: true });
}

const countFiles = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

/** Stashes every change, or only `files`. */
export async function stashChanges(ctx: Ctx, files?: FileStatus[]) {
  if (!ctx.snap.files.length) {
    ctx.toast({ title: 'Nothing to stash', detail: `There are no uncommitted changes on ${ctx.snap.branch ?? 'HEAD'}.` });
    return;
  }
  const some = files?.filter((f) => !f.conflicted);
  const partial = !!some && some.length < ctx.snap.files.length;
  if (some && !some.length) {
    ctx.toast({ title: "Can't stash conflicted files", detail: 'Resolve the conflicts first, then stash.' }, 'error');
    return;
  }
  const a = await ctx.ask({
    title: partial ? (some.length === 1 ? `Stash ${some[0].path}` : `Stash ${countFiles(some.length)}`) : 'Stash changes',
    message: partial
      ? some.length === 1
        ? 'Saves this file\'s changes, staged and unstaged, and removes them from the working tree. Other files are left as they are.'
        : `Saves the changes to ${some.length <= 4 ? some.map((f) => f.path).join(', ') : `these ${some.length} files`} and removes them from the working tree. Other files are left as they are.`
      : 'Saves all uncommitted changes, including untracked files, and cleans the working tree.',
    fields: [{ name: 'message', label: 'Message', optional: true, placeholder: 'Optional description' }],
    confirmLabel: 'Stash',
  });
  if (a) await ctx.op('stashPush', { message: a.message, ...(partial ? { paths: filePaths(some) } : {}) });
}

/** Applies one file's changes from a stash; the stash is kept. */
export async function applyStashFile(ctx: Ctx, stash: Stash, path: string) {
  await ctx.op('stashApplyFile', { sha: stash.sha, path });
}

export async function dropStash(ctx: Ctx, stash: Stash) {
  const ok = await ctx.ask({
    title: 'Drop this stash?',
    message: stash.message,
    confirmLabel: 'Drop stash',
    danger: true,
  });
  if (ok) await ctx.op('stashDrop', { sha: stash.sha });
}

/** Pushes the checked-out branch. Returns the remote it went to, or null
 *  when it was cancelled or failed. */
export async function push(ctx: Ctx, force = false): Promise<string | null> {
  if (force) {
    const ok = await ctx.ask({
      title: `Force push ${ctx.snap.branch}?`,
      message: 'This overwrites the remote branch (with lease: it fails if someone else pushed since your last fetch). It cannot be undone from here.',
      confirmLabel: 'Force push',
      danger: true,
    });
    if (!ok) return null;
  }
  let remote: string | undefined;
  if (!ctx.snap.upstream && ctx.snap.remotes.length > 1) {
    const a = await ctx.ask({
      title: `Publish ${ctx.snap.branch}`,
      fields: [
        {
          name: 'remote',
          label: 'Remote',
          type: 'select',
          value: ctx.snap.remotes.includes('origin') ? 'origin' : ctx.snap.remotes[0],
          options: ctx.snap.remotes.map((r) => ({ value: r, label: r })),
        },
      ],
      confirmLabel: 'Push',
    });
    if (!a) return null;
    remote = String(a.remote);
  }
  const res = await ctx.op('push', { force, remote });
  if (!res.ok) return null;
  const { upstream, remotes } = ctx.snap;
  const tracked = upstream && remotes.filter((r) => upstream.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  return tracked || remote || (remotes.includes('origin') ? 'origin' : remotes[0]) || null;
}

export async function addWorktree(ctx: Ctx) {
  const parent = await pickDirectory('Choose the folder that will contain the new worktree');
  if (!parent) return;
  const a = await ctx.ask({
    title: 'Add worktree',
    message: `Created inside ${parent}`,
    fields: [
      { name: 'branch', label: 'Branch (existing, or a new name)', placeholder: 'feature/my-change' },
      { name: 'folder', label: 'Folder name', optional: true, placeholder: 'Defaults to repo-branch' },
    ],
    confirmLabel: 'Add worktree',
  });
  if (!a) return;
  const branch = String(a.branch).trim();
  const folder =
    String(a.folder).trim() || `${ctx.snap.repo.name}-${branch.replace(/[^\w.-]+/g, '-')}`;
  const path = `${parent.replace(/\/+$/, '')}/${folder}`;
  const exists = ctx.snap.refs.some((r) => r.kind === 'head' && r.short === branch);
  await ctx.op('worktreeAdd', exists ? { path, branch } : { path, newBranch: branch });
}

/** Discards the unstaged changes of `files` (staged changes are kept). */
export async function discardFiles(ctx: Ctx, files: FileStatus[]) {
  const label = files.length === 1 ? files[0].path : countFiles(files.length);
  const ok = await ctx.ask({
    title: `Discard changes to ${label}?`,
    message: files.some((f) => f.untracked)
      ? 'Unstaged changes are removed, and untracked files deleted. You can undo this.'
      : 'Unstaged changes are removed from the working tree. You can undo this.',
    confirmLabel: 'Discard',
    danger: true,
  });
  if (!ok) return;
  await keepingUndo(
    ctx,
    'discard',
    {
      tracked: files.filter((f) => !f.untracked).map((f) => f.path),
      untracked: files.filter((f) => f.untracked).map((f) => f.path),
    },
    'Discard',
  );
}

/** Why uncommitted changes cannot be kept aside for undo (git cannot stash
 *  them), or null when they can. */
function keptAsideBlocker(ctx: Ctx): string | null {
  if (!ctx.snap.head) return 'before the first commit';
  if (ctx.snap.opState) return 'while a merge or rebase is in progress';
  if (ctx.snap.files.some((f) => f.conflicted)) return 'while files are conflicted';
  return null;
}

export async function discardAll(ctx: Ctx) {
  const why = keptAsideBlocker(ctx);
  const ok = await ctx.ask({
    title: 'Discard all changes?',
    message: why
      ? `Every staged, unstaged and untracked change is permanently removed. This cannot be undone ${why}.`
      : 'Every staged, unstaged and untracked change is removed. You can undo this.',
    confirmLabel: 'Discard all',
    danger: true,
  });
  if (ok) await ctx.op('discardAll');
}

/** Labels for the two sides of a conflicted file, and whether taking a side
 *  deletes it (that side removed the file). */
export function conflictSides(ctx: Ctx, file: FileStatus) {
  const sides = ctx.snap.conflictSides ?? { ours: 'current version', theirs: 'incoming version' };
  return {
    ours: { label: sides.ours, deletes: file.x === 'D' },
    theirs: { label: sides.theirs, deletes: file.y === 'D' },
  };
}

export async function takeSide(ctx: Ctx, path: string, side: 'ours' | 'theirs', label: string, deletes: boolean) {
  if (deletes) {
    const ok = await ctx.ask({
      title: `Delete ${path}?`,
      message: `${label} deleted this file. Taking that side removes it.`,
      confirmLabel: 'Delete file',
      danger: true,
    });
    if (!ok) return false;
  }
  return (await ctx.op('takeSide', { path, side })).ok;
}

export function conflictMenu(ctx: Ctx, file: FileStatus): MenuItem[] {
  const sides = conflictSides(ctx, file);
  const item = (side: 'ours' | 'theirs') => ({
    label: `Take ${sides[side].label} (whole file${sides[side].deletes ? ': deletes it' : ''})`,
    icon: FileCheck,
    danger: sides[side].deletes,
    onClick: () => void takeSide(ctx, file.path, side, sides[side].label, sides[side].deletes),
  });
  return [
    { label: 'Resolve conflicts…', icon: GitMerge, onClick: () => ctx.openConflict(file.path) },
    sep,
    item('ours'),
    item('theirs'),
    sep,
    { label: 'Copy path', icon: Copy, onClick: () => ctx.copy(file.path, 'Path') },
  ];
}

// ---- remotes -------------------------------------------------------------------

interface RemoteUrls {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

/** A remote branch's name on its remote. The remote comes from the ref's
 *  `remote` field: remote names may contain slashes themselves. */
export function remoteBranch(ref: RefInfo): { remote: string; branch: string } | null {
  if (ref.kind !== 'remote' || !ref.remote || !ref.short.startsWith(`${ref.remote}/`)) return null;
  return { remote: ref.remote, branch: ref.short.slice(ref.remote.length + 1) };
}

export async function addRemote(ctx: Ctx) {
  const a = await ctx.ask({
    title: 'Add remote',
    fields: [
      { name: 'name', label: 'Name', placeholder: 'upstream' },
      { name: 'url', label: 'URL', placeholder: 'git@example.com:team/project.git' },
      { name: 'fetch', label: 'Fetch it now', type: 'checkbox', value: true },
    ],
    confirmLabel: 'Add remote',
  });
  if (!a) return;
  const res = await ctx.op('remoteAdd', { name: a.name, url: a.url });
  if (res.ok && a.fetch) await ctx.op('fetchRemote', { remote: String(a.name).trim() });
}

export async function editRemoteUrl(ctx: Ctx, remote: string) {
  const urls = await core<RemoteUrls[]>('remotes', { root: ctx.snap.repo.root }).catch(() => []);
  const current = urls.find((r) => r.name === remote);
  const a = await ctx.ask({
    title: `Edit URL of ${remote}`,
    message: current && current.pushUrl !== current.fetchUrl ? `Pushes go to ${current.pushUrl}.` : undefined,
    fields: [{ name: 'url', label: 'URL', value: current?.fetchUrl ?? '' }],
    confirmLabel: 'Save',
  });
  if (a && a.url !== current?.fetchUrl) await ctx.op('remoteSetUrl', { name: remote, url: a.url });
}

export async function renameRemote(ctx: Ctx, remote: string) {
  const a = await ctx.ask({
    title: `Rename remote ${remote}`,
    fields: [{ name: 'to', label: 'New name', value: remote }],
    confirmLabel: 'Rename',
  });
  if (a && a.to !== remote) await ctx.op('remoteRename', { name: remote, to: a.to });
}

export async function removeRemote(ctx: Ctx, remote: string) {
  const ok = await ctx.ask({
    title: `Remove remote ${remote}?`,
    message: `Its remote-tracking branches are deleted from this repository. Nothing on ${remote} itself changes.`,
    confirmLabel: 'Remove remote',
    danger: true,
  });
  if (ok) await ctx.op('remoteRemove', { name: remote });
}

export async function deleteRemoteBranch(ctx: Ctx, ref: RefInfo) {
  const target = remoteBranch(ref);
  if (!target) return;
  const ok = await ctx.ask({
    title: `Delete ${target.branch} from ${target.remote}?`,
    message: `This deletes the branch refs/heads/${target.branch} on the remote "${target.remote}" for everyone who uses it. It cannot be undone from here.`,
    confirmLabel: `Delete from ${target.remote}`,
    danger: true,
  });
  if (ok) await ctx.op('deleteRemoteBranch', target);
}

/** Asks which remote to use when there is more than one. */
async function pickRemote(ctx: Ctx, title: string, confirmLabel: string): Promise<string | null> {
  const { remotes } = ctx.snap;
  if (remotes.length === 0) {
    ctx.toast({ title: `Can't ${title[0].toLowerCase()}${title.slice(1)}: this repository has no remotes`, detail: 'Add one in the Remotes section first.' }, 'error');
    return null;
  }
  if (remotes.length === 1) return remotes[0];
  const a = await ctx.ask({
    title,
    fields: [
      {
        name: 'remote',
        label: 'Remote',
        type: 'select',
        value: remotes.includes('origin') ? 'origin' : remotes[0],
        options: remotes.map((r) => ({ value: r, label: r })),
      },
    ],
    confirmLabel,
  });
  return a ? String(a.remote) : null;
}

export async function pushTag(ctx: Ctx, ref: RefInfo) {
  const remote = await pickRemote(ctx, `Push tag ${ref.short}`, 'Push tag');
  if (remote) await ctx.op('pushTag', { remote, tag: ref.short });
}

export async function deleteRemoteTag(ctx: Ctx, ref: RefInfo) {
  const remote = await pickRemote(ctx, `Delete tag ${ref.short} from a remote`, 'Next');
  if (!remote) return;
  const ok = await ctx.ask({
    title: `Delete tag ${ref.short} from ${remote}?`,
    message: `This deletes refs/tags/${ref.short} on the remote "${remote}" for everyone who uses it. Your local tag is kept.`,
    confirmLabel: `Delete from ${remote}`,
    danger: true,
  });
  if (ok) await ctx.op('deleteRemoteTag', { remote, tag: ref.short });
}

export async function setUpstream(ctx: Ctx, ref: RefInfo) {
  const candidates = ctx.snap.refs.filter((r) => r.kind === 'remote');
  if (!candidates.length) {
    ctx.toast({ title: `Can't set an upstream for ${ref.short}`, detail: 'There are no remote branches to track. Fetch or push first.' }, 'error');
    return;
  }
  const same = candidates.find((r) => remoteBranch(r)?.branch === ref.short);
  const current = candidates.find((r) => r.short === ref.upstream);
  const a = await ctx.ask({
    title: `Set upstream of ${ref.short}`,
    message: 'Pull and push on this branch will use the branch you choose, and ahead/behind counts compare with it.',
    fields: [
      {
        name: 'upstream',
        label: 'Upstream branch',
        type: 'select',
        value: (current ?? same ?? candidates[0]).name,
        options: candidates.map((r) => ({ value: r.name, label: r.short })),
      },
    ],
    confirmLabel: 'Set upstream',
  });
  if (a) await ctx.op('setUpstream', { branch: ref.short, upstream: a.upstream });
}

export function remoteMenu(ctx: Ctx, remote: string): MenuItem[] {
  return [
    { label: `Fetch ${remote}`, icon: RefreshCw, onClick: () => ctx.op('fetchRemote', { remote }) },
    sep,
    { label: 'Edit URL…', icon: Link, onClick: () => editRemoteUrl(ctx, remote) },
    { label: 'Rename…', icon: Pencil, onClick: () => renameRemote(ctx, remote) },
    { label: 'Remove…', icon: Trash2, danger: true, onClick: () => removeRemote(ctx, remote) },
    sep,
    {
      label: isHidden(ctx.filter, `refs/remotes/${remote}/`) ? `Show ${remote} in graph` : `Hide ${remote} in graph`,
      icon: isHidden(ctx.filter, `refs/remotes/${remote}/`) ? Eye : EyeOff,
      onClick: () => ctx.setFilter(toggleHidden(ctx.filter, `refs/remotes/${remote}/`)),
    },
    { label: 'Copy name', icon: Copy, onClick: () => ctx.copy(remote, 'Name') },
  ];
}

export function reveal(ctx: Ctx, path: string) {
  core('reveal', { path }).catch((e) => ctx.toast({ title: `Couldn't show ${path} in the file manager`, detail: String(e.message ?? e) }, 'error'));
}

// ---- context menus ----------------------------------------------------------

export function branchMenu(ctx: Ctx, ref: RefInfo): MenuItem[] {
  const current = ctx.snap.branch;
  const items: MenuItem[] = [
    { label: `Check out ${ref.short}`, icon: LogIn, disabled: ref.current, onClick: () => checkoutRef(ctx, ref) },
  ];
  if (!ref.current && current) {
    items.push(
      // Full ref names, so a tag with the branch's name can never be taken instead.
      { label: `Merge ${ref.short} into ${current}`, icon: GitMerge, onClick: () => ctx.op('merge', { ref: ref.name }) },
      { label: `Rebase ${current} onto ${ref.short}`, icon: GitCompareArrows, onClick: () => ctx.op('rebase', { onto: ref.name }) },
    );
  }
  items.push(sep, { label: 'Create branch here…', icon: GitBranchPlus, onClick: () => createBranch(ctx, ref.sha) });
  if (ref.kind === 'head') {
    items.push(
      { label: 'Rename…', icon: Pencil, onClick: () => renameBranch(ctx, ref) },
      {
        label: 'Upstream',
        icon: Cloud,
        items: [
          { label: ref.upstream ? `Change upstream (${ref.upstream})…` : 'Set upstream…', onClick: () => setUpstream(ctx, ref) },
          { label: 'Unset upstream', disabled: !ref.upstream, onClick: () => ctx.op('unsetUpstream', { branch: ref.short }) },
        ],
      },
      { label: 'Delete…', icon: Trash2, danger: true, disabled: ref.current, onClick: () => deleteBranch(ctx, ref) },
    );
  }
  items.push(...remoteBranchItems(ctx, ref));
  if (ref.kind === 'tag') {
    const one = ctx.snap.remotes.length === 1 ? ctx.snap.remotes[0] : null;
    items.push(
      { label: one ? `Push tag to ${one}` : 'Push tag…', icon: Tag, disabled: !ctx.snap.remotes.length, onClick: () => pushTag(ctx, ref) },
      { label: 'Delete tag', icon: Trash2, danger: true, onClick: () => ctx.op('deleteTag', { name: ref.short }) },
      {
        label: one ? `Delete tag from ${one}…` : 'Delete tag from a remote…',
        icon: Trash2,
        danger: true,
        disabled: !ctx.snap.remotes.length,
        onClick: () => deleteRemoteTag(ctx, ref),
      },
    );
  }
  if (ctx.prs?.repo && ref.kind !== 'tag') {
    const pr = prForRef(ctx, ref);
    items.push(
      sep,
      pr
        ? { label: `Show pull request #${pr.number}`, icon: GitPullRequest, onClick: () => ctx.openPr(pr.number) }
        : { label: 'Create pull request…', icon: GitPullRequest, onClick: () => createPullRequest(ctx, ref) },
    );
  }
  items.push(sep, ...graphFilterItems(ctx, ref), sep, { label: 'Copy name', icon: Copy, onClick: () => ctx.copy(ref.short, 'Name') });
  return items;
}

/** The menu of a local branch shown as one badge with its remote copies on
 *  the same commit: the branch's own menu, then what only the remote copies
 *  offer (deleting them from their remote, hiding them in the graph). */
export function syncedBranchMenu(ctx: Ctx, local: RefInfo, synced: RefInfo[]): MenuItem[] {
  const items = branchMenu(ctx, local);
  for (const r of synced) {
    items.push(
      sep,
      { label: r.short, icon: Cloud, disabled: true },
      ...remoteBranchItems(ctx, r),
      ...graphFilterItems(ctx, r, true),
      { label: `Copy name ${r.short}`, icon: Copy, onClick: () => ctx.copy(r.short, 'Branch name') },
    );
  }
  return items;
}

/** What only a remote branch offers: tracking it, deleting it from its remote. */
function remoteBranchItems(ctx: Ctx, ref: RefInfo): MenuItem[] {
  const target = remoteBranch(ref);
  if (!target) return [];
  const items: MenuItem[] = [];
  const branch = ctx.snap.refs.find((r) => r.current);
  if (branch && branch.upstream !== ref.short) {
    items.push({
      label: `Set as upstream of ${branch.short}`,
      icon: Cloud,
      onClick: () => ctx.op('setUpstream', { branch: branch.short, upstream: ref.name }),
    });
  }
  items.push({ label: `Delete ${target.branch} from ${target.remote}…`, icon: Trash2, danger: true, onClick: () => deleteRemoteBranch(ctx, ref) });
  return items;
}

/** Hide / solo a ref in the graph (`named`: say which, in a menu about
 *  several). The checked-out branch is always shown. */
export function graphFilterItems(ctx: Ctx, ref: RefInfo, named = false): MenuItem[] {
  const { filter } = ctx;
  const hidden = isHidden(filter, ref.name);
  const soloed = isSoloed(filter, ref.name);
  const it = named ? ` ${ref.short}` : '';
  return [
    ref.current
      ? { label: 'Hide in graph (checked out: always shown)', icon: EyeOff, disabled: true }
      : {
          label: hidden ? `Show${it} in graph` : `Hide${it} in graph`,
          icon: hidden ? Eye : EyeOff,
          onClick: () => ctx.setFilter(toggleHidden(filter, ref.name)),
        },
    {
      label: soloed ? `Stop soloing${it}` : filter.solo.length ? `Add${it} to solo` : `Solo${it} (show only this)`,
      icon: Crosshair,
      onClick: () => ctx.setFilter(toggleSolo(filter, ref.name)),
    },
  ];
}

export function stashMenu(ctx: Ctx, stash: Stash): MenuItem[] {
  return [
    { label: 'Apply stash', icon: ArchiveRestore, onClick: () => ctx.op('stashApply', { sha: stash.sha }) },
    { label: 'Pop stash', icon: Archive, onClick: () => ctx.op('stashPop', { sha: stash.sha }) },
    sep,
    { label: 'Drop stash…', icon: Trash2, danger: true, onClick: () => dropStash(ctx, stash) },
  ];
}

export function commitMenu(ctx: Ctx, row: Row): MenuItem[] {
  if (row.kind === 'wip') {
    return [
      { label: 'Stage all changes', icon: Plus, onClick: () => ctx.op('stage') },
      { label: 'Stash changes…', icon: Archive, onClick: () => stashChanges(ctx) },
      sep,
      { label: 'Discard all changes…', icon: Trash2, danger: true, onClick: () => discardAll(ctx) },
    ];
  }
  if (row.kind === 'stash') {
    const stash = ctx.snap.stashes.find((s) => s.sha === row.id);
    return stash ? stashMenu(ctx, stash) : [];
  }
  const sha = row.id;
  const branch = ctx.snap.branch ?? 'HEAD';
  const isHead = sha === ctx.snap.head;
  const repo = ctx.prs?.repo;
  return [
    { label: 'Check out this commit', icon: LogIn, disabled: isHead, onClick: () => ctx.op('checkoutCommit', { sha }) },
    { label: 'Create branch here…', icon: GitBranchPlus, onClick: () => createBranch(ctx, sha) },
    { label: 'Create tag here…', icon: Tag, onClick: () => createTag(ctx, sha) },
    sep,
    { label: 'Cherry-pick commit', icon: Cherry, disabled: isHead, onClick: () => ctx.op('cherryPick', { sha }) },
    { label: 'Revert commit', icon: Undo2, onClick: () => ctx.op('revert', { sha }) },
    {
      label: `Reset ${branch} to here`,
      icon: RotateCcw,
      items: [
        { label: 'Soft', detail: 'Keep the changes, staged', disabled: isHead, onClick: () => resetTo(ctx, sha, 'soft') },
        { label: 'Mixed', detail: 'Keep the changes, unstaged', disabled: isHead, onClick: () => resetTo(ctx, sha, 'mixed') },
        { label: 'Hard…', detail: 'Discard the changes', danger: true, onClick: () => resetTo(ctx, sha, 'hard') },
      ],
    },
    sep,
    {
      label: 'Copy',
      icon: Copy,
      items: [
        { label: 'Commit hash', icon: Hash, onClick: () => ctx.copy(sha, 'Commit hash') },
        { label: 'Commit message', icon: MessageSquareText, onClick: () => ctx.copy(row.subject, 'Message') },
        // Only where the commit has a page: a GitHub repository.
        ...(repo ? [{ label: 'Link on GitHub', icon: Link, onClick: () => ctx.copy(`https://github.com/${repo}/commit/${sha}`, 'Link') }] : []),
      ],
    },
  ];
}

// ---- commit extras -------------------------------------------------------------

/** Adds ignore rules for untracked files: this file, its extension or its
 *  folder, in the shared `.gitignore` or this clone's `info/exclude`. */
export async function ignoreFiles(ctx: Ctx, files: FileStatus[]) {
  const one = files.length === 1 ? files[0].path : null;
  const name = one?.split('/').pop() ?? '';
  const ext = /.\.([^./]+)$/.exec(name)?.[1];
  const dir = one?.includes('/') ? one.slice(0, one.lastIndexOf('/')) : null;
  const scopes = one
    ? [
        { value: 'file', label: `This file (/${one})` },
        ...(ext ? [{ value: 'extension', label: `All .${ext} files (*.${ext})` }] : []),
        ...(dir ? [{ value: 'folder', label: `The folder ${dir}/ (/${dir}/)` }] : []),
      ]
    : [{ value: 'file', label: `These ${files.length} files` }];
  const a = await ctx.ask({
    title: one ? `Ignore ${one}` : `Ignore ${files.length} files`,
    fields: [
      ...(scopes.length > 1 ? [{ name: 'scope', label: 'Ignore', type: 'select' as const, value: 'file', options: scopes }] : []),
      {
        name: 'place',
        label: 'Add the rule to',
        type: 'select',
        value: 'gitignore',
        options: [
          { value: 'gitignore', label: '.gitignore (shared: committed with the project)' },
          { value: 'exclude', label: '.git/info/exclude (only this clone)' },
        ],
      },
    ],
    confirmLabel: 'Ignore',
  });
  if (!a) return;
  await ctx.op('ignore', { paths: files.map((f) => f.path), scope: a.scope ?? 'file', place: a.place });
}

/** Removes files from the index, keeping them on disk. */
export async function untrackFiles(ctx: Ctx, files: { path: string }[]) {
  const label = files.length === 1 ? files[0].path : `${files.length} files`;
  const a = await ctx.ask({
    title: `Stop tracking ${label}?`,
    message:
      'Git stops tracking the file and keeps it on your disk. Commit to record this: for others, pulling that commit deletes the file.',
    fields: [{ name: 'ignore', label: 'Also add it to .gitignore', type: 'checkbox', value: true }],
    confirmLabel: 'Stop tracking',
  });
  if (a) await ctx.op('untrack', { paths: files.map((f) => f.path), ignore: a.ignore });
}

/** Puts a file's content from a commit into the working tree (undoable). */
export async function restoreFile(ctx: Ctx, path: string, sha: string) {
  if (ctx.snap.files.some((f) => f.path === path)) {
    const ok = await ctx.ask({
      title: `Restore ${path} from ${shortSha(sha)}?`,
      message: 'The file has uncommitted changes; they are replaced by this version. You can undo this.',
      confirmLabel: 'Restore',
      danger: true,
    });
    if (!ok) return;
  }
  await keepingUndo(ctx, 'restoreFile', { path, sha }, 'Restore');
}

/** People who committed to the loaded history, newest first, one per address. */
export function knownAuthors(ctx: Ctx, except?: string | null): CoAuthor[] {
  const seen = new Set<string>(except ? [except.toLowerCase()] : []);
  const list: CoAuthor[] = [];
  for (const r of ctx.snap.rows) {
    const key = r.email.toLowerCase();
    if (r.kind !== 'commit' || !r.email || seen.has(key)) continue;
    seen.add(key);
    list.push({ name: r.author, email: r.email });
  }
  return list;
}

const parseCoAuthor = (text: string): CoAuthor | null => {
  const m = /^\s*([^<>]+?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(text);
  return m ? { name: m[1], email: m[2] } : null;
};

/** Picks co-authors from the history's authors, or by typing one in. */
export async function chooseCoAuthors(ctx: Ctx, current: CoAuthor[], me?: string | null): Promise<CoAuthor[] | null> {
  const people = knownAuthors(ctx, me);
  for (const c of current) if (!people.some((p) => p.email.toLowerCase() === c.email.toLowerCase())) people.unshift(c);
  const a = await ctx.ask({
    title: 'Co-authors',
    message: 'Each is credited with a Co-authored-by line at the end of the message.',
    fields: [
      {
        name: 'people',
        label: 'From this history',
        type: 'checklist',
        value: current.map((c) => c.email),
        options: people.map((p) => ({ value: p.email, label: p.name, detail: p.email })),
      },
      { name: 'other', label: 'Someone else', optional: true, placeholder: 'Name <email@example.com>' },
    ],
    confirmLabel: 'Done',
  });
  if (!a) return null;
  const picked = people.filter((p) => (a.people as string[]).includes(p.email));
  const other = String(a.other).trim();
  if (other) {
    const extra = parseCoAuthor(other);
    if (!extra) {
      ctx.toast({ title: `Couldn't add co-author "${other}"`, detail: 'Write it as Name <email@example.com>.' }, 'error');
      return picked;
    }
    if (!picked.some((p) => p.email.toLowerCase() === extra.email.toLowerCase())) picked.push(extra);
  }
  return picked;
}

// Commit message templates, kept by the app for every repository.
const TEMPLATES_KEY = 'trellis.templates';

export interface Template {
  name: string;
  text: string;
}

export function loadTemplates(): Template[] {
  try {
    const raw = JSON.parse(localStorage.getItem(TEMPLATES_KEY) ?? '[]');
    return Array.isArray(raw)
      ? raw.filter((t): t is Template => typeof t?.name === 'string' && typeof t?.text === 'string')
      : [];
  } catch {
    return [];
  }
}

function storeTemplates(list: Template[]) {
  try {
    localStorage.setItem(TEMPLATES_KEY, JSON.stringify(list));
  } catch {
    /* not remembered */
  }
}

export async function saveTemplate(ctx: Ctx, text: string) {
  const list = loadTemplates();
  const a = await ctx.ask({
    title: 'Save as template',
    message: 'Templates are available in every repository, from the commit button’s menu.',
    fields: [
      { name: 'name', label: 'Name', placeholder: 'Bug fix' },
      { name: 'text', label: 'Message', type: 'textarea', value: text },
    ],
    confirmLabel: 'Save template',
  });
  if (!a) return;
  const name = String(a.name).trim();
  storeTemplates([...list.filter((t) => t.name !== name), { name, text: String(a.text) }]);
  ctx.toast({ title: `Saved commit message template "${name}"`, detail: 'Pick it from the template menu under the message box.' });
}

export async function removeTemplates(ctx: Ctx) {
  const list = loadTemplates();
  const a = await ctx.ask({
    title: 'Remove templates',
    fields: [
      { name: 'names', label: 'Templates', type: 'checklist', options: list.map((t) => ({ value: t.name, label: t.name })) },
    ],
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!a) return;
  const gone = a.names as string[];
  storeTemplates(list.filter((t) => !gone.includes(t.name)));
}
