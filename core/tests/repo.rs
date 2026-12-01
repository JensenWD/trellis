//! Integration tests against a throwaway fixture repository.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use trellis_core::{dispatch, fixture, git, graph, read};

static COUNTER: AtomicU32 = AtomicU32::new(0);

struct Fixture {
    dir: PathBuf,
    work: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("trellis-test-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let work = fixture::build(&dir).expect("fixture builds");
        Fixture { dir, work }
    }
    fn snap(&self) -> read::Snapshot {
        read::snapshot(&self.work, 3000).expect("snapshot")
    }
    fn op(&self, op: &str, params: Value) -> Result<Value, String> {
        dispatch("op", &json!({ "root": self.work, "op": op, "params": params }))
    }
    fn ok(&self, op: &str, params: Value) -> Value {
        self.op(op, params).unwrap_or_else(|e| panic!("{op} failed: {e}"))
    }
    fn head(&self) -> String {
        git::try_read(&self.work, &["rev-parse", "HEAD"]).unwrap()
    }
    fn clean(&self) {
        self.ok("discardAll", json!({}));
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn find<'a>(snap: &'a read::Snapshot, short: &str) -> &'a read::RefInfo {
    snap.refs.iter().find(|r| r.short == short).unwrap_or_else(|| panic!("no ref {short}"))
}

fn exists(work: &Path, name: &str) -> bool {
    git::try_read(work, &["rev-parse", "--verify", "-q", name]).is_some()
}

#[test]
fn snapshot_describes_the_whole_repository() {
    let f = Fixture::new();
    let s = f.snap();

    assert_eq!(s.branch.as_deref(), Some("main"));
    assert_eq!(s.upstream.as_deref(), Some("origin/main"));
    assert_eq!((s.ahead, s.behind), (1, 1));
    assert_eq!(s.remotes, vec!["origin"]);
    assert!(s.op_state.is_none());

    let main = find(&s, "main");
    assert!(main.current && main.kind == "head");
    assert_eq!((main.ahead, main.behind), (1, 1));
    assert_eq!(find(&s, "origin/main").remote.as_deref(), Some("origin"));
    assert_eq!(find(&s, "v0.1.0").kind, "tag");
    assert!(find(&s, "hotfix").worktree.as_deref().unwrap().ends_with("work-hotfix"));
    assert!(find(&s, "feature/search").upstream.is_none());

    assert_eq!(s.stashes.len(), 1);
    assert_eq!(s.stashes[0].message, "On main: Experiment with caching");

    assert_eq!(s.worktrees.len(), 2);
    assert!(s.worktrees[0].main && s.worktrees[0].current);
    assert_eq!(s.worktrees[1].branch.as_deref(), Some("hotfix"));

    let mut files: Vec<(&str, &str, &str)> =
        s.files.iter().map(|f| (f.path.as_str(), f.x.as_str(), f.y.as_str())).collect();
    files.sort();
    assert_eq!(files, vec![("README.md", ".", "M"), ("notes.txt", ".", "?"), ("src/app.txt", "M", ".")]);
}

#[test]
fn graph_rows_are_consistent() {
    let f = Fixture::new();
    let s = f.snap();

    assert_eq!(s.rows[0].kind, "wip");
    assert_eq!(s.rows[0].parents, vec![s.head.clone().unwrap()]);

    // 11 commits + WIP + 1 stash; the stash's helper commits are hidden.
    assert_eq!(s.rows.len(), 13);
    let stash: Vec<_> = s.rows.iter().filter(|r| r.kind == "stash").collect();
    assert_eq!(stash.len(), 1);
    assert_eq!(stash[0].parents.len(), 1);
    assert_eq!(stash[0].subject, "On main: Experiment with caching");

    // Every parent that is displayed appears below its child.
    for (i, row) in s.rows.iter().enumerate() {
        for parent in &row.parents {
            let at = s.rows.iter().position(|r| &r.id == parent).expect("parent is loaded");
            assert!(at > i, "{} must come after {}", parent, row.id);
        }
    }
    let layouts: Vec<&graph::Layout> = s.rows.iter().map(|r| &r.layout).collect();
    assert!(graph::is_continuous(&layouts));
    assert!(s.rows.last().unwrap().layout.outs.is_empty());
    assert!(s.max_lanes >= 3 && s.max_lanes <= 6, "lanes: {}", s.max_lanes);

    let merge = s.rows.iter().find(|r| r.subject.starts_with("Merge branch")).unwrap();
    assert_eq!(merge.parents.len(), 2);
    assert_eq!(merge.layout.outs.len(), 2);
}

