# Trellis

**An AI-native Git client — like GitKraken, built for working alongside coding agents.**

Trellis is a fast desktop Git GUI (Rust core, Tauri shell, React UI). It has what you expect from
a visual Git client, plus a live view of every AI coding agent working in your repository: which
one needs you, which one finished and left work to review, and which one crashed.

![Trellis: the commit graph, with agent workspaces grouped by what they need from you](docs/screenshot.png)

## What makes it AI-native

- **Agent workspaces, as an attention queue.** Each worktree is a workspace an agent can work in.
  Trellis groups them by what they need: *Needs you* (waiting for your answer or a permission),
  *Ready to review*, *Failed or stale*, *Working*. The counts show on the dock icon and on each tab;
  a workspace or pull request that hasn't moved for two weeks is marked.
- **One-click agent connection.** Trellis adds hooks to Claude Code, Codex, Gemini CLI or Copilot
  CLI so every session signs in to the worktree it works in, with its task and status. Any other
  agent can run under `trellis run`, or write a small JSON file itself. Nothing leaves your machine.
- **Jump to the agent's terminal.** One click brings forward the Ghostty tab a workspace's agent
  runs in (or opens one there).
- **Review, then land.** See everything an agent changed since it branched off, committed or not.
  Then merge it (undoable), open a pull request, or discard the worktree; Trellis tells you exactly
  what discarding would lose.
- **A CLI for agents.** `trellis status --json`, `trellis worktrees --json` and
  `trellis session …` give agents and hook scripts the repository state in one call.

## Plus the Git client basics

- A commit graph with author avatars, search, and branches you can hide or solo
- Stage, unstage or discard by file, hunk or line; a side-by-side conflict editor
- Undo and redo for commits, merges, rebases, resets, branch changes and discards
- Pull requests and CI checks through `gh`, with the conversation and review threads
- Diffs with syntax highlighting, file history and blame, commit and PR text as rich text
  (CodeRabbit's HTML comments included)
- Tabs for several repositories, resizable panes, stashes, remotes and tags

## Build and run

You need [Rust](https://rustup.rs), Node 20+, pnpm and `git`. Trellis is built and tested on macOS.

```sh
pnpm install
pnpm start                  # dev mode
pnpm build                  # release app → target/release/bundle/macos/Trellis.app
cargo install --path cli    # the `trellis` command-line tool for agents and hooks
```

Tests: `pnpm test` for the Rust core, `pnpm e2e` for the browser tests (needs Google Chrome).

## Learn more

The [guide](docs/guide.md) covers everything in detail: agent workspaces, the session record
format, connecting agents, the CLI, undo, and how Trellis stays fast on large repositories.

## License

[MIT](LICENSE). Trellis is an independent project, not affiliated with GitKraken or Axosoft.
