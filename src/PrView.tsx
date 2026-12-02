// One pull request over the graph: what it merges, its description and its
// checks. Everything shown comes from GitHub: the description is rich text
// built as React elements (see markdown.tsx), never as HTML; the rest is text.
import { useEffect } from 'react';
import { ExternalLink, GitBranch, GitPullRequest, RefreshCw, X } from 'lucide-react';
import { CiIcon } from './CiIcon.tsx';
import { Markdown } from './markdown.tsx';
import { Splitter } from './panes.tsx';
import { canCheckout, checkoutPr, checksSummary, ciLabel, openLink } from './pulls.ts';
import { formatDate, useApp } from './ui.tsx';

const REVIEW: Record<string, string> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
  REVIEW_REQUIRED: 'Review required',
};

export function PrView({ number }: { number: number }) {
  const ctx = useApp();
  const pr = ctx.prs?.prs.find((p) => p.number === number);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.overlay, .menu')) ctx.openDiff(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [ctx]);

  const loaded = !!pr?.headSha && ctx.snap.rows.some((r) => r.id === pr.headSha);
  const updated = pr ? Date.parse(pr.updatedAt) / 1000 : 0;

  return (
    <div className="diff pr-view">
      <header>
        <span className="chip pr-number-chip" data-tip="Pull request">
          <GitPullRequest size={12} />#{number}
        </span>
        <span className="diff-path pr-title" data-tip={pr?.title}>
          {pr?.title}
        </span>
        <span className="spacer" />
        {pr && (
          <button className="btn small" onClick={() => openLink(ctx, pr.url)}>
            <ExternalLink size={13} /> Open on GitHub
          </button>
        )}
        <button className="icon-btn" aria-label="Refresh pull requests" data-tip="Refresh" onClick={() => void ctx.loadPrs(true)}>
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
            <div className="pr-meta">
              {pr.draft && <span className="chip">Draft</span>}
              {REVIEW[pr.review] && (
                <span className={`chip review-${pr.review.toLowerCase()}`}>{REVIEW[pr.review]}</span>
              )}
              <span>
                <strong>{pr.author}</strong> wants to merge <code>{pr.crossRepository ? `${pr.headOwner}:${pr.head}` : pr.head}</code>{' '}
                into <code>{pr.base}</code>
              </span>
              {updated > 0 && <span className="dim">Updated {formatDate(updated)}</span>}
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
          </section>
          <Splitter
            id="pr-checks"
            axis="x"
            dir={-1}
            className="between"
            label="Checks column width"
            size={(el) => el.nextElementSibling?.getBoundingClientRect().width ?? 0}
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
