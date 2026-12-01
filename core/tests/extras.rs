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
    assert!(res["message"].as_str().unwrap().contains("Undo"));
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
    let readme = f.read("README.md").unwrap();
    f.ok("discard", json!({ "tracked": ["README.md"] }));
    f.write("README.md", b"typed after the discard\n");

    let err = f.op("undo", json!({})).unwrap_err();
    assert!(err.contains("README.md has changed since"), "{err}");
    assert_eq!(f.read("README.md").unwrap(), b"typed after the discard\n");
    // The entry stays, so it can be undone once the new edit is put away.
    assert_eq!(f.undo_label().as_deref(), Some("Discard changes to README.md"));
    f.git(&["stash", "push", "-q", "--", "README.md"]);
    f.ok("undo", json!({}));
    assert_eq!(f.read("README.md").unwrap(), readme);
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
    assert!(f.status().is_empty());
    f.ok("undo", json!({}));
    assert_eq!(f.snap().head.as_deref(), Some(head.as_str()));
    assert_eq!(f.status(), status);

    f.ok("redo", json!({}));
    assert_eq!(f.snap().head.as_deref(), Some(parent.as_str()));
    assert!(f.status().is_empty());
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
