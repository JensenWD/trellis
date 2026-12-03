// One pull request over the graph (and the detail panel's room): what it
// merges, its description, its conversation (comments, reviews and comments
// on its diff, read from GitHub when it is shown) and its checks. Everything
// shown comes from GitHub: descriptions and comments are rich text built as
// React elements (see markdown.tsx), never as HTML; the rest is text.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Clock, ExternalLink, FileCode, GitBranch, GitPullRequest, MessageSquare, RefreshCw, X } from 'lucide-react';
import { core } from './api.ts';
import type { PrComment, PrConversation } from './types.ts';
import { CiIcon } from './CiIcon.tsx';
import { Markdown } from './markdown.tsx';
import { Splitter } from './panes.tsx';
import { canCheckout, checkoutPr, checksSummary, ciLabel, openLink } from './pulls.ts';
import { formatDate, plural, useApp } from './ui.tsx';
import { prStaleDays, staleTip } from './workspaces.ts';

const REVIEW: Record<string, string> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
  REVIEW_REQUIRED: 'Review required',
};

/** What a review did, after its author's name. */
const VERDICT: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'requested changes',
  COMMENTED: 'reviewed',
  DISMISSED: 'reviewed (dismissed)',
};

const when = (iso: string) => {
  const t = Date.parse(iso) / 1000;
  return Number.isFinite(t) ? formatDate(t) : '';
};

/** One comment: who, what kind, when, a link to it, and its text. */
function CommentItem({ c }: { c: PrComment }) {
  const ctx = useApp();
  const verdict = c.kind === 'review' ? VERDICT[c.state ?? ''] ?? 'reviewed' : c.kind === 'inline' ? 'commented on the diff' : 'commented';
  return (
    <div className={`pr-comment pr-comment-${c.kind} ${c.state ? `review-${c.state.toLowerCase()}` : ''}`} data-kind={c.kind}>
      <div className="pr-comment-head">
        <strong>{c.author}</strong>
        <span className="pr-comment-verdict">{verdict}</span>
        <span className="dim">{when(c.date)}</span>
        <span className="spacer" />
        {c.url && (
          <button className="icon-btn" aria-label="Open this comment on GitHub" data-tip="Open on GitHub" onClick={() => openLink(ctx, c.url!)}>
            <ExternalLink size={12} />
          </button>
        )}
      </div>
      {c.body.trim() ? <Markdown text={c.body} flavour="full" className="pr-comment-body" /> : null}
    </div>
  );
}

/** Review comments on the same spot (a comment and the replies to it). */
interface Thread {
  first: PrComment;
  replies: PrComment[];
}

/** The pull request's conversation, oldest first. Comments on the diff are
 *  grouped into threads, placed where their first comment was made. */
function Conversation({ number, reloads }: { number: number; reloads: number }) {
  const ctx = useApp();
  const root = ctx.snap.repo.root;
  const [data, setData] = useState<PrConversation | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    core<PrConversation>('pullRequestComments', { root, number })
      .then((d) => {
        if (!live) return;
        setData(d);
        setError(null);
      })
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [root, number, reloads]);

  // Threads of review comments: each reply joins the comment it answers.
  const items = useMemo(() => {
    const threads = new Map<number, Thread>();
    const out: ({ kind: 'one'; c: PrComment } | { kind: 'thread'; t: Thread })[] = [];
    for (const c of data?.comments ?? []) {
      const thread = c.kind === 'inline' && c.replyTo !== null ? threads.get(c.replyTo) : undefined;
      if (thread) {
        thread.replies.push(c);
        if (c.id !== null) threads.set(c.id, thread);
      } else if (c.kind === 'inline') {
        const t = { first: c, replies: [] };
        if (c.id !== null) threads.set(c.id, t);
        out.push({ kind: 'thread', t });
      } else out.push({ kind: 'one', c });
    }
    return out;
  }, [data]);
  if (!data && !error) return <div className="pr-conversation dim">Reading comments…</div>;
  const count = data?.comments.length ?? 0;
  return (
    <section className="pr-conversation" aria-label="Conversation">
      <h3>
        <MessageSquare size={14} /> {count ? plural(count, 'comment') : 'No comments yet'}
      </h3>
      {(error ?? data?.error) && <div className="pr-conversation-error">{error ?? data?.error}</div>}
      {items.map((item, i) =>
        item.kind === 'one' ? (
          <CommentItem key={i} c={item.c} />
        ) : (
          <div key={i} className="pr-thread">
            <div className="pr-thread-where">
              <FileCode size={13} />
              <span className="mono">
                {item.t.first.path ?? 'a file'}
                {item.t.first.line ? `:${item.t.first.line}` : ''}
              </span>
              {item.t.first.line === null && <span className="chip">outdated</span>}
            </div>
            {item.t.first.hunk && (
              <pre className="pr-thread-hunk">
                {item.t.first.hunk.split('\n').map((l, j) => (
                  <div key={j} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : undefined}>
                    {l || ' '}
                  </div>
                ))}
              </pre>
            )}
            {[item.t.first, ...item.t.replies].map((c, j) => (
              <CommentItem key={j} c={c} />
            ))}
          </div>
        ),
      )}
    </section>
  );
}

