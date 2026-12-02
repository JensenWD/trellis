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
use crate::files;
use crate::git;
use crate::ignore;
use crate::patch;
use crate::read::{self, RepoInfo};
use crate::workspaces;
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

// New fields on existing variants must be `#[serde(default)]`: journals
// written by older versions would otherwise fail to load and be dropped.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Action {
    /// The current branch (or detached HEAD) moved from one commit to another.
    /// `discarded`: uncommitted changes a hard reset threw away, kept as a
    /// stash-shaped commit.
    Move {
        mode: String,
        from: String,
        to: String,
        branch: Option<String>,
        #[serde(default)]
        discarded: Option<String>,
    },
    Checkout { from: Snap, to: Snap, created: Option<Created> },
    BranchCreate { name: String, sha: String },
    BranchDelete { name: String, sha: String, upstream: Option<String> },
    TagCreate { name: String, sha: String },
    TagDelete { name: String, sha: String },
    /// `paths`: only these files were stashed (empty: everything).
    StashPush {
        sha: String,
        message: Option<String>,
        #[serde(default)]
        paths: Vec<String>,
    },
    StashDrop { sha: String, message: String },
    /// Working-tree files overwritten or removed (discards, restoring a file
    /// from a commit). Consecutive entries with the same `group` are one step.
    Files {
        files: Vec<files::FileChange>,
        #[serde(default)]
        group: Option<String>,
    },
    /// Every uncommitted change, kept as a stash-shaped commit made on `head`.
    DiscardAll { sha: String, head: String },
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
    // Several file changes made as one user action (a discard of several
    // hunks) undo together: each file keeps its first `before` and last `after`.
    if let (Action::Files { files: new, group: Some(group) }, Some(last)) = (&entry.action, journal.undo.last_mut()) {
        if let Action::Files { files: old, group: Some(last_group) } = &mut last.action {
            if last_group == group {
                for change in new {
                    match old.iter_mut().find(|o| o.path == change.path) {
                        Some(o) => o.after = change.after.clone(),
                        None => old.push(change.clone()),
                    }
                }
                journal.redo.clear();
                save(repo, &journal);
                return;
            }
        }
    }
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
        action: Action::Move { mode: mode.into(), from, to, branch: after.branch, discarded: None },
    })
}

/// Moves every uncommitted change (staged, unstaged and untracked) out of
/// the working tree into a stash-shaped commit that is not kept in the stash
/// list, and returns it. `None` when there was nothing to put away.
///
/// The entry stays in the stash list until [`forget`] drops it once the
/// whole action has succeeded: if a later step fails, the changes are still
/// there for the user to find. `untracked` includes untracked files (a hard
/// reset leaves those alone, so it puts away only tracked changes).
fn put_away(root: &Path, message: &str, untracked: bool) -> Result<Option<String>, String> {
    let prior = rev(root, "refs/stash");
    let mut args = vec!["stash", "push", "-q", "-m", message];
    if untracked {
        args.insert(2, "-u");
    }
    git::write(root, &args)?;
    let made = rev(root, "refs/stash");
    if made.is_none() || made == prior {
        return Ok(None);
    }
    Ok(made)
}

/// Drops the stash entry [`put_away`] made; the commit itself is kept for undo.
fn forget(root: &Path, sha: &str) {
    if let Ok(name) = stash_ref(root, sha) {
        let _ = git::write(root, &["stash", "drop", "-q", &name]);
    }
}

/// Puts changes [`put_away`] made back, after the step that followed failed.
fn put_back(root: &Path, sha: &str) {
    if let Ok(name) = stash_ref(root, sha) {
        let _ = git::write(root, &["stash", "pop", "--index", "-q", &name]);
    }
}

fn object_exists(root: &Path, sha: &str) -> bool {
    git::read(root, &["cat-file", "-e", &format!("{sha}^{{commit}}")]).is_ok()
}

/// Changes to tracked files (staged or not), ignoring untracked ones.
fn has_tracked_changes(root: &Path) -> Result<bool, String> {
    Ok(read::status(root)?.files.iter().any(|f| !f.untracked))
}

