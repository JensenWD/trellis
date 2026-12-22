//! Undoable discards, partial stashes and single-file stash applies, against
//! a throwaway fixture repository.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use trellis_core::{dispatch, fixture, git, read};

static COUNTER: AtomicU32 = AtomicU32::new(0);

struct Fixture {
    dir: PathBuf,
    work: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("trellis-extras-{}-{n}", std::process::id()));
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
    fn read(&self, path: &str) -> Option<Vec<u8>> {
        std::fs::read(self.work.join(path)).ok()
    }
    fn write(&self, path: &str, body: &[u8]) {
        let full = self.work.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, body).unwrap();
    }
    fn git(&self, args: &[&str]) -> String {
        git::write(&self.work, args).unwrap_or_else(|e| panic!("git {args:?}: {e}"))
    }
    /// `path x y` for every changed file, sorted.
    fn status(&self) -> Vec<String> {
        let mut list: Vec<String> = self.snap().files.iter().map(|f| format!("{} {}{}", f.path, f.x, f.y)).collect();
        list.sort();
        list
    }
    fn undo_label(&self) -> Option<String> {
        self.snap().journal.undo
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[cfg(unix)]
fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn discarding_files_can_be_undone_and_redone() {
    let f = Fixture::new();
    let readme = f.read("README.md").unwrap();
    let notes = f.read("notes.txt").unwrap();
    let status = f.status();

    let res = f.ok("discard", json!({ "tracked": ["README.md"], "untracked": ["notes.txt"] }));
    assert_eq!((res["message"].as_str(), res["recorded"].as_bool()), (Some("Discarded changes to 2 files"), Some(true)), "undoable, which the app says");
    assert_eq!(f.read("README.md").unwrap(), b"# Fixture\n");
    assert!(f.read("notes.txt").is_none());
    assert_eq!(f.undo_label().as_deref(), Some("Discard changes to 2 files"));

    f.ok("undo", json!({}));
    assert_eq!(f.read("README.md").unwrap(), readme);
    assert_eq!(f.read("notes.txt").unwrap(), notes);
    assert_eq!(f.status(), status, "staged changes are untouched");

    f.ok("redo", json!({}));
    assert_eq!(f.read("README.md").unwrap(), b"# Fixture\n");
    assert!(f.read("notes.txt").is_none());
    f.ok("undo", json!({}));
    assert_eq!(f.read("notes.txt").unwrap(), notes);
}

#[test]
fn undoing_a_discard_never_overwrites_newer_edits() {
    let f = Fixture::new();
    f.ok("stashPush", json!({ "paths": ["notes.txt"] })); // an older step
    f.ok("discard", json!({ "tracked": ["README.md"] }));
    f.write("README.md", b"typed after the discard\n");

    let err = f.op("undo", json!({})).unwrap_err();
    assert!(err.contains("README.md has changed since") && err.contains("taken off the undo list"), "{err}");
    assert_eq!(f.read("README.md").unwrap(), b"typed after the discard\n");
    // The step can never apply again, so it no longer blocks the older ones.
    assert_eq!(f.undo_label().as_deref(), Some("Stash notes.txt"));
    f.ok("undo", json!({}));
    assert!(f.read("notes.txt").is_some());
}

#[cfg(unix)]
#[test]
fn discards_restore_bytes_modes_and_links_exactly() {
    let f = Fixture::new();
    f.write("tool.sh", b"#!/bin/sh\r\necho one\r\n\x00\xff");
    std::fs::set_permissions(f.work.join("tool.sh"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    std::os::unix::fs::symlink("README.md", f.work.join("link")).unwrap();
    f.git(&["add", "tool.sh", "link"]);
    f.git(&["commit", "-q", "-m", "Add a tool and a link"]);

    let edited = b"#!/bin/sh\r\necho two\r\n".to_vec();
    f.write("tool.sh", &edited);
    std::fs::remove_file(f.work.join("link")).unwrap();
    std::os::unix::fs::symlink("src/app.txt", f.work.join("link")).unwrap();
    // A name that is a glob pattern must only ever mean itself.
    f.write("a*.txt", b"star\n");
    f.write("ab.txt", b"plain\n");

    f.ok("discard", json!({ "tracked": ["tool.sh", "link"], "untracked": ["a*.txt"] }));
    assert!(f.read("a*.txt").is_none());
    assert_eq!(f.read("ab.txt").unwrap(), b"plain\n", "a literal path, not a pattern");
    assert_eq!(std::fs::read_link(f.work.join("link")).unwrap(), Path::new("README.md"));

    f.ok("undo", json!({}));
    assert_eq!(f.read("tool.sh").unwrap(), edited);
    assert_eq!(mode(&f.work.join("tool.sh")), 0o755);
    assert_eq!(std::fs::read_link(f.work.join("link")).unwrap(), Path::new("src/app.txt"));
    assert_eq!(f.read("a*.txt").unwrap(), b"star\n");
}

#[test]
fn hunks_discarded_together_undo_together() {
    let f = Fixture::new();
    let old: String = (1..=30).map(|i| format!("line {i}\n")).collect();
    f.write("long.txt", old.as_bytes());
    f.git(&["add", "long.txt"]);
    f.git(&["commit", "-q", "-m", "Add a long file"]);
    let new = old.replace("line 2\n", "line two\n").replace("line 28\n", "line twenty-eight\n");
    f.write("long.txt", new.as_bytes());

    let diff = String::from_utf8(read::wip_diff(&f.work, false, "long.txt").unwrap()).unwrap();
    let headers: Vec<&str> = diff.lines().filter(|l| l.starts_with("@@")).collect();
    assert_eq!(headers.len(), 2);
    // Last hunk first, as the UI does, in one group.
    for (i, header) in headers.iter().enumerate().rev() {
        f.ok("applyLines", json!({ "path": "long.txt", "mode": "discard", "hunk": i, "header": header, "group": "g1" }));
    }
    assert_eq!(f.read("long.txt").unwrap(), old.as_bytes());
    assert_eq!(f.undo_label().as_deref(), Some("Discard changes in long.txt"));

    f.ok("undo", json!({}));
    assert_eq!(f.read("long.txt").unwrap(), new.as_bytes(), "one undo brings back both hunks");
    assert_eq!(f.snap().journal.redo.as_deref(), Some("Discard changes in long.txt"));
    f.ok("redo", json!({}));
    assert_eq!(f.read("long.txt").unwrap(), old.as_bytes());
}

#[test]
fn discarding_everything_can_be_undone_without_touching_the_stash_list() {
    let f = Fixture::new();
    let status = f.status();
    let readme = f.read("README.md").unwrap();
    let stashes = f.snap().stashes.len();

    f.ok("discardAll", json!({}));
    assert!(f.status().is_empty());
    assert_eq!(f.snap().stashes.len(), stashes);
    assert_eq!(f.undo_label().as_deref(), Some("Discard all changes"));

    f.ok("undo", json!({}));
    assert_eq!(f.status(), status, "staged, unstaged and untracked come back as they were");
    assert_eq!(f.read("README.md").unwrap(), readme);
    assert_eq!(f.snap().stashes.len(), stashes);

    f.ok("redo", json!({}));
    assert!(f.status().is_empty());
    f.write("README.md", b"new work\n");
    let err = f.op("undo", json!({})).unwrap_err();
    assert!(err.contains("uncommitted changes"), "{err}");
    assert_eq!(f.read("README.md").unwrap(), b"new work\n");
}

#[test]
fn a_hard_reset_keeps_the_changes_it_discards_for_undo() {
    let f = Fixture::new();
    let status = f.status();
    let head = f.snap().head.unwrap();
    let parent = git::try_read(&f.work, &["rev-parse", "HEAD~1"]).unwrap();

    f.ok("reset", json!({ "sha": parent, "mode": "hard" }));
    assert_eq!(f.status(), vec!["notes.txt .?"], "untracked files stay");
    f.ok("undo", json!({}));
    assert_eq!(f.snap().head.as_deref(), Some(head.as_str()));
    assert_eq!(f.status(), status);

    f.ok("redo", json!({}));
    assert_eq!(f.snap().head.as_deref(), Some(parent.as_str()));
    assert_eq!(f.status(), vec!["notes.txt .?"], "untracked files stay");
    f.ok("undo", json!({}));
    assert_eq!(f.status(), status);

    // A hard reset to HEAD is a plain discard of everything.
    f.ok("reset", json!({ "sha": head, "mode": "hard" }));
    assert_eq!(f.undo_label().as_deref(), Some("Discard all changes"));
    f.ok("undo", json!({}));
    assert_eq!(f.status(), status);
}

#[test]
fn stashing_selected_files_leaves_the_rest() {
    let f = Fixture::new();
    f.write("a*.txt", b"star\n");
    f.write("ab.txt", b"plain\n");

    f.ok("stashPush", json!({ "paths": ["README.md", "a*.txt"], "message": "Two files" }));
    assert_eq!(f.status(), vec!["ab.txt .?", "notes.txt .?", "src/app.txt M."]);
    let s = f.snap();
    assert_eq!(s.stashes.len(), 2);
    assert_eq!(s.stashes[0].message, "On main: Two files");
    assert_eq!(f.undo_label().as_deref(), Some("Stash 2 files"));

    // The stash lists the untracked file it holds, with where to diff it from.
    let detail: Value = dispatch("detail", &json!({ "root": f.work, "sha": s.stashes[0].sha })).unwrap();
    let files: Vec<(&str, &str, bool)> = detail["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| (x["path"].as_str().unwrap(), x["status"].as_str().unwrap(), x.get("source").is_some()))
        .collect();
    // Git records the whole index in a stash, so the staged file is listed
    // too, though it stays in the working tree.
    assert_eq!(files, vec![("README.md", "M", false), ("src/app.txt", "M", false), ("a*.txt", "?", true)]);

    f.ok("undo", json!({}));
    assert_eq!(f.snap().stashes.len(), 1);
    assert_eq!(f.status(), vec!["README.md .M", "a*.txt .?", "ab.txt .?", "notes.txt .?", "src/app.txt M."]);
    f.ok("redo", json!({}));
    assert_eq!(f.status(), vec!["ab.txt .?", "notes.txt .?", "src/app.txt M."], "redo stashes the same files");
}

#[test]
fn a_single_file_is_applied_from_a_stash() {
    let f = Fixture::new();
    f.ok("discardAll", json!({}));
    f.write("README.md", b"# Fixture\n\nstashed readme\n");
    f.write("local.txt", b"stashed local\n");
    f.write("fresh.txt", b"untracked in the stash\n");
    f.ok("stashPush", json!({ "message": "Three files" }));
    let sha = f.snap().stashes[0].sha.clone();
    assert!(f.status().is_empty(), "{:?}", f.status());

    let res = f.ok("stashApplyFile", json!({ "sha": sha, "path": "README.md" }));
    assert_eq!(res["message"], "Applied README.md from the stash");
    assert_eq!(f.status(), vec!["README.md .M"]);
    assert_eq!(f.read("README.md").unwrap(), b"# Fixture\n\nstashed readme\n");

    f.ok("stashApplyFile", json!({ "sha": sha, "path": "fresh.txt" }));
    assert_eq!(f.status(), vec!["README.md .M", "fresh.txt .?"]);
    assert_eq!(f.snap().stashes.len(), 2, "the stash itself is kept");

    // Like `stash apply`, it never overwrites local changes.
    f.write("local.txt", b"edited locally\n");
    let err = f.op("stashApplyFile", json!({ "sha": sha, "path": "local.txt" })).unwrap_err();
    assert!(err.contains("local.txt"), "{err}");
    assert_eq!(f.read("local.txt").unwrap(), b"edited locally\n");

    // After moving on, the file's change is merged with the new commits.
    f.ok("discardAll", json!({}));
    f.write("other.txt", b"unrelated\n");
    f.git(&["add", "other.txt"]);
    f.git(&["commit", "-q", "-m", "Move on"]);
    f.ok("stashApplyFile", json!({ "sha": sha, "path": "local.txt" }));
    assert_eq!(f.read("local.txt").unwrap(), b"stashed local\n");

    let err = f.op("stashApplyFile", json!({ "sha": sha, "path": "src/app.txt" })).unwrap_err();
    assert!(err.contains("no changes to src/app.txt"), "{err}");
}

#[test]
fn commits_can_skip_hooks_and_credit_co_authors() {
    let f = Fixture::new();
    let hook = f.work.join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\necho refused >&2\nexit 1\n").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();

    let err = f.op("commit", json!({ "message": "Blocked" })).unwrap_err();
    assert!(err.contains("refused"), "{err}");
    f.ok(
        "commit",
        json!({
            "message": "Pair work",
            "noVerify": true,
            "coAuthors": [{ "name": "Grace Remote", "email": "grace@example.com" }, { "name": "Lin", "email": "lin@example.com" }],
        }),
    );
    let body = git::try_read(&f.work, &["log", "-1", "--format=%B"]).unwrap();
    assert_eq!(body, "Pair work\n\nCo-authored-by: Grace Remote <grace@example.com>\nCo-authored-by: Lin <lin@example.com>");
    assert_eq!(f.undo_label().as_deref(), Some("Commit \"Pair work\""));

    let err = f.op("commit", json!({ "message": "x", "amend": true, "coAuthors": [{ "name": "Bad>", "email": "e@x" }] })).unwrap_err();
    assert!(err.contains("not a valid co-author"), "{err}");
}

#[test]
fn the_commit_template_is_read_without_comments() {
    let f = Fixture::new();
    let info: Value = dispatch("commitInfo", &json!({ "root": f.work })).unwrap();
    assert_eq!(info["email"], "fixture@example.com");
    assert!(info["template"].is_null());

    f.write(".gitmessage", b"Summary\n\n# Explain why.\nWhy:\n\n");
    f.git(&["config", "commit.template", ".gitmessage"]);
    let info: Value = dispatch("commitInfo", &json!({ "root": f.work })).unwrap();
    assert_eq!(info["template"], "Summary\n\nWhy:");
}

#[test]
fn files_are_ignored_and_untracked_literally() {
    let f = Fixture::new();
    f.write("app/[id]/page.tsx", b"x\n");
    f.write("app/i/page.tsx", b"y\n");
    std::fs::write(f.work.join(".gitignore"), b"node_modules").unwrap(); // no final newline

    f.ok("ignore", json!({ "paths": ["app/[id]/page.tsx"], "scope": "file", "place": "gitignore" }));
    assert_eq!(f.read(".gitignore").unwrap(), b"node_modules\n/app/\\[id]/page.tsx\n");
    let ignored = |path: &str| git::read(&f.work, &["check-ignore", "-q", "--no-index", path]).is_ok();
    assert!(ignored("app/[id]/page.tsx"));
    assert!(!ignored("app/i/page.tsx"), "the brackets are not a pattern");
    // Adding the same rule twice changes nothing.
    f.ok("ignore", json!({ "paths": ["app/[id]/page.tsx"], "scope": "file", "place": "gitignore" }));
    assert_eq!(f.read(".gitignore").unwrap(), b"node_modules\n/app/\\[id]/page.tsx\n");

    f.ok("ignore", json!({ "paths": ["notes.txt"], "scope": "extension", "place": "exclude" }));
    assert!(std::fs::read_to_string(f.work.join(".git/info/exclude")).unwrap().ends_with("*.txt\n"));
    assert!(!f.status().iter().any(|s| s.starts_with("notes.txt")));

    // Stop tracking keeps the file and, when asked, ignores it.
    f.ok("untrack", json!({ "paths": ["local.txt"], "ignore": true }));
    assert!(f.read("local.txt").is_some());
    assert!(f.status().contains(&"local.txt D.".to_string()), "{:?}", f.status());
    assert!(ignored("local.txt"));
}

#[test]
fn a_file_is_restored_from_a_commit_as_an_undoable_change() {
    let f = Fixture::new();
    let first = git::try_read(&f.work, &["rev-list", "--max-parents=0", "HEAD"]).unwrap();
    let readme = f.read("README.md").unwrap();

    let res = f.ok("restoreFile", json!({ "path": "README.md", "sha": first }));
    assert!(res["message"].as_str().unwrap().starts_with("Restored README.md"));
    assert_eq!(f.read("README.md").unwrap(), b"# Fixture\n");
    assert!(f.status().contains(&"src/app.txt M.".to_string()), "the index is untouched");
    f.ok("undo", json!({}));
    assert_eq!(f.read("README.md").unwrap(), readme);

    let err = f.op("restoreFile", json!({ "path": "src/search.txt", "sha": first })).unwrap_err();
    assert!(err.contains("src/search.txt"), "{err}");
}

/// The loose object file of `sha`, removed to stand in for git's pruning.
fn prune(f: &Fixture, sha: &str) {
    let path = f.work.join(".git/objects").join(&sha[..2]).join(&sha[2..]);
    std::fs::remove_file(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
}

fn journal(f: &Fixture) -> Value {
    serde_json::from_str(&std::fs::read_to_string(f.work.join(".git/trellis-journal.json")).unwrap()).unwrap()
}

#[test]
fn an_undo_whose_saved_content_was_pruned_leaves_the_file_alone() {
    let f = Fixture::new();
    f.write("unique.txt", b"content nothing else has\n");
    f.ok("discard", json!({ "untracked": ["unique.txt"] }));
    let blob = journal(&f)["undo"][0]["action"]["files"][0]["before"]["blob"].as_str().unwrap().to_string();
    prune(&f, &blob);
    let err = f.op("undo", json!({})).unwrap_err();
    assert!(err.contains("git has cleaned it up") && err.contains("taken off the undo list"), "{err}");
    assert!(f.read("unique.txt").is_none());
    assert!(f.undo_label().is_none());
}

#[test]
fn names_git_would_read_as_quoted_are_kept_exactly() {
    let f = Fixture::new();
    f.write("x", b"plain x\n");
    f.write("\"x\".txt", b"the quoted one\n");
    f.ok("discard", json!({ "untracked": ["\"x\".txt"] }));
    assert!(f.read("\"x\".txt").is_none());
    f.ok("undo", json!({}));
    assert_eq!(f.read("\"x\".txt").unwrap(), b"the quoted one\n");
}

#[test]
fn a_discard_that_cant_be_kept_asks_to_go_ahead_permanently() {
    let f = Fixture::new();
    f.write("src/app.txt", b"changed\n");
    // A folder can't be kept byte for byte (as with a submodule).
    let err = f.op("discard", json!({ "tracked": ["src"] })).unwrap_err();
    assert!(err.starts_with("Can't keep these changes for undo: "), "{err}");
    assert_eq!(f.read("src/app.txt").unwrap(), b"changed\n", "nothing was discarded");
    let res = f.ok("discard", json!({ "tracked": ["src"], "permanent": true }));
    assert_eq!(res["recorded"], false);
    assert_eq!(f.read("src/app.txt").unwrap(), b"app v3\n");
}

#[test]
fn a_hard_reset_leaves_untracked_files_and_survives_pruning() {
    let f = Fixture::new();
    let head = f.snap().head.unwrap();
    let parent = git::try_read(&f.work, &["rev-parse", "HEAD~1"]).unwrap();
    f.ok("reset", json!({ "sha": parent, "mode": "hard" }));
    assert_eq!(f.status(), vec!["notes.txt .?"], "untracked files stay, as with git");
    assert_eq!(f.snap().stashes.len(), 1, "no stash entry is left behind");

    // The kept changes pruned: undo still moves the branch back, and says so.
    let kept = journal(&f)["undo"][0]["action"]["discarded"].as_str().unwrap().to_string();
    prune(&f, &kept);
    let res = f.ok("undo", json!({}));
    assert!(res["message"].as_str().unwrap().contains("could not be brought back"), "{res}");
    assert_eq!(f.snap().head.as_deref(), Some(head.as_str()));
}

#[test]
fn undoing_a_stash_of_some_staged_files_with_others_staged() {
    let f = Fixture::new();
    f.git(&["add", "README.md"]); // README.md and src/app.txt are both staged
    f.ok("stashPush", json!({ "paths": ["README.md"] }));
    assert_eq!(f.status(), vec!["notes.txt .?", "src/app.txt M."]);
    f.ok("undo", json!({}));
    let status = f.status();
    assert!(status.contains(&"src/app.txt M.".to_string()), "{status:?}");
    assert!(status.iter().any(|s| s.starts_with("README.md")), "{status:?}");
    assert_eq!(f.snap().stashes.len(), 1);
}

#[test]
fn a_staged_rename_is_stashed_by_its_new_name() {
    let f = Fixture::new();
    f.git(&["mv", "local.txt", "renamed.txt"]);
    f.ok("stashPush", json!({ "paths": ["renamed.txt"] }));
    assert!(f.read("renamed.txt").is_none());
    assert_eq!(f.snap().stashes.len(), 2);
}

#[test]
fn amending_keeps_each_co_author_once() {
    let f = Fixture::new();
    let people = json!([{ "name": "Grace", "email": "grace@example.com" }, { "name": "Lin", "email": "lin@example.com" }]);
    f.ok("commit", json!({ "message": "Pair work", "coAuthors": people }));
    let body = git::try_read(&f.work, &["log", "-1", "--format=%B"]).unwrap();
    f.ok("commit", json!({ "message": body, "amend": true, "coAuthors": people }));
    let body = git::try_read(&f.work, &["log", "-1", "--format=%B"]).unwrap();
    assert_eq!(body, "Pair work\n\nCo-authored-by: Grace <grace@example.com>\nCo-authored-by: Lin <lin@example.com>");
}

#[cfg(unix)]
#[test]
fn an_untracked_link_to_a_folder_shows_where_it_points() {
    let f = Fixture::new();
    f.write("skills/review/SKILL.md", b"x\n");
    std::os::unix::fs::symlink("skills/review", f.work.join("linked")).unwrap();
    let diff = |kind: &str| read::diff(&f.work, kind, "linked", None, None, None).unwrap();
    let untracked = diff("untracked");
    assert!(untracked.contains("new file mode 120000") && untracked.contains("\n+skills/review\n"), "{untracked}");
    // The same as git's own once staged, but for the blob ids.
    f.git(&["add", "linked"]);
    let staged: String = diff("staged").lines().filter(|l| !l.starts_with("index ")).map(|l| format!("{l}\n")).collect();
    assert_eq!(untracked, staged);
}
