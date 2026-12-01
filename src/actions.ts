// User-facing actions: prompts and confirmations in front of core operations.
import { pickDirectory, core } from './api.ts';
import type { FileStatus, RefInfo, Row, Stash, Worktree } from './types.ts';
import type { Ctx, MenuItem } from './ui.tsx';
import { baseName, shortSha } from './ui.tsx';

const sep: MenuItem = { separator: true };

export async function checkoutRef(ctx: Ctx, ref: RefInfo) {
  if (ref.kind === 'head') {
    if (ref.current) return;
    if (ref.worktree) {
      ctx.toast(`${ref.short} is checked out in the worktree at ${ref.worktree}. Open that worktree instead.`, 'error');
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
  } else if (res.error) ctx.toast(res.error, 'error');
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
    const dirty = ctx.snap.files.length > 0;
    const ok = await ctx.ask({
      title: `Hard reset ${branch} to ${shortSha(sha)}?`,
      message: dirty
        ? 'Your uncommitted changes will be permanently discarded. The branch move itself can be undone, the discarded changes cannot.'
        : 'The branch and working tree move to this commit. You can undo this.',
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

export async function stashChanges(ctx: Ctx) {
  if (!ctx.snap.files.length) {
    ctx.toast('There are no changes to stash');
    return;
  }
  const a = await ctx.ask({
    title: 'Stash changes',
    message: 'Saves all uncommitted changes, including untracked files, and cleans the working tree.',
    fields: [{ name: 'message', label: 'Message', optional: true, placeholder: 'Optional description' }],
    confirmLabel: 'Stash',
  });
  if (a) await ctx.op('stashPush', { message: a.message });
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

export async function push(ctx: Ctx, force = false) {
  if (force) {
    const ok = await ctx.ask({
      title: `Force push ${ctx.snap.branch}?`,
      message: 'This overwrites the remote branch (with lease: it fails if someone else pushed since your last fetch). It cannot be undone from here.',
      confirmLabel: 'Force push',
      danger: true,
    });
    if (!ok) return;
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
    if (!a) return;
    remote = String(a.remote);
  }
  await ctx.op('push', { force, remote });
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

export async function removeWorktree(ctx: Ctx, wt: Worktree) {
  const ok = await ctx.ask({
    title: `Remove worktree ${baseName(wt.path)}?`,
    message: `${wt.path} is deleted from disk. Its branch is kept.`,
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) return;
  const res = await ctx.op('worktreeRemove', { path: wt.path }, { quiet: true });
  if (res.ok) return;
  if (res.error?.includes('--force') || res.error?.includes('modified or untracked')) {
    const force = await ctx.ask({
      title: 'Worktree has uncommitted changes',
      message: 'Removing it permanently discards those changes.',
      confirmLabel: 'Remove and discard',
      danger: true,
    });
    if (force) await ctx.op('worktreeRemove', { path: wt.path, force: true });
  } else if (res.error) ctx.toast(res.error, 'error');
}

export async function discardFiles(ctx: Ctx, files: FileStatus[]) {
  const label = files.length === 1 ? files[0].path : `${files.length} files`;
  const ok = await ctx.ask({
    title: `Discard changes to ${label}?`,
    message: 'This cannot be undone.',
    confirmLabel: 'Discard',
    danger: true,
  });
  if (!ok) return;
  await ctx.op('discard', {
    tracked: files.filter((f) => !f.untracked).map((f) => f.path),
    untracked: files.filter((f) => f.untracked).map((f) => f.path),
  });
}

export async function discardAll(ctx: Ctx) {
  const ok = await ctx.ask({
    title: 'Discard all changes?',
    message: 'Every staged, unstaged and untracked change is permanently removed. This cannot be undone.',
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
    danger: sides[side].deletes,
    onClick: () => void takeSide(ctx, file.path, side, sides[side].label, sides[side].deletes),
  });
  return [
    { label: 'Resolve conflicts…', onClick: () => ctx.openConflict(file.path) },
    sep,
    item('ours'),
    item('theirs'),
    sep,
    { label: 'Copy path', onClick: () => ctx.copy(file.path, 'Path') },
  ];
}

export function reveal(ctx: Ctx, path: string) {
  core('reveal', { path }).catch((e) => ctx.toast(String(e.message ?? e), 'error'));
}

// ---- context menus ----------------------------------------------------------

export function branchMenu(ctx: Ctx, ref: RefInfo): MenuItem[] {
  const current = ctx.snap.branch;
  const items: MenuItem[] = [
    { label: `Checkout ${ref.short}`, disabled: ref.current, onClick: () => checkoutRef(ctx, ref) },
  ];
  if (!ref.current && current) {
    items.push(
      { label: `Merge ${ref.short} into ${current}`, onClick: () => ctx.op('merge', { ref: ref.short }) },
      { label: `Rebase ${current} onto ${ref.short}`, onClick: () => ctx.op('rebase', { onto: ref.short }) },
    );
  }
  items.push(sep, { label: 'Create branch here…', onClick: () => createBranch(ctx, ref.sha) });
  if (ref.kind === 'head') {
    items.push(
      { label: 'Rename…', onClick: () => renameBranch(ctx, ref) },
      { label: 'Delete…', danger: true, disabled: ref.current, onClick: () => deleteBranch(ctx, ref) },
    );
  }
  if (ref.kind === 'tag') {
    items.push({
      label: 'Delete tag',
      danger: true,
      onClick: () => ctx.op('deleteTag', { name: ref.short }),
    });
  }
  items.push(sep, { label: 'Copy name', onClick: () => ctx.copy(ref.short, 'Name') });
  return items;
}

export function stashMenu(ctx: Ctx, stash: Stash): MenuItem[] {
  return [
    { label: 'Apply stash', onClick: () => ctx.op('stashApply', { sha: stash.sha }) },
    { label: 'Pop stash', onClick: () => ctx.op('stashPop', { sha: stash.sha }) },
    sep,
    { label: 'Drop stash…', danger: true, onClick: () => dropStash(ctx, stash) },
  ];
}

export function commitMenu(ctx: Ctx, row: Row): MenuItem[] {
  if (row.kind === 'wip') {
    return [
      { label: 'Stage all changes', onClick: () => ctx.op('stage') },
      { label: 'Stash changes…', onClick: () => stashChanges(ctx) },
      sep,
      { label: 'Discard all changes…', danger: true, onClick: () => discardAll(ctx) },
    ];
  }
  if (row.kind === 'stash') {
    const stash = ctx.snap.stashes.find((s) => s.sha === row.id);
    return stash ? stashMenu(ctx, stash) : [];
  }
  const sha = row.id;
  const branch = ctx.snap.branch ?? 'HEAD';
  const isHead = sha === ctx.snap.head;
  return [
    { label: 'Checkout this commit', disabled: isHead, onClick: () => ctx.op('checkoutCommit', { sha }) },
    { label: 'Create branch here…', onClick: () => createBranch(ctx, sha) },
    { label: 'Create tag here…', onClick: () => createTag(ctx, sha) },
    sep,
    { label: 'Cherry-pick commit', disabled: isHead, onClick: () => ctx.op('cherryPick', { sha }) },
    { label: 'Revert commit', onClick: () => ctx.op('revert', { sha }) },
    sep,
    { label: `Reset ${branch} to here (soft: keep changes staged)`, disabled: isHead, onClick: () => resetTo(ctx, sha, 'soft') },
    { label: `Reset ${branch} to here (mixed: keep changes unstaged)`, disabled: isHead, onClick: () => resetTo(ctx, sha, 'mixed') },
    { label: `Reset ${branch} to here (hard: discard changes)…`, danger: true, onClick: () => resetTo(ctx, sha, 'hard') },
    sep,
    { label: 'Copy commit hash', onClick: () => ctx.copy(sha, 'Commit hash') },
    { label: 'Copy commit message', onClick: () => ctx.copy(row.subject, 'Message') },
  ];
}

export function worktreeMenu(ctx: Ctx, wt: Worktree): MenuItem[] {
  return [
    { label: 'Open this worktree', disabled: wt.current || wt.prunable, onClick: () => ctx.openRepo(wt.path) },
    { label: 'Show in file manager', disabled: wt.prunable, onClick: () => reveal(ctx, wt.path) },
    { label: 'Copy path', onClick: () => ctx.copy(wt.path, 'Path') },
    sep,
    { label: 'Remove worktree…', danger: true, disabled: wt.main || wt.current, onClick: () => removeWorktree(ctx, wt) },
    { label: 'Prune missing worktrees', onClick: () => ctx.op('worktreePrune') },
  ];
}
