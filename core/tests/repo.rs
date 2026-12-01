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
fn merge_and_rebase_name_the_branch_even_when_a_tag_shares_its_name() {
    let f = Fixture::new();
    f.clean();
    let start = f.head();

    // The UI names refs in full; git still sees the usual short name.
    f.ok("merge", json!({ "ref": "refs/heads/feature/search" }));
    assert_eq!(git::try_read(&f.work, &["log", "-1", "--format=%s"]).as_deref(), Some("Merge branch 'feature/search'"));
    assert_eq!(f.snap().journal.undo.as_deref(), Some("Merge feature/search"));
    f.ok("undo", json!({}));
    assert_eq!(f.head(), start);

    // A branch `release` one commit ahead, and an older tag `release`.
    let tree = format!("{start}^{{tree}}");
    let ahead = git::read(&f.work, &["commit-tree", &tree, "-p", &start, "-m", "Release work"]).unwrap().trim().to_string();
    git::write(&f.work, &["branch", "release", &ahead]).unwrap();
    git::write(&f.work, &["tag", "release", "HEAD~1"]).unwrap();

    f.ok("merge", json!({ "ref": "refs/heads/release" }));
    assert_eq!(f.head(), ahead, "the branch is merged, not the tag");
    assert_eq!(f.snap().journal.undo.as_deref(), Some("Merge refs/heads/release"));
    f.ok("undo", json!({}));
    assert_eq!(f.head(), start);

    f.ok("rebase", json!({ "onto": "refs/heads/release" }));
    assert_eq!(f.head(), ahead, "rebased onto the branch, not the tag");
}

#[test]
fn file_names_with_glob_characters_are_taken_literally() {
    let f = Fixture::new();
    f.clean();
    let odd = "app/[id]/page.tsx";
    let plain = "app/i/page.tsx";
    for path in [odd, plain] {
        std::fs::create_dir_all(f.work.join(path).parent().unwrap()).unwrap();
        std::fs::write(f.work.join(path), "export default 1;\n").unwrap();
    }
    f.ok("commit", json!({ "message": "Add pages", "stageAll": true }));
    for path in [odd, plain] {
        std::fs::write(f.work.join(path), "export default 2;\n").unwrap();
    }
    let index = |path: &str| f.snap().files.iter().find(|x| x.path == path).map(|x| x.x.clone());

    f.ok("stage", json!({ "paths": [odd] }));
    assert_eq!(index(odd).as_deref(), Some("M"));
    assert_eq!(index(plain).as_deref(), Some("."), "only the named file is staged");
    f.ok("stage", json!({ "paths": [plain] }));
    f.ok("unstage", json!({ "paths": [odd] }));
    assert_eq!(index(odd).as_deref(), Some("."));
    assert_eq!(index(plain).as_deref(), Some("M"), "only the named file is unstaged");
    f.ok("unstage", json!({ "paths": [] }));
    assert_eq!(index(plain).as_deref(), Some("."), "unstaging everything still works");

    // The diff (and so a hunk) covers that one file.
    let all = hunks(&f.work, false, odd);
    assert_eq!(all.len(), 1);
    let lines = changed_lines(&all[0].1);
    f.ok("applyLines", json!({ "path": odd, "mode": "stage", "hunk": 0, "header": all[0].0, "lines": lines }));
    assert_eq!(index(odd).as_deref(), Some("M"));
    assert_eq!(index(plain).as_deref(), Some("."));
    f.ok("unstage", json!({ "paths": [odd] }));

    f.ok("discard", json!({ "tracked": [odd] }));
    assert_eq!(std::fs::read_to_string(f.work.join(odd)).unwrap(), "export default 1;\n");
    assert_eq!(std::fs::read_to_string(f.work.join(plain)).unwrap(), "export default 2;\n", "the other file keeps its edit");

    // Untracked files: discarding one never deletes another that matches it as a pattern.
    for path in ["new/[ab].txt", "new/a.txt"] {
        std::fs::create_dir_all(f.work.join(path).parent().unwrap()).unwrap();
        std::fs::write(f.work.join(path), "draft\n").unwrap();
    }
    f.ok("discard", json!({ "untracked": ["new/[ab].txt"] }));
    assert!(!f.work.join("new/[ab].txt").exists());
    assert!(f.work.join("new/a.txt").exists(), "a file matching the name as a pattern survives");

    // File history is that file's alone.
    f.ok("commit", json!({ "message": "Edit the plain page", "stageAll": true }));
    let history = read::file_history(&f.work, odd, None, 10).unwrap();
    assert_eq!(history.commits.len(), 1);
}

