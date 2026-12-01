//! Mutating operations and the undo/redo journal.
//!
//! Git has no native undo, so every undoable action taken through the app is
//! recorded with enough state to reverse it. Before an entry is replayed the
//! repository is checked against the state the entry expects; if something
//! changed behind the app's back the journal is cleared rather than guessing.
//!
//! Undo never discards uncommitted work: commits are reversed with
//! `reset --soft` (changes return to the index) and every other branch move
//! with `reset --keep`, which refuses to run over local modifications.

use crate::conflict;
use crate::git;
use crate::patch;
use crate::read::{self, RepoInfo};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const JOURNAL_FILE: &str = "trellis-journal.json";
const MAX_ENTRIES: usize = 100;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Snap {
    pub head: Option<String>,
    pub branch: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Created {
    name: String,
    start: String,
    track: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Action {
    /// The current branch (or detached HEAD) moved from one commit to another.
    Move { mode: String, from: String, to: String, branch: Option<String> },
    Checkout { from: Snap, to: Snap, created: Option<Created> },
    BranchCreate { name: String, sha: String },
    BranchDelete { name: String, sha: String, upstream: Option<String> },
    TagCreate { name: String, sha: String },
    TagDelete { name: String, sha: String },
    StashPush { sha: String, message: Option<String> },
    StashDrop { sha: String, message: String },
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Entry {
    label: String,
    action: Action,
}

#[derive(Serialize, Deserialize, Default, Debug)]
struct Journal {
    undo: Vec<Entry>,
    redo: Vec<Entry>,
}

#[derive(Serialize, Debug, Default)]
pub struct JournalSummary {
    pub undo: Option<String>,
    pub redo: Option<String>,
}

fn journal_path(repo: &RepoInfo) -> PathBuf {
    Path::new(&repo.git_dir).join(JOURNAL_FILE)
}

fn load(repo: &RepoInfo) -> Journal {
    std::fs::read_to_string(journal_path(repo))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save(repo: &RepoInfo, journal: &Journal) {
    if let Ok(text) = serde_json::to_string(journal) {
        let _ = std::fs::write(journal_path(repo), text);
    }
}

pub fn journal_summary(repo: &RepoInfo) -> JournalSummary {
    let journal = load(repo);
    JournalSummary {
        undo: journal.undo.last().map(|e| e.label.clone()),
        redo: journal.redo.last().map(|e| e.label.clone()),
    }
}

fn record(repo: &RepoInfo, entry: Option<Entry>) {
    let Some(entry) = entry else { return };
    let mut journal = load(repo);
    journal.undo.push(entry);
    if journal.undo.len() > MAX_ENTRIES {
        let excess = journal.undo.len() - MAX_ENTRIES;
        journal.undo.drain(..excess);
    }
    journal.redo.clear();
    save(repo, &journal);
}

/// Rejects values that git could mistake for an option.
pub fn safe(value: &str) -> Result<&str, String> {
    if value.is_empty() {
        Err("A required value is empty".into())
    } else if value.starts_with('-') {
        Err(format!("\"{value}\" is not a valid name"))
    } else {
        Ok(value)
    }
}

fn snap(root: &Path) -> Snap {
    Snap {
        head: git::try_read(root, &["rev-parse", "--verify", "-q", "HEAD"]),
        branch: git::try_read(root, &["symbolic-ref", "--short", "-q", "HEAD"]),
    }
}

fn rev(root: &Path, name: &str) -> Option<String> {
    git::try_read(root, &["rev-parse", "--verify", "-q", name])
}

fn commit_sha(root: &Path, name: &str) -> Option<String> {
    rev(root, &format!("{name}^{{commit}}"))
}

fn short(sha: &str) -> &str {
    &sha[..sha.len().min(7)]
}

fn is_dirty(root: &Path) -> Result<bool, String> {
    Ok(!read::status(root)?.files.is_empty())
}

/// Journal entry for an operation that moved the current branch, if it did.
fn moved(root: &Path, before: &Snap, label: impl Into<String>, mode: &str) -> Option<Entry> {
    let after = snap(root);
    let (from, to) = (before.head.clone()?, after.head.clone()?);
    if from == to || before.branch != after.branch {
        return None;
    }
    Some(Entry {
        label: label.into(),
        action: Action::Move { mode: mode.into(), from, to, branch: after.branch },
    })
}

fn checkout_snap(root: &Path, target: &Snap) -> Result<(), String> {
    match (&target.branch, &target.head) {
        (Some(branch), _) => git::write(root, &["checkout", branch]).map(drop),
        (None, Some(head)) => git::write(root, &["checkout", "--detach", head]).map(drop),
        (None, None) => Err("Nothing to check out".into()),
    }
}

fn stash_ref(root: &Path, sha: &str) -> Result<String, String> {
    read::stashes(root)
        .into_iter()
        .find(|s| s.sha == sha)
        .map(|s| format!("stash@{{{}}}", s.index))
        .ok_or_else(|| "That stash no longer exists".to_string())
}

// ---- parameter helpers ----------------------------------------------------

fn text<'a>(p: &'a Value, key: &str) -> Result<&'a str, String> {
    p.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Missing \"{key}\""))
}

