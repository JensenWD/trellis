import type { GraphFilter } from './filter.ts';

export interface RepoInfo {
  root: string;
  gitDir: string;
  commonDir: string;
  name: string;
}

/** A recent repository as the welcome screen lists it. */
export interface Recent {
  path: string;
  /** The path with the home folder as `~`. */
  display: string;
  /** Its branch, or `detached at abc1234`. */
  head: string | null;
  missing: boolean;
}

export interface Recents {
  home: string | null;
  repos: Recent[];
}

export interface RefInfo {
  name: string;
  short: string;
  kind: 'head' | 'remote' | 'tag';
  sha: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
  current: boolean;
  remote: string | null;
  worktree: string | null;
}

export interface FileStatus {
  path: string;
  orig: string | null;
  x: string;
  y: string;
  conflicted: boolean;
  untracked: boolean;
}

export interface Stash {
  sha: string;
  index: number;
  name: string;
  message: string;
  date: number;
}

export interface Worktree {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  current: boolean;
  main: boolean;
}

/** `[lane, colour]` */
export type Segment = [number, number];

export interface Row {
  id: string;
  kind: 'wip' | 'commit' | 'stash';
  parents: string[];
  author: string;
  email: string;
  date: number;
  subject: string;
  col: number;
  color: number;
  through: Segment[];
  ins: Segment[];
  outs: Segment[];
}

export type OpState = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

/** Names for the two sides of every conflict, from the operation in progress. */
export interface Sides {
  ours: string;
  theirs: string;
}

export interface Snapshot {
  repo: RepoInfo;
  head: string | null;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  refs: RefInfo[];
  remotes: string[];
  stashes: Stash[];
  worktrees: Worktree[];
  files: FileStatus[];
  opState: OpState | null;
  conflictSides: Sides | null;
  rows: Row[];
  maxLanes: number;
  hasMore: boolean;
  journal: { undo: string | null; redo: string | null };
  /** First-paint data: status and ahead/behind counts are still loading. */
  partial: boolean;
  /** The graph filter the rows were built with. */
  filter: GraphFilter;
}

export interface ChangedFile {
  status: string;
  path: string;
  orig: string | null;
  /** The commit holding this file when it is not the commit itself (a
   *  stash's untracked files). */
  source?: string;
}

export interface CommitDetail {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  date: number;
  committer: string;
  committerEmail: string;
  commitDate: number;
  message: string;
  files: ChangedFile[];
}

export interface DiffSpec {
  /** `base`: the working tree against commit `sha` (a workspace's changes). */
  kind: 'commit' | 'staged' | 'unstaged' | 'untracked' | 'base';
  path: string;
  orig?: string | null;
  sha?: string;
  parent?: string | null;
  /** Another worktree to read the diff in. Such diffs are read-only. */
  root?: string;
  /** Shown in place of the usual source label. */
  label?: string;
}

/** Trellis's verdict on an agent, from its process and recent activity.
 *  `waiting`: for your input; `idle`: working, but quiet for a while. */
export type Liveness = 'live' | 'waiting' | 'idle' | 'stale' | 'done' | 'failed' | 'unknown';

/** Where a workspace stands in the attention queue, most urgent first:
 *  its agent waits for you; finished, with work to review; failed or
 *  crashed; at work; finished with nothing to review (or reviewed); no agent. */
export type AttentionBucket = 'needs-you' | 'review' | 'trouble' | 'working' | 'quiet' | 'none';

/** A workspace with an agent, from the attention queue across open repositories. */
export interface Queued {
  /** The repository it was listed under. */
  root: string;
  path: string;
  branch: string | null;
  attention: AttentionBucket;
  agent: string | null;
  task: string | null;
  session: string | null;
  liveness: Liveness;
  reason: string;
}

/** A worktree's agent session record, as Trellis understood it. */
export interface Agent {
  name: string | null;
  session: string | null;
  task: string | null;
  started: number | null;
  pid: number | null;
  /** What the record says. */
  status: 'working' | 'waiting' | 'done' | 'failed' | null;
  /** When the record was last written. */
  written: number | null;
  /** When the session ended (its work then waits for review). */
  ended: number | null;
  /** When its work was marked as reviewed. */
  reviewed: number | null;
  liveness: Liveness;
  reason: string;
  problems: string[];
  unreadable: boolean;
}