/// The start of the error for a destructive action whose files can't be kept
/// for undo; the UI asks before trying again with `permanent`.
pub const CANNOT_KEEP: &str = "Can't keep these changes for undo: ";

/// Discards files (or restores them from somewhere) as one undoable step.
/// `act` does the work; `paths` are every file it may change.
fn file_entry(
    root: &Path,
    paths: &[&str],
    label: String,
    group: Option<&str>,
    permanent: bool,
    act: impl FnOnce() -> Result<(), String>,
) -> Result<Option<Entry>, String> {
    // Nothing is overwritten that undo could not bring back, unless the user
    // agreed to that (`permanent`).
    let saved = match files::read_all(root, paths, true) {
        Ok(saved) => Some(saved),
        Err(_) if permanent => None,
        Err(e) => return Err(format!("{CANNOT_KEEP}{e}")),
    };
    act()?;
    Ok(files::changes(root, paths, saved).map(|files| Entry {
        label,
        action: Action::Files { files, group: group.map(str::to_string) },
    }))
}

fn files_label(verb: &str, paths: &[&str]) -> String {
    match paths {
        [one] => format!("{verb} {one}"),
        many => format!("{verb} {} files", many.len()),
    }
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
    // Anything else the operation hands back.
    let mut data = serde_json::Map::new();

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
            let paths: Vec<&str> = tracked.iter().chain(&untracked).copied().collect();
            if paths.is_empty() {
                return Err("No files to discard".into());
            }
            let label = files_label("Discard changes to", &paths);
            let entry = file_entry(root, &paths, label.clone(), None, flag(p, "permanent"), || {
                if !tracked.is_empty() {
                    git::write(root, &with_paths(&["restore", "--worktree"], &tracked))?;
                }
                if !untracked.is_empty() {
                    git::write(root, &with_paths(&["clean", "-f", "-q"], &untracked))?;
                }
                Ok(())
            })?;
            if entry.is_some() {
                message = Some(format!("{}. Undo with ⌘Z.", label.replacen("Discard", "Discarded", 1)));
            }
            entry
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
            let apply = || git::write_stdin(root, &args, &built.text).map(drop);
            if mode == "discard" {
                // Hunks discarded in one go share a group and undo together.
                let label = format!("Discard changes in {file_path}");
                file_entry(root, &[file_path], label, opt_text(p, "group"), flag(p, "permanent"), apply)?
            } else {
                apply()?;
                None
            }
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
            // Kept for undo as a stash-shaped commit. Not while a merge or
            // rebase is in progress: putting changes away would leave that
            // operation running on a clean tree, where a hard reset ends it.
            let kept = match (&before.head, read::op_state(&repo.git_dir)) {
                (Some(head), None) => match put_away(root, "Trellis: discarded changes", true) {
                    Ok(sha) => sha.map(|sha| (head.clone(), sha)),
                    // Git can't stash them (conflicted files): say so, as the dialog did.
                    Err(_) => {
                        message = Some("Discarded all changes. They could not be kept for undo.".into());
                        None
                    }
                },
                _ => None,
            };
            let cleaned = (|| {
                if before.head.is_some() {
                    git::write(root, &["reset", "--hard", "-q"])?;
                }
                git::write(root, &["clean", "-fd", "-q"]).map(drop)
            })();
            if let Err(e) = cleaned {
                return Err(match kept {
                    Some(_) => format!("{e}\nThe changes are safe in the stash list as \"Trellis: discarded changes\"."),
                    None => e,
                });
            }
            kept.map(|(head, sha)| {
                forget(root, &sha);
                message = Some("Discarded all changes. Undo with ⌘Z.".into());
                Entry { label: "Discard all changes".into(), action: Action::DiscardAll { sha, head } }
            })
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
            // Skip the pre-commit and commit-msg hooks.
            if flag(p, "noVerify") {
                args.push("--no-verify");
            }
            match msg {
                Some(m) => args.extend(["-m", m]),
                None if amend => args.push("--no-edit"),
                None => return Err("Enter a commit message first".into()),
            }
            let trailers = co_author_trailers(p)?;
            if !trailers.is_empty() {
                // Each co-author once, however the message already ends (an
                // amend keeps the old trailers) and whatever the user's
                // trailer settings say.
                args.splice(0..0, ["-c", "trailer.ifexists=addIfDifferent", "-c", "trailer.where=end"]);
            }
            for t in &trailers {
                args.extend(["--trailer", t]);
            }
            git::write(root, &args)?;
            let subject = msg.and_then(|m| m.lines().next()).unwrap_or("");
            let label = if amend { "Amend commit".to_string() } else { format!("Commit \"{subject}\"") };
            moved(root, &before, label, "--soft")
        }

        // Restores one file's content from a commit into the working tree
        // (not the index), as an undoable change.
        "restoreFile" => {
            let path = file_arg(p, "path")?;
            let sha = safe(text(p, "sha")?)?;
            let commit = commit_sha(root, sha).ok_or_else(|| format!("Unknown commit {sha}"))?;
            let label = format!("Restore {path} from {}", short(&commit));
            let source = format!("--source={commit}");
            let entry = file_entry(root, &[path], label, None, flag(p, "permanent"), || {
                git::write(root, &with_paths(&["restore", &source, "--worktree"], &[path])).map(drop)
            })?;
            message = Some(match entry {
                Some(_) => format!("Restored {path} from {}. Undo with ⌘Z.", short(&commit)),
                None => format!("{path} already matches {}", short(&commit)),
            });
            entry
        }
        // Adds an ignore rule for an untracked file, its extension or its folder.
        "ignore" => {
            let place = text(p, "place")?;
            let scope = text(p, "scope")?;
            let rules =
                list(p, "paths").iter().map(|path| ignore::rule(path, scope)).collect::<Result<Vec<_>, _>>()?;
            if rules.is_empty() {
                return Err("No files to ignore".into());
            }
            let file = ignore::target(root, place)?;
            ignore::append(&file, &rules)?;
            let name = if place == "gitignore" { ".gitignore" } else { "info/exclude" };
            message = Some(match rules.as_slice() {
                [one] => format!("Added {one} to {name}"),
                many => format!("Added {} rules to {name}", many.len()),
            });
            None
        }
        // Removes files from the index but keeps them on disk; optionally
        // ignores them so they don't come back as untracked.
        "untrack" => {
            let paths = list(p, "paths");
            if paths.is_empty() {
                return Err("No files to stop tracking".into());
            }
            for path in &paths {
                if !read::is_inside(path) {
                    return Err(format!("Invalid path {path}"));
                }
            }
            let rules = if flag(p, "ignore") {
                paths.iter().map(|path| ignore::rule(path, "file")).collect::<Result<Vec<_>, _>>()?
            } else {
                Vec::new()
            };
            git::write(root, &with_paths(&["rm", "--cached", "-q"], &paths))?;
            if !rules.is_empty() {
                ignore::append(&root.join(".gitignore"), &rules)?;
            }
            message = Some(format!(
                "Stopped tracking {}. Commit to record it.",
                match paths.as_slice() {
                    [one] => one.to_string(),
                    many => format!("{} files", many.len()),
                }
            ));
            None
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
            let target = commit_sha(root, sha).ok_or_else(|| format!("Unknown commit {sha}"))?;
            // Changes a hard reset throws away are kept so undo can bring them back.
            // Untracked files are left alone, as `reset --hard` itself does.
            let kept = if arg == "--hard" && before.head.is_some() && read::op_state(&repo.git_dir).is_none() {
                put_away(root, "Trellis: changes discarded by a hard reset", false).ok().flatten()
            } else {
                None
            };
            if let Err(e) = git::write(root, &["reset", arg, "-q", &target]) {
                if let Some(kept) = &kept {
                    put_back(root, kept);
                }
                return Err(e);
            }
            if let Some(kept) = &kept {
                forget(root, kept);
            }
            let label = format!("Reset to {}", short(sha));
            match (moved(root, &before, label, undo_mode), kept) {
                (Some(mut entry), kept) => {
                    if let Action::Move { discarded, .. } = &mut entry.action {
                        *discarded = kept;
                    }
                    Some(entry)
                }
                // A hard reset to HEAD only discards the changes.
                (None, Some(sha)) => Some(Entry {
                    label: "Discard all changes".into(),
                    action: Action::DiscardAll { sha, head: before.head.clone().unwrap_or_default() },
                }),
                (None, None) => None,
            }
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
            let from = git::try_read(root, &["rev-parse", "--abbrev-ref", &format!("{branch}@{{upstream}}")])
                .unwrap_or_else(|| "its upstream".into());
            message = Some(if out.contains("Already up to date") {
                format!("{branch} is already up to date with {from}")
            } else {
                let how = match opt_text(p, "mode") {
                    Some("rebase") => " (rebased)",
                    Some("ff-only") => " (fast-forward)",
                    _ => "",
                };
                format!("Pulled {from} into {branch}{how}")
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
            let to = git::try_read(root, &["rev-parse", "--abbrev-ref", &upstream]).unwrap_or_else(|| "its remote".into());
            let verb = if flag(p, "force") { "Force-pushed" } else { "Pushed" };
            message = Some(if has_upstream {
                format!("{verb} {branch} to {to}")
            } else {
                format!("{verb} {branch} to {to} (new branch on the remote; {branch} now tracks it)")
            });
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
            let paths = list(p, "paths");
            for path in &paths {
                if !read::is_inside(path) {
                    return Err(format!("Invalid path {path}"));
                }
            }
            let prior = rev(root, "refs/stash");
            stash_push(root, msg, &paths)?;
            let made = rev(root, "refs/stash").filter(|sha| Some(sha) != prior.as_ref());
            let made = made.ok_or("Those files have no changes to stash")?;
            let label = if paths.is_empty() { "Stash changes".to_string() } else { files_label("Stash", &paths) };
            Some(Entry {
                label,
                action: Action::StashPush {
                    sha: made,
                    message: msg.map(str::to_string),
                    paths: paths.iter().map(|s| s.to_string()).collect(),
                },
            })
        }
        // Applies one file's changes from a stash, as `stash apply` would
        // for the whole stash: merged, and refused over local changes.
        "stashApplyFile" => {
            let path = file_arg(p, "path")?;
            apply_stash_file(&repo, root, text(p, "sha")?, path)?;
            message = Some(format!("Applied {path} from the stash"));
            None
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
        // A worktree on a new branch for an agent to work in. Without a
        // `path` it goes next to the main worktree; the path is returned.
        "workspaceCreate" => {
            let branch = safe(text(p, "branch")?)?;
            git::read(root, &["check-ref-format", "--branch", branch])
                .map_err(|_| format!("\"{branch}\" is not a valid branch name"))?;
            if rev(root, &format!("refs/heads/{branch}")).is_some() {
                return Err(format!("A branch named {branch} already exists"));
            }
            let start = safe(opt_text(p, "startPoint").unwrap_or("HEAD"))?;
            let start_sha = commit_sha(root, start).ok_or_else(|| format!("Unknown start point {start}"))?;
            let dir = match opt_text(p, "path") {
                Some(dir) => {
                    let dir = PathBuf::from(safe(dir)?);
                    if !dir.is_absolute() {
                        return Err("Give the workspace's folder as a full path".into());
                    }
                    if std::fs::symlink_metadata(&dir).is_ok() {
                        return Err(format!("{} already exists", dir.display()));
                    }
                    dir
                }
                None => workspaces::default_location(&repo, branch)?,
            };
            let dir_text = dir.to_str().ok_or("The folder's name is not valid text")?.to_string();
            // From a commit, so the new branch never tracks the start point:
            // an agent's push can't land on someone else's branch.
            git::write(root, &["worktree", "add", "-b", branch, &dir_text, &start_sha])?;
            message = Some(format!("Created workspace {dir_text} on {branch}"));
            data.insert("path".into(), Value::String(dir_text));
            None
        }
        // Removes a worktree and optionally deletes its branch. Uncommitted
        // work in it is lost for good, so the caller must say what it showed
        // the user (`expectChanged`, `expectCommits`): if there is more to
        // lose now, nothing happens. A running agent needs `agentRunning`.
        // Deleting the branch is undoable like any branch delete.
        // Not undoable (nothing in the repository changes): marking again undoes it.
        "workspaceReviewed" => {
            let path = file_arg(p, "path")?;
            let reviewed = p.get("reviewed").and_then(Value::as_bool).unwrap_or(true);
            workspaces::set_reviewed(&repo, path, reviewed)?;
            let name = Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or(path);
            message = Some(if reviewed {
                format!("Marked the work in {name} as reviewed; it leaves the review queue")
            } else {
                format!("Put the work in {name} back in the review queue")
            });
            None
        }
        "workspaceDiscard" => {
            let loss = workspaces::loss(&repo, file_arg(p, "path")?)?;
            if loss.main {
                return Err("The main worktree can't be discarded".into());
            }
            if read::canonical(&loss.path) == repo.root {
                return Err("This workspace is open here. Open the repository from another worktree to discard it.".into());
            }
            if loss.locked {
                return Err(format!("{} is locked. Unlock it first (git worktree unlock).", loss.path));
            }
            let delete_branch = flag(p, "deleteBranch") && loss.branch.is_some();
            // Commits lost: those on no other branch, when the branch goes
            // (or there is none: a detached HEAD keeps them only here).
            let lost = if delete_branch || loss.branch.is_none() { loss.unmerged } else { 0 };
            let expected = |key: &str| p.get(key).and_then(Value::as_u64).unwrap_or(0);
            if u64::from(loss.changed) > expected("expectChanged") || u64::from(lost) > expected("expectCommits") {
                return Err(format!(
                    "{}it now has {} uncommitted file{} and {} commit{} on no other branch.",
                    workspaces::MORE_TO_LOSE,
                    loss.changed,
                    if loss.changed == 1 { "" } else { "s" },
                    lost,
                    if lost == 1 { "" } else { "s" },
                ));
            }
            if workspaces::is_running(loss.agent.as_ref()) && !flag(p, "agentRunning") {
                let reason = loss.agent.as_ref().map(|a| a.reason.as_str()).unwrap_or_default();
                return Err(format!("{}{reason}", workspaces::AGENT_RUNNING));
            }
            let sha = loss.branch.as_ref().and_then(|b| rev(root, &format!("refs/heads/{b}")));
            let upstream = loss
                .branch
                .as_ref()
                .and_then(|b| git::try_read(root, &["rev-parse", "--abbrev-ref", &format!("{b}@{{upstream}}")]));
            // Also forgets a worktree whose folder is already gone.
            git::write(root, &["worktree", "remove", "--force", &loss.path])?;
            let name = Path::new(&loss.path).file_name().and_then(|n| n.to_str()).unwrap_or(&loss.path).to_string();
            match (delete_branch, loss.branch, sha) {
                (true, Some(branch), Some(sha)) => {
                    git::write(root, &["branch", "-D", "--", &branch])?;
                    message = Some(format!("Discarded workspace {name} and deleted branch {branch}. Undo brings the branch back."));
                    Some(Entry {
                        label: format!("Delete branch {branch}"),
                        action: Action::BranchDelete { name: branch, sha, upstream },
                    })
                }
                _ => {
                    message = Some(format!("Discarded workspace {name}"));
                    None
                }
            }
        }

        other => return Err(format!("Unknown operation {other}")),
    };

    // `recorded`: the action can be undone.
    let recorded = entry.is_some();
    record(&repo, entry);
    data.insert("message".into(), json!(message));
    data.insert("recorded".into(), json!(recorded));
    Ok(Value::Object(data))
}

fn is_merge(root: &Path, sha: &str) -> bool {
    rev(root, &format!("{sha}^2")).is_some()
}

/// `Co-authored-by` trailers from `coAuthors: [{ name, email }]`.
fn co_author_trailers(p: &Value) -> Result<Vec<String>, String> {
    let Some(list) = p.get("coAuthors").and_then(Value::as_array) else { return Ok(Vec::new()) };
    list.iter()
        .map(|a| {
            let name = a.get("name").and_then(Value::as_str).unwrap_or("").trim();
            let email = a.get("email").and_then(Value::as_str).unwrap_or("").trim();
            let bad = |s: &str| s.is_empty() || s.chars().any(|c| c.is_control() || c == '<' || c == '>');
            if bad(name) || bad(email) || !email.contains('@') {
                return Err(format!("\"{name} <{email}>\" is not a valid co-author"));
            }
            Ok(format!("Co-authored-by: {name} <{email}>"))
        })
        .collect()
}

/// `git stash push -u`, of everything or only `paths` (taken literally).
fn stash_push(root: &Path, message: Option<&str>, paths: &[&str]) -> Result<(), String> {
    // Only with paths: without any, git's own `:/` pathspec for untracked
    // files would be taken literally and they would be left behind.
    let mut args = if paths.is_empty() { vec![] } else { vec!["--literal-pathspecs"] };
    args.extend(["stash", "push", "-u", "-q"]);
    if let Some(m) = message {
        args.extend(["-m", m]);
    }
    if !paths.is_empty() {
        args.push("--");
        args.extend(paths);
    }
    git::write(root, &args).map(drop)
}

/// Identity for the internal commits below, which never appear in history.
const INTERNAL: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "Trellis"),
    ("GIT_AUTHOR_EMAIL", "trellis@localhost"),
    ("GIT_COMMITTER_NAME", "Trellis"),
    ("GIT_COMMITTER_EMAIL", "trellis@localhost"),
];

