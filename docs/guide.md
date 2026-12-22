# Trellis guide

Everything Trellis does, in detail. For the short version, see the [README](../README.md).

A fast, native visual Git client. Rust core, Tauri shell, a small React UI for the graph.

- **Commit graph** — every branch, tag, remote and stash drawn as coloured lanes, virtualised so large histories stay smooth. Uncommitted work shows as a node on top of `HEAD`.
- **Wide histories** — the graph column shows five lanes; swipe sideways over it (or Shift-scroll, or drag the bar under it) for the rest, or drag its border to make it wider. The coloured edge of each row is its commit's lane, in view or not.
- **Author pictures** — each commit is drawn as its author's picture (merges stay small dots). For a repository on github.com, Trellis asks GitHub which account made each author's commits, through your own `gh` command-line login (install [GitHub CLI](https://cli.github.com) and run `gh auth login`); only commit ids are sent, for commits already on that remote's branches (an author whose latest commit isn't pushed yet is looked up by an earlier pushed one), and the answers are cached in `.git/trellis-avatars.json` for a week. Otherwise a GitHub `users.noreply.github.com` address uses its GitHub avatar, and any other address is looked up on Gravatar by a SHA-256 hash of the address (the address itself is never sent). Authors without a picture get their initials. Turn pictures off from the graph header's context menu and nothing is fetched.
- **Pull requests** — for a repository on github.com, through your own `gh` login (install [GitHub CLI](https://cli.github.com) and run `gh auth login`). A *Pull requests* section in the sidebar lists the open ones with their checks (passed, failed, running), and branches with an open pull request carry its check status, in the sidebar and next to the current branch in the toolbar. Click one to see what it merges, its description and its conversation (comments, reviews and the review comments on its diff, grouped into threads under the lines they are on; all as [rich text](#rich-text), read from GitHub when you open it and when you press refresh) and each check; the pull request takes the detail panel's room while it is open, with links to GitHub; check out its branch from there. *Create pull request…* (sidebar **+**, a branch's context menu, or the Push menu) pushes the current branch first if GitHub doesn't have all of it, then opens the pull request against the base branch you pick, optionally as a draft. Pull requests are read in the background when the repository opens, at most once a minute while you work, and right after a fetch, pull or push; pull requests go to the repository `gh repo set-default` names, else `upstream`, else `origin`. Repositories without a GitHub remote never contact GitHub.
- **Branch names** — hover truncated branch and tag pills in the graph (or `+N`) and they expand in place, over the graph, to every ref of that commit at full length. A local branch and its remote copy of the same name (`main` and `origin/main`) on the same commit show as one pill, `main`, with both the branch icon (local) and the cloud icon (remote); its context menu has the branch's actions plus the remote copy's (delete it from the remote, hide it in the graph). When they are on different commits, or the remote copy is hidden, each keeps its own pill.
- **Resizable panes** — drag the edge between the sidebar and the graph, or between the graph and the detail panel, to resize them; inside panels, drag the divider between unstaged and staged files, between a workspace's commits and its changed files, and between a pull request's description and its checks. Double-click a divider (or press Home on it) to restore its default; with a divider focused, the arrow keys move it (Shift for bigger steps). Sizes are remembered and shared by every tab, and the graph always keeps at least 360 px.
- **Notifications** — appear at the top of the window, under the toolbar (so they never cover its buttons), centred over the graph, newest first. Each says what happened in a title naming the branches, commits and files involved ("Merged agent/search into main", "Pushed main to origin/main", "Couldn't rebase main onto feature/x") with the details under it (how to undo it, or git's own message when something failed; an operation that stopped on conflicts says so and what to do next). The same notice repeated counts up instead of stacking; hovering one keeps it open.
- **Graph controls** — hide branches, remote branches, tags, a whole remote or all tags/remotes from the graph, or *solo* refs to see only their history (sidebar eye icons and ref context menus; remembered per repository). The filter is applied by the core when it builds the log (`git log --exclude=…` per ref kind, or only the soloed refs as tips), for the first paint as well as the full load, so the graph never flips. Hiding a ref removes its commits unless another shown ref reaches them, and drops its badge. **The checked-out branch is always shown:** HEAD stays a tip of the log and the working-tree node keeps its lane, so *Hide* is disabled for it (a remembered hide applies again once you switch away). While soloing, HEAD, stashes and other worktrees are left out unless soloed, and the working-tree node is drawn on its own. Filter by author to dim everyone else's commits and jump between matches, combined with the search box; rows are never removed, since lanes are laid out over the full list. Columns can be resized by dragging their header borders, reordered by dragging their titles, and shown or hidden from the header's context menu (remembered; the hash column starts hidden so the message gets the room); a column you hide stays hidden even when the window is wide, and narrow windows still drop the date, then the author, by themselves. The line from a ref badge to its commit is drawn only while the badges sit directly left of the graph.
- **Tooltips** — hover anything truncated (a long branch name in the sidebar, a path, a message) or any toolbar button to read it in full. The app draws its own tooltips because the macOS webview does not show native ones.
- **Tabs** — keep several repositories open at once; tabs are restored on launch, in the order you left them, and load on first view. ⌘T opens, ⌘1–9 jumps, Ctrl+Tab cycles, middle-click closes. Drag a tab sideways to reorder it (Escape cancels), or use *Move tab left/right* in its context menu. Double-click a tab's name (or press F2, or choose *Rename tab…*) to give it your own name: Enter saves, Escape cancels, and an empty name (or *Reset name*) goes back to the folder name. The name is remembered per repository and also shown in the toolbar and the recent lists; the tab's tooltip still shows the real path.
- **Tab groups** — keep the repositories of one project together: *Add tab to new group* in a tab's context menu makes a group and opens its name to edit (or press F2 on the group's header, or choose *Rename group…*); *Add tab to group* / *Move tab to group* and *Remove from group* put tabs in and take them out. Drag a tab onto a group's header (it lights up) to add it at the group's end — a collapsed group stays collapsed — or onto one of the group's tabs to add it there; dropped at the very ends of the header, it lands just before or after the group instead. Click the header (or press Enter on it) to collapse the group to that header (its tabs fold shut, and fold open again when it opens, unless the system asks for reduced motion), which then counts the group's agents — a workspace shown by more than one of its tabs (worktrees of one repository) counts once; open, each tab counts its own and the header none. Collapsing the group of the tab in front brings the nearest tab outside it forward. ⌘1–9 and Ctrl+Tab go through the tabs in sight. The header's menu can also open a repository into the group, *Ungroup* (keeping the tabs) or close the group with its tabs. Groups, their names and whether they are collapsed are restored with the tabs.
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
- <a id="rich-text"></a>**Rich text** — commit messages, pull request descriptions and comments are shown with their Markdown formatting: **bold**, *italic*, ~~strikethrough~~, `code`, code blocks, lists, links and, in pull requests, headings, task lists, tables, quotes and character references (`&lt;`). Commit messages keep their line breaks and indentation as git shows them, and `snake_case_names` stay as written. Pull request text also shows the HTML GitHub shows, which bots such as CodeRabbit write a lot of: folding `<details>`/`<summary>` sections, `<blockquote>`, `<table>`, lists, headings, `<pre>`, `<b>`, `<i>`, `<code>`, `<a href>`, `<sub>`, `<kbd>` and the like, with the Markdown inside them. A block tag counts where an HTML block begins (at the start of a line, or inside another); code is never read as HTML. The text is untrusted, so it is never handed to the page as HTML: those tags are rebuilt as the app's own elements, with no attribute but a checked link address, an alignment, `open` and a list's start; any other tag (a `<script>`, an `<iframe>`) shows as text; template `<!-- comments -->` are left out; links open in your browser and only for `http(s)`; and pictures are never fetched (each is a link to it).
- **Commit actions** (right-click) — checkout, branch, tag, cherry-pick, revert, reset soft/mixed/hard, merge, rebase.
- **Agent workspaces** — the *Agents* list at the top of the sidebar is an [attention queue](#attention-queue) of every worktree as a place an agent may be working: what needs you first (an agent waiting for your input), then finished work ready to review, failed or crashed agents, and agents at work, with a count on the section, on the repository's tab and on the dock icon. Each shows the agent and its task (from its [session record](#session-record)), whether it is working, waiting for you, idle, stale or finished (Trellis decides that itself), commits ahead of and behind its base, uncommitted files, a merge or rebase in progress there, the last activity and its pull request with checks. Click one to review everything it changed since its base, committed or not, with the usual diff view; merge it into the current branch (undoable), open or create its pull request, open it in a tab (double-click) or discard it. **+** makes a new workspace for an agent. See [Agent workspaces](#agent-workspaces).
- **In-progress merges / rebases** — a banner with Continue and Abort; conflicted files are marked in the file list.
- **Conflict editor** — each conflict side by side, labelled from its marker lines (so the sides read correctly during a rebase), with the common ancestor for diff3-style markers. Take either side, both in either order, or edit the result, then *Save and mark resolved* writes the file and stages it. Line endings (CRLF) and the final newline are preserved exactly, and the file is refused if it changed on disk since it was opened. Binary and modify/delete conflicts, or any conflicted file from its context menu, can be resolved by taking one side for the whole file (a side that deleted the file removes it).

## Agent workspaces

Run several coding agents at once, each in its own worktree, and manage them from the
*Agents* list at the top of the sidebar.

**What each workspace shows.** Everything but the agent is read from git and the file system and
needs nothing from the agent:

- **Uncommitted files** (staged, unstaged and untracked) and a **merge, rebase, cherry-pick or
  revert in progress** there.
- **Commits ahead of and behind its base.** The base is the branch's upstream; when the upstream is
  only the branch's own published copy (`agent/x` tracking `origin/agent/x`, which says nothing but
  what is unpushed) or there is none, it is the repository's default branch: the branch the
  `origin/HEAD` of a remote names, else `main`, else `master`, taken locally when that branch exists
  here (that is where work gets merged). A detached worktree is compared with the default branch.
  The default branch itself is compared with its upstream.
- **Last activity**: the latest of its last commit, a change to its index or HEAD, and the newest
  modification time among its changed files.
- **Pull request and checks**, from the same `gh` reading as the *Pull requests* section.
- **The agent**, when the worktree has a [session record](#session-record): its name and task, and a
  dot for Trellis's verdict:

  | Dot | Verdict | When |
  | --- | --- | --- |
  | filled, pulsing | working | the record says *working*, its process is running and something changed in the last 15 minutes |
  | amber, haloed | needs you | the record says *waiting* (for your input) and its process is running, however long it has waited |
  | muted teal | idle | the record says *working* and its process is running, but nothing changed for 15 minutes; or the session has just started and nothing has been asked yet (`prompted: false`) |
  | red ring | stale | the record says *working* or *waiting*, but its process is gone (or the process id now belongs to a program that started after the session did): the agent crashed or was killed |
  | grey / red | finished / failed | the record says *done* (or the session ended) / *failed* |

  Without a process id, the verdict rests on activity alone: working while something changed in
  the last 15 minutes, stale after that; waiting for you until nothing has happened for 12 hours
  (a terminal closed without the session ending), stale after that. The record's own word is
  never taken for whether the agent is still there.

<a id="attention-queue"></a>
**The attention queue.** The list is sorted, and grouped under headings, by what each workspace
needs from you (in git's order within a group):

1. **Needs you**: its agent is waiting for your input. Answer it where the agent runs; Trellis can't.
2. **Ready to review**: its agent finished (said *done*, or its session ended) and left work, commits
   ahead of its base or uncommitted files, with something changed since its session started (a
   session that only answered questions on a branch that was already ahead leaves nothing). It stays here, record and all, until you merge it
   (merging a finished workspace from Trellis marks it reviewed), discard it, or *Mark reviewed*
   (panel or right-click; *Put back in review* undoes that). A finished agent that left nothing to
   review goes straight to *Finished*.
3. **Failed or stale**: its agent failed, crashed or wrote a record Trellis can't use. *Mark
   reviewed* moves it out of the way.
4. **Working**: at work, idle included.
5. **Finished** (nothing to review, or reviewed) and **No agent**.

Each tab and the *Agents* list's header show a badge for each of the first two
groups and for *Working*, with its count: amber for waiting for you, teal for ready to review, green
for agents at work. The first two are also counted on the **dock icon's badge**, for every open
repository. When a workspace moves into one of them, a
notification says so if the window has focus; if it doesn't, the dock icon bounces once. The app
reads the queue for all open tabs every 10 seconds (and when the window regains focus) on a thread
of its own, so the badge stays current while the window is hidden. That reading is cheap: a
repository without any session record costs a few file looks and no git at all; one with records,
a worktree listing and its refs, then records, process ids and git's own file times, read once
however many tabs show it. Only agents that finished and weren't reviewed have their worktree read
(`git status`), to tell whether they left work, and only again when their record, index or HEAD
changes or a minute has passed. (Without a process id
to check, that reading counts only git's own files as recent activity, so such an agent may show as
stale there a little sooner than in the list.)

**Inactive for weeks.** A workspace with no changes for 14 days (no commit, no change to its
index or HEAD, no edited file) shows its age with an amber clock in the list, and the panel says
how long; so does a pull request that GitHub hasn't seen updated for 14 days, in the *Pull
requests* section and over the graph. The main worktree (the repository itself) and a workspace
whose agent is still there are never marked. ("Stale" is kept for a crashed agent.)

**Open in Ghostty.** A workspace's terminal button (on its row when you hover it, and always while
its agent waits for you), its right-click menu, its panel and the *waiting for you* banner bring its
[Ghostty](https://ghostty.org) tab forward: the tab whose foreground process is the agent's (or a
launcher above it, such as `codex`'s), else a tab whose folder is in the workspace (not in a
worktree nested in it), an agent's tab before a plain shell; with none, a new Ghostty tab opens in
the workspace's folder. It goes through Ghostty's scripting (macOS, checked with Ghostty 1.4): the
first time, macOS asks whether Trellis may control Ghostty (*System Settings → Privacy & Security →
Automation*). Other terminals are not supported: Ghostty is the one that says which process runs
in each tab.

**Review.** Click a workspace: the right panel shows the agent, its state, the commits it made since
it left its base, and every file that differs between that point and its working tree, committed or
not (a dot marks uncommitted changes). Click a file for its diff over the graph; diffs of another
worktree are read-only. From the panel (or the right-click menu): open it in a tab, show its latest
commit in the graph, merge it into the current branch (the ordinary merge, so ⌘Z undoes it; only
commits are merged, and the dialog says when uncommitted files stay behind), show or create its pull
request (an unpushed branch is pushed from the workspace first), or discard it.

**Discard** removes the worktree's folder and, if you tick the box, its branch. The dialog says
exactly what is lost: how many uncommitted files (lost for good), and how many commits are on no
other branch, remote branch or tag (lost with the branch; deleting the branch itself can be undone).
The counts are taken again when you confirm: if the workspace holds more by then, nothing happens.
While an agent is still there (working, idle or waiting for you) it asks a second time. The main worktree
and the one open in the window can't be discarded.

**New agent workspace** (**+**): a new branch from the start point you pick, in a new worktree next
to the main one (`<repository>-<branch>`, numbered if taken) or a folder you name. The branch tracks
nothing, so an agent's push can never land on the branch it started from. Trellis shows the folder
with a copy button; it never starts or messages agents. To have Claude Code, Codex, Gemini CLI or
Copilot CLI sessions show up by themselves, [connect the agent](#connecting-claude-code) once.

**Staying fresh, cheaply.** Workspaces are read apart from the snapshot, so they never slow the first
paint: one git status and one ahead/behind count per worktree, all worktrees in parallel, each git
call with a 15-second timeout. A reply waits at most 2.5 seconds; a slower worktree shows as it was
last read (or as unknown) and is picked up later, never holding up the others. The file watcher
sees the shared git directory and the files of the worktree on screen (reloading when one changes
that git doesn't ignore), so file edits in other worktrees don't reach it: while the
section or a workspace panel is open and the window is visible, workspaces are read every 10
seconds, after each reload of the repository (at most every 2 seconds), and when the attention
queue sees an agent change. The attention queue itself is read separately and much more cheaply
(see [above](#attention-queue)), every 10 seconds for every open tab, whether or not anything is
shown. These reads never write any worktree's index. Session records are ignored by the file
watcher, so agents can rewrite theirs as often as they like without reloading anything.

<a id="session-record"></a>
### The session record

Any agent, hook or script can say which agent works in a worktree by writing
`trellis-agent.json` in that worktree's own git directory (`git rev-parse --absolute-git-dir`:
`.git/` for the main worktree, `.git/worktrees/<name>/` for the others). It is never committed and
is deleted with the worktree. The [`trellis` tool](#for-agents) writes it for you.

```json
{
  "version": 1,
  "agent": "claude-code",
  "session": "33cc5a4a-7ce2-43ac-bd9e-1b07d0e51fea",
  "task": "Add rate limiting to the upload endpoint",
  "started": 1796176903,
  "pid": 65797,
  "status": "working"
}
```

| Field | | |
| --- | --- | --- |
| `version` | required | `1`. A record with another version is shown as unreadable. |
| `agent` | required | Which agent: `claude-code`, `codex`, `aider`, a script's name. Up to 40 characters are shown. |
| `status` | required | `working`, `waiting` (for input), `done` or `failed`. |
| `task` | recommended | One line saying what it is doing. Up to 200 characters are shown. |
| `session` | recommended | The agent's own session id. Up to 100 characters. |
| `started` | recommended | When this process began this session, in seconds since 1970 (milliseconds are accepted). With `pid`, it tells a reused process id from the agent's. |
| `pid` | recommended | The agent's long-lived process (not a shell that exits right away). Without it, liveness rests on activity alone. |
| `prompted` | optional | `false` while nothing has been asked in the session yet: it is then idle, not waiting for you. Absent counts as `true`. |
| `ended` | optional | When the session ended, in seconds. Written by `trellis session end`; the record then stays, as finished work to review. |
| `reviewed` | optional | When its work was marked reviewed, in seconds. Written by Trellis (*Mark reviewed*, or merging a finished workspace); takes it out of the review queue. A status of `working` or `waiting` set by `trellis session update` clears it and `ended`. |

Rules of the contract:

- **Unknown fields are ignored**, so writers may add their own; the `trellis` tool keeps them when it
  updates a record. New optional fields don't change `version`; a change old readers would
  misread does.
- **A bad field is dropped, not the record**: a wrong type or a value out of range is left out and
  named in the workspace panel.
- **Write it atomically**: write `trellis-agent.json.<anything>.tmp` (or `trellis-agent.json.tmp`)
  next to it and rename it over the record, so a reader never sees half of one. The app's file
  watcher ignores both names.
- **It is untrusted display data.** Trellis reads at most 16 KB, never follows a link or reads a
  special file, removes control and invisible characters, shows every string as text, and never
  runs anything from it or uses its strings as paths or arguments.

## For agents

`trellis` (in `cli/`) gives agents and hook scripts the repository state in one call and writes
the session record. Build it with `cargo build --release -p trellis-cli` (or
`cargo install --path cli`) and run it anywhere inside a worktree. It changes nothing but the
session record. Output is JSON on stdout; an error is `{"error": "…"}` on stderr (plus `"usage"`
for a mistake in the command line) with exit code 1, never 2, which agents' hooks treat as "block"
(Claude Code's Stop hook: "don't stop"). `run` exits as the command it ran did.

```sh
trellis status --json         # this worktree
trellis worktrees --json      # every worktree, as the workspace list shows them
trellis session start --agent <name> --task <text> [--session <id>] [--pid <n>]
trellis session update --status <working|waiting|done|failed> [--task <text>]
trellis session end           # keeps the record: done (unless failed), ended now; ready to review
trellis session clear         # removes the record
trellis run [--agent <name>] [--task <text>] -- <command> [<args>…]
trellis hook <agent> [<event>] # what the hooks Trellis connects run (see Connecting agents)
```

`status --json`:

```json
{
  "root": "/work/app-agent-x",
  "branch": "agent/x",
  "head": "8f2c…",
  "upstream": "origin/agent/x",
  "ahead": 1,
  "behind": 0,
  "files": [
    { "path": "src/a.rs", "orig": null, "staged": "M", "unstaged": null, "untracked": false, "conflicted": false }
  ],
  "operation": { "kind": "merge", "conflicted": ["src/b.rs"], "ours": "agent/x", "theirs": "main" }
}
```

`branch` is `null` when HEAD is detached, `head` before the first commit, `upstream` without one
(`ahead`/`behind` are then 0). `staged` and `unstaged` are git's status letters (`M`, `A`, `D`, `R`,
`T`) or `null`. `operation` is `null` unless a merge, rebase, cherry-pick or revert is in progress
(`kind`) or files are conflicted; `ours` and `theirs` say what each side of the conflicts is.

`worktrees --json` is `{ "defaultBranch": "main", "list": [ … ] }`, one entry per worktree, main
first: `path`, `branch`, `head`, `changed`, `conflicted`, `opState`, `base`, `ahead`, `behind`,
`lastActivity` (seconds), `error`, `pending`, `attention` (its place in the
[attention queue](#attention-queue): `needs-you`, `review`, `trouble`, `working`, `quiet` or `none`)
and `agent`, which is `null` or the record's fields (`name`, `session`, `task`, `started`, `pid`,
`status`, `written`, `ended`, `reviewed`) with Trellis's verdict: `liveness` (`live`, `waiting`,
`idle`, `stale`, `done`, `failed` or `unknown`), `reason`, `problems` and `unreadable`. A count that
could not be read is `null`.

`session start` writes a new record (status `working`, started now, a generated `session` id if you
give none) and prints `{ "path": …, "record": { … } }`; `session update` changes the status and
optionally the task; `session end` marks the session finished (status `done`, unless it failed,
and `ended` now) and prints `{ "path": …, "record": { … } }`, so its work shows as ready to review
until it is merged, discarded or marked reviewed (an unreadable record is removed instead, and
`"removed": true` printed); `session clear` removes the record and prints `{ "path": …, "removed": true }`.

`run` is for an agent Trellis can't connect (aider, a script of your own): it runs the command in
this terminal, signed in to the worktree while it runs: the agent is the command's name (or
`--agent`), and so is the task (or `--task`; never the rest of the command line, which may hold a
key), the process is `trellis run`'s own (it lasts exactly as long as the command), the status
*working*. When the command exits, the session ends: *done* when it exited with 0 or you stopped it
(Ctrl-C, or closing the terminal), *failed* otherwise. `run` prints nothing of its own and exits
as the command did (killed by a signal, it is killed by the same one). A name or task it can't use, or
a folder outside a worktree, is said before anything runs. It can say when the agent is working, finished or gone, but not when it waits
for you: that takes hooks.

<a id="connecting-claude-code"></a>
### Connecting agents

Trellis connects four agents with one click: **Claude Code**, **Codex**, **Gemini CLI** and
**Copilot CLI**. Until one is connected, the *Agents* list shows **Connect agents…** at the
top of its list, which lists them (the ones used on this computer first); the section's **⋯** menu
always has a *Connect*, *Reconnect* or *Disconnect* item for each. A dialog says exactly what
connecting does: Trellis adds its hooks to the agent's settings, and from then on every session of
that agent signs in to the worktree it works in, in any repository.

| Agent | Where the hooks go | Timeout written |
| --- | --- | --- |
| Claude Code | `~/.claude/settings.json` (or in `$CLAUDE_CONFIG_DIR`), among your own | 5 s |
| Codex | `~/.codex/hooks.json` (or in `$CODEX_HOME`), among your own | 3 s (Codex's limit for `SessionEnd`) |
| Gemini CLI | `~/.gemini/settings.json` (or under `$GEMINI_CLI_HOME`), among your own | 5000 ms |
| Copilot CLI | `~/.copilot/hooks/trellis.json` (or in `$COPILOT_HOME`): a file of Trellis's own | 5 s |

Each agent's events mean the same few things to the session's record:

| Meaning | Claude Code | Codex | Gemini CLI | Copilot CLI | The session's record |
| --- | --- | --- | --- | --- | --- |
| starts | `SessionStart` | `SessionStart` | `SessionStart` | `sessionStart` | written: the session id, the agent's process, status *waiting* with nothing asked yet (`prompted: false`), shown as idle: a session you just opened doesn't need you. After compacting, the status stands |
| a prompt | `UserPromptSubmit` | `UserPromptSubmit` | `BeforeAgent` | `userPromptSubmitted` | *working*, and the first line of the prompt becomes the task (a command or a reply under 16 characters, a "yes" or "go on", leaves the task as it was) |
| waits for you | `Notification`, `Stop` | `PermissionRequest`, `Stop`, `Interrupt` | `Notification`, `AfterAgent` | `notification`, `agentStop` | *waiting* (for you): its turn ended, it asks for a permission, or it sat idle. A notice that asks nothing (Claude Code's "login worked", Copilot's "a background shell or agent finished") changes nothing |
| a tool ran | `PostToolUse` | `PostToolUse` | `AfterTool` | `postToolUse` | *working* again, if it was waiting (a permission was granted); after any other tool, nothing is written |
| ends | `SessionEnd` | `SessionEnd` | `SessionEnd` | `sessionEnd` | finished, if it is this session's: *done* and ended now, as `trellis session end` does |

Any of them signs the session in when the record is missing (another session's hook removed it,
or it was deleted by hand). Two sessions in one worktree share one record: the one that last did
something has it.

Claude Code's hooks are all the same command, `'<trellis>' hook claude-code --pid "$PPID" >/dev/null 2>&1 || true`;
the others name their event, as in `'<trellis>' hook codex Stop >/dev/null 2>&1 || true`, and find
the agent's process themselves (the first process up from the hook that is not a shell). `<trellis>`
is the app's own binary, so the hooks always match the app; the `trellis` tool answers the same
command. The hook reads the JSON the agent hands it, prints nothing and never fails, so it can't
add to a conversation, answer a permission request or hold a session up; outside a git repository
it does nothing. Nothing leaves your computer: the record is a file in the repository's `.git` folder.

**Your settings file is yours.** Only Trellis's own hooks are added or removed (a hook counts as
Trellis's when its program is named `trellis` or `trellis-app` and what follows is `hook <agent>`
for an agent Trellis knows, or the older `session start`, `update` or `end`); every other key
stays, in the order it was in. The previous file is kept next to it as `<file>.trellis-backup`
(next to the file a link points to), the new one is renamed into place, and a link is followed,
not replaced. A file that is not valid JSON, or whose `hooks` are not in the shape the agent
documents, is refused and left as it is, and so is a link to a file that isn't there. Connecting
twice changes nothing. A hook that runs a bare `trellis` counts when `trellis` is on your `PATH`.
Copilot CLI reads every file in its hooks folder, so its hooks get a file of their own, which
disconnecting removes.

**Codex.** Codex runs a hook only once you trust it: after connecting, type `/hooks` in Codex and
trust Trellis's. A changed hook needs trusting again, and reconnecting (say, after moving the app)
changes them. If your own Codex hooks are under `[hooks]` in `config.toml`, Codex loads those and
Trellis's `hooks.json` both, and warns at startup that a folder should use one format; moving
yours to `hooks.json` quiets it. Codex ends a session (`SessionEnd`) when it closes, and also once
a conversation has sat idle for 30 minutes without being open anywhere. Codex's older `notify`
setting is not used: it holds a single program, often someone else's.

**Repairing.** The row reads **Reconnect *agent*…** when Trellis's hooks are there but not right:
the app has moved (its hooks run a program that is gone), one was removed, they are another
agent's, or they are the `trellis session …` hooks earlier versions of this README had you write
by hand. Reconnecting replaces them.

**What has been checked.** Claude Code 2.1.334 on macOS, headless (`claude -p`) with only these
hooks loaded: the record carried the real session id, the `claude` process and the prompt as its
task, read *waiting* after the reply, and once the session ended it was handled as the *ends* row
says (at the time of that check, removed; it is now kept as finished). Interactive sessions were
not checked. Codex, Gemini CLI and Copilot CLI are connected as their hook documentation describes
(event names, settings files, input fields, timeout units; Gemini CLI's `GEMINI_CLI_HOME` as its
source reads it), and the test suite runs the hooks Trellis writes the way those documents say
the agents run them; they have not yet been checked against the agents themselves. Two things
rest on that: Copilot CLI's documentation doesn't say its hooks read their input on standard
input (Codex's and Gemini CLI's do), and none of the three says how a hook command is started.
Which process is the agent's rests on the agent running hooks through a shell it starts itself:
if a session reads as *stale* while it is still running, that is the place to look. Gemini CLI's `SessionEnd` is best effort: when it doesn't
arrive, a session that ended normally shows as stale rather than ready to review. Connecting is
refused on Windows: the commands are POSIX shell lines. New sessions pick the hooks up; one that
is already running may need a restart. The agents' own transcripts are not read: their formats
are internal to them.

**Other agents** sign in with `trellis session start` and friends, above, or run under
`trellis run`, which signs them in for as long as they run (see [For agents](#for-agents)). Any
agent can still name its own task with `trellis session update --status working --task "…"`; with
hooks connected, the next long enough prompt replaces it.

With hooks connected, every turn an agent finishes puts its workspace under *Needs you* until you
reply, and a session that ends with changes or commits left puts it under *Ready to review*.

## Running

Requires [Rust](https://rustup.rs), Node 20+, pnpm, and `git` on your `PATH`.

```sh
pnpm install
pnpm start                 # dev mode with hot reload
pnpm build                 # release build → target/release/bundle/macos/Trellis.app

target/release/trellis-app /path/to/repo   # open a specific repository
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
conflict resolutions and worktree changes are not undoable (discarding a workspace deletes its
folder for good; deleting its branch with it can be undone). Undoing a pull or a commit you already pushed only moves your local branch.

## Layout

```
core/        trellis-core: git runner, parsers, lane layout, operations + undo journal (no GUI deps)
src-tauri/   desktop shell (binary `trellis-app`): IPC command, file watcher, native dialogs
cli/         `trellis`, the command-line tool for agents and hook scripts (JSON in, JSON out)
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
behind, a stash, a second worktree with a crashed agent's session record, uncommitted changes) and exercise every operation including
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
