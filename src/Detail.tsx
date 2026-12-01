// Right panel: details of the selected commit or stash, or the working-tree
// changes with staging and the commit form.
import { useEffect, useState } from 'react';
import { Copy, Minus, Plus, Undo2 } from 'lucide-react';
import { conflictMenu, discardAll, discardFiles, dropStash } from './actions.ts';
import { core } from './api.ts';
import { Avatar, avatarsEnabled } from './Avatar.tsx';
import type { CommitDetail, FileStatus } from './types.ts';
import { FilePath, StatusBadge, formatDate, shortSha, useApp } from './ui.tsx';

function WipFile({ file, staged }: { file: FileStatus; staged: boolean }) {
  const ctx = useApp();
  const status = staged ? file.x : file.conflicted ? 'U' : file.y;
  const kind = staged ? 'staged' : file.untracked ? 'untracked' : 'unstaged';
  const paths = file.orig && staged ? [file.path, file.orig] : [file.path];
  // Conflicted files open the conflict editor instead of a diff.
  const open = () =>
    file.conflicted
      ? ctx.openConflict(file.path)
      : ctx.openDiff({ kind, path: file.path, orig: staged ? file.orig : null });
  return (
    <div
      className="file-row"
      role="button"
      tabIndex={0}
      data-tip={file.conflicted ? 'Conflicted: click to resolve' : undefined}
      onClick={open}
      onKeyDown={(e) => e.key === 'Enter' && open()}
      onContextMenu={(e) =>
        ctx.menu(e, file.conflicted ? conflictMenu(ctx, file) : [
          staged
            ? { label: 'Unstage file', onClick: () => ctx.op('unstage', { paths }) }
            : { label: 'Stage file', onClick: () => ctx.op('stage', { paths }) },
          ...(staged
            ? []
            : [{ label: 'Discard changes…', danger: true, onClick: () => discardFiles(ctx, [file]) }]),
          { separator: true },
          // A staged rename has no history under its new name yet.
          {
            label: 'File history',
            disabled: file.untracked,
            onClick: () => ctx.openFile(file.orig && file.x === 'R' ? file.orig : file.path, 'history'),
          },
          {
            label: 'Blame',
            disabled: file.untracked,
            // A deleted file has no working copy to blame: use the last commit.
            onClick: () => ctx.openFile(file.path, 'blame', file.x === 'D' || file.y === 'D' ? 'HEAD' : null),
          },
          { separator: true },
          { label: 'Copy path', onClick: () => ctx.copy(file.path, 'Path') },
        ])
      }
    >
      <StatusBadge status={status} />
      <FilePath path={file.path} orig={file.orig} />
      {!staged && (
        <button
          className="icon-btn row-action"
          aria-label={`Discard changes to ${file.path}`}
          data-tip="Discard changes"
          onClick={(e) => {
            e.stopPropagation();
            void discardFiles(ctx, [file]);
          }}
        >
          <Undo2 size={13} />
        </button>
      )}
      <button
        className="icon-btn row-action"
        aria-label={`${staged ? 'Unstage' : 'Stage'} ${file.path}`}
        data-tip={staged ? 'Unstage' : 'Stage'}
        onClick={(e) => {
          e.stopPropagation();
          void ctx.op(staged ? 'unstage' : 'stage', { paths });
        }}
      >
        {staged ? <Minus size={14} /> : <Plus size={14} />}
      </button>
    </div>
  );
}