#[test]
fn paging_reports_more_history() {
    let f = Fixture::new();
    let s = read::snapshot(&f.work, 4).unwrap();
    assert!(s.has_more);
    let layouts: Vec<&graph::Layout> = s.rows.iter().map(|r| &r.layout).collect();
    assert!(graph::is_continuous(&layouts));
}

#[test]
fn staging_committing_and_undoing_a_commit() {
    let f = Fixture::new();
    let before = f.head();

    f.ok("stage", json!({ "paths": ["README.md"] }));
    assert_eq!(f.snap().files.iter().find(|x| x.path == "README.md").unwrap().x, "M");
    f.ok("unstage", json!({ "paths": ["README.md"] }));
    assert_eq!(f.snap().files.iter().find(|x| x.path == "README.md").unwrap().x, ".");

    f.ok("commit", json!({ "message": "Ship v3" }));
    let committed = f.head();
    assert_ne!(before, committed);
    let s = f.snap();
    assert_eq!(s.journal.undo.as_deref(), Some("Commit \"Ship v3\""));
    assert_eq!(s.files.len(), 2); // README + notes still uncommitted

    f.ok("undo", json!({}));
    assert_eq!(f.head(), before);
    let s = f.snap();
    // The change is back in the index and nothing else was lost.
    assert_eq!(s.files.iter().find(|x| x.path == "src/app.txt").unwrap().x, "M");
    assert_eq!(s.files.len(), 3);
    assert_eq!(s.journal.redo.as_deref(), Some("Commit \"Ship v3\""));

    f.ok("redo", json!({}));
    assert_eq!(f.head(), committed);
    assert_eq!(f.snap().files.len(), 2);

    assert!(f.op("commit", json!({ "message": "" })).is_err());
}

#[test]
fn branch_checkout_create_delete_round_trip() {
    let f = Fixture::new();
    f.clean();

    f.ok("createBranch", json!({ "name": "topic", "checkout": true }));
    assert_eq!(f.snap().branch.as_deref(), Some("topic"));
    f.ok("undo", json!({}));
    assert_eq!(f.snap().branch.as_deref(), Some("main"));
    assert!(!exists(&f.work, "refs/heads/topic"));
    f.ok("redo", json!({}));
    assert_eq!(f.snap().branch.as_deref(), Some("topic"));

    f.ok("checkout", json!({ "ref": "feature/search" }));
    f.ok("undo", json!({}));
    assert_eq!(f.snap().branch.as_deref(), Some("topic"));
    f.ok("checkout", json!({ "ref": "main" }));

    f.ok("deleteBranch", json!({ "name": "feature/login" }));
    assert!(!exists(&f.work, "refs/heads/feature/login"));
    f.ok("undo", json!({}));
    let s = f.snap();
    assert_eq!(find(&s, "feature/login").upstream.as_deref(), Some("origin/feature/login"));
    f.ok("redo", json!({}));
    assert!(!exists(&f.work, "refs/heads/feature/login"));

    // Recreate it from the remote branch, as a double-click would.
    f.ok("checkoutRemote", json!({ "ref": "origin/feature/login", "local": "feature/login" }));
    let s = f.snap();
    assert_eq!(s.branch.as_deref(), Some("feature/login"));
    assert_eq!(s.upstream.as_deref(), Some("origin/feature/login"));
    f.ok("undo", json!({}));
    assert_eq!(f.snap().branch.as_deref(), Some("main"));
    assert!(!exists(&f.work, "refs/heads/feature/login"));

    // An unmerged branch needs force, and a checked-out worktree branch is refused.
    assert!(f.op("deleteBranch", json!({ "name": "feature/search" })).is_err());
    f.ok("deleteBranch", json!({ "name": "feature/search", "force": true }));
    assert!(f.op("deleteBranch", json!({ "name": "hotfix", "force": true })).is_err());
    assert!(f.op("createBranch", json!({ "name": "--oops" })).is_err());
}

