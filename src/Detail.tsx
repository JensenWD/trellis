// Right panel: details of the selected commit or stash, or the working-tree
// changes with staging and the commit form.
import { useEffect, useRef, useState } from 'react';
import { ArchiveRestore, Copy, Minus, Plus, Undo2, X } from 'lucide-react';
import { applyStashFile, conflictMenu, discardAll, discardFiles, dropStash, filePaths, stashChanges } from './actions.ts';
import { core } from './api.ts';
import { Avatar, avatarsEnabled } from './Avatar.tsx';
import type { CommitDetail, FileStatus } from './types.ts';
import { FilePath, StatusBadge, formatDate, shortSha, useApp } from './ui.tsx';
import type { Ctx, MenuItem } from './ui.tsx';

function WipFile({
  file,
  staged,
  selected,
  onPick,
  onMenu,
}: {
  file: FileStatus;
  staged: boolean;
  selected: boolean;
  /** Click with modifiers: plain opens the file, ⌘/Ctrl toggles, Shift extends. */
  onPick: (e: React.MouseEvent | React.KeyboardEvent, open: () => void) => void;
  onMenu: (e: React.MouseEvent) => void;
}) {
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
      className={`file-row ${selected ? 'selected' : ''}`}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      data-path={file.path}
      data-tip={file.conflicted ? 'Conflicted: click to resolve' : undefined}
      onClick={(e) => onPick(e, open)}
      onKeyDown={(e) => e.key === 'Enter' && onPick(e, open)}
      onContextMenu={onMenu}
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

/** The context menu of one working-tree file. */
function fileMenu(ctx: Ctx, file: FileStatus, staged: boolean): MenuItem[] {
  if (file.conflicted) return conflictMenu(ctx, file);
  const paths = file.orig && staged ? [file.path, file.orig] : [file.path];
  return [
    staged
      ? { label: 'Unstage file', onClick: () => ctx.op('unstage', { paths }) }
      : { label: 'Stage file', onClick: () => ctx.op('stage', { paths }) },
    ...(staged ? [] : [{ label: 'Discard changes…', danger: true, onClick: () => discardFiles(ctx, [file]) }]),
    { label: 'Stash this file…', onClick: () => stashChanges(ctx, [file]) },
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
  ];
}

/** The context menu of several selected working-tree files. */
function filesMenu(ctx: Ctx, files: FileStatus[], staged: boolean): MenuItem[] {
  const n = files.length;
  const usable = files.filter((f) => !f.conflicted);
  return [
    staged
      ? { label: `Unstage ${n} files`, onClick: () => ctx.op('unstage', { paths: filePaths(files) }) }
      : { label: `Stage ${n} files`, onClick: () => ctx.op('stage', { paths: filePaths(files) }) },
    ...(staged
      ? []
      : [{ label: `Discard changes to ${n} files…`, danger: true, disabled: !usable.length, onClick: () => discardFiles(ctx, usable) }]),
    { label: `Stash ${n} files…`, disabled: !usable.length, onClick: () => stashChanges(ctx, usable) },
    { separator: true },
    { label: 'Copy paths', onClick: () => ctx.copy(files.map((f) => f.path).join('\n'), 'Paths') },
  ];
}

/** A file list's header while several of its files are selected. */
function SelectionHeader({ count, onClear, children }: { count: number; onClear: () => void; children: React.ReactNode }) {
  return (
    <>
      <span className="selection-count">{count} selected</span>
      <button className="icon-btn" aria-label="Clear selection" data-tip="Clear selection (Esc)" onClick={onClear}>
        <X size={13} />
      </button>
      <span className="spacer" />
      {children}
    </>
  );
}

function WipPanel() {
  const ctx = useApp();
  const { snap, draft, setDraft } = ctx;
  const unstaged = snap.files.filter((f) => f.y !== '.' || f.conflicted);
  const staged = snap.files.filter((f) => f.x !== '.' && !f.conflicted);
  const conflicts = snap.files.filter((f) => f.conflicted).length;

  // Several files can be selected in one list at a time (⌘/Ctrl-click,
  // Shift-click); the list's header buttons then act on the selection.
  const [sel, setSel] = useState<{ staged: boolean; paths: Set<string> }>({ staged: false, paths: new Set() });
  const anchor = useRef<string | null>(null);
  const listOf = (inStaged: boolean) => (inStaged ? staged : unstaged);
  const chosen = (inStaged: boolean) =>
    sel.staged === inStaged ? listOf(inStaged).filter((f) => sel.paths.has(f.path)) : [];
  const many = (inStaged: boolean) => {
    const list = chosen(inStaged);
    return list.length > 1 ? list : null;
  };
  const clearSelection = () => setSel({ staged: sel.staged, paths: new Set() });
  const pick = (file: FileStatus, inStaged: boolean) => (e: React.MouseEvent | React.KeyboardEvent, open: () => void) => {
    const same = sel.staged === inStaged;
    if (e.metaKey || e.ctrlKey) {
      const paths = new Set(same ? sel.paths : []);
      if (paths.has(file.path)) paths.delete(file.path);
      else paths.add(file.path);
      anchor.current = file.path;
      setSel({ staged: inStaged, paths });
      return;
    }
    const list = listOf(inStaged);
    const from = list.findIndex((f) => f.path === anchor.current);
    if (e.shiftKey && same && from >= 0) {
      const to = list.findIndex((f) => f.path === file.path);
      const range = list.slice(Math.min(from, to), Math.max(from, to) + 1).map((f) => f.path);
      setSel({ staged: inStaged, paths: new Set(range) });
      return;
    }
    anchor.current = file.path;
    setSel({ staged: inStaged, paths: new Set([file.path]) });
    open();
  };
  const menuFor = (file: FileStatus, inStaged: boolean) => (e: React.MouseEvent) => {
    const group = many(inStaged);
    if (group?.some((f) => f.path === file.path)) {
      ctx.menu(e, filesMenu(ctx, group, inStaged));
      return;
    }
    anchor.current = file.path;
    setSel({ staged: inStaged, paths: new Set([file.path]) });
    ctx.menu(e, fileMenu(ctx, file, inStaged));
  };
  const selectedUnstaged = many(false);
  const selectedStaged = many(true);
  const selecting = !!(selectedUnstaged || selectedStaged);
  useEffect(() => {
    if (!selecting) return;
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key !== 'Escape' || el.closest('input, textarea') || document.querySelector('.overlay, .menu')) return;
      setSel((s) => ({ staged: s.staged, paths: new Set() }));
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [selecting]);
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
          {selectedUnstaged ? (
            <SelectionHeader count={selectedUnstaged.length} onClear={clearSelection}>
              <button className="btn small" onClick={() => void stashChanges(ctx, selectedUnstaged)}>
                Stash
              </button>
              <button className="btn small" onClick={() => void discardFiles(ctx, selectedUnstaged.filter((f) => !f.conflicted))}>
                Discard
              </button>
              <button className="btn small" onClick={() => void ctx.op('stage', { paths: filePaths(selectedUnstaged) })}>
                Stage
              </button>
            </SelectionHeader>
          ) : (
            <>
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
            </>
          )}
        </header>
        <div className="file-list" role="listbox" aria-multiselectable="true" aria-label="Unstaged files">
          {unstaged.map((f) => (
            <WipFile
              key={f.path}
              file={f}
              staged={false}
              selected={!sel.staged && sel.paths.has(f.path)}
              onPick={pick(f, false)}
              onMenu={menuFor(f, false)}
            />
          ))}
          {unstaged.length === 0 && <div className="side-empty">Nothing unstaged</div>}
        </div>
      </div>
      <div className="file-group">
        <header>
          {selectedStaged ? (
            <SelectionHeader count={selectedStaged.length} onClear={clearSelection}>
              <button className="btn small" onClick={() => void stashChanges(ctx, selectedStaged)}>
                Stash
              </button>
              <button className="btn small" onClick={() => void ctx.op('unstage', { paths: filePaths(selectedStaged) })}>
                Unstage
              </button>
            </SelectionHeader>
          ) : (
            <>
              <span>Staged ({staged.length})</span>
              <span className="spacer" />
              {staged.length > 0 && (
                <button className="btn small" onClick={() => void ctx.op('unstage')}>
                  Unstage all
                </button>
              )}
            </>
          )}
        </header>
        <div className="file-list" role="listbox" aria-multiselectable="true" aria-label="Staged files">
          {staged.map((f) => (
            <WipFile
              key={f.path}
              file={f}
              staged
              selected={sel.staged && sel.paths.has(f.path)}
              onPick={pick(f, true)}
              onMenu={menuFor(f, true)}
            />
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
          {detail.files.map((f) => {
            // A stash's untracked files live in a commit of their own.
            const open = () =>
              ctx.openDiff(
                f.source
                  ? { kind: 'commit', sha: f.source, parent: null, path: f.path }
                  : { kind: 'commit', sha, parent: detail.parents[0] ?? null, path: f.path, orig: f.orig },
              );
            const inHistory = !f.source;
            return (
              <div
                key={`${f.source ?? ''}:${f.path}`}
                className="file-row"
                role="button"
                tabIndex={0}
                onClick={open}
                onKeyDown={(e) => e.key === 'Enter' && open()}
                onContextMenu={(e) =>
                  ctx.menu(e, [
                    ...(stash
                      ? [
                          { label: 'Apply this file', onClick: () => void applyStashFile(ctx, stash, f.path) },
                          { separator: true },
                        ]
                      : []),
                    { label: 'File history', disabled: !inHistory, onClick: () => ctx.openFile(f.path, 'history', sha) },
                    f.status === 'D'
                      ? {
                          label: 'Blame before this commit',
                          disabled: !detail.parents[0],
                          onClick: () => ctx.openFile(f.path, 'blame', detail.parents[0]),
                        }
                      : { label: 'Blame at this commit', disabled: !inHistory, onClick: () => ctx.openFile(f.path, 'blame', sha) },
                    { separator: true },
                    { label: 'Copy path', onClick: () => ctx.copy(f.path, 'Path') },
                  ])
                }
              >
                <StatusBadge status={f.status} />
                <FilePath path={f.path} orig={f.orig} />
                {stash && (
                  <button
                    className="icon-btn row-action"
                    aria-label={`Apply ${f.path} from this stash`}
                    data-tip="Apply this file"
                    disabled={ctx.busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      void applyStashFile(ctx, stash, f.path);
                    }}
                  >
                    <ArchiveRestore size={13} />
                  </button>
                )}
              </div>
            );
          })}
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
