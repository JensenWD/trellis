//! Read-only views of a repository: refs, status, stashes, worktrees, the
//! commit graph, commit details and diffs.

use crate::conflict;
use crate::git::{self, FS, RS};
use crate::graph::{self, Layout};
use crate::ops;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub const DEFAULT_LIMIT: usize = 3000;
const MAX_DIFF_BYTES: usize = 1_500_000;
const CACHE_FILE: &str = "trellis-cache.json";
/// Rows kept in the on-disk cache: enough to fill the first screens instantly.
const CACHE_ROWS: usize = 400;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub root: String,
    pub git_dir: String,
    pub common_dir: String,
    pub name: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RefInfo {
    /// Full ref name, e.g. `refs/heads/main`.
    pub name: String,
    /// Short name, e.g. `main`, `origin/main`, `v1.0`.
    pub short: String,
    /// `head`, `remote` or `tag`.
    pub kind: &'static str,
    /// The commit the ref points at (tags are peeled).
    pub sha: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub gone: bool,
    pub current: bool,
    pub remote: Option<String>,
    /// Path of another worktree that has this branch checked out.
    pub worktree: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    pub path: String,
    pub orig: Option<String>,
    /// Index (staged) status letter, `.` when unchanged.
    pub x: String,
    /// Working tree status letter, `.` when unchanged.
    pub y: String,
    pub conflicted: bool,
    pub untracked: bool,
}

#[derive(Default, Debug)]
pub struct Status {
    pub head: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<FileStatus>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Stash {
    pub sha: String,
    pub index: usize,
    pub name: String,
    pub message: String,
    pub date: i64,
    #[serde(skip)]
    pub parents: Vec<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub bare: bool,
    pub locked: bool,
    pub prunable: bool,
    pub current: bool,
    pub main: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    /// `wip`, `commit` or `stash`.
    pub kind: &'static str,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub date: i64,
    pub subject: String,
    #[serde(flatten)]
    pub layout: Layout,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub repo: RepoInfo,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub refs: Vec<RefInfo>,
    pub remotes: Vec<String>,
    pub stashes: Vec<Stash>,
    pub worktrees: Vec<Worktree>,
    pub files: Vec<FileStatus>,
    /// `merge`, `rebase`, `cherry-pick` or `revert` while one is in progress.
    pub op_state: Option<&'static str>,
    /// Names for the two sides of conflicts, while there are any.
    pub conflict_sides: Option<conflict::Sides>,
    pub rows: Vec<Row>,
    pub max_lanes: u32,
    pub has_more: bool,
    pub journal: ops::JournalSummary,
    /// True for a first-paint snapshot: working-tree status and ahead/behind
    /// counts are not loaded yet and a complete snapshot will follow.
    pub partial: bool,
    /// The graph filter the rows were built with (normalized).
    pub filter: GraphFilter,
}

/// Which refs the commit graph is built from.
///
/// * `hide`: refs whose commits are left out unless another shown ref (or
///   HEAD) reaches them. An entry ending in `/` hides everything under it:
///   `refs/remotes/origin/` a whole remote, `refs/tags/` every tag. HEAD is
///   always a tip, so the checked-out branch cannot be hidden.
/// * `solo`: when it names any existing ref, only those refs' history is
///   shown (no HEAD, stashes or other worktrees); `hide` is then ignored.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct GraphFilter {
    pub hide: Vec<String>,
    pub solo: Vec<String>,
}

const REF_KINDS: [(&str, &str); 3] =
    [("refs/heads/", "--branches"), ("refs/tags/", "--tags"), ("refs/remotes/", "--remotes")];

impl GraphFilter {
    /// Keeps only full branch, remote-branch and tag names (or those prefixes
    /// ending in `/`), sorted and without duplicates. Anything else, such as
    /// a glob or an option, is dropped.
    pub fn normalized(&self) -> GraphFilter {
        let ok = |name: &String| {
            REF_KINDS.iter().any(|(prefix, _)| name.starts_with(prefix))
                && !name.contains("..")
                && !name.contains("@{")
                && !name.chars().any(|c| c.is_whitespace() || c.is_control() || "*?[\\:^~".contains(c))
        };
        let clean = |list: &[String]| {
            let mut out: Vec<String> = list.iter().filter(|n| ok(n)).cloned().collect();
            out.sort();
            out.dedup();
            out
        };
        GraphFilter { hide: clean(&self.hide), solo: clean(&self.solo).into_iter().filter(|n| !n.ends_with('/')).collect() }
    }

    pub fn is_empty(&self) -> bool {
        self.hide.is_empty() && self.solo.is_empty()
    }
}

/// The soloed refs that exist; names of deleted refs are dropped.
fn existing_refs(root: &Path, names: &[String]) -> Vec<String> {
    if names.is_empty() {
        return Vec::new();
    }
    let mut args = vec!["for-each-ref", "--format=%(refname)"];
    args.extend(names.iter().map(String::as_str));
    // for-each-ref also matches refs below a name; keep exact matches only.
    git::read(root, &args)
        .map(|out| out.lines().filter(|l| names.iter().any(|n| n == l)).map(str::to_string).collect())
        .unwrap_or_default()
}