/// `mode` and object id of `path` in `tree_ish`, if it is there.
fn tree_entry(root: &Path, tree_ish: &str, path: &str) -> Option<(String, String)> {
    let out = git::read(root, &["ls-tree", "-z", "--full-tree", tree_ish, "--", path]).ok()?;
    out.split('\0').find_map(|line| {
        let (meta, name) = line.split_once('\t')?;
        let mut f = meta.split(' ');
        let (mode, _kind, sha) = (f.next()?, f.next()?, f.next()?);
        (name == path).then(|| (mode.to_string(), sha.to_string()))
    })
}

/// A tree: `base` (or an empty tree) with `path` set to `entry` or removed.
fn tree_with(repo: &RepoInfo, root: &Path, base: Option<&str>, path: &str, entry: Option<&(String, String)>) -> Result<String, String> {
    // Unique per call: the app runs commands concurrently.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let index = Path::new(&repo.git_dir).join(format!("trellis-index-{}-{n}", std::process::id()));
    let index_str = index.to_string_lossy().into_owned();
    let env = [("GIT_INDEX_FILE", index_str.as_str())];
    let result = (|| {
        match base {
            Some(base) => git::write_env(root, &["read-tree", base], &env)?,
            None => git::write_env(root, &["read-tree", "--empty"], &env)?,
        };
        match entry {
            Some((mode, sha)) => {
                git::write_env(root, &["update-index", "--add", "--cacheinfo", &format!("{mode},{sha},{path}")], &env)?
            }
            None => git::write_env(root, &["update-index", "--force-remove", "--", path], &env)?,
        };
        git::write_env(root, &["write-tree"], &env).map(|t| t.trim().to_string())
    })();
    let _ = std::fs::remove_file(&index);
    result
}