#[test]
fn tags_of_tags_point_at_the_commit() {
    let f = Fixture::new();
    git::write(&f.work, &["-c", "advice.nestedTag=false", "tag", "-a", "-m", "inner", "inner", "HEAD"]).unwrap();
    git::write(&f.work, &["-c", "advice.nestedTag=false", "tag", "-a", "-m", "outer", "outer", "inner"]).unwrap();
    let s = f.snap();
    assert_eq!(find(&s, "inner").sha, f.head());
    assert_eq!(find(&s, "outer").sha, f.head());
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
    let sides = s.conflict_sides.clone().unwrap();
    assert_eq!((sides.ours.as_str(), sides.theirs.as_str()), ("main", "feature/search"));
    f.ok("abort", json!({}));
    assert!(f.snap().op_state.is_none());

    // Again, this time resolving the conflict and continuing.
    assert!(f.op("merge", json!({ "ref": "feature/search" })).is_err());
    let c = conflict(&f, "src/search.txt");
    assert_eq!(c["conflicts"], 1);
    let part = c["parts"].as_array().unwrap().iter().find(|p| p["kind"] == "conflict").unwrap().clone();
    // Labels come from the marker lines.
    assert_eq!((part["ours"]["label"].as_str(), part["theirs"]["label"].as_str()), (Some("HEAD"), Some("feature/search")));
    assert_eq!(part["ours"]["text"], "conflicting\n");
    assert_eq!(part["theirs"]["text"], "search box\nranking\n");

    let resolve = |fingerprint: &Value, choices: Value| {
        f.op("resolveConflict", json!({ "path": "src/search.txt", "fingerprint": fingerprint, "choices": choices }))
    };
    assert!(resolve(&json!("0-0"), json!([{ "take": "ours" }])).is_err(), "stale fingerprint");
    assert!(resolve(&c["fingerprint"], json!([])).is_err(), "one choice per conflict");
    assert!(resolve(&c["fingerprint"], json!([{ "take": "sideways" }])).is_err());
    resolve(&c["fingerprint"], json!([{ "take": "theirs-ours" }])).unwrap();
    let resolved = "search box\nranking\nconflicting\n";
    assert_eq!(std::fs::read_to_string(f.work.join("src/search.txt")).unwrap(), resolved);
    let s = f.snap();
    assert!(s.files.iter().all(|x| !x.conflicted));
    assert_eq!(s.files.iter().find(|x| x.path == "src/search.txt").unwrap().x, "M");
    assert!(f.op("resolveConflict", json!({ "path": "src/search.txt", "fingerprint": c["fingerprint"], "choices": [] })).is_err(), "no longer in conflict");

    f.ok("continue", json!({}));
    let s = f.snap();
    assert!(s.op_state.is_none() && s.conflict_sides.is_none());
    assert!(exists(&f.work, "HEAD^2"), "a merge commit was made");
    assert_eq!(String::from_utf8(show(&f.work, "HEAD:src/search.txt")).unwrap(), resolved);
}

fn conflict(f: &Fixture, path: &str) -> Value {
    dispatch("conflict", &json!({ "root": f.work, "path": path })).unwrap_or_else(|e| panic!("conflict {path}: {e}"))
}

/// Commits `files` on a new branch from main, then different `files` on main,
/// and merges, leaving conflicts. `base` is committed on main first.
fn conflicted_merge(f: &Fixture, base: &[(&str, &[u8])], theirs: &[(&str, Option<&[u8]>)], ours: &[(&str, Option<&[u8]>)]) {
    f.clean();
    let put = |files: &[(&str, Option<&[u8]>)]| {
        for (name, body) in files {
            let path = f.work.join(name);
            match body {
                Some(body) => std::fs::write(&path, body).unwrap(),
                None => std::fs::remove_file(&path).unwrap(),
            }
        }
    };
    for (name, body) in base {
        std::fs::write(f.work.join(name), body).unwrap();
    }
    f.ok("commit", json!({ "message": "Base", "stageAll": true }));
    f.ok("createBranch", json!({ "name": "other", "checkout": true }));
    put(theirs);
    f.ok("commit", json!({ "message": "Theirs", "stageAll": true }));
    f.ok("checkout", json!({ "ref": "main" }));
    put(ours);
    f.ok("commit", json!({ "message": "Ours", "stageAll": true }));
    assert!(f.op("merge", json!({ "ref": "other" })).is_err());
}

