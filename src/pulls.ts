// Pull requests on GitHub: finding a branch's pull request, creating one,
// checking one out, and opening links in the browser.
import { core, inTauri } from './api.ts';
import { checkoutRef, push, remoteBranch } from './actions.ts';
import type { PullRequest, RefInfo } from './types.ts';
import type { Ctx } from './ui.tsx';
import { shortSha } from './ui.tsx';

/** Opens a web page: in the default browser from the app, a new tab otherwise. */
export function openLink(ctx: Ctx, url: string) {
  if (!inTauri) {
    window.open(url, '_blank', 'noopener');
    return;
  }
  core('openUrl', { url }).catch((e) => ctx.toast({ title: `Couldn't open ${url} in the browser`, detail: String(e.message ?? e) }, 'error'));
}

/** A remote-tracking name (`origin/feature/x`) split into remote and branch;
 *  remote names may contain slashes, so the longest known remote wins. */
function splitUpstream(ctx: Ctx, upstream: string): { remote: string; branch: string } | null {
  const remote = ctx.snap.remotes
    .filter((r) => upstream.startsWith(`${r}/`))
    .sort((a, b) => b.length - a.length)[0];
  return remote ? { remote, branch: upstream.slice(remote.length + 1) } : null;
}

/** Where a branch lives on GitHub: its remote and its name there. */
function headOf(ctx: Ctx, ref: RefInfo): { remote: string; branch: string } | null {
  if (ref.kind === 'remote') return remoteBranch(ref);
  if (ref.kind === 'head' && ref.upstream) return splitUpstream(ctx, ref.upstream);
  return null;
}

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The open pull request whose head is this branch (local or remote): same
 *  branch name, on the GitHub account its remote belongs to. A branch not
 *  pushed anywhere yet is matched against the base repository's own. */
export function prForRef(ctx: Ctx, ref: RefInfo | undefined): PullRequest | undefined {
  const info = ctx.prs;
  if (!ref || ref.kind === 'tag' || !info?.repo) return undefined;
  const head = headOf(ctx, ref);
  if (head) {
    const owner = info.owners[head.remote];
    return owner ? info.prs.find((p) => p.head === head.branch && same(p.headOwner, owner)) : undefined;
  }
  if (ref.kind !== 'head') return undefined;
  const baseOwner = info.repo.split('/')[0];
  return info.prs.find((p) => p.head === ref.short && same(p.headOwner, baseOwner));
}

/** The local remote that points at a pull request's head repository. */
function remoteOf(ctx: Ctx, pr: PullRequest): string | null {
  const owners = ctx.prs?.owners ?? {};
  const base = ctx.prs?.remote;
  // Prefer the base remote when it is the head repository too.
  if (base && same(owners[base], pr.headOwner)) return base;
  return Object.keys(owners).find((r) => same(owners[r], pr.headOwner)) ?? null;
}

export const ciLabel: Record<string, string> = {
  pass: 'Checks passed',
  fail: 'Checks failed',
  pending: 'Checks running',
  none: 'No checks',
};

export function checksSummary(pr: PullRequest): string {
  if (!pr.checks.length) return 'No checks';
  const count = (state: string) => pr.checks.filter((c) => c.state === state).length;
  const parts = [
    [count('fail'), 'failed'],
    [count('pending'), 'running'],
    [count('pass'), 'passed'],
    [count('skipped'), 'skipped'],
  ]
    .filter(([n]) => n)
    .map(([n, what]) => `${n} ${what}`);
  return `Checks: ${parts.join(', ')}`;
}

/** Checks out a pull request's branch: the local one tracking it, else a new
 *  one from the remote branch (fetched first if it isn't here yet). */
export async function checkoutPr(ctx: Ctx, pr: PullRequest) {
  const remote = remoteOf(ctx, pr);
  if (!remote) {
    ctx.toast(
      { title: `Can't check out pull request #${pr.number} here`, detail: `It comes from ${pr.headOwner}'s fork, which is not a remote here. Check it out with: gh pr checkout ${pr.number}` },
      'error',
    );
    return;
  }
  const tracking = `${remote}/${pr.head}`;
  const local = ctx.snap.refs.find((r) => r.kind === 'head' && (r.upstream === tracking || (!r.upstream && r.short === pr.head)));
  if (local) return checkoutRef(ctx, local);
  const remoteRef = ctx.snap.refs.find((r) => r.kind === 'remote' && r.short === tracking);
  if (remoteRef) return checkoutRef(ctx, remoteRef);
  const fetched = await ctx.op('fetchRemote', { remote });
  if (fetched.ok) await ctx.op('checkoutRemote', { ref: tracking, local: pr.head });
}