#[test]
fn merge_reset_cherry_pick_and_revert_are_undoable() {
    let f = Fixture::new();
    f.clean();
    let start = f.head();

    f.ok("merge", json!({ "ref": "feature/search" }));
    assert_ne!(f.head(), start);
    assert!(f.work.join("src/search.txt").exists());
    f.ok("undo", json!({}));
    assert_eq!(f.head(), start);
    assert!(!f.work.join("src/search.txt").exists());
    f.ok("redo", json!({}));
    assert!(f.work.join("src/search.txt").exists());
    f.ok("undo", json!({}));

    let hotfix = git::try_read(&f.work, &["rev-parse", "hotfix"]).unwrap();
    f.ok("cherryPick", json!({ "sha": hotfix }));
    assert!(f.work.join("HOTFIX.md").exists());
    let picked = f.head();
    f.ok("revert", json!({ "sha": picked }));
    assert!(!f.work.join("HOTFIX.md").exists());
    f.ok("undo", json!({}));
    assert_eq!(f.head(), picked);

    f.ok("reset", json!({ "sha": start, "mode": "hard" }));
    assert_eq!(f.head(), start);
    f.ok("undo", json!({}));
    assert_eq!(f.head(), picked);

    // Undo refuses to run over local edits instead of discarding them.
    f.ok("reset", json!({ "sha": start, "mode": "hard" }));
    std::fs::write(f.work.join("HOTFIX.md"), "my own notes\n").unwrap();
    assert!(f.op("undo", json!({})).is_err());
    assert_eq!(std::fs::read_to_string(f.work.join("HOTFIX.md")).unwrap(), "my own notes\n");
}

#[test]
fn stash_push_pop_drop_round_trip() {
    let f = Fixture::new();

    f.ok("stashPush", json!({ "message": "Parked" }));
    let s = f.snap();
    assert!(s.files.is_empty());
    assert_eq!(s.stashes.len(), 2);
    assert_eq!(s.stashes[0].message, "On main: Parked");

    f.ok("undo", json!({}));
    let s = f.snap();
    assert_eq!(s.stashes.len(), 1);
    assert_eq!(s.files.len(), 3);
    assert_eq!(s.files.iter().find(|x| x.path == "src/app.txt").unwrap().x, "M");

    f.ok("redo", json!({}));
    assert_eq!(f.snap().stashes.len(), 2);
    f.ok("undo", json!({}));
    assert_eq!(f.snap().files.len(), 3);

    let sha = f.snap().stashes[0].sha.clone();
    f.ok("stashDrop", json!({ "sha": sha }));
    assert!(f.snap().stashes.is_empty());
    f.ok("undo", json!({}));
    assert_eq!(f.snap().stashes[0].sha, sha);

    f.clean();
    assert!(f.op("stashPush", json!({})).is_err());
    f.ok("stashPop", json!({}));
    assert!(f.work.join("scratch.txt").exists());
    assert!(f.snap().stashes.is_empty());
}

#[test]
fn pull_then_push_synchronises_with_the_remote() {
    let f = Fixture::new();
    f.clean();
    let before = f.head();

    f.ok("fetch", json!({}));
    f.ok("pull", json!({}));
    let s = f.snap();
    assert_eq!((s.ahead, s.behind), (2, 0)); // local commit + merge commit
    assert!(f.work.join("REMOTE.md").exists());

    f.ok("undo", json!({}));
    assert_eq!(f.head(), before);
    f.ok("redo", json!({}));

    f.ok("push", json!({}));
    let s = f.snap();
    assert_eq!((s.ahead, s.behind), (0, 0));
    assert_eq!(find(&s, "origin/main").sha, f.head());

    // A branch without an upstream is published on first push.
    f.ok("checkout", json!({ "ref": "feature/search" }));
    assert!(f.op("pull", json!({})).is_err());
    f.ok("push", json!({}));
    assert_eq!(f.snap().upstream.as_deref(), Some("origin/feature/search"));
}