/// `git log` arguments selecting the refs to draw, honouring `hide`.
/// `remotes` are the configured remotes, needed only when remote branches
/// are hidden.
fn ref_selection(filter: &GraphFilter, remotes: &[String]) -> Vec<String> {
    let mut args = Vec::new();
    for (prefix, option) in REF_KINDS {
        let hidden: Vec<&str> =
            filter.hide.iter().filter_map(|h| h.strip_prefix(prefix)).collect();
        if hidden.contains(&"") {
            continue; // the whole kind is hidden
        }
        // Exclusions apply to the next --branches/--tags/--remotes only, and
        // are matched without that option's prefix.
        for rest in &hidden {
            args.push(if rest.ends_with('/') { format!("--exclude={rest}*") } else { format!("--exclude={rest}") });
        }
        // A remote's HEAD (`origin/HEAD`) is a symbolic ref to one of its
        // branches; left in, it would keep a hidden default branch drawn.
        // It never adds commits of its own, so it can always go.
        if option == "--remotes" && !hidden.is_empty() {
            args.extend(remotes.iter().map(|r| format!("--exclude={r}/HEAD")));
        }
        args.push(option.to_string());
    }
    args
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub status: String,
    pub path: String,
    pub orig: Option<String>,
    /// The commit holding this file, when it is not the commit itself: a
    /// stash keeps untracked files in a commit of their own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub sha: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub date: i64,
    pub committer: String,
    pub committer_email: String,
    pub commit_date: i64,
    pub message: String,
    pub files: Vec<ChangedFile>,
}

pub(crate) fn canonical(p: &str) -> String {
    std::fs::canonicalize(p)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| p.to_string())
}

pub fn resolve(path: &Path) -> Result<RepoInfo, String> {
    if !path.is_dir() {
        return Err(format!("{} is not a directory", path.display()));
    }
    let out = git::read(
        path,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--absolute-git-dir",
            "--git-common-dir",
        ],
    )
    .map_err(|e| {
        if e.contains("not a git repository") {
            format!("{} is not a Git repository", path.display())
        } else if e.contains("work tree") {
            "Bare repositories are not supported; open one of its worktrees instead.".to_string()
        } else {
            e
        }
    })?;
    let mut lines = out.lines();
    let root = canonical(lines.next().unwrap_or_default());
    let git_dir = lines.next().unwrap_or_default().to_string();
    let common_dir = lines.next().unwrap_or_default().to_string();
    let name = PathBuf::from(&root)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.clone());
    Ok(RepoInfo { root, git_dir, common_dir, name })
}

/// Finds the repository by reading `.git` directly, without starting a git
/// process. Works when `path` is the root of a worktree; anything else
/// (subdirectories, bare repositories) falls back to [`resolve`].
pub fn locate(path: &Path) -> Option<RepoInfo> {
    let dot = path.join(".git");
    let (git_dir, common_dir) = if dot.is_dir() {
        (dot.clone(), dot)
    } else {
        // Linked worktrees and submodules: `.git` is a file pointing elsewhere.
        let text = std::fs::read_to_string(&dot).ok()?;
        let git_dir = path.join(text.trim().strip_prefix("gitdir:")?.trim());
        let common_dir = std::fs::read_to_string(git_dir.join("commondir"))
            .map(|c| git_dir.join(c.trim()))
            .unwrap_or_else(|_| git_dir.clone());
        (git_dir, common_dir)
    };
    if !git_dir.join("HEAD").is_file() || !common_dir.join("objects").is_dir() {
        return None;
    }
    let root = canonical(path.to_str()?);
    let name = PathBuf::from(&root)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.clone());
    Some(RepoInfo {
        root,
        git_dir: canonical(git_dir.to_str()?),
        common_dir: canonical(common_dir.to_str()?),
        name,
    })
}

fn is_hex(s: &str) -> bool {
    s.len() >= 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Reads a `HEAD` file: the branch it points at, or the detached commit.
fn read_head(git_dir: &Path) -> (Option<String>, Option<String>) {
    let text = std::fs::read_to_string(git_dir.join("HEAD")).unwrap_or_default();
    let text = text.trim();
    match text.strip_prefix("ref:") {
        Some(target) => {
            let target = target.trim();
            (Some(target.strip_prefix("refs/heads/").unwrap_or(target).to_string()), None)
        }
        None if is_hex(text) => (None, Some(text.to_string())),
        None => (None, None),
    }
}

/// Graph tips that no ref names, read straight from disk so the log can start
/// in parallel with everything else: every stash (from the stash reflog) and
/// the detached HEADs of other worktrees.
fn file_tips(repo: &RepoInfo) -> Vec<String> {
    let common = Path::new(&repo.common_dir);
    let mut tips = Vec::new();
    if let Ok(reflog) = std::fs::read_to_string(common.join("logs/refs/stash")) {
        tips.extend(
            reflog
                .lines()
                .filter_map(|l| l.split(' ').nth(1))
                .filter(|sha| is_hex(sha))
                .map(str::to_string),
        );
    }
    let mut heads = vec![common.to_path_buf()];
    if let Ok(entries) = std::fs::read_dir(common.join("worktrees")) {
        heads.extend(entries.flatten().map(|e| e.path()));
    }
    tips.extend(heads.iter().filter_map(|dir| read_head(dir).1));
    tips.sort();
    tips.dedup();
    tips
}

pub fn remotes(root: &Path) -> Vec<String> {
    git::read(root, &["remote"])
        .map(|o| o.lines().map(str::to_string).filter(|l| !l.is_empty()).collect())
        .unwrap_or_default()
}

fn parse_track(track: &str) -> (u32, u32, bool) {
    let mut ahead = 0;
    let mut behind = 0;
    for part in track.split(',') {
        let part = part.trim();
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.parse().unwrap_or(0);
        }
    }
    (ahead, behind, track.trim() == "gone")
}