/// A file path, taken as given (paths may begin or end with spaces).
fn file_arg<'a>(p: &'a Value, key: &str) -> Result<&'a str, String> {
    p.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| format!("Missing \"{key}\""))
}

fn opt_text<'a>(p: &'a Value, key: &str) -> Option<&'a str> {
    p.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn flag(p: &Value, key: &str) -> bool {
    p.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn list<'a>(p: &'a Value, key: &str) -> Vec<&'a str> {
    p.get(key)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// A configured remote, by exact name. Git accepts a URL or a path wherever
/// a remote name goes, so anything else is refused.
fn remote_name(root: &Path, name: &str) -> Result<String, String> {
    let name = safe(name)?;
    if read::remotes(root).iter().any(|r| r == name) {
        Ok(name.to_string())
    } else {
        Err(format!("There is no remote named {name}"))
    }
}

/// A well-formed full ref name (`refs/heads/x`, `refs/tags/y`).
fn full_ref(root: &Path, prefix: &str, name: &str) -> Result<String, String> {
    let full = format!("{prefix}{}", safe(name)?);
    git::read(root, &["check-ref-format", &full]).map_err(|_| format!("\"{name}\" is not a valid name"))?;
    Ok(full)
}

fn local_branch(root: &Path, name: &str) -> Result<String, String> {
    let full = full_ref(root, "refs/heads/", name)?;
    rev(root, &full).ok_or_else(|| format!("Branch {name} does not exist"))?;
    Ok(name.to_string())
}