#[test]
fn tags_and_worktrees() {
    let f = Fixture::new();
    f.ok("createTag", json!({ "name": "v0.2.0" }));
    assert!(exists(&f.work, "refs/tags/v0.2.0"));
    f.ok("undo", json!({}));
    assert!(!exists(&f.work, "refs/tags/v0.2.0"));
    f.ok("redo", json!({}));
    f.ok("deleteTag", json!({ "name": "v0.2.0" }));
    f.ok("undo", json!({}));
    assert!(exists(&f.work, "refs/tags/v0.2.0"));

    let extra = f.dir.join("work-extra");
    f.ok("worktreeAdd", json!({ "path": extra, "newBranch": "extra" }));
    assert_eq!(f.snap().worktrees.len(), 3);
    f.ok("worktreeRemove", json!({ "path": extra }));
    assert_eq!(f.snap().worktrees.len(), 2);

    // The other worktree is a repository view of its own.
    let hotfix = read::snapshot(&f.dir.join("work-hotfix"), 100).unwrap();
    assert_eq!(hotfix.branch.as_deref(), Some("hotfix"));
    assert!(hotfix.worktrees[1].current);
    assert!(hotfix.files.is_empty());
}

#[test]
fn stale_journal_is_cleared_instead_of_guessing() {
    let f = Fixture::new();
    f.ok("commit", json!({ "message": "One" }));
    // Something moves HEAD outside the app.
    git::write(&f.work, &["commit", "-q", "--allow-empty", "-m", "Outside"]).unwrap();
    let head = f.head();
    let err = f.op("undo", json!({})).unwrap_err();
    assert!(err.contains("has changed"), "{err}");
    assert_eq!(f.head(), head);
    assert!(f.snap().journal.undo.is_none());
}

#[test]
fn conflicts_surface_as_an_in_progress_merge() {
    let f = Fixture::new();
    f.clean();
    std::fs::write(f.work.join("src/search.txt"), "conflicting\n").unwrap();
    f.ok("commit", json!({ "message": "Conflict", "stageAll": true }));
    assert!(f.op("merge", json!({ "ref": "feature/search" })).is_err());
    let s = f.snap();
    assert_eq!(s.op_state, Some("merge"));
    assert!(s.files.iter().any(|x| x.conflicted && x.path == "src/search.txt"));
    f.ok("abort", json!({}));
    assert!(f.snap().op_state.is_none());
}

#[test]
fn commit_details_and_diffs() {
    let f = Fixture::new();
    let s = f.snap();
    let merge = s.rows.iter().find(|r| r.subject.starts_with("Merge branch")).unwrap();
    let detail = read::commit_detail(&f.work, &merge.id).unwrap();
    assert_eq!(detail.author, "Ada Fixture");
    assert_eq!(detail.parents.len(), 2);
    assert_eq!(detail.files.len(), 1);
    assert_eq!((detail.files[0].status.as_str(), detail.files[0].path.as_str()), ("A", "src/login.txt"));

    let d = read::diff(&f.work, "commit", "src/login.txt", None, Some(&merge.id), Some(&detail.parents[0])).unwrap();
    assert!(d.contains("+login form"));

    let root = s.rows.last().unwrap();
    let detail = read::commit_detail(&f.work, &root.id).unwrap();
    assert_eq!(detail.files[0].path, "README.md");
    assert!(read::diff(&f.work, "commit", "README.md", None, Some(&root.id), None).unwrap().contains("+# Fixture"));

    assert!(read::diff(&f.work, "staged", "src/app.txt", None, None, None).unwrap().contains("+app v3"));
    assert!(read::diff(&f.work, "unstaged", "README.md", None, None, None).unwrap().contains("+Edited but not staged."));
    assert!(read::diff(&f.work, "untracked", "notes.txt", None, None, None).unwrap().contains("+remember to write tests"));

    let stash = read::commit_detail(&f.work, &s.stashes[0].sha).unwrap();
    assert!(!stash.message.is_empty());
    assert!(read::resolve(&f.dir).is_err());

    // Diff paths may not escape the repository.
    assert!(read::diff(&f.work, "untracked", "/etc/hosts", None, None, None).is_err());
    assert!(read::diff(&f.work, "untracked", "../other/REMOTE.md", None, None, None).is_err());
    assert!(dispatch("reveal", &json!({ "path": "https://example.com" })).is_err());
}

