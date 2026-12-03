// Conflict editor shown over the graph: each conflict with both sides,
// labelled from its marker lines, and a choice per conflict. The core
// rebuilds the file from its bytes, so line endings and the final newline
// are kept exactly.
import { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { conflictSides, takeSide } from './actions.ts';
import { core } from './api.ts';
import type { ConflictFile, ConflictPart } from './types.ts';
import { useApp } from './ui.tsx';

type Take = 'ours' | 'theirs' | 'ours-theirs' | 'theirs-ours';
type Choice = { take: Take } | { text: string };
type Conflict = Extract<ConflictPart, { kind: 'conflict' }>;

/** Unchanged lines shown around each conflict before the rest folds away. */
const CONTEXT = 3;

const display = (text: string) => text.replace(/\r\n/g, '\n');
const trimEnd = (text: string) => display(text).replace(/\n$/, '');

function preview(c: Conflict, choice: Choice): string {
  if ('text' in choice) return choice.text;
  const [a, b] = {
    ours: [c.ours.text, ''],
    theirs: [c.theirs.text, ''],
    'ours-theirs': [c.ours.text, c.theirs.text],
    'theirs-ours': [c.theirs.text, c.ours.text],
  }[choice.take];
  return trimEnd(a + b);
}

function Lines({ text, empty }: { text: string; empty: string }) {
  const body = trimEnd(text);
  return body ? <pre className="conflict-text">{body}</pre> : <div className="conflict-empty">{empty}</div>;
}

/** Unchanged text between conflicts; long stretches fold to their edges. */
function Context({ text, first, last }: { text: string; first: boolean; last: boolean }) {
  const [open, setOpen] = useState(false);
  const lines = trimEnd(text).split('\n');
  const head = first ? 0 : CONTEXT;
  const tail = last ? 0 : CONTEXT;
  if (open || lines.length <= head + tail + 2) return <pre className="conflict-context">{lines.join('\n')}</pre>;
  const hidden = lines.length - head - tail;
  return (
    <>
      {head > 0 && <pre className="conflict-context">{lines.slice(0, head).join('\n')}</pre>}
      <button className="conflict-fold" onClick={() => setOpen(true)}>
        {hidden} unchanged line{hidden === 1 ? '' : 's'}
      </button>
      {tail > 0 && <pre className="conflict-context">{lines.slice(-tail).join('\n')}</pre>}
    </>
  );
}

export function ConflictView({ path }: { path: string }) {
  const ctx = useApp();
  const { snap } = ctx;
  const [file, setFile] = useState<ConflictFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choices, setChoices] = useState<(Choice | null)[]>([]);
  const [saving, setSaving] = useState(false);

  // Read once on open (and on request): re-reading on every refresh would
  // throw away the choices made so far. A stale file is refused on save.
  const load = useCallback(async () => {
    setError(null);
    try {
      const f = await core<ConflictFile>('conflict', { root: snap.repo.root, path });
      setFile(f);
      setChoices(Array(f.conflicts).fill(null));
    } catch (e) {
      setError((e as Error).message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, snap.repo.root]);
  useEffect(() => void load(), [load]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).closest('textarea, input');
      if (e.key === 'Escape' && ctx.active && !e.defaultPrevented && !typing && !document.querySelector('.overlay, .menu')) ctx.openDiff(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [ctx]);

  const status = snap.files.find((f) => f.path === path);
  const stillConflicted = !!status?.conflicted;
  const done = choices.filter(Boolean).length;
  const set = (i: number, choice: Choice | null) => setChoices((list) => list.map((c, j) => (j === i ? choice : c)));

  const save = async () => {
    if (!file || done < file.conflicts) return;
    setSaving(true);
    const res = await ctx.op('resolveConflict', { path, fingerprint: file.fingerprint, choices }, { quiet: true });
    setSaving(false);
    if (res.ok) {
      ctx.toast({ title: `Resolved ${path}`, detail: 'Saved with your choices and marked resolved (staged).' });
      ctx.openDiff(null);
    } else ctx.toast({ title: res.failed!, detail: res.error ?? 'Unknown error' }, 'error');
  };

  const whole = async (side: 'ours' | 'theirs') => {
    if (!status) return;
    const s = conflictSides(ctx, status)[side];
    if (await takeSide(ctx, path, side, s.label, s.deletes)) ctx.openDiff(null);
  };

  const sides = status ? conflictSides(ctx, status) : null;
  let index = -1;
  const partCount = file?.parts.length ?? 0;

  return (
    <div className="diff conflict-view">
      <header>
        <span className="chip warn">Conflict</span>
        <span className="diff-path">{path}</span>
        <span className="spacer" />
        {file && !file.wholeFile && (
          <span className="dim diff-count">
            {done} of {file.conflicts} resolved
          </span>
        )}
        {sides && stillConflicted && (
          <button
            className="btn small"
            onClick={(e) =>
              ctx.menu(e, [
                { label: `Take ${sides.ours.label} for the whole file`, onClick: () => void whole('ours') },
                { label: `Take ${sides.theirs.label} for the whole file`, onClick: () => void whole('theirs') },
                { separator: true },
                { label: 'Reload from disk', onClick: () => void load() },
              ])
            }
          >
            Whole file…
          </button>
        )}
        {file && !file.wholeFile && (
          <button
            className="btn small primary"
            disabled={!stillConflicted || done < file.conflicts || saving || ctx.busy}
            data-tip={done < file.conflicts ? 'Choose a resolution for every conflict first' : undefined}
            onClick={() => void save()}
          >
            Save and mark resolved
          </button>
        )}
        <button className="icon-btn" aria-label="Close conflict editor" data-tip="Close (Esc)" onClick={() => ctx.openDiff(null)}>
          <X size={16} />
        </button>
      </header>
      <div className="diff-body conflict-body">
        {error && <div className="empty">{error}</div>}
        {!stillConflicted && file && <div className="conflict-note">This file is no longer in conflict.</div>}
        {file?.wholeFile && sides && (
          <div className="conflict-whole">
            <p>{file.wholeFile}</p>
            <div className="conflict-whole-actions">
              {(['ours', 'theirs'] as const).map((side) => (
                <button
                  key={side}
                  className={`btn ${sides[side].deletes ? 'danger' : ''}`}
                  disabled={!stillConflicted || ctx.busy}
                  onClick={() => void whole(side)}
                >
                  Take {sides[side].label}
                  {sides[side].deletes ? ' (deletes the file)' : ''}
                </button>
              ))}
            </div>
          </div>
        )}
        {file &&
          !file.wholeFile &&
          file.parts.map((part, p) => {
            if (part.kind === 'text') {
              return <Context key={p} text={part.text} first={p === 0} last={p === partCount - 1} />;
            }
            const i = ++index;
            const choice = choices[i];
            const pick = (take: Take) => set(i, { take });
            const chosen = (take: Take) => !!choice && 'take' in choice && choice.take === take;
            const { ours, base, theirs } = part;
            return (
              <section key={p} className={`conflict ${choice ? 'decided' : ''}`} aria-label={`Conflict ${i + 1}`}>
                <div className="conflict-head">
                  <strong>
                    Conflict {i + 1} of {file.conflicts}
                  </strong>
                  <span className="spacer" />
                  {choice && (
                    <button className="btn small" onClick={() => set(i, null)}>
                      Undo choice
                    </button>
                  )}
                </div>
                <div className="conflict-sides">
                  {[
                    { side: ours, take: 'ours' as const, cls: 'ours' },
                    { side: theirs, take: 'theirs' as const, cls: 'theirs' },
                  ].map(({ side, take, cls }) => (
                    <div key={take} className={`conflict-side ${cls} ${chosen(take) ? 'chosen' : ''}`}>
                      <div className="conflict-label" data-tip={side.label}>
                        {side.label || (take === 'ours' ? 'Current' : 'Incoming')}
                      </div>
                      <Lines text={side.text} empty="(no lines)" />
                      <button className="btn small" onClick={() => pick(take)}>
                        Take {side.label || (take === 'ours' ? 'current' : 'incoming')}
                      </button>
                    </div>
                  ))}
                </div>
                {base && (
                  <details className="conflict-base">
                    <summary>Common ancestor{base.label ? ` (${base.label})` : ''}</summary>
                    <Lines text={base.text} empty="(no lines)" />
                  </details>
                )}
                <div className="conflict-actions">
                  <button className={`btn small ${chosen('ours-theirs') ? 'on' : ''}`} onClick={() => pick('ours-theirs')}>
                    Both: {ours.label} first
                  </button>
                  <button className={`btn small ${chosen('theirs-ours') ? 'on' : ''}`} onClick={() => pick('theirs-ours')}>
                    Both: {theirs.label} first
                  </button>
                  <button
                    className={`btn small ${choice && 'text' in choice ? 'on' : ''}`}
                    onClick={() => set(i, { text: choice ? preview(part, choice) : trimEnd(ours.text) })}
                  >
                    Edit result
                  </button>
                </div>
                {choice && (
                  <div className="conflict-result">
                    <div className="conflict-label">Result</div>
                    {'text' in choice ? (
                      <textarea
                        aria-label={`Result of conflict ${i + 1}`}
                        spellCheck={false}
                        value={choice.text}
                        rows={Math.min(16, Math.max(3, choice.text.split('\n').length + 1))}
                        onChange={(e) => set(i, { text: e.target.value })}
                      />
                    ) : (
                      <Lines text={preview(part, choice)} empty="(the conflict is removed: no lines)" />
                    )}
                  </div>
                )}
              </section>
            );
          })}
      </div>
    </div>
  );
}