/// Applies a single file from a stash by building a stash that holds only
/// that file and letting `git stash apply` merge it in. Git then does what it
/// does for a whole stash: merges with changes made since, refuses to
/// overwrite local edits, and records real conflicts.
fn apply_stash_file(repo: &RepoInfo, root: &Path, sha: &str, path: &str) -> Result<(), String> {
    if !read::is_inside(path) {
        return Err(format!("Invalid path {path}"));
    }
    let stash = read::stashes(root)
        .into_iter()
        .find(|s| s.sha == sha)
        .ok_or("That stash no longer exists")?;
    let base = stash.parents.first().ok_or("That stash has no base commit")?.clone();
    let commit = |tree: &str, parents: &[&str], message: &str| -> Result<String, String> {
        let mut args = vec!["commit-tree", tree, "-m", message];
        for p in parents {
            args.extend(["-p", p]);
        }
        git::write_env(root, &args, &INTERNAL).map(|s| s.trim().to_string())
    };
    let base_tree = format!("{base}^{{tree}}");
    let base_tree = rev(root, &base_tree).ok_or("Could not read the stash's base")?;
    // Nothing staged: the index commit is the base itself.
    let index = commit(&base_tree, &[&base], "index")?;

    let in_stash = tree_entry(root, &stash.sha, path);
    let in_base = tree_entry(root, &base, path);
    let untracked = stash.parents.get(2).and_then(|u| tree_entry(root, u, path));
    let work = if let Some(entry) = untracked.filter(|_| in_base.is_none() && in_stash.is_none()) {
        // An untracked file: stashes keep those in a third parent.
        let tree = tree_with(repo, root, None, path, Some(&entry))?;
        let extra = commit(&tree, &[], "untracked")?;
        commit(&base_tree, &[&base, &index, &extra], "one file")?
    } else if in_stash != in_base {
        let tree = tree_with(repo, root, Some(&base_tree), path, in_stash.as_ref())?;
        commit(&tree, &[&base, &index], "one file")?
    } else {
        return Err(format!("The stash has no changes to {path}"));
    };
    git::write(root, &["stash", "apply", "-q", &work]).map(drop)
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

/// Refuses an undo or redo that would overwrite work done since, without
/// clearing the history: once that work is put away, it can be tried again.
fn blocked(verb: &str, label: &str, why: &str) -> String {
    format!("Can't {verb} \"{label}\": {why}")
}

const NEW_CHANGES: &str = "there are uncommitted changes. Commit or stash them first, then try again.";

fn undo(repo: &RepoInfo, root: &Path) -> Result<String, String> {
    let mut journal = load(repo);
    let entry = journal.undo.last().cloned().ok_or("Nothing to undo")?;
    let mut note: Option<&str> = None;
    let now = snap(root);
    let stale = || stale(repo, "undo", &entry.label);

    match &entry.action {
        Action::Move { mode, from, to, branch, discarded } => {
            if now.head.as_ref() != Some(to) || &now.branch != branch {
                return Err(stale());
            }
            // Changes kept from a hard reset: brought back too, if git still has them.
            let kept = discarded.as_deref().filter(|k| object_exists(root, k));
            if discarded.is_some() && kept.is_none() {
                note = Some(". The changes it discarded could not be brought back: git has cleaned them up.");
            }
            if kept.is_some() && has_tracked_changes(root)? {
                return Err(blocked("undo", &entry.label, NEW_CHANGES));
            }
            git::write(root, &["reset", mode, "-q", from])?;
            if let Some(kept) = kept {
                if let Err(e) = git::write(root, &["stash", "apply", "--index", "-q", kept]) {
                    // Leave everything as it was before this undo.
                    let _ = git::write(root, &["reset", "--hard", "-q", to]);
                    return Err(e);
                }
            }
        }
        Action::Files { files, .. } => {
            // A file that can't get back to what the discard left there
            // (edited and committed since, say) never will: take the step
            // off the list rather than block every older one behind it.
            if let Some(why) = files::obstacle(root, files, true)? {
                journal.undo.pop();
                save(repo, &journal);
                return Err(format!("Can't undo \"{}\": {why}, so it was taken off the undo list.", entry.label));
            }
            files::apply(root, files, true)?;
        }
        Action::DiscardAll { sha, head } => {
            if !object_exists(root, sha) {
                journal.undo.pop();
                save(repo, &journal);
                return Err(format!(
                    "Can't undo \"{}\": git has cleaned up the discarded changes, so it was taken off the undo list.",
                    entry.label
                ));
            }
            if now.head.as_ref() != Some(head) {
                return Err(blocked("undo", &entry.label, "HEAD has moved since. Check out the commit you were on, then try again."));
            }
            // A failed `stash apply` can leave half its changes behind, so the
            // tree must be clean of anything it touches: untracked files too
            // when it brings untracked files back (a third parent).
            let with_untracked = rev(root, &format!("{sha}^3")).is_some();
            if if with_untracked { is_dirty(root)? } else { has_tracked_changes(root)? } {
                return Err(blocked("undo", &entry.label, NEW_CHANGES));
            }
            git::write(root, &["stash", "apply", "--index", "-q", sha])?;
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
        Action::StashPush { sha, paths, .. } => {
            if rev(root, "refs/stash").as_ref() != Some(sha) {
                return Err(stale());
            }
            // A stash of some files records the whole index; restoring it can
            // clash with staged files that stayed. Then only the stashed
            // changes come back, unstaged.
            if let Err(e) = git::write(root, &["stash", "pop", "--index", "-q"]) {
                if paths.is_empty() {
                    return Err(e);
                }
                git::write(root, &["stash", "pop", "-q"])?;
            }
        }
        Action::StashDrop { sha, message } => {
            git::write(root, &["stash", "store", "-m", message, sha])?;
        }
    }

    journal.undo.pop();
    journal.redo.push(entry.clone());
    save(repo, &journal);
    Ok(format!("Undid: {}{}", entry.label, note.unwrap_or("")))
}

fn redo(repo: &RepoInfo, root: &Path) -> Result<String, String> {
    let mut journal = load(repo);
    let mut entry = journal.redo.last().cloned().ok_or("Nothing to redo")?;
    let now = snap(root);
    let label = entry.label.clone();
    let stale = || stale(repo, "redo", &label);

    match &mut entry.action {
        Action::Move { mode, from, to, branch, discarded } => {
            if now.head.as_ref() != Some(from) || &now.branch != branch {
                return Err(stale());
            }
            if discarded.is_some() {
                // A hard reset again: put the changes away first (anew, so
                // undo brings back what is there now).
                *discarded = put_away(root, "Trellis: changes discarded by a hard reset", false)?;
            }
            if let Err(e) = git::write(root, &["reset", mode, "-q", to]) {
                if let Some(kept) = discarded.as_deref() {
                    put_back(root, kept);
                }
                return Err(e);
            }
            if let Some(kept) = discarded.as_deref() {
                forget(root, kept);
            }
        }
        Action::Files { files, .. } => {
            if let Some(why) = files::obstacle(root, files, false)? {
                journal.redo.pop();
                save(repo, &journal);
                return Err(format!("Can't redo \"{label}\": {why}, so it was taken off the redo list."));
            }
            files::apply(root, files, false)?;
        }
        Action::DiscardAll { sha, head } => {
            if now.head.as_ref() != Some(head) {
                return Err(blocked("redo", &label, "HEAD has moved since. Check out the commit you were on, then try again."));
            }
            *sha = put_away(root, "Trellis: discarded changes", true)?
                .ok_or_else(|| blocked("redo", &label, "there is nothing to discard"))?;
            forget(root, sha);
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
        Action::StashPush { sha, message, paths } => {
            if !is_dirty(root)? {
                return Err(stale());
            }
            let prior = rev(root, "refs/stash");
            let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
            stash_push(root, message.as_deref(), &paths)?;
            // Stashing again creates a new commit; track it so undo still works.
            match rev(root, "refs/stash") {
                Some(new_sha) if Some(&new_sha) != prior.as_ref() => *sha = new_sha,
                _ => return Err(stale()),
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