#[test]
fn conflict_resolutions_match_git_merge_file() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    git::write(&f.work, &["config", "merge.conflictStyle", "diff3"]).unwrap();
    let base: &[(&str, &[u8])] = &[
        ("crlf.txt", b"a\r\nb\r\nc\r\nd\r\n"),
        ("nonl.txt", b"x\ny\nz"),
        ("d3.txt", b"keep\nbase\n1\n2\n3\n4\n5\n6\n7\n8\nend\n"),
        ("run.sh", b"#!/bin/sh\necho base\n"),
        ("latin1.txt", b"caf\xe9\nbase\n"),
    ];
    conflicted_merge(
        &f,
        base,
        &[
            ("crlf.txt", Some(b"a\r\nB-other\r\nc\r\nd\r\n")),
            ("nonl.txt", Some(b"x\ny\nZ-other")),
            ("d3.txt", Some(b"keep\nOTHER\n1\n2\n3\n4\n5\n6\n7\n8\nEND-OTHER\n")),
            ("run.sh", Some(b"#!/bin/sh\necho other\n")),
            ("latin1.txt", Some(b"caf\xe9\nother\n")),
        ],
        &[
            ("crlf.txt", Some(b"a\r\nB-main\r\nc\r\nd\r\n")),
            ("nonl.txt", Some(b"x\ny\nZ-main")),
            ("d3.txt", Some(b"keep\nMAIN\n1\n2\n3\n4\n5\n6\n7\n8\nEND-MAIN\n")),
            ("run.sh", Some(b"#!/bin/sh\necho main\n")),
            ("latin1.txt", Some(b"caf\xe9\nmain\n")),
        ],
    );
    let set_exec = |path: &Path| {
        let mut p = std::fs::metadata(path).unwrap().permissions();
        p.set_mode(0o755);
        std::fs::set_permissions(path, p).unwrap();
    };

    let d3 = conflict(&f, "d3.txt");
    assert_eq!(d3["conflicts"], 2);
    let first = d3["parts"].as_array().unwrap().iter().find(|p| p["kind"] == "conflict").unwrap();
    assert_eq!(first["base"]["text"], "base\n", "diff3 base section");
    assert!(first["base"]["label"].as_str().is_some());

    let blob = |stage: u32, path: &str| -> Vec<u8> {
        git::read_bytes(&f.work, &["cat-file", "blob", &format!(":{stage}:{path}")]).unwrap_or_default()
    };
    let oracle = |path: &str, mode: &str| -> Vec<u8> {
        let dir = f.dir.join("oracle");
        std::fs::create_dir_all(&dir).unwrap();
        for stage in 1..=3 {
            std::fs::write(dir.join(format!("{stage}")), blob(stage, path)).unwrap();
        }
        let out = std::process::Command::new("git")
            .args(["merge-file", "-p", mode, "2", "1", "3"])
            .current_dir(&dir)
            .output()
            .unwrap();
        out.stdout
    };
    for path in ["crlf.txt", "nonl.txt", "d3.txt", "run.sh", "latin1.txt"] {
        for (take, mode) in [("ours", "--ours"), ("theirs", "--theirs"), ("ours-theirs", "--union")] {
            let expected = oracle(path, mode);
            let c = conflict(&f, path);
            let n = c["conflicts"].as_u64().unwrap() as usize;
            assert!(n >= 1, "{path} has conflicts");
            let choices: Vec<Value> = (0..n).map(|_| json!({ "take": take })).collect();
            f.ok("resolveConflict", json!({ "path": path, "fingerprint": c["fingerprint"], "choices": choices }));
            let got = std::fs::read(f.work.join(path)).unwrap();
            assert_eq!(got, expected, "{path} {take}: {:?} vs {:?}", String::from_utf8_lossy(&got), String::from_utf8_lossy(&expected));
            assert_eq!(show(&f.work, &format!(":{path}")), expected, "{path} {take} is staged");
            // Put the conflict back for the next choice.
            git::write(&f.work, &["checkout", "-m", "--", path]).unwrap();
            assert!(conflict(&f, path)["stages"] == json!([true, true, true]));
        }
    }

    // Edited text takes the file's line endings.
    let c = conflict(&f, "crlf.txt");
    f.ok("resolveConflict", json!({ "path": "crlf.txt", "fingerprint": c["fingerprint"], "choices": [{ "text": "one\ntwo" }] }));
    assert_eq!(std::fs::read(f.work.join("crlf.txt")).unwrap(), b"a\r\none\r\ntwo\r\nc\r\nd\r\n");

    // An executable keeps its mode through a resolution (the file is
    // replaced via a rename, which must carry the permissions over).
    set_exec(&f.work.join("run.sh"));
    let c = conflict(&f, "run.sh");
    f.ok("resolveConflict", json!({ "path": "run.sh", "fingerprint": c["fingerprint"], "choices": [{ "take": "ours" }] }));
    let mode = std::fs::metadata(f.work.join("run.sh")).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o755, "permissions kept");
    assert!(git::read(&f.work, &["ls-files", "-s", "run.sh"]).unwrap().starts_with("100755"));
}