/// Lists branches, remote branches and tags. Ahead/behind counts are the
/// expensive part (a history walk per branch), so `track` is optional.
pub fn refs(root: &Path, remotes: &[String], track: bool) -> Result<Vec<RefInfo>, String> {
    let format = if track {
        "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(symref)%1f%(*objecttype)"
    } else {
        "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%1f%(symref)%1f%(*objecttype)"
    };
    let out = git::read(root, &["for-each-ref", format, "refs/heads", "refs/remotes", "refs/tags"])?;
    let mut result = Vec::new();
    // Tags of tags, which older gits peel only one level: (index, ref name).
    let mut nested: Vec<(usize, &str)> = Vec::new();
    for line in out.lines() {
        let f: Vec<&str> = line.split(FS).collect();
        if f.len() < 7 {
            continue;
        }
        let name = f[0];
        let (kind, short) = if let Some(s) = name.strip_prefix("refs/heads/") {
            ("head", s)
        } else if let Some(s) = name.strip_prefix("refs/remotes/") {
            ("remote", s)
        } else if let Some(s) = name.strip_prefix("refs/tags/") {
            ("tag", s)
        } else {
            continue;
        };
        // Skip symbolic refs such as refs/remotes/origin/HEAD.
        if kind == "remote" && !f[5].is_empty() {
            continue;
        }
        let sha = if f[2].is_empty() { f[1] } else { f[2] };
        let (ahead, behind, gone) = parse_track(f[4]);
        let remote = if kind == "remote" {
            remotes
                .iter()
                .filter(|r| short.starts_with(&format!("{r}/")))
                .max_by_key(|r| r.len())
                .cloned()
                .or_else(|| short.split('/').next().map(str::to_string))
        } else {
            None
        };
        result.push(RefInfo {
            name: name.to_string(),
            short: short.to_string(),
            kind,
            sha: sha.to_string(),
            upstream: (kind == "head" && !f[3].is_empty()).then(|| f[3].to_string()),
            ahead,
            behind,
            gone,
            current: false,
            remote,
            worktree: None,
        });
        if f[6] == "tag" {
            nested.push((result.len() - 1, name));
        }
    }
    // Peel those all the way, so their badges land on the commit. If that
    // fails, they keep the inner tag's id rather than failing the load.
    if !nested.is_empty() {
        let specs: Vec<String> = nested.iter().map(|(_, name)| format!("{name}^{{}}")).collect();
        let mut args = vec!["rev-parse"];
        args.extend(specs.iter().map(String::as_str));
        if let Ok(out) = git::read(root, &args) {
            let shas: Vec<&str> = out.lines().collect();
            if shas.len() == nested.len() {
                for ((index, _), sha) in nested.iter().zip(shas) {
                    result[*index].sha = sha.to_string();
                }
            }
        }
    }
    Ok(result)
}

pub const STATUS_ARGS: [&str; 5] = ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"];

pub fn status(root: &Path) -> Result<Status, String> {
    Ok(parse_status(&git::read(root, &STATUS_ARGS)?))
}