/** What is going on in one worktree. Null counts are unknown. */
export interface WorkspaceState {
  path: string;
  branch: string | null;
  head: string | null;
  /** Not read yet. */
  pending: boolean;
  error: string | null;
  changed: number | null;
  conflicted: number | null;
  opState: OpState | null;
  /** What ahead and behind count against. */
  base: string | null;
  ahead: number | null;
  behind: number | null;
  lastActivity: number | null;
  agent: Agent | null;
  attention: AttentionBucket;
}

export interface Workspaces {
  defaultBranch: string | null;
  list: WorkspaceState[];
}

/** What discarding a workspace would lose, counted just now. */
export interface WorkspaceLoss {
  path: string;
  branch: string | null;
  main: boolean;
  locked: boolean;
  changed: number;
  untracked: number;
  /** Commits on no other branch, remote branch or tag. */
  unmerged: number;
  agent: Agent | null;
}

/** Everything a workspace changed since it left its base. */
export interface WorkspaceReview {
  path: string;
  branch: string | null;
  head: string | null;
  base: string | null;
  /** The commit files are compared with. */
  from: string;
  commits: { sha: string; author: string; date: number; subject: string }[];
  moreCommits: boolean;
  files: { status: string; path: string; orig: string | null; uncommitted: boolean; untracked: boolean }[];
}

export interface ConflictSide {
  /** Text after the marker, e.g. `HEAD` or `feature/login`. */
  label: string;
  text: string;
}

export type ConflictPart =
  | { kind: 'text'; text: string }
  | { kind: 'conflict'; ours: ConflictSide; base: ConflictSide | null; theirs: ConflictSide };

export interface ConflictFile {
  path: string;
  fingerprint: string;
  parts: ConflictPart[];
  conflicts: number;
  /** Set when the file can only be resolved by taking one side whole. */
  wholeFile: string | null;
  /** Which index stages exist: base, ours, theirs. */
  stages: [boolean, boolean, boolean];
  sides: Sides;
}

export interface FileCommit {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  date: number;
  subject: string;
  /** What the commit did to the file: `A`, `M`, `D`, `R`, ... */
  status: string;
  /** The file's path in this commit (and before it, when renamed here). */
  path: string;
  orig: string | null;
}

export interface FileHistory {
  commits: FileCommit[];
  hasMore: boolean;
}

export interface BlameLine {
  sha: string;
  line: number;
  text: string;
}

export interface BlameCommit {
  sha: string;
  author: string;
  email: string;
  date: number;
  summary: string;
  path: string;
  uncommitted: boolean;
}

export interface Blame {
  lines: BlameLine[];
  commits: BlameCommit[];
}

export type FileTab = 'history' | 'blame';

/** What covers the graph: a diff, a conflicted file being resolved, or a
 *  file's history / blame (`rev` null: from HEAD, or the working copy). */
export type Overlay =
  | { kind: 'diff'; spec: DiffSpec; siblings?: DiffSpec[] }
  | { kind: 'conflict'; path: string }
  | { kind: 'file'; path: string; rev: string | null; tab: FileTab }
  | { kind: 'pr'; number: number };

/** The committer's identity and the repository's commit template. */
export interface CommitInfo {
  name: string | null;
  email: string | null;
  template: string | null;
}

export type CiState = 'pass' | 'fail' | 'pending' | 'none';

export interface PrCheck {
  name: string;
  state: 'pass' | 'fail' | 'pending' | 'skipped';
  url: string | null;
}

/** One comment on a pull request (see core/src/github.rs). */
export interface PrComment {
  kind: 'comment' | 'review' | 'inline';
  author: string;
  body: string;
  /** ISO 8601. */
  date: string;
  url: string | null;
  state: string | null;
  path: string | null;
  line: number | null;
  hunk: string | null;
  id: number | null;
  replyTo: number | null;
}

export interface PrConversation {
  comments: PrComment[];
  error: string | null;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  author: string;
  url: string;
  draft: boolean;
  /** Branch name on the head repository. */
  head: string;
  headOwner: string;
  crossRepository: boolean;
  headSha: string;
  base: string;
  updatedAt: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED` or empty. */
  review: string;
  checks: PrCheck[];
  ci: CiState;
}

/** Open pull requests of the repository's GitHub remote (`repo` null: none). */
export interface PullRequests {
  repo: string | null;
  remote: string | null;
  defaultBranch: string | null;
  /** Owner of each GitHub remote: `{ remote: owner }`. */
  owners: Record<string, string>;
  prs: PullRequest[];
  error: string | null;
}