#[test]
fn whole_file_conflicts_and_unsafe_paths() {
    let f = Fixture::new();
    conflicted_merge(
        &f,
        &[("blob.bin", b"bin\0base"), ("keep.txt", b"one\n"), ("gone.txt", b"one\n"), ("link.txt", b"base\n")],
        &[("blob.bin", Some(b"bin\0theirs")), ("keep.txt", None), ("gone.txt", Some(b"theirs\n")), ("link.txt", Some(b"theirs\n"))],
        &[("blob.bin", Some(b"bin\0ours")), ("keep.txt", Some(b"ours\n")), ("gone.txt", None), ("link.txt", Some(b"ours\n"))],
    );
    let s = f.snap();
    let state = |p: &str| s.files.iter().find(|x| x.path == p).map(|x| (x.x.clone(), x.y.clone(), x.conflicted));
    assert_eq!(state("keep.txt"), Some(("U".into(), "D".into(), true)), "modified by us, deleted by them");
    assert_eq!(state("gone.txt"), Some(("D".into(), "U".into(), true)), "deleted by us, modified by them");

    let bin = conflict(&f, "blob.bin");
    assert!(bin["wholeFile"].as_str().unwrap().contains("Binary"));
    assert_eq!(bin["stages"], json!([true, true, true]));
    assert_eq!(conflict(&f, "keep.txt")["stages"], json!([true, true, false]));
    assert!(conflict(&f, "keep.txt")["wholeFile"].is_string());

    // A conflicted file replaced by a link pointing outside is never read or written.
    let outside = f.dir.join("outside.txt");
    std::fs::write(&outside, "secret\n").unwrap();
    std::fs::remove_file(f.work.join("link.txt")).unwrap();
    std::os::unix::fs::symlink(&outside, f.work.join("link.txt")).unwrap();
    let link = conflict(&f, "link.txt");
    assert!(link["wholeFile"].as_str().unwrap().contains("symbolic link"));
    assert!(link["parts"].as_array().unwrap().is_empty());
    assert!(f.op("resolveConflict", json!({ "path": "link.txt", "fingerprint": fingerprint_of(b"secret\n"), "choices": [{ "take": "ours" }] })).is_err());
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "secret\n");
    assert!(dispatch("conflict", &json!({ "root": f.work, "path": "../outside.txt" })).is_err());
    assert!(f.op("takeSide", json!({ "path": "../outside.txt", "side": "ours" })).is_err());
    assert!(dispatch("conflict", &json!({ "root": f.work, "path": "README.md" })).is_err(), "not in conflict");

    f.ok("takeSide", json!({ "path": "blob.bin", "side": "theirs" }));
    assert_eq!(std::fs::read(f.work.join("blob.bin")).unwrap(), b"bin\0theirs");
    f.ok("takeSide", json!({ "path": "keep.txt", "side": "theirs" }));
    assert!(!f.work.join("keep.txt").exists(), "their side deleted it");
    f.ok("takeSide", json!({ "path": "gone.txt", "side": "theirs" }));
    assert_eq!(std::fs::read_to_string(f.work.join("gone.txt")).unwrap(), "theirs\n");
    f.ok("takeSide", json!({ "path": "link.txt", "side": "ours" }));
    assert_eq!(std::fs::read_to_string(f.work.join("link.txt")).unwrap(), "ours\n");
    assert!(!f.work.join("link.txt").is_symlink());
    assert!(f.op("takeSide", json!({ "path": "blob.bin", "side": "ours" })).is_err(), "already resolved");

    let s = f.snap();
    assert!(s.files.iter().all(|x| !x.conflicted));
    f.ok("continue", json!({}));
    assert!(f.snap().op_state.is_none());
    assert!(!exists(&f.work, "HEAD:keep.txt"));
}

fn fingerprint_of(bytes: &[u8]) -> String {
    trellis_core::conflict::fingerprint(bytes)
}

