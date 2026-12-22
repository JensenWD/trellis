// Right panel: details of the selected commit or stash, or the working-tree
// changes with staging and the commit form.
import { useEffect, useRef, useState, useMemo } from 'react';
import { Archive, ArchiveRestore, Ban, ChevronDown, Copy, FileMinus, History, Minus, Plus, ScanText, Undo2, Users, X } from 'lucide-react';
import {
  applyStashFile,
  chooseCoAuthors,
  conflictMenu,
  discardAll,
  discardFiles,
  dropStash,
  filePaths,
  ignoreFiles,
  loadTemplates,
  push,
  removeTemplates,
  restoreFile,
  saveTemplate,
  stashChanges,
  untrackFiles,
} from './actions.ts';
import { core } from './api.ts';
import { Avatar, avatarsEnabled } from './Avatar.tsx';
import { Markdown } from './markdown.tsx';
import { Before, places, settle } from './motion.tsx';
import type { Places } from './motion.tsx';
import { Splitter } from './panes.tsx';
import type { CommitDetail, CommitInfo, DiffSpec, FileStatus } from './types.ts';
import { FilePath, StatusBadge, formatDate, keys, shortSha, useApp } from './ui.tsx';
import type { Ctx, MenuItem } from './ui.tsx';
import { WorkspacePanel } from './WorkspacePanel.tsx';
import { wsPath } from './workspaces.ts';

/** Past this many characters a summary line is cut short by most git tools. */
const SUMMARY_MAX = 72;
const COMMIT_KEYS = keys('⌘↵', 'Ctrl+Enter');
const COMMIT_PUSH_KEYS = keys('⌘⇧↵', 'Ctrl+Shift+Enter');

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
      data-flip={`${staged ? 'staged' : 'unstaged'}:${file.path}`}
      data-flip-from={`${staged ? 'unstaged' : 'staged'}:${file.path}`}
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

/** Files git tracks and still has on disk: newly added or deleted files
 *  are unstaged or restored instead. */
const untrackable = (f: FileStatus) =>
  !f.untracked && !f.conflicted && f.x !== 'A' && f.x !== 'D' && f.y !== 'D';

/** The context menu of one working-tree file. */
function fileMenu(ctx: Ctx, file: FileStatus, staged: boolean): MenuItem[] {
  if (file.conflicted) return conflictMenu(ctx, file);
  const paths = file.orig && staged ? [file.path, file.orig] : [file.path];
  return [
    staged
      ? { label: 'Unstage file', icon: Minus, onClick: () => ctx.op('unstage', { paths }) }
      : { label: 'Stage file', icon: Plus, onClick: () => ctx.op('stage', { paths }) },
    ...(staged ? [] : [{ label: 'Discard changes…', icon: Undo2, danger: true, onClick: () => discardFiles(ctx, [file]) }]),
    { label: 'Stash this file…', icon: Archive, onClick: () => stashChanges(ctx, [file]) },
    file.untracked
      ? { label: 'Ignore…', icon: Ban, onClick: () => ignoreFiles(ctx, [file]) }
      : { label: 'Stop tracking…', icon: FileMinus, disabled: !untrackable(file), onClick: () => untrackFiles(ctx, [file]) },
    { separator: true },
    // A staged rename has no history under its new name yet.
    {
      label: 'File history',
      icon: History,
      disabled: file.untracked,
      onClick: () => ctx.openFile(file.orig && file.x === 'R' ? file.orig : file.path, 'history'),
    },
    {
      label: 'Blame',
      icon: ScanText,
      disabled: file.untracked,
      // A deleted file has no working copy to blame: use the last commit.
      onClick: () => ctx.openFile(file.path, 'blame', file.x === 'D' || file.y === 'D' ? 'HEAD' : null),
    },
    { separator: true },
    { label: 'Copy path', icon: Copy, onClick: () => ctx.copy(file.path, 'Path') },
  ];
}