#[test]
fn fast_snapshot_matches_the_complete_one() {
    let f = Fixture::new();
    let full = f.snap();
    let fast = read::snapshot_with(&f.work, 3000, true).unwrap();

    assert!(fast.partial && !full.partial);
    assert_eq!(fast.repo.root, full.repo.root);
    assert_eq!(fast.repo.git_dir, full.repo.git_dir);
    assert_eq!((&fast.head, &fast.branch, &fast.upstream), (&full.head, &full.branch, &full.upstream));
    // Status is skipped, so there is no WIP row; everything else lines up.
    assert!(fast.files.is_empty());
    let ids = |s: &read::Snapshot| -> Vec<String> {
        s.rows.iter().filter(|r| r.kind != "wip").map(|r| r.id.clone()).collect()
    };
    assert_eq!(ids(&fast), ids(&full));
    let names = |s: &read::Snapshot| -> Vec<(String, String, bool)> {
        s.refs.iter().map(|r| (r.name.clone(), r.sha.clone(), r.current)).collect()
    };
    assert_eq!(names(&fast), names(&full));
    assert_eq!(fast.stashes.len(), 1);
    assert_eq!(fast.worktrees.len(), 2);
    assert_eq!(find(&fast, "origin/main").remote.as_deref(), Some("origin"));

    // The linked worktree is located from its `.git` file.
    let hotfix = read::snapshot_with(&f.dir.join("work-hotfix"), 100, true).unwrap();
    assert_eq!(hotfix.branch.as_deref(), Some("hotfix"));
    assert!(hotfix.repo.git_dir.contains("worktrees"));
    assert_eq!(hotfix.repo.common_dir, full.repo.common_dir);
}

#[test]
fn cache_round_trips_and_is_tied_to_its_checkout() {
    let f = Fixture::new();
    assert!(read::cached(&f.work).is_none());
    let full = f.snap();
    let text = read::cached(&f.work).expect("a complete snapshot writes the cache");
    let cached: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(cached["repo"]["root"], json!(full.repo.root));
    assert_eq!(cached["rows"].as_array().unwrap().len(), full.rows.len());
    assert_eq!(cached["branch"], json!("main"));

    // A fast snapshot never overwrites the cache with partial data.
    f.ok("stashPush", json!({}));
    read::snapshot_with(&f.work, 3000, true).unwrap();
    assert_eq!(read::cached(&f.work).unwrap(), text);

    // A copy of the repository must not be served the original's cache.
    let copy = f.dir.join("copy");
    let status = std::process::Command::new("cp").arg("-R").arg(&f.work).arg(&copy).status().unwrap();
    assert!(status.success());
    assert!(read::cached(&copy).is_none());
    assert!(read::cached(&f.dir).is_none());
}