#[test]
fn rebase_conflicts_are_labelled_by_what_each_side_holds() {
    let f = Fixture::new();
    f.clean();
    std::fs::write(f.work.join("src/app.txt"), "app on main\n").unwrap();
    f.ok("commit", json!({ "message": "Tweak app on main", "stageAll": true }));
    f.ok("checkout", json!({ "ref": "feature/search" }));
    std::fs::write(f.work.join("src/app.txt"), "app from search\n").unwrap();
    f.ok("commit", json!({ "message": "Tweak app on search", "stageAll": true }));
    let replayed = f.head();
    assert!(f.op("rebase", json!({ "onto": "main" })).is_err());
    let s = f.snap();
    assert_eq!(s.op_state, Some("rebase"));
    let sides = s.conflict_sides.clone().unwrap();
    assert_eq!(sides.ours, "HEAD (rebasing onto main)");
    assert_eq!(sides.theirs, format!("{} (Tweak app on search)", &replayed[..7]));

    // "Theirs" during a rebase is the commit being replayed.
    let c = conflict(&f, "src/app.txt");
    let part = c["parts"].as_array().unwrap().iter().find(|p| p["kind"] == "conflict").unwrap().clone();
    assert!(part["theirs"]["label"].as_str().unwrap().contains("Tweak app on search"));
    assert_eq!(part["theirs"]["text"], "app from search\n");
    f.ok("takeSide", json!({ "path": "src/app.txt", "side": "theirs" }));
    assert_eq!(std::fs::read_to_string(f.work.join("src/app.txt")).unwrap(), "app from search\n");
    f.ok("continue", json!({}));
    let s = f.snap();
    assert!(s.op_state.is_none());
    assert_eq!(s.branch.as_deref(), Some("feature/search"));
    assert_eq!(String::from_utf8(show(&f.work, "HEAD:src/app.txt")).unwrap(), "app from search\n");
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

    // The markup fixture diff pairs a removed and an added line full of markup.
    let bump = s.rows.iter().find(|r| r.subject == "Bump app to v2").unwrap();
    let detail = read::commit_detail(&f.work, &bump.id).unwrap();
    let page = read::diff(&f.work, "commit", "web/page.html", None, Some(&bump.id), Some(&detail.parents[0])).unwrap();
    let body: Vec<&str> = page.lines().filter(|l| l.starts_with('-') || l.starts_with('+')).filter(|l| !l.starts_with("---") && !l.starts_with("+++")).collect();
    assert_eq!(body, vec![format!("-{}", fixture::PAGE_V1.lines().nth(1).unwrap()), format!("+{}", fixture::PAGE_V2.lines().nth(1).unwrap())]);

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

// ---- file history and blame ------------------------------------------------------

#[test]
fn file_history_follows_renames_and_blame_attributes_lines() {
    let f = Fixture::new();
    f.clean();
    std::fs::write(f.work.join("notes.md"), "one\ntwo\nthree\n").unwrap();
    f.ok("commit", json!({ "message": "Add notes", "stageAll": true }));
    let added = f.head();
    git::write(&f.work, &["mv", "notes.md", "guide.md"]).unwrap();
    f.ok("commit", json!({ "message": "Rename notes to guide" }));
    let renamed = f.head();
    std::fs::write(f.work.join("guide.md"), "one\nTWO\nthree\n").unwrap();
    f.ok("commit", json!({ "message": "Edit guide", "stageAll": true }));
    let edited = f.head();

    let h = dispatch("fileHistory", &json!({ "root": f.work, "path": "guide.md" })).unwrap();
    let list = h["commits"].as_array().unwrap();
    let rows: Vec<(&str, &str, &str, Option<&str>)> = list
        .iter()
        .map(|c| (c["subject"].as_str().unwrap(), c["status"].as_str().unwrap(), c["path"].as_str().unwrap(), c["orig"].as_str()))
        .collect();
    assert_eq!(
        rows,
        vec![
            ("Edit guide", "M", "guide.md", None),
            ("Rename notes to guide", "R", "guide.md", Some("notes.md")),
            ("Add notes", "A", "notes.md", None),
        ]
    );
    assert_eq!(list[0]["sha"], json!(edited));
    assert_eq!(h["hasMore"], json!(false));

    // Each entry's diff uses the path as of that commit.
    let d = read::diff(&f.work, "commit", "notes.md", None, Some(&added), None).unwrap();
    assert!(d.contains("+two"), "{d}");
    let d = read::diff(&f.work, "commit", "guide.md", Some("notes.md"), Some(&renamed), Some(&added)).unwrap();
    assert!(d.contains("rename from notes.md") && d.contains("rename to guide.md"), "{d}");

    // History up to an older commit, and paging.
    let h = read::file_history(&f.work, "notes.md", Some(&added), 100).unwrap();
    assert_eq!(h.commits.len(), 1);
    let h = read::file_history(&f.work, "guide.md", None, 2).unwrap();
    assert!(h.has_more && h.commits.len() == 2);

    // Blame attributes each line to the commit that last changed it, under the
    // path the file had then.
    let b = read::blame(&f.work, "guide.md", None).unwrap();
    let owners: Vec<&str> = b.lines.iter().map(|l| l.sha.as_str()).collect();
    assert_eq!(owners, vec![added.as_str(), edited.as_str(), added.as_str()]);
    assert_eq!(b.lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), vec!["one", "TWO", "three"]);
    assert_eq!(b.lines.iter().map(|l| l.line).collect::<Vec<_>>(), vec![1, 2, 3]);
    let first = b.commits.iter().find(|c| c.sha == added).unwrap();
    assert_eq!((first.path.as_str(), first.summary.as_str(), first.author.as_str()), ("notes.md", "Add notes", "Ada Fixture"));
    assert_eq!(first.email, "fixture@example.com");

    // At an older revision, under the old name.
    let b = read::blame(&f.work, "notes.md", Some(&added)).unwrap();
    assert!(b.lines.iter().all(|l| l.sha == added));

    // Uncommitted lines in the working copy.
    std::fs::write(f.work.join("guide.md"), "one\nTWO\nthree\nfour\n").unwrap();
    let b = read::blame(&f.work, "guide.md", None).unwrap();
    let last = b.commits.iter().find(|c| c.sha == b.lines[3].sha).unwrap();
    assert!(last.uncommitted);

    // Revisions and paths are validated like diffs.
    assert!(read::blame(&f.work, "../other/REMOTE.md", None).is_err());
    assert!(read::blame(&f.work, "guide.md", Some("--output=/tmp/x")).is_err());
    assert!(read::file_history(&f.work, "guide.md", Some("-p"), 10).is_err());
    assert!(read::file_history(&f.work, "/etc/hosts", None, 10).is_err());
}

// ---- remotes -----------------------------------------------------------------

fn remote_refs(origin: &Path) -> Vec<String> {
    git::read(origin, &["for-each-ref", "--format=%(refname)"]).unwrap().lines().map(str::to_string).collect()
}