/// `git <head> -- <paths>`, with the paths taken literally: a file named
/// `app/[id]/page.tsx` must not also match `app/i/page.tsx`.
fn with_paths<'a>(head: &[&'a str], paths: &[&'a str]) -> Vec<&'a str> {
    let mut args = vec!["--literal-pathspecs"];
    args.extend(head);
    args.push("--");
    args.extend(paths);
    args
}

/// What to hand git for a ref the UI names in full (`refs/heads/x`,
/// `refs/remotes/o/x`, `refs/tags/x`): its usual short name, which also reads
/// naturally in merge messages and the undo list, unless git would resolve
/// that to something else (a branch and a tag with the same name). Other
/// values pass through unchanged.
fn ref_arg(root: &Path, name: &str) -> String {
    let short = ["refs/heads/", "refs/remotes/", "refs/tags/"].iter().find_map(|p| name.strip_prefix(p));
    match short {
        Some(short) if git::try_read(root, &["rev-parse", "--symbolic-full-name", short]).as_deref() == Some(name) => {
            short.to_string()
        }
        _ => name.to_string(),
    }
}

// ---- operations -------------------------------------------------------------

/// Runs one named operation. Returns an optional human-readable message.
pub fn run(path: &Path, op: &str, p: &Value) -> Result<Value, String> {
    let repo = read::resolve(path)?;
    let root = PathBuf::from(&repo.root);
    let root = root.as_path();
    let before = snap(root);
    let mut message: Option<String> = None;

    let entry: Option<Entry> = match op {
        "undo" => {
            message = Some(undo(&repo, root)?);
            None
        }
        "redo" => {
            message = Some(redo(&repo, root)?);
            None
        }

        // -- working tree ---------------------------------------------------
        "stage" => {
            let paths = list(p, "paths");
            if paths.is_empty() {
                git::write(root, &["add", "-A"])?;
            } else {
                git::write(root, &with_paths(&["add", "-A"], &paths))?;
            }
            None
        }
        "unstage" => {
            let paths = list(p, "paths");
            let head: &[&str] = if before.head.is_some() { &["restore", "--staged"] } else { &["rm", "--cached", "-r", "-q"] };
            if paths.is_empty() {
                // `:/` is pathspec magic for "the whole tree", so not literal.
                let mut args = head.to_vec();
                args.extend(["--", ":/"]);
                git::write(root, &args)?;
            } else {
                git::write(root, &with_paths(head, &paths))?;
            }
            None
        }
        "discard" => {
            let tracked = list(p, "tracked");
            let untracked = list(p, "untracked");
            if !tracked.is_empty() {
                git::write(root, &with_paths(&["restore", "--worktree"], &tracked))?;
            }
            if !untracked.is_empty() {
                git::write(root, &with_paths(&["clean", "-f", "-q"], &untracked))?;
            }
            None
        }
        // Stage, unstage or discard one hunk, or selected lines of it.
        "applyLines" => {
            let file_path = file_arg(p, "path")?;
            let mode = text(p, "mode")?;
            let (staged, reverse, cached) = match mode {
                "stage" => (false, false, true),
                "unstage" => (true, true, true),
                "discard" => (false, true, false),
                other => return Err(format!("Unknown mode {other}")),
            };
            let diff = read::wip_diff(root, staged, file_path)?;
            let file = patch::parse(&diff);
            let index = p.get("hunk").and_then(Value::as_u64).ok_or("Missing \"hunk\"")? as usize;
            // The UI names the hunk it was looking at; refuse if the file moved on.
            // Parameters arrive trimmed, so compare the trimmed header.
            let seen = text(p, "header")?;
            let header = file.hunks.get(index).map(|h| String::from_utf8_lossy(&h.header).trim().to_string());
            if header.as_deref() != Some(seen) {
                return Err("The file changed since this diff was shown. Reopen it and try again.".into());
            }
            let lines: Option<Vec<usize>> = p.get("lines").and_then(Value::as_array).map(|a| {
                a.iter().filter_map(Value::as_u64).map(|n| n as usize).collect()
            });
            let built = patch::build(&file, index, lines.as_deref(), reverse)?;
            let mut args = vec!["apply", "--whitespace=nowarn"];
            if cached {
                args.push("--cached");
            }
            if reverse {
                args.push("--reverse");
            }
            if built.zero_context {
                args.push("--unidiff-zero");
            }
            args.push("-");
            git::write_stdin(root, &args, &built.text)?;
            None
        }
        // Write a resolved conflict (one choice per conflict) and stage it.
        "resolveConflict" => {
            let choices = p
                .get("choices")
                .and_then(Value::as_array)
                .ok_or("Missing \"choices\"")?
                .iter()
                .map(conflict::Choice::from_json)
                .collect::<Result<Vec<_>, _>>()?;
            conflict::resolve(root, file_arg(p, "path")?, text(p, "fingerprint")?, &choices)?;
            None
        }
        // Resolve a conflicted file by taking one side whole.
        "takeSide" => {
            conflict::take_side(root, file_arg(p, "path")?, text(p, "side")?)?;
            None
        }
        "discardAll" => {
            if before.head.is_some() {
                git::write(root, &["reset", "--hard", "-q"])?;
            }
            git::write(root, &["clean", "-fd", "-q"])?;
            None
        }
        "commit" => {
            let amend = flag(p, "amend");
            if flag(p, "stageAll") {
                git::write(root, &["add", "-A"])?;
            }
            let msg = opt_text(p, "message");
            let mut args = vec!["commit", "-q"];
            if amend {
                args.push("--amend");
            }
            match msg {
                Some(m) => args.extend(["-m", m]),
                None if amend => args.push("--no-edit"),
                None => return Err("Enter a commit message first".into()),
            }
            git::write(root, &args)?;
            let subject = msg.and_then(|m| m.lines().next()).unwrap_or("");
            let label = if amend { "Amend commit".to_string() } else { format!("Commit \"{subject}\"") };
            moved(root, &before, label, "--soft")
        }

        // -- branches ---------------------------------------------------------
        "checkout" => {
            let name = safe(text(p, "ref")?)?;
            git::write(root, &["checkout", name])?;
            checkout_entry(root, before, format!("Checkout {name}"), None)
        }
        "checkoutCommit" => {
            let sha = safe(text(p, "sha")?)?;
            git::write(root, &["checkout", "--detach", sha])?;
            checkout_entry(root, before, format!("Checkout {}", short(sha)), None)
        }
        "checkoutRemote" => {
            let remote_ref = safe(text(p, "ref")?)?;
            let local = safe(text(p, "local")?)?;
            if rev(root, &format!("refs/heads/{local}")).is_some() {
                git::write(root, &["checkout", local])?;
                checkout_entry(root, before, format!("Checkout {local}"), None)
            } else {
                git::write(root, &["checkout", "-b", local, "--track", remote_ref])?;
                let created =
                    Created { name: local.into(), start: remote_ref.into(), track: true };
                checkout_entry(root, before, format!("Checkout {local}"), Some(created))
            }
        }
        "createBranch" => {
            let name = safe(text(p, "name")?)?;
            let start = safe(opt_text(p, "startPoint").unwrap_or("HEAD"))?;
            let start_sha =
                commit_sha(root, start).ok_or_else(|| format!("Unknown start point {start}"))?;
            if flag(p, "checkout") {
                git::write(root, &["checkout", "-b", name, "--no-track", &start_sha])?;
                let created = Created { name: name.into(), start: start_sha, track: false };
                checkout_entry(root, before, format!("Create branch {name}"), Some(created))
            } else {
                git::write(root, &["branch", "--no-track", name, &start_sha])?;
                Some(Entry {
                    label: format!("Create branch {name}"),
                    action: Action::BranchCreate { name: name.into(), sha: start_sha },
                })
            }
        }
        "deleteBranch" => {
            let name = safe(text(p, "name")?)?;
            let full = format!("refs/heads/{name}");
            let sha = rev(root, &full).ok_or_else(|| format!("Branch {name} does not exist"))?;
            let upstream =
                git::try_read(root, &["rev-parse", "--abbrev-ref", &format!("{name}@{{upstream}}")]);
            let mode = if flag(p, "force") { "-D" } else { "-d" };
            git::write(root, &["branch", mode, "--", name])?;
            Some(Entry {
                label: format!("Delete branch {name}"),
                action: Action::BranchDelete { name: name.into(), sha, upstream },
            })
        }
        "renameBranch" => {
            let name = safe(text(p, "name")?)?;
            let to = safe(text(p, "to")?)?;
            git::write(root, &["branch", "-m", "--", name, to])?;
            None
        }
        "merge" => {
            let name = ref_arg(root, safe(text(p, "ref")?)?);
            git::write(root, &["merge", "--no-edit", &name])?;
            moved(root, &before, format!("Merge {name}"), "--keep")
        }
        "rebase" => {
            let onto = ref_arg(root, safe(text(p, "onto")?)?);
            git::write(root, &["rebase", &onto])?;
            moved(root, &before, format!("Rebase onto {onto}"), "--keep")
        }
        "cherryPick" => {
            let sha = safe(text(p, "sha")?)?;
            let mut args = vec!["cherry-pick"];
            if is_merge(root, sha) {
                args.extend(["-m", "1"]);
            }
            args.push(sha);
            git::write(root, &args)?;
            moved(root, &before, format!("Cherry-pick {}", short(sha)), "--keep")
        }
        "revert" => {
            let sha = safe(text(p, "sha")?)?;
            let mut args = vec!["revert", "--no-edit"];
            if is_merge(root, sha) {
                args.extend(["-m", "1"]);
            }
            args.push(sha);
            git::write(root, &args)?;
            moved(root, &before, format!("Revert {}", short(sha)), "--keep")
        }
        "reset" => {
            let sha = safe(text(p, "sha")?)?;
            let (arg, undo_mode) = match text(p, "mode")? {
                "soft" => ("--soft", "--soft"),
                "mixed" => ("--mixed", "--mixed"),
                // A hard reset leaves a clean tree, so --keep reverses it safely.
                "hard" => ("--hard", "--keep"),
                other => return Err(format!("Unknown reset mode {other}")),
            };
            git::write(root, &["reset", arg, "-q", sha])?;
            moved(root, &before, format!("Reset to {}", short(sha)), undo_mode)
        }
        "continue" => {
            let repo_state = read::op_state(&repo.git_dir);
            match repo_state {
                Some("merge") => git::write(root, &["commit", "--no-edit", "-q"])?,
                Some("rebase") => git::write(root, &["rebase", "--continue"])?,
                Some("cherry-pick") => git::write(root, &["cherry-pick", "--continue"])?,
                Some("revert") => git::write(root, &["revert", "--continue"])?,
                _ => return Err("Nothing in progress to continue".into()),
            };
            None
        }
        "abort" => {
            let repo_state = read::op_state(&repo.git_dir);
            match repo_state {
                Some("merge") => git::write(root, &["merge", "--abort"])?,
                Some("rebase") => git::write(root, &["rebase", "--abort"])?,
                Some("cherry-pick") => git::write(root, &["cherry-pick", "--abort"])?,
                Some("revert") => git::write(root, &["revert", "--abort"])?,
                _ => return Err("Nothing in progress to abort".into()),
            };
            None
        }

        // -- remotes ----------------------------------------------------------
        "fetch" => {
            git::network(root, &["fetch", "--all", "--prune"])?;
            None
        }
        "pull" => {
            let branch = before
                .branch
                .as_deref()
                .ok_or("HEAD is detached; check out a branch before pulling")?;
            let upstream = format!("{branch}@{{upstream}}");
            if git::try_read(root, &["rev-parse", "--abbrev-ref", &upstream]).is_none() {
                return Err(format!(
                    "{branch} has no upstream branch. Push it first to set one."
                ));
            }
            let args: &[&str] = match opt_text(p, "mode").unwrap_or("ff") {
                "ff-only" => &["pull", "--ff-only"],
                "rebase" => &["pull", "--rebase"],
                _ => &["pull", "--no-rebase", "--ff", "--no-edit"],
            };
            let out = git::network(root, args)?;
            message = Some(if out.contains("Already up to date") {
                "Already up to date".into()
            } else {
                format!("Pulled {branch}")
            });
            moved(root, &before, "Pull", "--keep")
        }
        "push" => {
            let branch = before
                .branch
                .as_deref()
                .ok_or("HEAD is detached; check out a branch before pushing")?;
            let upstream = format!("{branch}@{{upstream}}");
            let has_upstream =
                git::try_read(root, &["rev-parse", "--abbrev-ref", &upstream]).is_some();
            let mut args = vec!["push"];
            if flag(p, "force") {
                args.push("--force-with-lease");
            }
            let remote;
            if !has_upstream {
                let remotes = read::remotes(root);
                remote = match opt_text(p, "remote") {
                    Some(r) => safe(r)?.to_string(),
                    None if remotes.iter().any(|r| r == "origin") => "origin".to_string(),
                    None => remotes.first().cloned().ok_or("This repository has no remotes")?,
                };
                args.extend(["-u", &remote, branch]);
            }
            git::network(root, &args)?;
            message = Some(format!("Pushed {branch}"));
            None
        }

        // Remote management. Refs on a remote are always named in full
        // (`refs/heads/x`, `refs/tags/x`) so a branch and a tag that share a
        // name can never be confused.
        "remoteAdd" => {
            let name = safe(text(p, "name")?)?;
            let url = safe(text(p, "url")?)?;
            if read::remotes(root).iter().any(|r| r == name) {
                return Err(format!("A remote named {name} already exists"));
            }
            git::write(root, &["remote", "add", name, url])?;
            message = Some(format!("Added remote {name}"));
            None
        }
        "remoteRename" => {
            let name = remote_name(root, text(p, "name")?)?;
            let to = safe(text(p, "to")?)?;
            git::write(root, &["remote", "rename", &name, to])?;
            None
        }
        "remoteRemove" => {
            let name = remote_name(root, text(p, "name")?)?;
            git::write(root, &["remote", "remove", &name])?;
            message = Some(format!("Removed remote {name}"));
            None
        }
        "remoteSetUrl" => {
            let name = remote_name(root, text(p, "name")?)?;
            let url = safe(text(p, "url")?)?;
            git::write(root, &["remote", "set-url", &name, url])?;
            None
        }
        "fetchRemote" => {
            let name = remote_name(root, text(p, "remote")?)?;
            git::network(root, &["fetch", "--prune", &name])?;
            message = Some(format!("Fetched {name}"));
            None
        }
        "setUpstream" => {
            let branch = local_branch(root, text(p, "branch")?)?;
            let upstream = safe(text(p, "upstream")?)?;
            let known = (upstream.starts_with("refs/remotes/") || upstream.starts_with("refs/heads/"))
                && rev(root, upstream).is_some();
            if !known {
                return Err(format!("{upstream} is not a branch"));
            }
            git::write(root, &["branch", &format!("--set-upstream-to={upstream}"), "--", &branch])?;
            None
        }
        "unsetUpstream" => {
            let branch = local_branch(root, text(p, "branch")?)?;
            git::write(root, &["branch", "--unset-upstream", "--", &branch])?;
            None
        }
        "pushTag" => {
            let remote = remote_name(root, text(p, "remote")?)?;
            let tag = text(p, "tag")?;
            let full = full_ref(root, "refs/tags/", tag)?;
            rev(root, &full).ok_or_else(|| format!("Tag {tag} does not exist"))?;
            git::network(root, &["push", &remote, &format!("{full}:{full}")])?;
            message = Some(format!("Pushed tag {tag} to {remote}"));
            None
        }
        "deleteRemoteBranch" => {
            let remote = remote_name(root, text(p, "remote")?)?;
            let branch = text(p, "branch")?;
            let full = full_ref(root, "refs/heads/", branch)?;
            git::network(root, &["push", &remote, &format!(":{full}")])?;
            message = Some(format!("Deleted branch {branch} from {remote}"));
            None
        }
        "deleteRemoteTag" => {
            let remote = remote_name(root, text(p, "remote")?)?;
            let tag = text(p, "tag")?;
            let full = full_ref(root, "refs/tags/", tag)?;
            git::network(root, &["push", &remote, &format!(":{full}")])?;
            message = Some(format!("Deleted tag {tag} from {remote}"));
            None
        }

        // -- stashes ----------------------------------------------------------
        "stashPush" => {
            if !is_dirty(root)? {
                return Err("There are no changes to stash".into());
            }
            let msg = opt_text(p, "message");
            let mut args = vec!["stash", "push", "-u", "-q"];
            if let Some(m) = msg {
                args.extend(["-m", m]);
            }
            git::write(root, &args)?;
            rev(root, "refs/stash").map(|sha| Entry {
                label: "Stash changes".into(),
                action: Action::StashPush { sha, message: msg.map(str::to_string) },
            })
        }
        "stashApply" => {
            let name = stash_ref(root, text(p, "sha")?)?;
            git::write(root, &["stash", "apply", "-q", &name])?;
            None
        }
        "stashPop" => {
            let name = match opt_text(p, "sha") {
                Some(sha) => stash_ref(root, sha)?,
                None if rev(root, "refs/stash").is_some() => "stash@{0}".to_string(),
                None => return Err("There are no stashes to pop".into()),
            };
            git::write(root, &["stash", "pop", "-q", &name])?;
            None
        }
        "stashDrop" => {
            let sha = text(p, "sha")?;
            let stash = read::stashes(root)
                .into_iter()
                .find(|s| s.sha == sha)
                .ok_or("That stash no longer exists")?;
            git::write(root, &["stash", "drop", "-q", &format!("stash@{{{}}}", stash.index)])?;
            Some(Entry {
                label: "Drop stash".into(),
                action: Action::StashDrop { sha: sha.into(), message: stash.message },
            })
        }

        // -- tags -------------------------------------------------------------
        "createTag" => {
            let name = safe(text(p, "name")?)?;
            let target = safe(opt_text(p, "sha").unwrap_or("HEAD"))?;
            match opt_text(p, "message") {
                Some(m) => git::write(root, &["tag", "-a", "-m", m, "--", name, target])?,
                None => git::write(root, &["tag", "--", name, target])?,
            };
            rev(root, &format!("refs/tags/{name}")).map(|sha| Entry {
                label: format!("Create tag {name}"),
                action: Action::TagCreate { name: name.into(), sha },
            })
        }
        "deleteTag" => {
            let name = safe(text(p, "name")?)?;
            let sha = rev(root, &format!("refs/tags/{name}"))
                .ok_or_else(|| format!("Tag {name} does not exist"))?;
            git::write(root, &["tag", "-d", "--", name])?;
            Some(Entry {
                label: format!("Delete tag {name}"),
                action: Action::TagDelete { name: name.into(), sha },
            })
        }

        // -- worktrees --------------------------------------------------------
        "worktreeAdd" => {
            let dir = text(p, "path")?;
            safe(dir)?;
            match opt_text(p, "newBranch") {
                Some(new_branch) => {
                    let start = safe(opt_text(p, "startPoint").unwrap_or("HEAD"))?;
                    git::write(root, &["worktree", "add", "-b", safe(new_branch)?, dir, start])?
                }
                None => git::write(root, &["worktree", "add", dir, safe(text(p, "branch")?)?])?,
            };
            None
        }
        "worktreeRemove" => {
            let dir = safe(text(p, "path")?)?;
            if flag(p, "force") {
                git::write(root, &["worktree", "remove", "--force", dir])?;
            } else {
                git::write(root, &["worktree", "remove", dir])?;
            }
            None
        }
        "worktreePrune" => {
            git::write(root, &["worktree", "prune"])?;
            None
        }

        other => return Err(format!("Unknown operation {other}")),
    };

    record(&repo, entry);
    Ok(json!({ "message": message }))
}

fn is_merge(root: &Path, sha: &str) -> bool {
    rev(root, &format!("{sha}^2")).is_some()
}

fn checkout_entry(root: &Path, from: Snap, label: String, created: Option<Created>) -> Option<Entry> {
    let to = snap(root);
    if from == to && created.is_none() {
        return None;
    }
    Some(Entry { label, action: Action::Checkout { from, to, created } })
}

// ---- undo / redo ------------------------------------------------------------

fn stale(repo: &RepoInfo, verb: &str, label: &str) -> String {
    save(repo, &Journal::default());
    format!(
        "Can't {verb} \"{label}\": the repository has changed since that action. Undo history was cleared."
    )
}

fn undo(repo: &RepoInfo, root: &Path) -> Result<String, String> {
    let mut journal = load(repo);
    let entry = journal.undo.last().cloned().ok_or("Nothing to undo")?;
    let now = snap(root);
    let stale = || stale(repo, "undo", &entry.label);

    match &entry.action {
        Action::Move { mode, from, to, branch } => {
            if now.head.as_ref() != Some(to) || &now.branch != branch {
                return Err(stale());
            }
            git::write(root, &["reset", mode, "-q", from])?;
        }
        Action::Checkout { from, to, created } => {
            if &now != to {
                return Err(stale());
            }
            checkout_snap(root, from)?;
            if let Some(created) = created {
                // Only remove the branch if nothing was committed to it since.
                if rev(root, &format!("refs/heads/{}", created.name)) == to.head {
                    git::write(root, &["branch", "-D", "--", &created.name])?;
                }
            }
        }
        Action::BranchCreate { name, sha } => {
            if rev(root, &format!("refs/heads/{name}")).as_ref() != Some(sha) {
                return Err(stale());
            }
            git::write(root, &["branch", "-D", "--", name])?;
        }
        Action::BranchDelete { name, sha, upstream } => {
            if rev(root, &format!("refs/heads/{name}")).is_some() {
                return Err(stale());
            }
            git::write(root, &["branch", "--no-track", "--", name, sha])?;
            if let Some(upstream) = upstream {
                if rev(root, upstream).is_some() {
                    let _ = git::write(root, &["branch", &format!("--set-upstream-to={upstream}"), name]);
                }
            }
        }
        Action::TagCreate { name, sha } => {
            if rev(root, &format!("refs/tags/{name}")).as_ref() != Some(sha) {
                return Err(stale());
            }
            git::write(root, &["update-ref", "-d", &format!("refs/tags/{name}"), sha])?;
        }
        Action::TagDelete { name, sha } => {
            if rev(root, &format!("refs/tags/{name}")).is_some() {
                return Err(stale());
            }
            git::write(root, &["update-ref", &format!("refs/tags/{name}"), sha])?;
        }
        Action::StashPush { sha, .. } => {
            if rev(root, "refs/stash").as_ref() != Some(sha) {
                return Err(stale());
            }
            git::write(root, &["stash", "pop", "--index", "-q"])?;
        }
        Action::StashDrop { sha, message } => {
            git::write(root, &["stash", "store", "-m", message, sha])?;
        }
    }

    journal.undo.pop();
    journal.redo.push(entry.clone());
    save(repo, &journal);
    Ok(format!("Undid: {}", entry.label))
}

fn redo(repo: &RepoInfo, root: &Path) -> Result<String, String> {
    let mut journal = load(repo);
    let mut entry = journal.redo.last().cloned().ok_or("Nothing to redo")?;
    let now = snap(root);
    let label = entry.label.clone();
    let stale = || stale(repo, "redo", &label);

    match &mut entry.action {
        Action::Move { mode, from, to, branch } => {
            if now.head.as_ref() != Some(from) || &now.branch != branch {
                return Err(stale());
            }
            git::write(root, &["reset", mode, "-q", to])?;
        }
        Action::Checkout { from, to, created } => {
            if &now != from {
                return Err(stale());
            }
            match created {
                Some(c) if rev(root, &format!("refs/heads/{}", c.name)).is_none() => {
                    let track = if c.track { "--track" } else { "--no-track" };
                    git::write(root, &["checkout", "-b", &c.name, track, &c.start])?;
                }
                _ => checkout_snap(root, to)?,
            }
        }
        Action::BranchCreate { name, sha } => {
            if rev(root, &format!("refs/heads/{name}")).is_some() {
                return Err(stale());
            }
            git::write(root, &["branch", "--no-track", "--", name, sha])?;
        }
        Action::BranchDelete { name, sha, .. } => {
            if rev(root, &format!("refs/heads/{name}")).as_ref() != Some(sha) {
                return Err(stale());
            }
            git::write(root, &["branch", "-D", "--", name])?;
        }
        Action::TagCreate { name, sha } => {
            if rev(root, &format!("refs/tags/{name}")).is_some() {
                return Err(stale());
            }
            git::write(root, &["update-ref", &format!("refs/tags/{name}"), sha])?;
        }
        Action::TagDelete { name, sha } => {
            if rev(root, &format!("refs/tags/{name}")).as_ref() != Some(sha) {
                return Err(stale());
            }
            git::write(root, &["update-ref", "-d", &format!("refs/tags/{name}"), sha])?;
        }
        Action::StashPush { sha, message } => {
            if !is_dirty(root)? {
                return Err(stale());
            }
            let mut args = vec!["stash", "push", "-u", "-q"];
            if let Some(m) = message.as_deref() {
                args.extend(["-m", m]);
            }
            git::write(root, &args)?;
            // Stashing again creates a new commit; track it so undo still works.
            if let Some(new_sha) = rev(root, "refs/stash") {
                *sha = new_sha;
            }
        }
        Action::StashDrop { sha, .. } => {
            let name = stash_ref(root, sha).map_err(|_| stale())?;
            git::write(root, &["stash", "drop", "-q", &name])?;
        }
    }

    journal.redo.pop();
    journal.undo.push(entry);
    save(repo, &journal);
    Ok(format!("Redid: {label}"))
}