function WipPanel() {
  const ctx = useApp();
  const { snap, draft, setDraft } = ctx;
  const unstaged = snap.files.filter((f) => f.y !== '.' || f.conflicted);
  const staged = snap.files.filter((f) => f.x !== '.' && !f.conflicted);
  const conflicts = snap.files.filter((f) => f.conflicted).length;
  const canCommit =
    !ctx.busy && conflicts === 0 && (draft.amend || snap.files.length > 0) && (draft.amend || draft.message.trim() !== '');
  const stageAllFirst = staged.length === 0 && !draft.amend;

  const commit = async () => {
    if (!canCommit) return;
    const res = await ctx.op('commit', {
      message: draft.message.trim(),
      amend: draft.amend,
      stageAll: stageAllFirst,
    });
    if (res.ok) setDraft({ message: '', amend: false });
  };

  // Ticking Amend fills an empty box with the previous commit's message;
  // unticking it takes that message away again unless it was edited.
  const toggleAmend = async (amend: boolean) => {
    if (!amend) {
      const untouched = draft.loaded !== undefined && draft.message === draft.loaded;
      setDraft({ message: untouched ? '' : draft.message, amend });
      return;
    }
    if (draft.message.trim() || !snap.head) {
      setDraft({ message: draft.message, amend });
      return;
    }
    try {
      const loaded = (await core<CommitDetail>('detail', { root: snap.repo.root, sha: snap.head })).message;
      setDraft({ message: loaded, amend, loaded });
    } catch {
      setDraft({ message: draft.message, amend });
    }
  };

  return (
    <div className="detail wip-panel">
      <div className="detail-title">
        <h2>Uncommitted changes</h2>
        <span className="dim">on {snap.branch ?? 'detached HEAD'}</span>
      </div>
      <div className="file-group">
        <header>
          <span>Unstaged ({unstaged.length})</span>
          <span className="spacer" />
          {unstaged.length > 0 && (
            <>
              <button className="btn small" onClick={() => void discardAll(ctx)}>
                Discard all
              </button>
              <button className="btn small" onClick={() => void ctx.op('stage')}>
                Stage all
              </button>
            </>
          )}
        </header>
        <div className="file-list">
          {unstaged.map((f) => (
            <WipFile key={f.path} file={f} staged={false} />
          ))}
          {unstaged.length === 0 && <div className="side-empty">Nothing unstaged</div>}
        </div>
      </div>
      <div className="file-group">
        <header>
          <span>Staged ({staged.length})</span>
          <span className="spacer" />
          {staged.length > 0 && (
            <button className="btn small" onClick={() => void ctx.op('unstage')}>
              Unstage all
            </button>
          )}
        </header>
        <div className="file-list">
          {staged.map((f) => (
            <WipFile key={f.path} file={f} staged />
          ))}
          {staged.length === 0 && <div className="side-empty">Stage files to include them in the commit</div>}
        </div>
      </div>
      <div className="commit-form">
        <textarea
          aria-label="Commit message"
          placeholder="Commit message (first line is the summary)"
          value={draft.message}
          spellCheck
          onChange={(e) => setDraft({ ...draft, message: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void commit();
          }}
        />
        <label className="check">
          <input
            type="checkbox"
            checked={draft.amend}
            disabled={!snap.head}
            onChange={(e) => void toggleAmend(e.target.checked)}
          />
          Amend previous commit
        </label>
        <button className="btn primary wide" disabled={!canCommit} onClick={() => void commit()}>
          {conflicts > 0
            ? 'Resolve conflicts to commit'
            : draft.amend
              ? 'Amend commit'
              : stageAllFirst
                ? `Stage all and commit (${snap.files.length})`
                : `Commit ${staged.length} staged file${staged.length === 1 ? '' : 's'}`}
        </button>
      </div>
    </div>
  );
}

function CommitPanel({ sha }: { sha: string }) {
  const ctx = useApp();
  const { snap } = ctx;
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    core<CommitDetail>('detail', { root: snap.repo.root, sha })
      .then((d) => live && setDetail(d))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [sha, snap.repo.root]);

  if (error) return <div className="detail"><div className="empty">{error}</div></div>;
  if (!detail || detail.sha !== sha) return <div className="detail" />;

  const stash = snap.stashes.find((s) => s.sha === sha);
  const refs = snap.refs.filter((r) => r.sha === sha);
  const [subject, ...rest] = detail.message.split('\n');
  const body = rest.join('\n').trim();
  const visibleParents = stash ? detail.parents.slice(0, 1) : detail.parents;

  return (
    <div className="detail">
      <div className="detail-title">
        <h2>{stash ? 'Stash' : 'Commit'}</h2>
        <button className="sha-chip" data-tip="Copy full hash" onClick={() => ctx.copy(sha, 'Commit hash')}>
          {shortSha(sha)} <Copy size={11} />
        </button>
      </div>
      {stash && (
        <div className="stash-actions">
          <button className="btn small" onClick={() => void ctx.op('stashApply', { sha })}>
            Apply
          </button>
          <button className="btn small" onClick={() => void ctx.op('stashPop', { sha })}>
            Pop
          </button>
          <button className="btn small danger" onClick={() => void dropStash(ctx, stash)}>
            Drop
          </button>
        </div>
      )}
      <div className="commit-message">
        <div className="commit-subject">{subject}</div>
        {body && <pre>{body}</pre>}
      </div>
      {refs.length > 0 && (
        <div className="detail-refs">
          {refs.map((r) => (
            <span key={r.name} className="chip">
              {r.short}
            </span>
          ))}
        </div>
      )}
      <dl className="meta">
        <dt>Author</dt>
        <dd className="author-line">
          <Avatar email={detail.email} name={detail.author} size={20} enabled={avatarsEnabled()} />
          <span>
            {detail.author} <span className="dim">&lt;{detail.email}&gt;</span>
          </span>
        </dd>
        <dt>Date</dt>
        <dd>{formatDate(detail.date)}</dd>
        {detail.committer !== detail.author && (
          <>
            <dt>Committer</dt>
            <dd>{detail.committer}</dd>
          </>
        )}
        <dt>{visibleParents.length > 1 ? 'Parents' : 'Parent'}</dt>
        <dd>
          {visibleParents.length === 0 && <span className="dim">none (root commit)</span>}
          {visibleParents.map((p) => (
            <button key={p} className="link mono" onClick={() => ctx.select(p, true)}>
              {shortSha(p)}
            </button>
          ))}
        </dd>
      </dl>
      <div className="file-group grow">
        <header>
          <span>
            {detail.files.length} changed file{detail.files.length === 1 ? '' : 's'}
            {detail.parents.length > 1 && !stash && <span className="dim"> vs first parent</span>}
          </span>
        </header>
        <div className="file-list">
          {detail.files.map((f) => (
            <div
              key={f.path}
              className="file-row"
              role="button"
              tabIndex={0}
              onClick={() =>
                ctx.openDiff({ kind: 'commit', sha, parent: detail.parents[0] ?? null, path: f.path, orig: f.orig })
              }
              onKeyDown={(e) =>
                e.key === 'Enter' &&
                ctx.openDiff({ kind: 'commit', sha, parent: detail.parents[0] ?? null, path: f.path, orig: f.orig })
              }
              onContextMenu={(e) =>
                ctx.menu(e, [
                  { label: 'File history', onClick: () => ctx.openFile(f.path, 'history', sha) },
                  f.status === 'D'
                    ? {
                        label: 'Blame before this commit',
                        disabled: !detail.parents[0],
                        onClick: () => ctx.openFile(f.path, 'blame', detail.parents[0]),
                      }
                    : { label: 'Blame at this commit', onClick: () => ctx.openFile(f.path, 'blame', sha) },
                  { separator: true },
                  { label: 'Copy path', onClick: () => ctx.copy(f.path, 'Path') },
                ])
              }
            >
              <StatusBadge status={f.status} />
              <FilePath path={f.path} orig={f.orig} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function Detail() {
  const { selected, snap } = useApp();
  if (selected === 'WIP' && snap.files.length > 0) return <WipPanel />;
  if (selected && selected !== 'WIP') return <CommitPanel sha={selected} />;
  if (snap.files.length > 0) return <WipPanel />;
  return (
    <div className="detail">
      <div className="empty">Select a commit to see its changes.</div>
    </div>
  );
}