#[test]
fn remotes_are_added_renamed_fetched_and_removed() {
    let f = Fixture::new();
    let origin = f.dir.join("origin.git");
    let url = origin.to_str().unwrap();

    // A remote whose name contains a slash: its refs must still be attributed
    // to it, not to a remote called "team".
    f.ok("remoteAdd", json!({ "name": "team/one", "url": url }));
    assert!(f.op("remoteAdd", json!({ "name": "team/one", "url": url })).is_err(), "duplicate");
    f.ok("fetchRemote", json!({ "remote": "team/one" }));
    let s = f.snap();
    assert_eq!(s.remotes, vec!["origin", "team/one"]);
    let mirrored = find(&s, "team/one/feature/login");
    assert_eq!(mirrored.remote.as_deref(), Some("team/one"));
    let info = dispatch("remotes", &json!({ "root": f.work })).unwrap();
    assert_eq!(info[1], json!({ "name": "team/one", "fetchUrl": url, "pushUrl": url }));

    f.ok("remoteRename", json!({ "name": "team/one", "to": "mirror" }));
    assert!(exists(&f.work, "refs/remotes/mirror/main"));
    let elsewhere = f.dir.join("other");
    f.ok("remoteSetUrl", json!({ "name": "mirror", "url": elsewhere }));
    assert_eq!(git::try_read(&f.work, &["remote", "get-url", "mirror"]).unwrap(), elsewhere.to_str().unwrap());
    f.ok("remoteRemove", json!({ "name": "mirror" }));
    assert_eq!(f.snap().remotes, vec!["origin"]);
    assert!(!exists(&f.work, "refs/remotes/mirror/main"));

    // Only configured remotes, by exact name: never a URL, a path or an option.
    for bad in ["mirror", url, "../origin.git", "--upload-pack=touch x", "orig"] {
        assert!(f.op("fetchRemote", json!({ "remote": bad })).is_err(), "{bad}");
        assert!(f.op("remoteRemove", json!({ "name": bad })).is_err(), "{bad}");
    }
    assert!(f.op("remoteAdd", json!({ "name": "x", "url": "--upload-pack=touch x" })).is_err());

    // Upstream of a local branch.
    f.ok("setUpstream", json!({ "branch": "feature/search", "upstream": "refs/remotes/origin/main" }));
    assert_eq!(find(&f.snap(), "feature/search").upstream.as_deref(), Some("origin/main"));
    f.ok("unsetUpstream", json!({ "branch": "feature/search" }));
    assert!(find(&f.snap(), "feature/search").upstream.is_none());
    assert!(f.op("setUpstream", json!({ "branch": "feature/search", "upstream": "refs/remotes/origin/nope" })).is_err());
    assert!(f.op("setUpstream", json!({ "branch": "nope", "upstream": "refs/remotes/origin/main" })).is_err());
}

#[test]
fn remote_branches_and_tags_with_the_same_name_are_never_confused() {
    let f = Fixture::new();
    let origin = f.dir.join("origin.git");
    // A local tag named exactly like a branch that exists on the remote.
    git::write(&f.work, &["tag", "feature/login", "main"]).unwrap();
    assert!(remote_refs(&origin).contains(&"refs/heads/feature/login".to_string()));

    f.ok("pushTag", json!({ "remote": "origin", "tag": "feature/login" }));
    let refs = remote_refs(&origin);
    assert!(refs.contains(&"refs/tags/feature/login".to_string()) && refs.contains(&"refs/heads/feature/login".to_string()));

    // Deleting the tag leaves the branch.
    f.ok("deleteRemoteTag", json!({ "remote": "origin", "tag": "feature/login" }));
    let refs = remote_refs(&origin);
    assert!(!refs.contains(&"refs/tags/feature/login".to_string()));
    assert!(refs.contains(&"refs/heads/feature/login".to_string()));

    // Deleting the branch leaves the tag, and drops the remote-tracking ref.
    f.ok("pushTag", json!({ "remote": "origin", "tag": "feature/login" }));
    f.ok("deleteRemoteBranch", json!({ "remote": "origin", "branch": "feature/login" }));
    let refs = remote_refs(&origin);
    assert!(!refs.contains(&"refs/heads/feature/login".to_string()));
    assert!(refs.contains(&"refs/tags/feature/login".to_string()));
    assert!(!exists(&f.work, "refs/remotes/origin/feature/login"));
    assert!(exists(&f.work, "refs/heads/feature/login"), "the local branch is untouched");

    // Refused before anything reaches the network.
    let elsewhere = f.dir.join("elsewhere.git");
    git::write(&f.dir, &["init", "-q", "--bare", "-b", "main", elsewhere.to_str().unwrap()]).unwrap();
    assert!(f.op("pushTag", json!({ "remote": elsewhere, "tag": "v0.1.0" })).is_err());
    assert!(f.op("pushTag", json!({ "remote": "origin", "tag": "v9.9.9" })).is_err(), "unknown tag");
    assert!(f.op("deleteRemoteBranch", json!({ "remote": "origin", "branch": "--force" })).is_err());
    assert!(f.op("deleteRemoteBranch", json!({ "remote": "origin", "branch": "a..b" })).is_err());
    assert!(f.op("deleteRemoteTag", json!({ "remote": "origin", "tag": "v0.1.0:refs/heads/main" })).is_err());
    assert!(remote_refs(&elsewhere).is_empty());
    assert!(remote_refs(&origin).contains(&"refs/heads/main".to_string()));
}

// ---- graph filters --------------------------------------------------------------

