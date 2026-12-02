# Trellis

A fast, native visual Git client. Rust core, Tauri shell, a small React UI for the graph.

- **Commit graph** — every branch, tag, remote and stash drawn as coloured lanes, virtualised so large histories stay smooth. Uncommitted work shows as a node on top of `HEAD`.
- **Author pictures** — each commit is drawn as its author's picture (merges stay small dots; very wide histories fall back to dots). For a repository on github.com, Trellis asks GitHub which account made each author's commits, through your own `gh` command-line login (install [GitHub CLI](https://cli.github.com) and run `gh auth login`); only commit ids are sent, for commits already on that remote's branches (an author whose latest commit isn't pushed yet is looked up by an earlier pushed one), and the answers are cached in `.git/trellis-avatars.json` for a week. Otherwise a GitHub `users.noreply.github.com` address uses its GitHub avatar, and any other address is looked up on Gravatar by a SHA-256 hash of the address (the address itself is never sent). Authors without a picture get their initials. Turn pictures off from the graph header's context menu and nothing is fetched.
- **Pull requests** — for a repository on github.com, through your own `gh` login (install [GitHub CLI](https://cli.github.com) and run `gh auth login`). A *Pull requests* section in the sidebar lists the open ones with their checks (passed, failed, running), and branches with an open pull request carry its check status, in the sidebar and next to the current branch in the toolbar. Click one to see what it merges, its description (shown as plain text) and each check, with links to GitHub; check out its branch from there. *Create pull request…* (sidebar **+**, a branch's context menu, or the Push menu) pushes the current branch first if GitHub doesn't have all of it, then opens the pull request against the base branch you pick, optionally as a draft. Pull requests are read in the background when the repository opens, at most once a minute while you work, and right after a fetch, pull or push; pull requests go to the repository `gh repo set-default` names, else `upstream`, else `origin`. Repositories without a GitHub remote never contact GitHub.
- **Branch names** — hover truncated branch and tag pills in the graph (or `+N`) and they expand in place, over the graph, to every ref of that commit at full length.
- **Graph controls** — hide branches, remote branches, tags, a whole remote or all tags/remotes from the graph, or *solo* refs to see only their history (sidebar eye icons and ref context menus; remembered per repository). The filter is applied by the core when it builds the log (`git log --exclude=…` per ref kind, or only the soloed refs as tips), for the first paint as well as the full load, so the graph never flips. Hiding a ref removes its commits unless another shown ref reaches them, and drops its badge. **The checked-out branch is always shown:** HEAD stays a tip of the log and the working-tree node keeps its lane, so *Hide* is disabled for it (a remembered hide applies again once you switch away). While soloing, HEAD, stashes and other worktrees are left out unless soloed, and the working-tree node is drawn on its own. Filter by author to dim everyone else's commits and jump between matches, combined with the search box; rows are never removed, since lanes are laid out over the full list. Columns can be resized by dragging their header borders, reordered by dragging their titles, and shown or hidden from the header's context menu (remembered; the hash column starts hidden so the message gets the room); a column you hide stays hidden even when the window is wide, and narrow windows still drop the date, then the author, by themselves. The line from a ref badge to its commit is drawn only while the badges sit directly left of the graph.
- **Tooltips** — hover anything truncated (a long branch name in the sidebar, a path, a message) or any toolbar button to read it in full. The app draws its own tooltips because the macOS webview does not show native ones.
- **Tabs** — keep several repositories open at once; tabs are restored on launch, in the order you left them, and load on first view. ⌘T opens, ⌘1–9 jumps, Ctrl+Tab cycles, middle-click closes. Drag a tab sideways to reorder it (Escape cancels), or use *Move tab left/right* in its context menu. Double-click a tab's name (or press F2, or choose *Rename tab…*) to give it your own name: Enter saves, Escape cancels, and an empty name (or *Reset name*) goes back to the folder name. The name is remembered per repository and also shown in the toolbar and the recent lists; the tab's tooltip still shows the real path.
- **Sidebar** — local branches (with ahead/behind counts), remotes, tags, stashes and worktrees, including which branch is checked out in which worktree. Sections start collapsed. Names with slashes are grouped into nested folders (`astra/feature-101` sits in an `astra` folder), for local branches, each remote's branches and tags; folders start collapsed except the one holding the checked-out branch, and right-click offers expand/collapse all and hiding the whole folder from the graph. What is open is remembered per repository; typing in the filter opens everything that holds a match.
- **Toolbar** — Undo, Redo, Fetch, Pull (fast-forward / fast-forward only / rebase), Push (and force-with-lease), Branch, Stash, Pop.
- **Remotes** — add, rename and remove remotes, edit their URLs and fetch one at a time (click or right-click a remote's name in the sidebar). Set or unset a branch's upstream, push a tag, and delete a branch or tag on a remote; every remote delete asks first and names the remote and the ref. Refs on a remote are always addressed in full (`refs/heads/…`, `refs/tags/…`), so a branch and a tag with the same name are never confused.
- **Working tree** — stage, unstage and discard files, view diffs, commit or amend. Select several files with ⌘-click or Shift-click; the list's header buttons and the context menu then stage, unstage, discard or stash just those.
- **Committing** — ⌘↩ commits, ⌘⇧↩ commits and pushes. The caret next to the commit button holds *Commit and push*, *Skip hooks* (`--no-verify`, for the next commit only), co-authors (picked from the history's authors or typed in, added as `Co-authored-by` trailers, and kept for the following commits until removed) and message templates: the repository's `commit.template` (comment lines dropped) and your own saved ones, which every repository shares.
- **Ignore and stop tracking** — right-click an untracked file to ignore it (exactly that path, its extension or its folder; in the shared `.gitignore` or this clone's `.git/info/exclude`), or a tracked one to stop tracking it (kept on disk, optionally ignored). Rules match the path literally: `app/[id]/page.tsx` never ignores `app/i/page.tsx`.
- **Restore a file from a commit** — right-click a file in a commit's file list or its history to put that version in the working tree as an unstaged change (a deleted file: the version before). It can be undone.
- **Stashes** — stash everything, or only selected files (right-click a file, or select several). A stash's panel lists its untracked files too, and any one file can be applied on its own (hover it, or right-click): Git merges it in as it would the whole stash, never overwrites local edits, and keeps the stash.
- **Diffs** — inline or side by side (remembered), syntax highlighting chosen by file extension, and word-level highlights where a removed line is paired with an added one. The highlighter loads the first time a diff opens, so it never slows the first paint; very long lines and very large diffs are shown plain. File content is always displayed as text.
- **Hunk and line staging** — in a working-tree diff, stage, unstage or discard one hunk at a time, or pick single lines by clicking their line numbers (shift-click or drag for a range) and act on just those. Discards ask first and can be undone; hunks discarded together undo in one step. Untracked, renamed and conflicted files are staged as a whole; new and deleted files by whole hunk.
- **File history and blame** — right-click a file in the commit or working-tree panel. History lists every commit that changed the file, following renames, with the file's diff at the selected commit (each under the path it had then). Blame shows who last changed each line, grouped by commit, for the working copy or any commit; click a commit to select it in the graph.
- **Commit actions** (right-click) — checkout, branch, tag, cherry-pick, revert, reset soft/mixed/hard, merge, rebase.
- **Worktrees** — add, remove, prune, and double-click to switch the window to another worktree.
- **In-progress merges / rebases** — a banner with Continue and Abort; conflicted files are marked in the file list.
- **Conflict editor** — each conflict side by side, labelled from its marker lines (so the sides read correctly during a rebase), with the common ancestor for diff3-style markers. Take either side, both in either order, or edit the result, then *Save and mark resolved* writes the file and stages it. Line endings (CRLF) and the final newline are preserved exactly, and the file is refused if it changed on disk since it was opened. Binary and modify/delete conflicts, or any conflicted file from its context menu, can be resolved by taking one side for the whole file (a side that deleted the file removes it).

## Running

Requires [Rust](https://rustup.rs), Node 20+, pnpm, and `git` on your `PATH`.

```sh
pnpm install
pnpm start                 # dev mode with hot reload
pnpm build                 # release build → target/release/bundle/macos/Trellis.app

target/release/trellis /path/to/repo   # open a specific repository
```

The app restores your open tabs on launch; use **+** in the tab bar (or the **Repository** button) to open another repository.

## Loading

Opening a repository paints in two steps, then fills in the rest:

1. **Cache** — the top of the last complete snapshot is stored in `.git/trellis-cache.json`
   (never committed). Reopening a repository reads that one file and starts no git process.
2. **Reduced snapshot** — with no cache (first open), the graph, refs, stashes and worktrees are
   read with every git call running in parallel, skipping the two slow parts: working-tree status
   and per-branch ahead/behind counts.
3. **Complete snapshot** — replaces either of the above a moment later. Toolbar actions stay
   disabled until it lands, so nothing acts on stale state.

`cargo run --release -p trellis-core --example bench -- /path/to/repo` times each step.

## Undo and redo

Git has no undo, so Trellis keeps a journal of the actions you take in the app (stored in the
repository's `.git` directory, never committed) and reverses them:

| Action | Undo does |
| --- | --- |
| Commit / amend | `reset --soft` — your changes return to the index |
| Merge, pull, rebase, cherry-pick, revert, reset | `reset --keep` back to where the branch was |
| Checkout | checks out what you were on (and removes a branch the checkout created) |
| Create / delete branch or tag | deletes / restores it at the same commit |
| Stash (all or selected files) / drop stash | pops it / restores the dropped stash |
| Discard files, hunks or lines; restore a file from a commit | puts back exactly what was there (bytes, file mode, links) |
| Discard all | brings back the staged, unstaged and untracked changes (`stash apply --index`) |
| Hard reset over uncommitted work | moves the branch back and brings back the staged and unstaged changes (untracked files are never touched, as with git) |

Two rules keep this safe:

- **Undo never discards uncommitted work.** `reset --keep` refuses to run over local edits, so the undo fails with a message instead.
- **The journal never guesses.** If the repository changed outside Trellis since the action (HEAD is somewhere else), the undo is refused and the history is cleared.

Discarded content is kept in the repository's object store, unreferenced, like a dropped stash: it
lasts until Git's garbage collection prunes unreachable objects (two weeks by default). Undo never
overwrites newer work: if a file has changed since it was discarded (or Git has pruned the saved
content), that step is taken off the undo list and the older ones still undo. Undoing *Discard all*
waits for a clean working tree. When something can't be kept for undo (a submodule, or changes
while a merge or rebase is in progress, or conflicted files), Trellis says so before discarding.

Push, remote changes (adding, removing or deleting on a remote), stash pop/apply,
conflict resolutions and worktree changes are not undoable. Undoing a pull or a commit you already pushed only moves your local branch.

## Layout

```
core/        trellis-core: git runner, parsers, lane layout, operations + undo journal (no GUI deps)
src-tauri/   desktop shell: IPC command, file watcher, native dialogs
devserver/   serves the UI + the same core over HTTP on 127.0.0.1, for driving the UI in a browser
src/         React UI: graph, sidebar, detail panel, diff viewer
```

All git access shells out to your system `git` with argument arrays (so your credentials, SSH agent
and config work as usual), with prompts disabled and a timeout on every call.

## Testing

```sh
pnpm test        # cargo test -p trellis-core
pnpm typecheck
```

The tests build a throwaway repository (merges, diverged branches, a bare remote that is ahead and
behind, a stash, a second worktree, uncommitted changes) and exercise every operation including
undo/redo round trips. To poke at the UI in a browser against the same fixture:

```sh
pnpm devserver --fixture /tmp/trellis-demo
```

Browser tests drive the real UI in headless Chrome, each against a fresh fixture and its own dev
server (set `TRELLIS_CHROME` if Chrome is not in the default place):

```sh
pnpm e2e              # all of them
pnpm e2e conflicts    # only e2e/*conflicts*.test.mjs
```