/** The context menu of several selected working-tree files. */
function filesMenu(ctx: Ctx, files: FileStatus[], staged: boolean): MenuItem[] {
  const n = files.length;
  const usable = files.filter((f) => !f.conflicted);
  return [
    staged
      ? { label: `Unstage ${n} files`, icon: Minus, onClick: () => ctx.op('unstage', { paths: filePaths(files, true) }) }
      : { label: `Stage ${n} files`, icon: Plus, onClick: () => ctx.op('stage', { paths: filePaths(files) }) },
    ...(staged
      ? []
      : [{ label: `Discard changes to ${n} files…`, icon: Undo2, danger: true, disabled: !usable.length, onClick: () => discardFiles(ctx, usable) }]),
    { label: `Stash ${n} files…`, icon: Archive, disabled: !usable.length, onClick: () => stashChanges(ctx, usable) },
    ...(files.every((f) => f.untracked)
      ? [{ label: `Ignore ${n} files…`, icon: Ban, onClick: () => ignoreFiles(ctx, files) }]
      : files.every(untrackable)
        ? [{ label: `Stop tracking ${n} files…`, icon: FileMinus, onClick: () => untrackFiles(ctx, files) }]
        : []),
    { separator: true },
    { label: 'Copy paths', icon: Copy, onClick: () => ctx.copy(files.map((f) => f.path).join('\n'), 'Paths') },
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

  // A file staged or unstaged travels to the other list, and the rows it
  // leaves close the gap.
  const panel = useRef<HTMLDivElement | null>(null);
  const lists = useMemo(() => snap.files.map((f) => `${f.x}${f.y}${f.conflicted ? '!' : ''}${f.path}`).join('\n'), [snap.files]);
  const shownLists = useRef(lists);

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
  // Stepping through files in the diff moves the list's mark with it, unless
  // several are selected (that selection is for the header's buttons).
  const { viewing } = ctx;
  useEffect(() => {
    if (!viewing || viewing.root || !['staged', 'unstaged', 'untracked'].includes(viewing.kind)) return;
    const inStaged = viewing.kind === 'staged';
    setSel((s) => {
      if (s.paths.size > 1 || (s.staged === inStaged && s.paths.has(viewing.path))) return s;
      anchor.current = viewing.path;
      return { staged: inStaged, paths: new Set([viewing.path]) };
    });
  }, [viewing]);
  const selectedUnstaged = many(false);
  const selectedStaged = many(true);
  const selecting = !!(selectedUnstaged || selectedStaged);
  useEffect(() => {
    if (!selecting || !ctx.active) return;
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key !== 'Escape' || el.closest('input, textarea') || document.querySelector('.overlay, .menu')) return;
      // Not for a selection out of sight (the panel as a drawer, hidden under a diff).
      if (panel.current?.closest('[hidden]')) return;
      // Used: a drawer holding this panel stays open.
      e.preventDefault();
      setSel((s) => ({ staged: s.staged, paths: new Set() }));
    };
    // Before the listeners that close things (a diff beside this panel, a
    // drawer holding it): they leave a key that was used alone.
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [selecting, ctx.active]);
  const canCommit =
    !ctx.busy && conflicts === 0 && (draft.amend || snap.files.length > 0) && (draft.amend || draft.message.trim() !== '');
  const stageAllFirst = staged.length === 0 && !draft.amend;
  // The summary's length, in characters as they are seen (not UTF-16 units).
  const summary = [...draft.message.split('\n')[0]].length;

  const coAuthors = draft.coAuthors ?? [];
  const canPush = !!snap.branch && snap.remotes.length > 0;
  // The configured identity (left out of co-author suggestions) and the
  // repository's commit template.
  const [info, setInfo] = useState<CommitInfo | null>(null);
  useEffect(() => {
    let live = true;
    core<CommitInfo>('commitInfo', { root: snap.repo.root })
      .then((i) => live && setInfo(i))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [snap.repo.root]);

  const commit = async (andPush = false) => {
    if (!canCommit) return;
    const res = await ctx.op('commit', {
      message: draft.message.trim(),
      amend: draft.amend,
      stageAll: stageAllFirst,
      noVerify: !!draft.noVerify,
      coAuthors,
    });
    if (!res.ok) return;
    // Co-authors stay for the next commit (pairing); skipping hooks does not.
    setDraft({ message: '', amend: false, coAuthors });
    if (andPush && canPush) await push(ctx);
    else if (andPush)
      ctx.toast({
        title: 'Committed, but not pushed',
        detail: snap.branch ? 'This repository has no remote to push to.' : 'HEAD is detached, so there is no branch to push.',
      });
  };

  const insert = async (text: string) => {
    const current = draft.message.trim();
    if (current && current !== text.trim()) {
      const ok = await ctx.ask({
        title: 'Replace the message?',
        message: 'The commit message you have written is replaced by the template.',
        confirmLabel: 'Replace',
      });
      if (!ok) return;
    }
    setDraft({ ...draft, message: text, loaded: undefined });
    document.querySelector<HTMLTextAreaElement>('.commit-form textarea')?.focus();
  };

  const commitMenu = (e: React.MouseEvent) => {
    const templates = loadTemplates();
    ctx.menu(e, [
      { label: 'Commit and push', hint: COMMIT_PUSH_KEYS, disabled: !canCommit || !canPush, onClick: () => void commit(true) },
      { separator: true },
      {
        label: 'Skip hooks (--no-verify)',
        checked: !!draft.noVerify,
        onClick: () => setDraft({ ...draft, noVerify: !draft.noVerify }),
      },
      {
        label: coAuthors.length ? `Co-authors (${coAuthors.length})…` : 'Add co-authors…',
        onClick: () =>
          void chooseCoAuthors(ctx, coAuthors, info?.email).then((list) => list && setDraft({ ...draft, coAuthors: list })),
      },
      { separator: true },
      ...(info?.template ? [{ label: 'Insert repository template', onClick: () => void insert(info.template!) }] : []),
      ...templates.map((t) => ({ label: `Insert template: ${t.name}`, onClick: () => void insert(t.text) })),
      { label: 'Save message as template…', disabled: !draft.message.trim(), onClick: () => void saveTemplate(ctx, draft.message) },
      ...(templates.length ? [{ label: 'Remove templates…', onClick: () => void removeTemplates(ctx) }] : []),
    ]);
  };

  // Ticking Amend fills an empty box with the previous commit's message;
  // unticking it takes that message away again unless it was edited.
  // Co-authors and skip-hooks are kept whatever Amend does.
  const toggleAmend = async (amend: boolean) => {
    const kept = { coAuthors: draft.coAuthors, noVerify: draft.noVerify };
    if (!amend) {
      const untouched = draft.loaded !== undefined && draft.message === draft.loaded;
      setDraft({ ...kept, message: untouched ? '' : draft.message, amend });
      return;
    }
    if (draft.message.trim() || !snap.head) {
      setDraft({ ...kept, message: draft.message, amend });
      return;
    }
    try {
      const loaded = (await core<CommitDetail>('detail', { root: snap.repo.root, sha: snap.head })).message;
      setDraft({ ...kept, message: loaded, amend, loaded });
    } catch {
      setDraft({ ...kept, message: draft.message, amend });
    }
  };

  return (
    <div className="detail wip-panel" ref={panel}>
      <Before<Places>
        take={() => (shownLists.current === lists ? null : places(panel.current))}
        apply={(before) => {
          shownLists.current = lists;
          settle(panel.current, before);
        }}
      />
      <div className="detail-title">
        <h2>Uncommitted changes</h2>
        <span className="dim">on {snap.branch ?? 'detached HEAD'}</span>
      </div>
      <div className="file-group wip-unstaged" style={{ '--rows': Math.max(1, unstaged.length) } as React.CSSProperties}>
        <header>
          {selectedUnstaged ? (
            <SelectionHeader count={selectedUnstaged.length} onClear={clearSelection}>
              <button className="btn small" onClick={() => void stashChanges(ctx, selectedUnstaged)}>
                Stash
              </button>
              <button
                className="btn small"
                disabled={selectedUnstaged.every((f) => f.conflicted)}
                onClick={() => void discardFiles(ctx, selectedUnstaged.filter((f) => !f.conflicted))}
              >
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
      <Splitter
        id="wip"
        axis="y"
        className="between"
        label="Unstaged and staged files"
        total={(el) =>
          (el.previousElementSibling?.getBoundingClientRect().height ?? 0) + (el.nextElementSibling?.getBoundingClientRect().height ?? 0)
        }
      />
      <div className="file-group wip-staged" style={{ '--rows': Math.max(1, staged.length) } as React.CSSProperties}>
        <header>
          {selectedStaged ? (
            <SelectionHeader count={selectedStaged.length} onClear={clearSelection}>
              <button className="btn small" onClick={() => void stashChanges(ctx, selectedStaged)}>
                Stash
              </button>
              <button className="btn small" onClick={() => void ctx.op('unstage', { paths: filePaths(selectedStaged, true) })}>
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
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void commit(e.shiftKey);
            }
          }}
        />
        {(coAuthors.length > 0 || draft.noVerify) && (
          <div className="commit-chips">
            {coAuthors.map((c) => (
              <span key={c.email} className="chip removable" data-tip={`Co-authored-by: ${c.name} <${c.email}>`}>
                <Users size={11} />
                {c.name}
                <button
                  aria-label={`Remove co-author ${c.name}`}
                  onClick={() => setDraft({ ...draft, coAuthors: coAuthors.filter((x) => x.email !== c.email) })}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
            {draft.noVerify && (
              <span className="chip removable warn" data-tip="The pre-commit and commit-msg hooks will not run">
                Skipping hooks
                <button aria-label="Run hooks" onClick={() => setDraft({ ...draft, noVerify: false })}>
                  <X size={11} />
                </button>
              </span>
            )}
          </div>
        )}
        <div className="commit-options">
          <label className="check">
            <input
              type="checkbox"
              checked={draft.amend}
              disabled={!snap.head}
              onChange={(e) => void toggleAmend(e.target.checked)}
            />
            Amend previous commit
          </label>
          {summary > 0 && (
            <span
              className={`summary-count ${summary > SUMMARY_MAX ? 'over' : ''}`}
              aria-label={`Summary: ${summary} characters`}
              data-tip={
                summary > SUMMARY_MAX
                  ? `The summary is ${summary} characters: past ${SUMMARY_MAX}, most git tools cut it short`
                  : `The summary (first line) is ${summary} characters: keep it to ${SUMMARY_MAX} or fewer`
              }
            >
              {summary}
            </span>
          )}
        </div>
        <div className="split-btn">
          <button
            className="btn primary wide"
            disabled={!canCommit}
            onClick={() => void commit()}
            data-tip={`${COMMIT_KEYS} commits, ${COMMIT_PUSH_KEYS} commits and pushes`}
          >
            <span className="btn-label">
              {conflicts > 0
                ? 'Resolve conflicts to commit'
                : draft.amend
                  ? 'Amend commit'
                  : stageAllFirst
                    ? `Stage all and commit (${snap.files.length})`
                    : `Commit ${staged.length} staged file${staged.length === 1 ? '' : 's'}`}
            </span>
            {conflicts === 0 && <kbd aria-hidden="true">{COMMIT_KEYS}</kbd>}
          </button>
          <button className="btn split-more" aria-label="More commit options" data-tip="Commit and push, hooks, co-authors, templates" onClick={commitMenu}>
            <ChevronDown size={14} />
          </button>
        </div>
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
    <div className="detail commit-panel">
      <div className="commit-message">
        <h2 className="commit-subject">{subject}</h2>
        {body && <Markdown text={body} flavour="commit" className="commit-body" />}
      </div>
      {/* What it is, in one line: the hash (or stash), then its refs. */}
      <div className="commit-line">
        {stash && <span className="commit-kind">Stash</span>}
        <button className="sha-chip" data-tip="Copy full hash" onClick={() => ctx.copy(sha, 'Commit hash')}>
          {shortSha(sha)} <Copy size={11} />
        </button>
        {refs.map((r) => (
          <span key={r.name} className={`chip ${r.current ? 'current' : ''}`}>
            {r.short}
          </span>
        ))}
      </div>
      <div className="commit-people">
        <div className="author-line">
          <Avatar email={detail.email} name={detail.author} size={20} enabled={avatarsEnabled()} />
          <span className="commit-author" data-tip={`${detail.author} <${detail.email}>`}>
            {detail.author}
          </span>
          <span className="dim">{formatDate(detail.date)}</span>
        </div>
        {detail.committer !== detail.author && <div className="dim">Committed by {detail.committer}</div>}
        <div className="dim commit-parents">
          {visibleParents.length === 0
            ? 'Root commit: no parent'
            : visibleParents.length > 1
              ? 'Merge of '
              : 'Parent '}
          {visibleParents.map((p, i) => (
            <span key={p}>
              {i > 0 && ' and '}
              <button className="link mono" onClick={() => ctx.select(p, true)}>
                {shortSha(p)}
              </button>
            </span>
          ))}
        </div>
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
      <div className="file-group grow">
        <header>
          <span>
            {detail.files.length} changed file{detail.files.length === 1 ? '' : 's'}
            {detail.parents.length > 1 && !stash && <span className="dim"> vs first parent</span>}
          </span>
        </header>
        <div className="file-list">
          {detail.files.map((f, _, all) => {
            // A stash's untracked files live in a commit of their own.
            const specOf = (x: typeof f): DiffSpec =>
              x.source
                ? { kind: 'commit', sha: x.source, parent: null, path: x.path }
                : { kind: 'commit', sha, parent: detail.parents[0] ?? null, path: x.path, orig: x.orig };
            const open = () => ctx.openDiff(specOf(f), all.map(specOf));
            const inHistory = !f.source;
            const viewed = ctx.viewing?.kind === 'commit' && ctx.viewing.path === f.path && ctx.viewing.sha === (f.source ?? sha);
            return (
              <div
                key={`${f.source ?? ''}:${f.path}`}
                className={`file-row ${viewed ? 'selected' : ''}`}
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
                      : [
                          f.status === 'D'
                            ? {
                                label: 'Restore the version before this commit',
                                disabled: !detail.parents[0],
                                onClick: () => void restoreFile(ctx, f.path, detail.parents[0]),
                              }
                            : { label: 'Restore this version', onClick: () => void restoreFile(ctx, f.path, sha) },
                          // Reaches files that are unchanged now, such as a committed `.env`.
                          {
                            label: 'Stop tracking…',
                            disabled: f.status === 'D',
                            onClick: () => void untrackFiles(ctx, [{ path: f.path }]),
                          },
                          { separator: true },
                        ]),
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
  const workspace = wsPath(selected);
  if (workspace) return <WorkspacePanel key={workspace} path={workspace} />;
  if (selected === 'WIP' && snap.files.length > 0) return <WipPanel />;
  if (selected && selected !== 'WIP') return <CommitPanel sha={selected} />;
  if (snap.files.length > 0) return <WipPanel />;
  return (
    <div className="detail">
      <div className="empty">Select a commit to see its changes.</div>
    </div>
  );
}