#[test]
fn graph_filters_hide_and_solo_refs_in_fast_and_complete_snapshots() {
    let f = Fixture::new();
    let filter = |hide: &[&str], solo: &[&str]| read::GraphFilter {
        hide: hide.iter().map(|s| s.to_string()).collect(),
        solo: solo.iter().map(|s| s.to_string()).collect(),
    };
    let commits = |s: &read::Snapshot| -> Vec<String> {
        s.rows.iter().filter(|r| r.kind != "wip").map(|r| r.id.clone()).collect()
    };
    let subjects = |s: &read::Snapshot| -> Vec<String> { s.rows.iter().map(|r| r.subject.clone()).collect() };
    // The first paint and the complete snapshot must agree, or the graph flips.
    let both = |flt: read::GraphFilter| {
        let full = read::snapshot_filtered(&f.work, 3000, false, &flt).unwrap();
        let fast = read::snapshot_filtered(&f.work, 3000, true, &flt).unwrap();
        assert_eq!(commits(&fast), commits(&full), "fast and complete rows match for {flt:?}");
        assert_eq!(fast.filter, full.filter);
        let layouts: Vec<&graph::Layout> = full.rows.iter().map(|r| &r.layout).collect();
        assert!(graph::is_continuous(&layouts));
        full
    };
    let all = both(read::GraphFilter::default());

    // Hiding feature/search removes exactly its two commits; the ref is still
    // listed so it can be shown again.
    let s = both(filter(&["refs/heads/feature/search"], &[]));
    assert!(!subjects(&s).iter().any(|t| t == "Add search box" || t == "Rank search results"));
    assert_eq!(commits(&s).len(), commits(&all).len() - 2);
    assert!(s.refs.iter().any(|r| r.short == "feature/search"));

    // Soloing hotfix shows only its ancestry: no stash, no other branch.
    let s = both(filter(&[], &["refs/heads/hotfix"]));
    let ancestry: Vec<String> =
        git::read(&f.work, &["rev-list", "--date-order", "hotfix"]).unwrap().lines().map(str::to_string).collect();
    assert_eq!(commits(&s), ancestry);
    assert!(s.rows.iter().all(|r| r.kind != "stash"));
    // HEAD (main) is not drawn, so the working-tree node stands alone.
    let wip = s.rows.iter().find(|r| r.kind == "wip").unwrap();
    assert!(wip.parents.is_empty());
    // Solo wins over hide.
    let s2 = both(filter(&["refs/heads/hotfix"], &["refs/heads/hotfix"]));
    assert_eq!(commits(&s2), ancestry);

    // The checked-out branch cannot be hidden: HEAD is always drawn.
    let s = both(filter(&["refs/heads/main"], &[]));
    assert!(subjects(&s).iter().any(|t| t == "Tune startup performance"));
    assert_eq!(s.rows[0].kind, "wip");
    assert_eq!(s.rows[0].parents, vec![s.head.clone().unwrap()]);

    // One remote branch, even when the remote's HEAD points at it:
    // "Document the release process" is only on origin/main.
    git::write(&f.work, &["remote", "set-head", "origin", "main"]).unwrap();
    assert!(exists(&f.work, "refs/remotes/origin/HEAD"));
    assert_eq!(commits(&both(read::GraphFilter::default())), commits(&all), "origin/HEAD adds no rows");
    let s = both(filter(&["refs/remotes/origin/main"], &[]));
    assert!(!subjects(&s).iter().any(|t| t == "Document the release process"));
    assert_eq!(commits(&s).len(), commits(&all).len() - 1);
    assert!(!s.refs.iter().any(|r| r.short == "origin/HEAD"), "the symref is not listed");

    // A folder of local branches (the sidebar's "Hide astra/ in graph").
    git::write(&f.work, &["branch", "astra/feature-101", "feature/search"]).unwrap();
    let s = both(filter(&["refs/heads/astra/", "refs/heads/feature/search"], &[]));
    assert!(!subjects(&s).iter().any(|t| t == "Rank search results"));
    let s = both(filter(&["refs/heads/feature/search"], &[]));
    assert!(subjects(&s).iter().any(|t| t == "Rank search results"), "astra/feature-101 still reaches it");
    git::write(&f.work, &["branch", "-D", "astra/feature-101"]).unwrap();

    // A whole remote.
    let s = both(filter(&["refs/remotes/origin/"], &[]));
    assert!(!subjects(&s).iter().any(|t| t == "Document the release process"));
    let s = both(filter(&["refs/remotes/"], &[]));
    assert!(!subjects(&s).iter().any(|t| t == "Document the release process"));
    let s = both(filter(&["refs/tags/"], &[]));
    assert_eq!(commits(&s), commits(&all), "every tagged commit is on a branch here");

    // Deleted or malformed names never break the load.
    let s = both(filter(&["refs/heads/gone", "--all", "HEAD", "refs/heads/*", "refs/heads/a b"], &["refs/heads/gone", "-p"]));
    assert_eq!(commits(&s), commits(&all));
    assert_eq!(s.filter, filter(&["refs/heads/gone"], &["refs/heads/gone"]));
    let s = dispatch("snapshot", &json!({ "root": f.work, "filter": "nonsense" })).unwrap();
    assert_eq!(s["filter"], json!({ "hide": [], "solo": [] }));

    // The cache records the filter its rows were built with.
    both(filter(&["refs/heads/feature/search"], &[]));
    let cached: Value = serde_json::from_str(&read::cached(&f.work).unwrap()).unwrap();
    assert_eq!(cached["filter"]["hide"], json!(["refs/heads/feature/search"]));
}

// ---- author pictures from GitHub -----------------------------------------------------