export function PrView({ number }: { number: number }) {
  const ctx = useApp();
  const pr = ctx.prs?.prs.find((p) => p.number === number);
  // Bumped by the refresh button: the conversation is read again too.
  const [reloads, setReloads] = useState(0);
  const reload = useCallback(() => {
    void ctx.loadPrs(true);
    setReloads((n) => n + 1);
  }, [ctx]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ctx.active && !e.defaultPrevented && !document.querySelector('.overlay, .menu')) ctx.openDiff(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [ctx]);

  const loaded = !!pr?.headSha && ctx.snap.rows.some((r) => r.id === pr.headSha);

  return (
    <div className="diff pr-view">
      <header>
        <span className="chip pr-number-chip" data-tip="Pull request">
          <GitPullRequest size={12} />#{number}
        </span>
        <span className="spacer" />
        {pr && (
          <button className="btn small" onClick={() => openLink(ctx, pr.url)}>
            <ExternalLink size={13} /> Open on GitHub
          </button>
        )}
        <button className="icon-btn" aria-label="Refresh pull requests" data-tip="Read it and its comments again" onClick={reload}>
          <RefreshCw size={15} />
        </button>
        <button className="icon-btn" aria-label="Close pull request" data-tip="Close (Esc)" onClick={() => ctx.openDiff(null)}>
          <X size={16} />
        </button>
      </header>
      {!pr ? (
        <div className="empty">#{number} is no longer open, or could not be read.</div>
      ) : (
        <div className="pr-body">
          <section className="pr-main">
            {/* The page's title, above who wants to merge what. */}
            <h2 className="pr-title">{pr.title}</h2>
            <div className="pr-meta">
              {pr.draft && <span className="chip">Draft</span>}
              {REVIEW[pr.review] && (
                <span className={`chip review-${pr.review.toLowerCase()}`}>{REVIEW[pr.review]}</span>
              )}
              <span>
                <strong>{pr.author}</strong> wants to merge <code>{pr.crossRepository ? `${pr.headOwner}:${pr.head}` : pr.head}</code>{' '}
                into <code>{pr.base}</code>
              </span>
              {pr.updatedAt && when(pr.updatedAt) && <span className="dim">Updated {when(pr.updatedAt)}</span>}
              {prStaleDays(pr.updatedAt) !== null && (
                <span className="chip inactive">
                  <Clock size={11} />
                  {staleTip(prStaleDays(pr.updatedAt)!, 'No updates')}
                </span>
              )}
            </div>
            <div className="pr-actions">
              <button className="btn small" disabled={ctx.busy || !canCheckout(ctx, pr)} onClick={() => void checkoutPr(ctx, pr)}
                data-tip={canCheckout(ctx, pr) ? `Check out ${pr.head}` : `From ${pr.headOwner}'s fork, which is not a remote here: gh pr checkout ${pr.number}`}>
                <GitBranch size={13} /> Check out branch
              </button>
              <button className="btn small" disabled={!loaded} onClick={() => ctx.showCommit(pr.headSha)}
                data-tip={loaded ? 'Select its latest commit in the graph' : 'Its latest commit is not in the loaded history. Fetch first.'}>
                Show in graph
              </button>
            </div>
            {pr.body.trim() ? (
              <Markdown text={pr.body} flavour="full" className="pr-description" />
            ) : (
              <div className="pr-description dim">No description.</div>
            )}
            <Conversation number={number} reloads={reloads} />
          </section>
          <Splitter
            id="pr-checks"
            axis="x"
            dir={-1}
            className="between"
            label="Checks column width"
            room={(el) => (el.parentElement?.getBoundingClientRect().width ?? 0) - 280}
          />
          <section className="pr-checks" aria-label="Checks">
            <h3>
              <CiIcon state={pr.ci} /> {pr.checks.length ? checksSummary(pr).replace('Checks: ', '') : ciLabel[pr.ci]}
            </h3>
            {pr.checks.map((c, i) => (
              <div key={`${c.name}-${i}`} className="pr-check">
                <CiIcon state={c.state} />
                <span className="pr-check-name" data-tip={c.name}>
                  {c.name}
                </span>
                {c.url && (
                  <button className="icon-btn" aria-label={`Open ${c.name} on GitHub`} data-tip="Open the details" onClick={() => openLink(ctx, c.url!)}>
                    <ExternalLink size={13} />
                  </button>
                )}
              </div>
            ))}
          </section>
        </div>
      )}
    </div>
  );
}
