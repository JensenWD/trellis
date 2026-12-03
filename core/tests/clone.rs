//! Cloning a repository, and reading the recent ones for the welcome screen.

use serde_json::json;
use std::path::PathBuf;
use trellis_core::{dispatch, fixture};

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("trellis-clone-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_clone_lands_in_a_new_folder_named_after_the_repository() {
    let dir = Dir::new("lands");
    let work = fixture::build(&dir.0.join("fixture")).expect("fixture builds");
    let origin = dir.0.join("fixture/origin.git");
    let into = dir.0.join("into");
    std::fs::create_dir_all(&into).unwrap();

    let cloned = dispatch("clone", &json!({ "url": origin, "parent": into })).expect("clones");
    let root = PathBuf::from(cloned["root"].as_str().unwrap());
    assert_eq!(cloned["name"], "origin");
    assert_eq!(root, std::fs::canonicalize(into.join("origin")).unwrap());
    assert!(root.join("README.md").is_file(), "the files are checked out");

    // Not over a folder that is already there.
    let again = dispatch("clone", &json!({ "url": origin, "parent": into })).unwrap_err();
    assert!(again.contains("already exists"), "{again}");
    // Under another name, it is.
    let named = dispatch("clone", &json!({ "url": origin, "parent": into, "name": "second" })).expect("clones by name");
    assert_eq!(named["name"], "second");
    // A failed clone leaves nothing behind and says why.
    let missing = dispatch("clone", &json!({ "url": dir.0.join("nowhere.git"), "parent": into })).unwrap_err();
    assert!(!missing.is_empty());
    assert!(!into.join("nowhere").exists());
    // Into an empty folder that was there: the folder stays, still empty.
    std::fs::create_dir(into.join("empty")).unwrap();
    let failed = dispatch("clone", &json!({ "url": dir.0.join("nowhere.git"), "parent": into, "name": "empty" })).unwrap_err();
    assert!(!failed.is_empty());
    assert_eq!(std::fs::read_dir(into.join("empty")).unwrap().count(), 0);

    let recents = dispatch(
        "recents",
        &json!({ "paths": [root, work, dir.0.join("gone"), work.join("src")] }),
    )
    .expect("reads recents");
    let repos = recents["repos"].as_array().unwrap();
    assert_eq!(repos.len(), 4);
    // A folder inside a repository (its own .git removed) is not that repository.
    assert_eq!(repos[3]["missing"], true);
    assert_eq!(repos[0]["head"], "main");
    assert_eq!(repos[0]["missing"], false);
    assert_eq!(repos[1]["head"], "main");
    assert_eq!(repos[2]["missing"], true);
    assert!(repos[2]["head"].is_null());
}

#[test]
fn a_detached_checkout_says_where_it_is() {
    let dir = Dir::new("detached");
    let work = fixture::build(&dir.0.join("fixture")).expect("fixture builds");
    let out = std::process::Command::new("git").args(["checkout", "-q", "--detach", "HEAD~1"]).current_dir(&work).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let recents = dispatch("recents", &json!({ "paths": [work] })).unwrap();
    let head = recents["repos"][0]["head"].as_str().unwrap();
    assert!(head.starts_with("detached at ") && head.len() == "detached at ".len() + 7, "{head}");
}