#[test]
fn github_pictures_are_found_by_commit_id_through_gh_and_cached() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    // A stand-in for `gh`: records its arguments, answers like GitHub would.
    let log = f.dir.join("gh-args.txt");
    let answer = f.dir.join("gh-answer.json");
    let set_answer = |body: &str| std::fs::write(&answer, body).unwrap();
    let url = "https://avatars.githubusercontent.com/u/1?v=4";
    // c0 has an account, c1's author has none.
    let both = format!(r#"{{"data":{{"repository":{{"c0":{{"author":{{"user":{{"avatarUrl":"{url}"}}}}}},"c1":{{"author":{{"user":null}}}}}}}}}}"#);
    set_answer(&both);
    let fake = f.dir.join("fake-gh");
    std::fs::write(&fake, format!("#!/bin/sh\nprintf '%s\\n' \"$@\" >> '{}'\ncat '{}'\n", log.display(), answer.display())).unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::env::set_var("TRELLIS_GH", &fake);

    // Ada has a pushed commit and a newer unpushed one; Grace's commit is
    // pushed; Neo has only an unpushed commit.
    let commit = |email: &str, message: &str, parent: &str| {
        let ident = [format!("user.name={email}"), format!("user.email={email}")];
        let tree = format!("{parent}^{{tree}}");
        git::read(&f.work, &["-c", &ident[0], "-c", &ident[1], "commit-tree", &tree, "-p", parent, "-m", message]).unwrap().trim().to_string()
    };
    let ada_pushed = commit("Ada@Example.com", "Ada, pushed", "origin/main");
    let ada_newest = commit("Ada@Example.com", "Ada, local", &ada_pushed);
    let grace = commit("grace@example.com", "Grace, pushed", "origin/main");
    let neo = commit("neo@example.com", "Neo, local", "origin/main");
    git::write(&f.work, &["update-ref", "refs/remotes/origin/ada", &ada_pushed]).unwrap();
    git::write(&f.work, &["update-ref", "refs/remotes/origin/grace", &grace]).unwrap();
    let ask = || {
        dispatch(
            "avatars",
            &json!({ "root": f.work, "authors": [
                { "email": "Ada@Example.com", "sha": ada_newest },
                { "email": "grace@example.com", "sha": grace },
                { "email": "neo@example.com", "sha": neo },
                { "email": "x@example.com", "sha": "--not-a-sha" },
            ] }),
        )
        .unwrap()
    };
    let sent = || std::fs::read_to_string(&log).unwrap_or_default();
    let cache = Path::new(&f.work).join(".git/trellis-avatars.json");

    // The fixture's remote is a local path, not GitHub: nothing is asked.
    assert_eq!(ask(), json!({}));
    assert!(!log.exists());

    // On a GitHub remote (only the URL changes; nothing is pushed). Only
    // commits on the remote's tracking branches are sent: Ada's pushed one
    // stands in for her newest, and Neo has none to send, so has no answer.
    git::write(&f.work, &["remote", "set-url", "origin", "https://github.com/acme/widgets.git"]).unwrap();
    // A cache from an earlier build, which could record "no account" for an
    // unpushed commit, is not trusted.
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    std::fs::write(&cache, format!(r#"{{"repo":"acme/widgets","entries":{{"ada@example.com":[null,{at}],"grace@example.com":[null,{at}]}}}}"#)).unwrap();
    assert_eq!(ask(), json!({ "ada@example.com": url, "grace@example.com": null }));
    let out = sent();
    assert!(out.contains("owner=acme") && out.contains("name=widgets"), "{out}");
    assert!(out.contains(&ada_pushed) && out.contains(&grace), "{out}");
    assert!(!out.contains(&ada_newest) && !out.contains(&neo), "unpushed commits are never sent: {out}");
    assert!(!out.contains("example.com") && !out.contains('@'), "addresses never leave the machine: {out}");

    // Answers are cached, including "no account".
    std::fs::remove_file(&log).unwrap();
    assert_eq!(ask(), json!({ "ada@example.com": url, "grace@example.com": null }));
    assert!(!log.exists(), "gh is not asked again");

    // A commit GitHub doesn't have (a stale tracking branch) says nothing
    // about its author: no answer for Ada, and she is asked about again.
    std::fs::remove_file(&cache).unwrap();
    set_answer(r#"{"data":{"repository":{"c0":null,"c1":{"author":{"user":null}}}}}"#);
    assert_eq!(ask(), json!({ "grace@example.com": null }));
    std::fs::remove_file(&log).unwrap();
    set_answer(&format!(r#"{{"data":{{"repository":{{"c0":{{"author":{{"user":{{"avatarUrl":"{url}"}}}}}}}}}}}}"#));
    assert_eq!(ask(), json!({ "ada@example.com": url, "grace@example.com": null }));
    let out = sent();
    assert!(out.contains(&ada_pushed) && !out.contains(&grace), "only Ada is asked again: {out}");

    // Once Neo's commit is pushed, he is looked up too.
    git::write(&f.work, &["update-ref", "refs/remotes/origin/neo", &neo]).unwrap();
    std::fs::remove_file(&log).unwrap();
    set_answer(&both);
    assert_eq!(ask(), json!({ "ada@example.com": url, "grace@example.com": null, "neo@example.com": url }));
    assert!(sent().contains(&neo));

    // A failing gh means no new pictures, never an error.
    std::fs::remove_file(&cache).unwrap();
    std::fs::write(&fake, "#!/bin/sh\nexit 1\n").unwrap();
    assert_eq!(ask(), json!({}));
    std::env::remove_var("TRELLIS_GH");
}