#[test]
fn empty_repository_loads() {
    let dir = std::env::temp_dir().join(format!("trellis-empty-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    git::write(&dir, &["init", "-q", "-b", "main"]).unwrap();
    for fast in [true, false] {
        let s = read::snapshot_with(&dir, 100, fast).unwrap();
        assert_eq!(s.branch.as_deref(), Some("main"));
        assert!(s.head.is_none() && s.rows.is_empty());
    }
    std::fs::write(dir.join("a.txt"), "a\n").unwrap();
    let s = read::snapshot(&dir, 100).unwrap();
    assert_eq!(s.rows.len(), 1);
    assert_eq!(s.rows[0].kind, "wip");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- partial staging ----------------------------------------------------------

fn show(work: &Path, spec: &str) -> Vec<u8> {
    git::read_bytes(work, &["show", spec]).unwrap()
}

/// Hunk headers and body lines of a file's diff, as the UI would see them.
fn hunks(work: &Path, staged: bool, path: &str) -> Vec<(String, Vec<String>)> {
    let text = read::diff(work, if staged { "staged" } else { "unstaged" }, path, None, None, None).unwrap();
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    for line in text.lines() {
        if line.starts_with("@@ ") {
            out.push((line.to_string(), Vec::new()));
        } else if let Some(last) = out.last_mut() {
            last.1.push(line.to_string());
        }
    }
    out
}

fn changed_lines(body: &[String]) -> Vec<usize> {
    body.iter().enumerate().filter(|(_, l)| l.starts_with('+') || l.starts_with('-')).map(|(i, _)| i).collect()
}

/// A committed file and an edited working copy with additions, removals and a
/// replacement spread over two hunks.
fn partial_fixture(f: &Fixture, old: &str, new: &str) {
    f.clean();
    std::fs::write(f.work.join("poem.txt"), old).unwrap();
    f.ok("commit", json!({ "message": "Add poem", "stageAll": true }));
    std::fs::write(f.work.join("poem.txt"), new).unwrap();
}

const OLD: &str = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen\nfourteen\nfifteen\nsixteen\n";
const NEW: &str = "zero\none\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen\nfifteen\nsixteen\nseventeen\n";

#[test]
fn staging_single_lines_never_touches_the_working_tree() {
    let f = Fixture::new();
    partial_fixture(&f, OLD, NEW);
    let all = hunks(&f.work, false, "poem.txt");
    assert_eq!(all.len(), 2);

    for (h, (header, body)) in all.iter().enumerate() {
        for line in changed_lines(body) {
            let index_before = show(&f.work, ":poem.txt");
            f.ok("applyLines", json!({ "path": "poem.txt", "mode": "stage", "hunk": h, "header": header, "lines": [line] }));
            assert_eq!(std::fs::read_to_string(f.work.join("poem.txt")).unwrap(), NEW, "worktree must not change");
            assert_ne!(show(&f.work, ":poem.txt"), index_before, "line {line} of hunk {h} must be staged");
            // Undo by unstaging that same line from the staged diff.
            let staged = hunks(&f.work, true, "poem.txt");
            assert_eq!(staged.len(), 1);
            let only = changed_lines(&staged[0].1);
            assert_eq!(only.len(), 1);
            f.ok("applyLines", json!({ "path": "poem.txt", "mode": "unstage", "hunk": 0, "header": staged[0].0, "lines": only }));
            assert_eq!(show(&f.work, ":poem.txt"), index_before, "unstaging restores the index");
        }
    }

    // Exact result: staging only the added first line.
    let (header, body) = &all[0];
    let zero = body.iter().position(|l| l == "+zero").unwrap();
    f.ok("applyLines", json!({ "path": "poem.txt", "mode": "stage", "hunk": 0, "header": header, "lines": [zero] }));
    assert_eq!(String::from_utf8(show(&f.work, ":poem.txt")).unwrap(), format!("zero\n{OLD}"));
}

#[test]
fn staging_every_hunk_stages_the_whole_file() {
    let f = Fixture::new();
    partial_fixture(&f, OLD, NEW);
    // Hunks shift as earlier ones are staged, so always take the first that is left.
    for _ in 0..2 {
        let left = hunks(&f.work, false, "poem.txt");
        f.ok("applyLines", json!({ "path": "poem.txt", "mode": "stage", "hunk": 0, "header": left[0].0 }));
    }
    assert!(hunks(&f.work, false, "poem.txt").is_empty());
    assert_eq!(String::from_utf8(show(&f.work, ":poem.txt")).unwrap(), NEW);

    // Unstage one hunk again.
    let staged = hunks(&f.work, true, "poem.txt");
    f.ok("applyLines", json!({ "path": "poem.txt", "mode": "unstage", "hunk": 1, "header": staged[1].0 }));
    assert_eq!(hunks(&f.work, true, "poem.txt").len(), 1);
    assert_eq!(hunks(&f.work, false, "poem.txt").len(), 1);
    assert_eq!(std::fs::read_to_string(f.work.join("poem.txt")).unwrap(), NEW);
}

#[test]
fn discarding_lines_never_touches_the_index() {
    let f = Fixture::new();
    partial_fixture(&f, OLD, NEW);
    let index = show(&f.work, ":poem.txt");

    // Discard only the "+seventeen" line of the second hunk.
    let all = hunks(&f.work, false, "poem.txt");
    let line = all[1].1.iter().position(|l| l == "+seventeen").unwrap();
    f.ok("applyLines", json!({ "path": "poem.txt", "mode": "discard", "hunk": 1, "header": all[1].0, "lines": [line] }));
    assert_eq!(std::fs::read_to_string(f.work.join("poem.txt")).unwrap(), NEW.replace("seventeen\n", ""));
    assert_eq!(show(&f.work, ":poem.txt"), index);

    // Discard only the removal of "fourteen": the line comes back.
    let all = hunks(&f.work, false, "poem.txt");
    let line = all[1].1.iter().position(|l| l == "-fourteen").unwrap();
    f.ok("applyLines", json!({ "path": "poem.txt", "mode": "discard", "hunk": 1, "header": all[1].0, "lines": [line] }));
    assert!(std::fs::read_to_string(f.work.join("poem.txt")).unwrap().contains("thirteen\nfourteen\nfifteen\n"));
    assert!(hunks(&f.work, false, "poem.txt").len() == 1);

    // Discard the remaining hunk entirely: the file is back to the commit.
    let all = hunks(&f.work, false, "poem.txt");
    f.ok("applyLines", json!({ "path": "poem.txt", "mode": "discard", "hunk": 0, "header": all[0].0 }));
    assert_eq!(std::fs::read_to_string(f.work.join("poem.txt")).unwrap(), OLD);
    assert_eq!(show(&f.work, ":poem.txt"), index);
}

#[test]
fn partial_staging_edge_cases() {
    let f = Fixture::new();
    // No trailing newline before or after, plus CRLF and non-UTF-8 bytes.
    partial_fixture(&f, "a\nb", "a\nb\nc");
    let all = hunks(&f.work, false, "poem.txt");
    let c = all[0].1.iter().position(|l| l == "+c").unwrap();
    let err = f.op("applyLines", json!({ "path": "poem.txt", "mode": "stage", "hunk": 0, "header": all[0].0, "lines": [c] })).unwrap_err();
    assert!(err.contains("whole hunk"), "{err}");
    assert_eq!(String::from_utf8(show(&f.work, ":poem.txt")).unwrap(), "a\nb");
    f.ok("applyLines", json!({ "path": "poem.txt", "mode": "stage", "hunk": 0, "header": all[0].0 }));
    assert_eq!(String::from_utf8(show(&f.work, ":poem.txt")).unwrap(), "a\nb\nc");

    let old: &[u8] = b"caf\xe9\r\nline two\r\nline three\r\n";
    let new: &[u8] = b"caf\xe9\r\nline 2\r\nline three\r\nna\xefve\r\n";
    f.clean();
    std::fs::write(f.work.join("latin1.txt"), old).unwrap();
    f.ok("commit", json!({ "message": "Latin-1", "stageAll": true }));
    std::fs::write(f.work.join("latin1.txt"), new).unwrap();
    let all = hunks(&f.work, false, "latin1.txt");
    let added: Vec<usize> = all[0].1.iter().enumerate().filter(|(_, l)| l.starts_with('+') && l.contains("na")).map(|(i, _)| i).collect();
    f.ok("applyLines", json!({ "path": "latin1.txt", "mode": "stage", "hunk": 0, "header": all[0].0, "lines": added }));
    assert_eq!(show(&f.work, ":latin1.txt"), b"caf\xe9\r\nline two\r\nline three\r\nna\xefve\r\n".to_vec());
    assert_eq!(std::fs::read(f.work.join("latin1.txt")).unwrap(), new);

    // A stale hunk header is refused, and nothing is applied.
    let before = show(&f.work, ":latin1.txt");
    assert!(f.op("applyLines", json!({ "path": "latin1.txt", "mode": "stage", "hunk": 0, "header": "@@ -9,9 +9,9 @@" })).is_err());
    assert!(f.op("applyLines", json!({ "path": "../other/REMOTE.md", "mode": "stage", "hunk": 0, "header": "@@" })).is_err());
    assert_eq!(show(&f.work, ":latin1.txt"), before);
}