/** Opens a pull request for `ref` (default: the checked-out branch), pushing
 *  the current branch first when GitHub doesn't have all of it yet. A branch
 *  checked out elsewhere (a workspace) is pushed by `pushOther`, which
 *  returns the remote it went to. */
export async function createPullRequest(ctx: Ctx, ref?: RefInfo, pushOther?: () => Promise<string | null>) {
  const info = ctx.prs;
  if (!info?.repo || !info.remote) return;
  const branch = ref ?? ctx.snap.refs.find((r) => r.current);
  if (!branch || branch.kind === 'tag') {
    ctx.toast({ title: "Can't open a pull request", detail: 'HEAD is not on a branch. Check out a branch to open a pull request for it.' }, 'error');
    return;
  }
  const existing = prForRef(ctx, branch);
  if (existing) {
    ctx.openPr(existing.number);
    return;
  }
  const head = headOf(ctx, branch);
  const unpushed = branch.kind === 'head' && (!head || branch.ahead > 0);
  if (unpushed && !branch.current && !pushOther) {
    ctx.toast({ title: `Can't open a pull request for ${branch.short} yet`, detail: `It has commits GitHub doesn't have. Check it out and push it first.` }, 'error');
    return;
  }
  const bases = ctx.snap.refs
    .filter((r) => r.kind === 'remote' && r.remote === info.remote)
    .map((r) => r.short.slice(info.remote!.length + 1))
    .filter((b) => b !== 'HEAD' && b !== head?.branch);
  const fallback = info.defaultBranch ?? (bases.includes('main') ? 'main' : bases[0] ?? 'main');
  const subject = ctx.snap.rows.find((r) => r.id === branch.sha)?.subject ?? '';
  const name = head?.branch ?? branch.short;
  const a = await ctx.ask({
    title: `Pull request for ${name}`,
    message: `Opens a pull request on ${info.repo} to merge ${name} (${shortSha(branch.sha)}).${
      unpushed ? ` ${branch.short} is pushed first.` : ''
    }`,
    fields: [
      { name: 'title', label: 'Title', value: subject },
      { name: 'body', label: 'Description', type: 'textarea', optional: true, placeholder: 'What changes, and why' },
      bases.length
        ? {
            name: 'base',
            label: 'Merge into',
            type: 'select',
            value: bases.includes(fallback) ? fallback : bases[0],
            options: bases.map((b) => ({ value: b, label: `${info.remote}/${b}` })),
          }
        : { name: 'base', label: 'Merge into', value: fallback },
      { name: 'draft', label: 'Open as a draft', type: 'checkbox', value: false },
    ],
    confirmLabel: unpushed ? 'Push and open pull request' : 'Open pull request',
  });
  if (!a) return;
  let headRemote = head?.remote ?? null;
  if (unpushed) {
    headRemote = branch.current || !pushOther ? await push(ctx) : await pushOther();
    if (!headRemote) return;
  }
  try {
    const created = await core<{ url: string; number: number | null }>('createPullRequest', {
      root: ctx.snap.repo.root,
      head: name,
      headRemote,
      base: a.base,
      title: a.title,
      body: a.body,
      draft: a.draft,
    });
    ctx.toast({
      title: created.number ? `Opened pull request #${created.number}: ${a.title}` : `Opened a pull request: ${a.title}`,
      detail: `${branch.short} into ${a.base}${a.draft ? ' (draft)' : ''}\n${created.url}`,
    });
    await ctx.loadPrs(true);
    if (created.number) ctx.openPr(created.number);
  } catch (e) {
    ctx.toast({ title: `Couldn't open a pull request for ${branch.short}`, detail: (e as Error).message }, 'error');
  }
}

/** Whether a pull request's branch can be checked out from a remote here. */
export const canCheckout = (ctx: Ctx, pr: PullRequest) => remoteOf(ctx, pr) !== null;