/// Parses `git status` run with [`STATUS_ARGS`].
pub fn parse_status(out: &str) -> Status {
    let mut st = Status::default();
    let mut parts = out.split('\0');
    while let Some(entry) = parts.next() {
        if entry.is_empty() {
            continue;
        }
        if let Some(header) = entry.strip_prefix("# ") {
            let (key, value) = header.split_once(' ').unwrap_or((header, ""));
            match key {
                "branch.oid" if value != "(initial)" => st.head = Some(value.to_string()),
                "branch.head" if value != "(detached)" => st.branch = Some(value.to_string()),
                "branch.upstream" => st.upstream = Some(value.to_string()),
                "branch.ab" => {
                    for tok in value.split(' ') {
                        if let Some(n) = tok.strip_prefix('+') {
                            st.ahead = n.parse().unwrap_or(0);
                        } else if let Some(n) = tok.strip_prefix('-') {
                            st.behind = n.parse().unwrap_or(0);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let kind = entry.as_bytes()[0];
        match kind {
            b'1' | b'2' | b'u' => {
                // Fixed number of space-separated fields before the path.
                let skip = match kind {
                    b'1' => 8,
                    b'2' => 9,
                    _ => 10,
                };
                let fields: Vec<&str> = entry.splitn(skip + 1, ' ').collect();
                if fields.len() <= skip {
                    continue;
                }
                let xy = fields[1];
                let orig = if kind == b'2' { parts.next().map(str::to_string) } else { None };
                st.files.push(FileStatus {
                    path: fields[skip].to_string(),
                    orig,
                    x: xy.chars().next().unwrap_or('.').to_string(),
                    y: xy.chars().nth(1).unwrap_or('.').to_string(),
                    conflicted: kind == b'u',
                    untracked: false,
                });
            }
            b'?' => st.files.push(FileStatus {
                path: entry[2..].to_string(),
                orig: None,
                x: ".".into(),
                y: "?".into(),
                conflicted: false,
                untracked: true,
            }),
            _ => {}
        }
    }
    st
}

pub fn stashes(root: &Path) -> Vec<Stash> {
    let format = "--format=%H%x1f%P%x1f%gd%x1f%gs%x1f%ct";
    let Ok(out) = git::read(root, &["stash", "list", format]) else {
        return Vec::new();
    };
    out.lines()
        .enumerate()
        .filter_map(|(index, line)| {
            let f: Vec<&str> = line.split(FS).collect();
            (f.len() >= 5).then(|| Stash {
                sha: f[0].to_string(),
                index,
                name: f[2].to_string(),
                message: f[3].to_string(),
                date: f[4].parse().unwrap_or(0),
                parents: f[1].split(' ').filter(|s| !s.is_empty()).map(str::to_string).collect(),
            })
        })
        .collect()
}

pub fn worktrees(root: &Path, current_root: &str) -> Vec<Worktree> {
    let Ok(out) = git::read(root, &["worktree", "list", "--porcelain"]) else {
        return Vec::new();
    };
    let mut list: Vec<Worktree> = Vec::new();
    let mut cur: Option<Worktree> = None;
    for line in out.lines().chain(std::iter::once("")) {
        if line.is_empty() {
            if let Some(wt) = cur.take() {
                list.push(wt);
            }
            continue;
        }
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        if key == "worktree" {
            cur = Some(Worktree { path: value.to_string(), ..Default::default() });
            continue;
        }
        let Some(wt) = cur.as_mut() else { continue };
        match key {
            "HEAD" => wt.head = Some(value.to_string()),
            "branch" => {
                wt.branch = Some(value.strip_prefix("refs/heads/").unwrap_or(value).to_string())
            }
            "detached" => wt.detached = true,
            "bare" => wt.bare = true,
            "locked" => wt.locked = true,
            "prunable" => wt.prunable = true,
            _ => {}
        }
    }
    for (i, wt) in list.iter_mut().enumerate() {
        wt.main = i == 0;
        wt.current = canonical(&wt.path) == current_root;
    }
    list
}

pub fn op_state(git_dir: &str) -> Option<&'static str> {
    let dir = Path::new(git_dir);
    if dir.join("rebase-merge").exists() || dir.join("rebase-apply").exists() {
        Some("rebase")
    } else if dir.join("MERGE_HEAD").exists() {
        Some("merge")
    } else if dir.join("CHERRY_PICK_HEAD").exists() {
        Some("cherry-pick")
    } else if dir.join("REVERT_HEAD").exists() {
        Some("revert")
    } else {
        None
    }
}

struct LogCommit {
    sha: String,
    parents: Vec<String>,
    author: String,
    email: String,
    date: i64,
    subject: String,
}

fn log(root: &Path, tips: &[String], limit: usize, filter: &GraphFilter) -> Result<(Vec<LogCommit>, bool), String> {
    let count = format!("-n{}", limit + 1);
    let mut args: Vec<&str> = vec!["log", "--date-order", &count, "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e"];
    let hides_remote_refs = filter.hide.iter().any(|h| h.starts_with("refs/remotes/"));
    let remote_names = if hides_remote_refs { remotes(root) } else { Vec::new() };
    let selection = ref_selection(filter, &remote_names);
    args.extend(selection.iter().map(String::as_str));
    args.extend(tips.iter().map(String::as_str));
    if args.len() == 4 {
        return Ok((Vec::new(), false)); // everything is hidden and there is no HEAD
    }
    let out = match git::read(root, &args) {
        Ok(out) => out,
        // An unborn HEAD (no commits on the current branch yet) cannot be a tip.
        Err(e) if tips.iter().any(|t| t == "HEAD") && e.contains("HEAD") => {
            args.retain(|a| *a != "HEAD");
            git::read(root, &args)?
        }
        Err(e) => return Err(e),
    };
    let mut commits = Vec::new();
    for record in out.split(RS) {
        let record = record.trim_start_matches('\n');
        if record.is_empty() {
            continue;
        }
        let f: Vec<&str> = record.splitn(6, FS).collect();
        if f.len() < 6 {
            continue;
        }
        commits.push(LogCommit {
            sha: f[0].to_string(),
            parents: f[1].split(' ').filter(|s| !s.is_empty()).map(str::to_string).collect(),
            author: f[2].to_string(),
            email: f[3].to_string(),
            date: f[4].parse().unwrap_or(0),
            subject: f[5].to_string(),
        });
    }
    let has_more = commits.len() > limit;
    commits.truncate(limit);
    Ok((commits, has_more))
}

pub fn snapshot(path: &Path, limit: usize) -> Result<Snapshot, String> {
    snapshot_with(path, limit, false)
}

pub fn snapshot_with(path: &Path, limit: usize, fast: bool) -> Result<Snapshot, String> {
    snapshot_filtered(path, limit, fast, &GraphFilter::default())
}

/// Builds a snapshot with every git call running concurrently.
///
/// `fast` skips the two slow parts, working-tree status and per-branch
/// ahead/behind counts, to get the graph on screen sooner; the result is
/// marked `partial` and a complete snapshot is expected to follow.
pub fn snapshot_filtered(path: &Path, limit: usize, fast: bool, filter: &GraphFilter) -> Result<Snapshot, String> {
    let filter = filter.normalized();
    let repo = match locate(path) {
        Some(repo) => repo,
        None => resolve(path)?,
    };
    let root = PathBuf::from(&repo.root);
    let root = root.as_path();

    let mut tips = file_tips(&repo);
    tips.push("HEAD".to_string());
    let no_remotes: [String; 0] = [];

    let (remote_names, ref_list, st, stash_list, mut worktree_list, logged) =
        std::thread::scope(|s| {
            let rm = s.spawn(|| remotes(root));
            let r = s.spawn(|| refs(root, &no_remotes, !fast));
            let st = (!fast).then(|| s.spawn(|| status(root)));
            let sh = s.spawn(|| stashes(root));
            let wt = s.spawn(|| worktrees(root, &repo.root));
            let lg = s.spawn(|| {
                // Solo: only the soloed refs that still exist are tips. If
                // none do, the graph falls back to the hide filter.
                let solo = existing_refs(root, &filter.solo);
                if solo.is_empty() {
                    (log(root, &tips, limit, &GraphFilter { hide: filter.hide.clone(), solo: Vec::new() }), false)
                } else {
                    let nothing_else = REF_KINDS.iter().map(|(prefix, _)| prefix.to_string()).collect();
                    (log(root, &solo, limit, &GraphFilter { hide: nothing_else, solo: Vec::new() }), true)
                }
            });
            (
                rm.join().unwrap(),
                r.join().unwrap(),
                st.map(|h| h.join().unwrap()),
                sh.join().unwrap(),
                wt.join().unwrap(),
                lg.join().unwrap(),
            )
        });
    let mut ref_list = ref_list?;
    let (logged, soloed) = logged;
    let (commits, has_more) = logged?;
    worktree_list.retain(|w| !w.path.is_empty());

    for r in ref_list.iter_mut().filter(|r| r.kind == "remote") {
        r.remote = remote_names
            .iter()
            .filter(|name| r.short.starts_with(&format!("{name}/")))
            .max_by_key(|name| name.len())
            .cloned()
            .or(r.remote.take());
    }

    let st = match st {
        Some(st) => st?,
        // First paint: take HEAD from disk instead of running `git status`.
        None => {
            let (branch, detached) = read_head(Path::new(&repo.git_dir));
            let current = branch
                .as_ref()
                .and_then(|b| ref_list.iter().find(|r| r.kind == "head" && &r.short == b));
            Status {
                head: detached.or_else(|| current.map(|r| r.sha.clone())),
                upstream: current.and_then(|r| r.upstream.clone()),
                branch,
                ..Status::default()
            }
        }
    };

    for r in ref_list.iter_mut().filter(|r| r.kind == "head") {
        r.current = st.branch.as_deref() == Some(r.short.as_str());
        r.worktree = worktree_list
            .iter()
            .find(|w| !w.current && w.branch.as_deref() == Some(r.short.as_str()))
            .map(|w| w.path.clone());
    }

    // A stash is a merge commit whose extra parents (index / untracked snapshots)
    // are implementation details: show it as a single node on its base commit.
    let stash_by_sha: HashMap<&str, &Stash> =
        stash_list.iter().map(|s| (s.sha.as_str(), s)).collect();
    let hidden: HashSet<&str> = stash_list
        .iter()
        .flat_map(|s| s.parents.iter().skip(1).map(String::as_str))
        .collect();

    let mut rows: Vec<Row> = Vec::with_capacity(commits.len() + 1);
    if !st.files.is_empty() {
        // While soloing another branch HEAD may not be drawn; the working
        // tree node then stands alone instead of a lane to nowhere.
        let head_shown = !soloed || st.head.as_ref().is_some_and(|h| commits.iter().any(|c| &c.sha == h));
        rows.push(Row {
            id: "WIP".into(),
            kind: "wip",
            parents: if head_shown { st.head.iter().cloned().collect() } else { Vec::new() },
            author: String::new(),
            email: String::new(),
            date: 0,
            subject: String::new(),
            layout: Layout::default(),
        });
    }
    for c in commits {
        if hidden.contains(c.sha.as_str()) {
            continue;
        }
        let stash = stash_by_sha.get(c.sha.as_str());
        rows.push(Row {
            kind: if stash.is_some() { "stash" } else { "commit" },
            parents: if stash.is_some() { c.parents.into_iter().take(1).collect() } else { c.parents },
            subject: stash.map(|s| s.message.clone()).unwrap_or(c.subject),
            id: c.sha,
            author: c.author,
            email: c.email,
            date: c.date,
            layout: Layout::default(),
        });
    }

    let nodes: Vec<graph::Node> = rows
        .iter()
        .map(|r| graph::Node { id: &r.id, parents: r.parents.iter().map(String::as_str).collect() })
        .collect();
    let (layouts, max_lanes) = graph::layout(&nodes);
    drop(nodes);
    for (row, layout) in rows.iter_mut().zip(layouts) {
        row.layout = layout;
    }

    let state = op_state(&repo.git_dir);
    let conflict_sides =
        (state.is_some() || st.files.iter().any(|f| f.conflicted)).then(|| conflict::sides(&repo, state));
    let mut snap = Snapshot {
        partial: fast,
        op_state: state,
        conflict_sides,
        journal: ops::journal_summary(&repo),
        repo,
        head: st.head,
        branch: st.branch,
        upstream: st.upstream,
        ahead: st.ahead,
        behind: st.behind,
        refs: ref_list,
        remotes: remote_names,
        stashes: stash_list,
        worktrees: worktree_list,
        files: st.files,
        rows,
        max_lanes,
        has_more,
        filter,
    };
    if !fast {
        write_cache(&mut snap);
    }
    Ok(snap)
}

/// Saves the top of a complete snapshot next to the repository's git data, so
/// the next open can paint before any git process has started.
fn write_cache(snap: &mut Snapshot) {
    let keep = snap.rows.len().min(CACHE_ROWS);
    let tail = snap.rows.split_off(keep);
    let has_more = snap.has_more;
    snap.has_more = has_more || !tail.is_empty();
    let json = serde_json::to_string(&snap);
    snap.rows.extend(tail);
    snap.has_more = has_more;

    let Ok(json) = json else { return };
    let dir = Path::new(&snap.repo.git_dir);
    let tmp = dir.join(format!("{CACHE_FILE}.tmp"));
    // The first line records which checkout the cache describes.
    if std::fs::write(&tmp, format!("{}\n{json}", snap.repo.root)).is_ok() {
        let _ = std::fs::rename(&tmp, dir.join(CACHE_FILE));
    }
}

/// The cached snapshot (as JSON text) from the last time this repository was
/// loaded, if there is one. Reads a single file; starts no git process.
pub fn cached(path: &Path) -> Option<String> {
    let repo = locate(path)?;
    let text = std::fs::read_to_string(Path::new(&repo.git_dir).join(CACHE_FILE)).ok()?;
    let (root, json) = text.split_once('\n')?;
    // A copied or moved repository must not show another checkout's state.
    (root == repo.root).then(|| json.to_string())
}

pub(crate) fn parse_name_status(out: &str) -> Vec<ChangedFile> {
    let mut files = Vec::new();
    let mut parts = out.split('\0');
    while let Some(status) = parts.next() {
        if status.is_empty() {
            continue;
        }
        let letter = status.chars().next().unwrap_or('M');
        if letter == 'R' || letter == 'C' {
            let orig = parts.next().map(str::to_string);
            let path = parts.next().unwrap_or_default().to_string();
            files.push(ChangedFile { status: letter.to_string(), path, orig, source: None });
        } else {
            let path = parts.next().unwrap_or_default().to_string();
            files.push(ChangedFile { status: letter.to_string(), path, orig: None, source: None });
        }
    }
    files
}

pub fn commit_detail(root: &Path, sha: &str) -> Result<CommitDetail, String> {
    ops::safe(sha)?;
    let format = "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B";
    let out = git::read(root, &["show", "-s", format, sha])?;
    let f: Vec<&str> = out.splitn(9, FS).collect();
    if f.len() < 9 {
        return Err(format!("Could not read commit {sha}"));
    }
    let parents: Vec<String> =
        f[1].split(' ').filter(|s| !s.is_empty()).map(str::to_string).collect();
    // Changes are shown against the first parent, which also gives merges and
    // stashes a meaningful file list.
    let files_out = match parents.first() {
        Some(parent) => git::read(root, &["diff", "--name-status", "-z", "-M", parent, f[0]])?,
        None => git::read(
            root,
            &["diff-tree", "--root", "-r", "--no-commit-id", "--name-status", "-z", f[0]],
        )?,
    };
    let mut files = parse_name_status(&files_out);
    // A stash made with untracked files keeps them in its third parent.
    if let Some(untracked) = parents.get(2).filter(|_| stashes(root).iter().any(|s| s.sha == f[0])) {
        let listed = git::read(root, &["ls-tree", "-r", "-z", "--name-only", untracked])?;
        files.extend(listed.split('\0').filter(|p| !p.is_empty()).map(|path| ChangedFile {
            status: "?".into(),
            path: path.to_string(),
            orig: None,
            source: Some(untracked.clone()),
        }));
    }
    Ok(CommitDetail {
        sha: f[0].to_string(),
        parents,
        author: f[2].to_string(),
        email: f[3].to_string(),
        date: f[4].parse().unwrap_or(0),
        committer: f[5].to_string(),
        committer_email: f[6].to_string(),
        commit_date: f[7].parse().unwrap_or(0),
        message: f[8].trim_end().to_string(),
        files,
    })
}

/// True when `path` is a plain relative path that stays inside the repository.
pub fn is_inside(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('-')
        && Path::new(path).components().all(|c| matches!(c, std::path::Component::Normal(_)))
}

/// The working-tree diff of one file, exactly as the partial-staging code
/// sees it. The viewer shows this same output so that hunk and line positions
/// chosen in the UI mean the same thing when the patch is built. Options are
/// pinned because user configuration (`diff.noprefix`, external diff drivers,
/// textconv) would otherwise produce patches `git apply` cannot read.
pub fn wip_diff(root: &Path, staged: bool, path: &str) -> Result<Vec<u8>, String> {
    if !is_inside(path) {
        return Err(format!("Invalid path {path}"));
    }
    let mut args = vec![
        // One file, literally: a `[`, `*` or `?` in its name is no pattern.
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
    ];
    if staged {
        args.push("--cached");
    }
    args.extend(["--", path]);
    git::read_bytes(root, &args)
}

/// Unified diff for one file. `kind` is `commit`, `base` (the working tree
/// against commit `sha`), `staged`, `unstaged` or `untracked`.
pub fn diff(
    root: &Path,
    kind: &str,
    path: &str,
    orig: Option<&str>,
    sha: Option<&str>,
    parent: Option<&str>,
) -> Result<String, String> {
    // Paths come from the UI; keep them inside the repository.
    for p in std::iter::once(path).chain(orig) {
        if !is_inside(p) {
            return Err(format!("Invalid path {p}"));
        }
    }
    // Plain staged/unstaged diffs go through the partial-staging code path.
    if orig.is_none() && (kind == "staged" || kind == "unstaged") {
        let bytes = wip_diff(root, kind == "staged", path)?;
        return Ok(truncate(String::from_utf8_lossy(&bytes).into_owned()));
    }
    let base = ["--no-ext-diff", "--no-color", "-M"];
    let mut args: Vec<&str> = vec!["--literal-pathspecs"];
    match kind {
        "commit" => {
            let sha = sha.ok_or("Missing commit")?;
            ops::safe(sha)?;
            match parent {
                Some(parent) => {
                    ops::safe(parent)?;
                    args.push("diff");
                    args.extend(base);
                    args.extend([parent, sha]);
                }
                None => {
                    args.extend(["show", "--format="]);
                    args.extend(base);
                    args.push(sha);
                }
            }
        }
        // The working tree (committed and uncommitted changes together)
        // against a commit: a workspace's changes since its base.
        "base" => {
            let sha = ops::safe(sha.ok_or("Missing base commit")?)?;
            args.push("diff");
            args.extend(base);
            args.push(sha);
        }
        "staged" => {
            args.push("diff");
            args.extend(base);
            args.push("--cached");
        }
        "unstaged" => {
            args.push("diff");
            args.extend(base);
        }
        "untracked" => {
            // `--no-index` follows a link to a folder and fails: show what
            // git would store for a link, the path it points to.
            let full = root.join(path);
            if let Ok(target) = std::fs::read_link(&full) {
                return Ok(truncate(new_link_diff(path, &target.to_string_lossy())));
            }
            if full.is_dir() {
                return Err(format!("{path} is a folder with a Git repository of its own, so there is no diff to show"));
            }
            args.push("diff");
            args.extend(base);
            args.extend(["--no-index", "--", "/dev/null", path]);
            // --no-index exits with 1 when the files differ, which is always.
            let out = git::run(root, &args, false, git::READ_TIMEOUT)?;
            if out.stdout.is_empty() && !out.stderr.trim().is_empty() {
                return Err(out.stderr.trim().to_string());
            }
            return Ok(truncate(out.stdout));
        }
        other => return Err(format!("Unknown diff kind {other}")),
    }
    args.push("--");
    args.push(path);
    if let Some(orig) = orig {
        args.push(orig);
    }
    git::read(root, &args).map(truncate)
}

/// The diff that adds a symbolic link, as git prints it once it is staged.
fn new_link_diff(path: &str, target: &str) -> String {
    let lines: Vec<&str> = target.split('\n').collect();
    let count = if lines.len() == 1 { String::new() } else { format!(",{}", lines.len()) };
    format!(
        "diff --git a/{path} b/{path}\nnew file mode 120000\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1{count} @@\n+{}\n\\ No newline at end of file\n",
        lines.join("\n+")
    )
}

fn truncate(mut text: String) -> String {
    if text.len() > MAX_DIFF_BYTES {
        let mut cut = MAX_DIFF_BYTES;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str("\n\\ Diff truncated: too large to display in full.\n");
    }
    text
}

// ---- file history and blame ------------------------------------------------

/// Commits listed for a file's history at most.
pub const HISTORY_LIMIT: usize = 500;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileCommit {
    pub sha: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub date: i64,
    pub subject: String,
    /// What the commit did to the file: `A`, `M`, `D`, `R`, `C` or `T`.
    pub status: String,
    /// The file's path in this commit, and its previous path when the commit
    /// renamed it.
    pub path: String,
    pub orig: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileHistory {
    pub commits: Vec<FileCommit>,
    pub has_more: bool,
}

/// Commits that changed `path`, newest first, following renames
/// (`git log --follow`). Merges are compared with their first parent.
pub fn file_history(root: &Path, path: &str, rev: Option<&str>, limit: usize) -> Result<FileHistory, String> {
    if !is_inside(path) {
        return Err(format!("Invalid path {path}"));
    }
    let rev = ops::safe(rev.unwrap_or("HEAD"))?;
    let count = format!("-n{}", limit + 1);
    let out = git::read(
        root,
        &[
            "--literal-pathspecs",
            "log",
            "--follow",
            &count,
            "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s",
            "--name-status",
            "-z",
            "-M",
            "--diff-merges=first-parent",
            rev,
            "--",
            path,
        ],
    )?;
    let mut commits = Vec::new();
    for record in out.split(RS).filter(|r| !r.is_empty()) {
        // Header fields, a NUL, then the name-status entry: `M\0path\0` or
        // `R100\0old\0new\0`.
        let (header, changes) = record.split_once('\0').unwrap_or((record, ""));
        let f: Vec<&str> = header.splitn(6, FS).collect();
        if f.len() < 6 {
            continue;
        }
        let tokens: Vec<&str> = changes.trim_start_matches('\n').split('\0').filter(|t| !t.is_empty()).collect();
        let status = tokens.first().and_then(|s| s.chars().next()).map(String::from).unwrap_or_default();
        let (file, orig) = match (status.as_str(), tokens.len()) {
            ("R" | "C", 3..) => (tokens[2], Some(tokens[1].to_string())),
            (_, 2..) => (tokens[1], None),
            _ => (path, None),
        };
        commits.push(FileCommit {
            sha: f[0].to_string(),
            parents: f[1].split(' ').filter(|s| !s.is_empty()).map(str::to_string).collect(),
            author: f[2].to_string(),
            email: f[3].to_string(),
            date: f[4].parse().unwrap_or(0),
            subject: f[5].to_string(),
            status,
            path: file.to_string(),
            orig,
        });
    }
    let has_more = commits.len() > limit;
    commits.truncate(limit);
    Ok(FileHistory { commits, has_more })
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub sha: String,
    /// Line number in the blamed version of the file.
    pub line: u32,
    pub text: String,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BlameCommit {
    pub sha: String,
    pub author: String,
    pub email: String,
    pub date: i64,
    pub summary: String,
    /// The file's path in that commit.
    pub path: String,
    /// All zeros: the line is not committed yet.
    pub uncommitted: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Blame {
    pub lines: Vec<BlameLine>,
    /// Every commit that owns a line, in order of first appearance.
    pub commits: Vec<BlameCommit>,
}

/// Who last changed each line of `path`, at `rev` or in the working copy.
pub fn blame(root: &Path, path: &str, rev: Option<&str>) -> Result<Blame, String> {
    if !is_inside(path) {
        return Err(format!("Invalid path {path}"));
    }
    let mut args = vec!["blame", "--porcelain"];
    if let Some(rev) = rev {
        args.push(ops::safe(rev)?);
    }
    args.extend(["--", path]);
    let out = git::read_bytes(root, &args)?;
    let text = String::from_utf8_lossy(&out);

    let mut lines = Vec::new();
    let mut commits: Vec<BlameCommit> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut current: Option<(String, u32)> = None;
    for raw in text.split('\n') {
        if let Some(content) = raw.strip_prefix('\t') {
            if let Some((sha, line)) = current.take() {
                lines.push(BlameLine { sha, line, text: content.to_string() });
            }
            continue;
        }
        if current.is_none() {
            // `<sha> <original line> <final line> [<lines in group>]`
            let mut parts = raw.split(' ');
            let (Some(sha), Some(_), Some(line)) = (parts.next(), parts.next(), parts.next()) else { continue };
            if !is_hex(sha) {
                continue;
            }
            if !index.contains_key(sha) {
                index.insert(sha.to_string(), commits.len());
                commits.push(BlameCommit {
                    sha: sha.to_string(),
                    uncommitted: sha.bytes().all(|b| b == b'0'),
                    ..BlameCommit::default()
                });
            }
            current = Some((sha.to_string(), line.parse().unwrap_or(0)));
            continue;
        }
        let Some((sha, _)) = &current else { continue };
        let commit = &mut commits[index[sha]];
        let (key, value) = raw.split_once(' ').unwrap_or((raw, ""));
        match key {
            "author" => commit.author = value.to_string(),
            "author-mail" => commit.email = value.trim_matches(|c| c == '<' || c == '>').to_string(),
            "author-time" => commit.date = value.parse().unwrap_or(0),
            "summary" => commit.summary = value.to_string(),
            "filename" => commit.path = value.to_string(),
            _ => {}
        }
    }
    Ok(Blame { lines, commits })
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    pub name: String,
    pub fetch_url: String,
    pub push_url: String,
}

/// Every remote with its fetch and push URLs (`git remote -v`).
pub fn remote_info(root: &Path) -> Result<Vec<RemoteInfo>, String> {
    let out = git::read(root, &["remote", "-v"])?;
    let mut list: Vec<RemoteInfo> = Vec::new();
    for line in out.lines() {
        // `<name>\t<url> (fetch)` / `(push)`
        let Some((name, rest)) = line.split_once('\t') else { continue };
        let Some((url, kind)) = rest.rsplit_once(" (") else { continue };
        let entry = match list.iter_mut().find(|r| r.name == name) {
            Some(entry) => entry,
            None => {
                list.push(RemoteInfo { name: name.to_string(), fetch_url: String::new(), push_url: String::new() });
                list.last_mut().expect("just pushed")
            }
        };
        if kind.starts_with("push") {
            entry.push_url = url.to_string();
        } else {
            entry.fetch_url = url.to_string();
        }
    }
    Ok(list)
}

// ---- committing ------------------------------------------------------------

/// The largest commit template that is read.
const MAX_TEMPLATE: u64 = 64 * 1024;

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    /// The configured identity, so it can be left out of co-author suggestions.
    pub name: Option<String>,
    pub email: Option<String>,
    /// `commit.template`, with its `#` comment lines removed (a message given
    /// with `-m` would keep them).
    pub template: Option<String>,
}

pub fn commit_info(root: &Path) -> CommitInfo {
    let template = git::try_read(root, &["config", "--type=path", "commit.template"]).and_then(|path| {
        let path = Path::new(&path);
        let path = if path.is_absolute() { path.to_path_buf() } else { root.join(path) };
        if std::fs::metadata(&path).ok()?.len() > MAX_TEMPLATE {
            return None;
        }
        let text = std::fs::read_to_string(path).ok()?;
        let kept: Vec<&str> = text.lines().filter(|l| !l.starts_with('#')).collect();
        let text = kept.join("\n").trim_end().to_string();
        (!text.trim().is_empty()).then_some(text)
    });
    CommitInfo {
        name: git::try_read(root, &["config", "user.name"]),
        email: git::try_read(root, &["config", "user.email"]),
        template,
    }
}

// ---- for agents ------------------------------------------------------------

/// One changed file, for `trellis status`: what is staged and unstaged as
/// git's status letters (`M`, `A`, `D`, `R`, `T`…), `null` when nothing.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BriefFile {
    pub path: String,
    /// The path before a staged rename.
    pub orig: Option<String>,
    pub staged: Option<String>,
    pub unstaged: Option<String>,
    pub untracked: bool,
    pub conflicted: bool,
}

/// A merge, rebase, cherry-pick or revert in progress, or conflicts left by
/// something else (a stash apply).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    /// `merge`, `rebase`, `cherry-pick`, `revert`, or `null`.
    pub kind: Option<&'static str>,
    /// Files still conflicted.
    pub conflicted: Vec<String>,
    /// What the two sides of each conflict are (branch names, commits).
    pub ours: String,
    pub theirs: String,
}

/// The state of one worktree as an agent needs it (`trellis status`): no
/// graph, nothing for drawing.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Brief {
    /// The worktree's top folder.
    pub root: String,
    /// `null` when HEAD is detached.
    pub branch: Option<String>,
    /// `null` before the first commit.
    pub head: Option<String>,
    pub upstream: Option<String>,
    /// Commits ahead of and behind the upstream (0 without one).
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<BriefFile>,
    pub operation: Option<Operation>,
}

pub fn brief(path: &Path) -> Result<Brief, String> {
    let repo = resolve(path)?;
    let st = status(Path::new(&repo.root))?;
    let state = op_state(&repo.git_dir);
    let conflicted: Vec<String> = st.files.iter().filter(|f| f.conflicted).map(|f| f.path.clone()).collect();
    let operation = (state.is_some() || !conflicted.is_empty()).then(|| {
        let sides = conflict::sides(&repo, state);
        Operation { kind: state, conflicted, ours: sides.ours, theirs: sides.theirs }
    });
    let letter = |l: &str, keep: bool| (keep && l != "." && l != "?").then(|| l.to_string());
    let files = st
        .files
        .into_iter()
        .map(|f| BriefFile {
            staged: letter(&f.x, !f.conflicted),
            unstaged: letter(&f.y, !f.conflicted),
            path: f.path,
            orig: f.orig,
            untracked: f.untracked,
            conflicted: f.conflicted,
        })
        .collect();
    Ok(Brief {
        root: repo.root,
        branch: st.branch,
        head: st.head,
        upstream: st.upstream,
        ahead: st.ahead,
        behind: st.behind,
        files,
        operation,
    })
}
