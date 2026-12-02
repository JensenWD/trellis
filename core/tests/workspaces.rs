//! Agent workspaces: per-worktree state, session records, creating,
//! reviewing and discarding, against a throwaway fixture repository.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use trellis_core::workspaces::{self, AGENT_RUNNING, MORE_TO_LOSE};
use trellis_core::{dispatch, fixture, git};

static COUNTER: AtomicU32 = AtomicU32::new(0);

struct Fixture {
    dir: PathBuf,
    work: PathBuf,
    hotfix: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("trellis-ws-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let work = fixture::build(&dir).expect("fixture builds");
        // Paths as git reports them (macOS: /var is /private/var).
        let dir = std::fs::canonicalize(&dir).unwrap();
        Fixture { hotfix: dir.join("work-hotfix"), dir, work }
    }
    fn call(&self, cmd: &str, args: Value) -> Result<Value, String> {
        let mut args = args;
        args["root"] = json!(self.work);
        dispatch(cmd, &args)
    }
    fn list(&self) -> Vec<Value> {
        let v = self.call("workspaces", json!({})).expect("workspaces");
        v["list"].as_array().unwrap().clone()
    }
    fn get(&self, path: &Path) -> Value {
        let path = path.to_str().unwrap();
        self.list().into_iter().find(|w| w["path"] == path).unwrap_or_else(|| panic!("no workspace {path}"))
    }
    fn op(&self, op: &str, params: Value) -> Result<Value, String> {
        dispatch("op", &json!({ "root": self.work, "op": op, "params": params }))
    }
    fn ok(&self, op: &str, params: Value) -> Value {
        self.op(op, params).unwrap_or_else(|e| panic!("{op} failed: {e}"))
    }
    /// Writes the session record of the worktree whose git directory is `admin`.
    fn record(&self, admin: &str, text: &str) {
        std::fs::write(self.work.join(".git").join(admin).join("trellis-agent.json"), text).unwrap();
    }
    fn add(&self, name: &str, branch: &str, start: &str) -> PathBuf {
        let path = self.dir.join(name);
        git::write(&self.work, &["worktree", "add", "-q", "-b", branch, path.to_str().unwrap(), start]).unwrap();
        for (k, v) in [("user.name", "Agent"), ("user.email", "agent@example.com"), ("commit.gpgsign", "false")] {
            git::write(&path, &["config", k, v]).unwrap();
        }
        path
    }
    fn commit(path: &Path, file: &str, body: &str) {
        std::fs::write(path.join(file), body).unwrap();
        git::write(path, &["add", "-A"]).unwrap();
        git::write(path, &["commit", "-q", "-m", &format!("Change {file}")]).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn now() -> i64 {
    workspaces::now()
}

#[test]
fn every_worktree_has_passive_state() {
    let f = Fixture::new();
    let v = f.call("workspaces", json!({})).unwrap();
    assert_eq!(v["defaultBranch"], "main", "no origin/HEAD in the fixture: the local main");
    let list = v["list"].as_array().unwrap();
    assert_eq!(list.len(), 2);

    // The main worktree: three changed files, compared with its upstream.
    let main = &list[0];
    assert_eq!(main["branch"], "main");
    assert_eq!((main["changed"].as_u64(), main["conflicted"].as_u64()), (Some(3), Some(0)));
    assert_eq!(main["base"], "origin/main");
    assert_eq!((main["ahead"].as_u64(), main["behind"].as_u64()), (Some(1), Some(1)));
    assert!(main["opState"].is_null() && main["agent"].is_null() && !main["pending"].as_bool().unwrap());

    // The hotfix worktree has no upstream: compared with the default branch.
    let hotfix = &list[1];
    assert_eq!(hotfix["base"], "main");
    assert_eq!((hotfix["ahead"].as_u64(), hotfix["behind"].as_u64()), (Some(1), Some(1)));
    assert_eq!(hotfix["changed"].as_u64(), Some(0));
    // Its last commit was made in the fixture's past; its admin files now.
    let activity = hotfix["lastActivity"].as_i64().unwrap();
    assert!(activity > now() - 600, "the index was written when the fixture was built");

    // Dirty counts, and a merge in progress there.
    std::fs::write(f.hotfix.join("HOTFIX.md"), "edited\n").unwrap();
    std::fs::write(f.hotfix.join("new.txt"), "new\n").unwrap();
    assert_eq!(f.get(&f.hotfix)["changed"].as_u64(), Some(2));
    git::write(&f.hotfix, &["checkout", "-q", "--", "HOTFIX.md"]).unwrap();
    std::fs::remove_file(f.hotfix.join("new.txt")).unwrap();
    git::write(&f.hotfix, &["checkout", "-q", "-b", "side"]).unwrap();
    Fixture::commit(&f.hotfix, "HOTFIX.md", "side\n");
    git::write(&f.hotfix, &["checkout", "-q", "hotfix"]).unwrap();
    Fixture::commit(&f.hotfix, "HOTFIX.md", "ours\n");
    assert!(git::write(&f.hotfix, &["merge", "-q", "side"]).is_err(), "conflicts");
    let merging = f.get(&f.hotfix);
    assert_eq!(merging["opState"], "merge");
    assert_eq!(merging["conflicted"].as_u64(), Some(1));
    git::write(&f.hotfix, &["merge", "--abort"]).unwrap();

    // Listing never writes the index of any worktree (that would fire the
    // file watcher and reload the window in a loop).
    let index = f.work.join(".git/worktrees/work-hotfix/index");
    let before = std::fs::metadata(&index).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    std::fs::write(f.hotfix.join("touch.txt"), "x").unwrap();
    f.list();
    assert_eq!(std::fs::metadata(&index).unwrap().modified().unwrap(), before);
}

#[test]
fn base_is_the_upstream_unless_it_is_the_branch_itself() {
    let f = Fixture::new();
    let agent = f.add("agent", "agent/x", "main");
    Fixture::commit(&agent, "a.txt", "a\n");
    Fixture::commit(&agent, "b.txt", "b\n");
    let ws = f.get(&agent);
    assert_eq!((ws["base"].as_str(), ws["ahead"].as_u64(), ws["behind"].as_u64()), (Some("main"), Some(2), Some(0)));

    // Tracking another branch: that is its base (origin/main is one behind
    // main and has a commit main lacks).
    git::write(&agent, &["branch", "-q", "--set-upstream-to=origin/main"]).unwrap();
    let ws = f.get(&agent);
    assert_eq!((ws["base"].as_str(), ws["ahead"].as_u64(), ws["behind"].as_u64()), (Some("origin/main"), Some(3), Some(1)));

    // Its own published copy only tells what is unpushed: main again.
    git::write(&agent, &["push", "-q", "-u", "origin", "agent/x"]).unwrap();
    assert_eq!(f.get(&agent)["base"], "main");

    // A detached worktree is compared with the default branch too.
    git::write(&agent, &["checkout", "-q", "--detach"]).unwrap();
    let ws = f.get(&agent);
    assert_eq!((ws["branch"].is_null(), ws["base"].as_str(), ws["ahead"].as_u64()), (true, Some("main"), Some(2)));
}

#[test]
fn session_records_are_read_and_judged_by_trellis() {
    let f = Fixture::new();
    // The fixture's crashed agent: the record says working, its process is gone.
    let agent = &f.get(&f.hotfix)["agent"];
    assert_eq!(agent["status"], "working");
    assert_eq!(agent["liveness"], "stale", "{agent}");
    assert_eq!((agent["name"].as_str(), agent["task"].as_str()), (Some("claude-code"), Some("Fix the crash on startup")));
    assert_eq!(agent["pid"].as_u64(), Some(fixture::STALE_PID as u64));

    // A running process (this test) that started before the session did.
    let pid = std::process::id();
    let started = now();
    f.record(
        "worktrees/work-hotfix",
        &format!(r#"{{"version":1,"agent":"codex","session":"s-2","task":"Speed up search","started":{started},"pid":{pid},"status":"working","model":"anything","future":[1,2]}}"#),
    );
    let agent = &f.get(&f.hotfix)["agent"];
    assert_eq!(agent["liveness"], "live", "{agent}");
    assert_eq!(agent["problems"].as_array().unwrap().len(), 0, "unknown fields are fine");
    assert_eq!(agent["written"].as_i64().map(|w| w >= started - 1), Some(true));

    // Waiting for input: still there, and waiting for you (not merely idle).
    f.record("worktrees/work-hotfix", &format!(r#"{{"version":1,"agent":"codex","started":{started},"pid":{pid},"status":"waiting"}}"#));
    let ws = f.get(&f.hotfix);
    assert_eq!((ws["agent"]["liveness"].as_str(), ws["attention"].as_str()), (Some("waiting"), Some("needs-you")));

    // A process that started after the session it is named in is not the agent.
    f.record("worktrees/work-hotfix", &format!(r#"{{"version":1,"agent":"codex","started":{},"pid":{pid},"status":"working"}}"#, started - 86_400));
    assert_eq!(f.get(&f.hotfix)["agent"]["liveness"], "stale");

    // A process that has exited.
    let mut child = std::process::Command::new("true").spawn().unwrap();
    let dead = child.id();
    child.wait().unwrap();
    f.record("worktrees/work-hotfix", &format!(r#"{{"version":1,"agent":"codex","pid":{dead},"status":"working"}}"#));
    assert_eq!(f.get(&f.hotfix)["agent"]["liveness"], "stale");

    // Done stays done, whatever the process.
    f.record("worktrees/work-hotfix", &format!(r#"{{"version":1,"agent":"codex","pid":{dead},"status":"done"}}"#));
    assert_eq!(f.get(&f.hotfix)["agent"]["liveness"], "done");

    // Work to review is work done during the session: the worktree held a
    // commit ahead of its base before this session started, and nothing
    // changed since, so there is nothing of its own to review.
    let now = workspaces::now();
    let ws = f.get(&f.hotfix);
    assert!(ws["ahead"].as_u64().unwrap_or(0) + ws["changed"].as_u64().unwrap_or(0) > 0, "{ws}");
    f.record("worktrees/work-hotfix", &format!(r#"{{"version":1,"agent":"codex","started":{},"status":"done"}}"#, now + 3600));
    assert_eq!(f.get(&f.hotfix)["attention"], "quiet", "only asked questions");
    f.record("worktrees/work-hotfix", &format!(r#"{{"version":1,"agent":"codex","started":{},"status":"done"}}"#, now - 30 * 86_400));
    assert_eq!(f.get(&f.hotfix)["attention"], "review", "worked on it");

    // No pid: judged by activity alone (the record was just written).
    f.record("worktrees/work-hotfix", r#"{"version":1,"agent":"script","status":"working"}"#);
    assert_eq!(f.get(&f.hotfix)["agent"]["liveness"], "live");

    // Malformed fields are left out; the rest is still shown.
    f.record("worktrees/work-hotfix", r#"{"version":1,"agent":["x"],"pid":"123; rm -rf /","task":"Real task","status":"working"}"#);
    let agent = &f.get(&f.hotfix)["agent"];
    assert_eq!((agent["agent"].is_null(), agent["pid"].is_null(), agent["task"].as_str()), (true, true, Some("Real task")));
    assert_eq!(agent["problems"].as_array().unwrap().len(), 2);

    // Unusable records: shown as such, never as an agent.
    for bad in ["{not json", r#"{"agent":"x","status":"working"}"#, r#"{"version":9,"status":"working"}"#, "[]"] {
        f.record("worktrees/work-hotfix", bad);
        let agent = &f.get(&f.hotfix)["agent"];
        assert_eq!((agent["unreadable"].as_bool(), agent["liveness"].as_str()), (Some(true), Some("unknown")), "{bad}");
    }
    f.record("worktrees/work-hotfix", &format!(r#"{{"version":1,"status":"working","task":"{}"}}"#, "x".repeat(20_000)));
    assert_eq!(f.get(&f.hotfix)["agent"]["unreadable"], true, "too large");

    // A link is never followed, even to a valid record.
    let admin = f.work.join(".git/worktrees/work-hotfix");
    let elsewhere = f.dir.join("elsewhere.json");
    std::fs::write(&elsewhere, r#"{"version":1,"status":"done"}"#).unwrap();
    std::fs::remove_file(admin.join("trellis-agent.json")).unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&elsewhere, admin.join("trellis-agent.json")).unwrap();
        assert_eq!(f.get(&f.hotfix)["agent"]["unreadable"], true, "a link is not read");
        std::fs::remove_file(admin.join("trellis-agent.json")).unwrap();
    }

    // No record at all.
    assert!(f.get(&f.hotfix)["agent"].is_null());

    // The main worktree keeps its record in the common git directory.
    f.record("", r#"{"version":1,"agent":"aider","status":"failed"}"#);
    assert_eq!(f.get(&f.work)["agent"]["liveness"], "failed");
}

#[test]
fn a_missing_worktree_still_lists_its_record() {
    let f = Fixture::new();
    std::fs::remove_dir_all(&f.hotfix).unwrap();
    let ws = f.get(&f.hotfix);
    assert!(ws["error"].as_str().unwrap().contains("missing"));
    assert!(ws["changed"].is_null(), "unknown, not zero");
    assert_eq!(ws["agent"]["liveness"], "stale");
    // Discarding it forgets just that worktree.
    let other = f.add("gone", "agent/gone", "main");
    std::fs::remove_dir_all(&other).unwrap();
    f.ok("workspaceDiscard", json!({ "path": f.hotfix, "deleteBranch": true, "expectCommits": 1 }));
    let paths: Vec<String> = f.list().iter().map(|w| w["path"].as_str().unwrap().to_string()).collect();
    assert_eq!(paths, [f.work.to_str().unwrap(), other.to_str().unwrap()]);
}

#[test]
fn new_workspaces_go_beside_the_main_worktree() {
    let f = Fixture::new();
    let err = f.op("workspaceCreate", json!({ "branch": "agent/fix login" })).unwrap_err();
    assert!(err.contains("not a valid branch name"), "{err}");

    let res = f.ok("workspaceCreate", json!({ "branch": "agent/fix-login", "startPoint": "origin/main" }));
    let path = PathBuf::from(res["path"].as_str().unwrap());
    assert_eq!(path, f.dir.join("work-agent-fix-login"));
    assert!(path.join("README.md").is_file());
    // From a commit: the branch tracks nothing, so an agent's push can't go
    // to someone else's branch.
    assert!(git::try_read(&path, &["rev-parse", "--abbrev-ref", "@{upstream}"]).is_none());
    assert_eq!(git::try_read(&path, &["rev-parse", "HEAD"]), git::try_read(&f.work, &["rev-parse", "origin/main"]));
    let ws = f.get(&path);
    assert_eq!((ws["branch"].as_str(), ws["changed"].as_u64(), ws["agent"].is_null()), (Some("agent/fix-login"), Some(0), true));

    // The same branch name again: refused. A taken folder gets a number.
    assert!(f.op("workspaceCreate", json!({ "branch": "agent/fix-login" })).unwrap_err().contains("already exists"));
    let again = f.ok("workspaceCreate", json!({ "branch": "agent/fix.login" }));
    assert_eq!(PathBuf::from(again["path"].as_str().unwrap()), f.dir.join("work-agent-fix.login"));
    std::fs::create_dir(f.dir.join("work-agent-x")).unwrap();
    let numbered = f.ok("workspaceCreate", json!({ "branch": "agent/x" }));
    assert_eq!(PathBuf::from(numbered["path"].as_str().unwrap()), f.dir.join("work-agent-x-2"));

    // A chosen folder must be a full path that does not exist yet.
    assert!(f.op("workspaceCreate", json!({ "branch": "agent/y", "path": "relative/dir" })).is_err());
    assert!(f.op("workspaceCreate", json!({ "branch": "agent/y", "path": f.dir.join("work-agent-x") })).unwrap_err().contains("already exists"));
    let chosen = f.dir.join("chosen place");
    let res = f.ok("workspaceCreate", json!({ "branch": "agent/y", "path": chosen }));
    assert_eq!(res["path"], chosen.to_str().unwrap());
    assert!(chosen.join("README.md").is_file());
}

#[test]
fn review_lists_committed_and_uncommitted_changes_since_the_base() {
    let f = Fixture::new();
    let agent = f.add("agent", "agent/x", "main");
    Fixture::commit(&agent, "feature.txt", "one\n");
    std::fs::write(agent.join("feature.txt"), "one\ntwo\n").unwrap();
    std::fs::write(agent.join("README.md"), "# Changed by the agent\n").unwrap();
    std::fs::write(agent.join("scratch.md"), "notes\n").unwrap();
    // A commit on main since: not the workspace's change.
    Fixture::commit(&f.work, "later.txt", "later\n");

    let r = f.call("workspaceReview", json!({ "path": agent })).unwrap();
    assert_eq!(r["base"], "main");
    let main_before = git::try_read(&f.work, &["rev-parse", "main~1"]).unwrap();
    assert_eq!(r["from"], main_before.as_str(), "compared with where it left main");
    let commits: Vec<&str> = r["commits"].as_array().unwrap().iter().map(|c| c["subject"].as_str().unwrap()).collect();
    assert_eq!(commits, ["Change feature.txt"]);
    let files: Vec<(&str, &str, bool)> = r["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| (f["path"].as_str().unwrap(), f["status"].as_str().unwrap(), f["uncommitted"].as_bool().unwrap()))
        .collect();
    assert_eq!(files, [("README.md", "M", true), ("feature.txt", "A", true), ("scratch.md", "?", true)]);

    // The diff of one file: the base against the working tree, read there.
    let diff = dispatch("diff", &json!({ "root": agent, "kind": "base", "sha": r["from"], "path": "feature.txt" })).unwrap();
    let diff = diff.as_str().unwrap();
    assert!(diff.contains("+one\n+two\n"), "{diff}");
    assert!(dispatch("diff", &json!({ "root": agent, "kind": "base", "sha": "--output=/tmp/x", "path": "feature.txt" })).is_err());

    // Only worktrees of this repository can be reviewed.
    assert!(f.call("workspaceReview", json!({ "path": f.dir.join("origin.git") })).is_err());
}

#[test]
fn discarding_states_and_enforces_what_is_lost() {
    let f = Fixture::new();
    let agent = f.add("agent", "agent/x", "main");
    Fixture::commit(&agent, "one.txt", "1\n");
    Fixture::commit(&agent, "two.txt", "2\n");
    std::fs::write(agent.join("wip.txt"), "uncommitted\n").unwrap();
    std::fs::write(agent.join("one.txt"), "edited\n").unwrap();

    let loss = f.call("workspaceLoss", json!({ "path": agent })).unwrap();
    assert_eq!((loss["changed"].as_u64(), loss["untracked"].as_u64(), loss["unmerged"].as_u64()), (Some(2), Some(1), Some(2)));

    // Told about less than is there: nothing happens.
    let path = agent.to_str().unwrap();
    let err = f.op("workspaceDiscard", json!({ "path": path, "deleteBranch": true, "expectChanged": 2, "expectCommits": 0 })).unwrap_err();
    assert!(err.starts_with(MORE_TO_LOSE) && err.contains("2 commits"), "{err}");
    assert!(agent.is_dir());

    // A running agent needs a second yes.
    f.record("worktrees/agent", &format!(r#"{{"version":1,"agent":"codex","started":{},"pid":{},"status":"working"}}"#, now(), std::process::id()));
    let all = json!({ "path": path, "deleteBranch": true, "expectChanged": 2, "expectCommits": 2 });
    let err = f.op("workspaceDiscard", all.clone()).unwrap_err();
    assert!(err.starts_with(AGENT_RUNNING), "{err}");
    assert!(agent.is_dir());

    let mut confirmed = all.clone();
    confirmed["agentRunning"] = json!(true);
    let res = f.ok("workspaceDiscard", confirmed);
    assert!(res["message"].as_str().unwrap().contains("deleted branch agent/x"));
    assert!(!agent.exists(), "the folder is gone");
    assert!(!f.work.join(".git/worktrees/agent").exists(), "and with it the record");
    assert!(git::try_read(&f.work, &["rev-parse", "--verify", "-q", "refs/heads/agent/x"]).is_none());
    // Deleting the branch can be undone; the uncommitted files can't.
    assert_eq!(res["recorded"], true);
    f.ok("undo", json!({}));
    assert!(git::try_read(&f.work, &["rev-parse", "--verify", "-q", "refs/heads/agent/x"]).is_some());

    // Nothing unmerged: keeping or deleting the branch loses no commits.
    let merged = f.add("merged", "agent/merged", "main");
    let loss = f.call("workspaceLoss", json!({ "path": merged })).unwrap();
    assert_eq!((loss["changed"].as_u64(), loss["unmerged"].as_u64()), (Some(0), Some(0)));
    f.ok("workspaceDiscard", json!({ "path": merged, "deleteBranch": true }));
    assert!(!merged.exists());

    // Keeping the branch keeps its commits: only uncommitted files count.
    let kept = f.add("kept", "agent/kept", "main");
    Fixture::commit(&kept, "k.txt", "k\n");
    f.ok("workspaceDiscard", json!({ "path": kept, "deleteBranch": false }));
    assert!(!kept.exists());
    assert!(git::try_read(&f.work, &["rev-parse", "--verify", "-q", "refs/heads/agent/kept"]).is_some());

    // A detached HEAD's own commits are lost with the worktree.
    let detached = f.add("detached", "agent/d", "main");
    git::write(&detached, &["checkout", "-q", "--detach"]).unwrap();
    git::write(&f.work, &["branch", "-q", "-D", "agent/d"]).unwrap();
    Fixture::commit(&detached, "d.txt", "d\n");
    let err = f.op("workspaceDiscard", json!({ "path": detached })).unwrap_err();
    assert!(err.starts_with(MORE_TO_LOSE) && err.contains("1 commit on"), "{err}");

    // Never the main worktree, nor the one this window has open.
    assert!(f.op("workspaceDiscard", json!({ "path": f.work })).unwrap_err().contains("main worktree"));
    let from_hotfix = dispatch("op", &json!({ "root": f.hotfix, "op": "workspaceDiscard", "params": { "path": f.hotfix } }));
    assert!(from_hotfix.unwrap_err().contains("open here"));
    assert!(f.op("workspaceDiscard", json!({ "path": "/not/a/worktree" })).is_err());
}

#[test]
fn status_for_agents_is_lean() {
    let f = Fixture::new();
    let v = serde_json::to_value(trellis_core::read::brief(&f.work.join("src")).unwrap()).unwrap();
    let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["ahead", "behind", "branch", "files", "head", "operation", "root", "upstream"], "no graph, nothing for drawing");
    assert_eq!(v["root"], f.work.to_str().unwrap(), "found from a subfolder");
    assert_eq!((v["branch"].as_str(), v["upstream"].as_str()), (Some("main"), Some("origin/main")));
    assert_eq!((v["ahead"].as_u64(), v["behind"].as_u64()), (Some(1), Some(1)));
    assert!(v["operation"].is_null());
    // Compared as values: the order of keys is not part of the contract.
    assert_eq!(
        v["files"],
        json!([
            { "conflicted": false, "orig": null, "path": "README.md", "staged": null, "unstaged": "M", "untracked": false },
            { "conflicted": false, "orig": null, "path": "src/app.txt", "staged": "M", "unstaged": null, "untracked": false },
            { "conflicted": false, "orig": null, "path": "notes.txt", "staged": null, "unstaged": null, "untracked": true },
        ])
    );

    // A merge stopped on a conflict: what is in progress, which files, which sides.
    std::fs::write(f.hotfix.join("src/app.txt"), "hotfix side\n").unwrap();
    git::write(&f.hotfix, &["commit", "-qam", "Change app on hotfix"]).unwrap();
    git::write(&f.hotfix, &["checkout", "-q", "-b", "side", "hotfix~1"]).unwrap();
    std::fs::write(f.hotfix.join("src/app.txt"), "side\n").unwrap();
    git::write(&f.hotfix, &["commit", "-qam", "Change app on side"]).unwrap();
    assert!(git::write(&f.hotfix, &["merge", "-q", "hotfix"]).is_err());
    let v = serde_json::to_value(trellis_core::read::brief(&f.hotfix).unwrap()).unwrap();
    assert_eq!(v["operation"]["kind"], "merge");
    assert_eq!(v["operation"]["conflicted"], json!(["src/app.txt"]));
    assert_eq!((v["operation"]["ours"].as_str(), v["operation"]["theirs"].as_str()), (Some("side"), Some("hotfix")));
    assert_eq!(v["files"][0]["conflicted"], true);
    assert!(v["files"][0]["staged"].is_null() && v["files"][0]["unstaged"].is_null());
}

#[test]
fn sessions_written_by_the_tool_are_what_the_app_reads() {
    use trellis_core::session;
    let f = Fixture::new();
    let agent = f.add("agent", "agent/x", "main");
    std::fs::create_dir_all(agent.join("deep/dir")).unwrap();
    let pid = std::process::id() as u64;

    // Started from a subfolder of the worktree: the record lands in its git directory.
    let start = session::Start { agent: "claude-code", task: "Add\nrate limiting", session: Some("abc-123"), pid: Some(pid) };
    let out = session::start(&agent.join("deep/dir"), &start).unwrap();
    let record = f.work.join(".git/worktrees/agent/trellis-agent.json");
    assert_eq!(out["path"], record.to_str().unwrap());
    let ws = f.get(&agent);
    let a = &ws["agent"];
    assert_eq!((a["name"].as_str(), a["session"].as_str(), a["task"].as_str()), (Some("claude-code"), Some("abc-123"), Some("Add rate limiting")));
    assert_eq!((a["status"].as_str(), a["liveness"].as_str(), a["pid"].as_u64()), (Some("working"), Some("live"), Some(pid)));
    assert!(a["problems"].as_array().unwrap().is_empty());
    // Only the record is written, next to nothing else.
    let left: Vec<String> = std::fs::read_dir(record.parent().unwrap())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.contains("trellis"))
        .collect();
    assert_eq!(left, ["trellis-agent.json"], "no temporary file left behind");

    // Update keeps the rest, including fields this tool doesn't know.
    let mut raw: Value = serde_json::from_str(&std::fs::read_to_string(&record).unwrap()).unwrap();
    raw["model"] = json!("some-future-field");
    std::fs::write(&record, raw.to_string()).unwrap();
    session::update(&agent, "waiting", Some("Add rate limiting to uploads")).unwrap();
    let raw: Value = serde_json::from_str(&std::fs::read_to_string(&record).unwrap()).unwrap();
    assert_eq!((raw["model"].as_str(), raw["session"].as_str()), (Some("some-future-field"), Some("abc-123")));
    let ws = f.get(&agent);
    let a = &ws["agent"];
    assert_eq!((a["status"].as_str(), a["liveness"].as_str(), a["task"].as_str()), (Some("waiting"), Some("waiting"), Some("Add rate limiting to uploads")));
    assert_eq!(ws["attention"], "needs-you", "waiting for input is first in the queue");
    session::update(&agent, "done", None).unwrap();
    let ws = f.get(&agent);
    assert_eq!((ws["agent"]["liveness"].as_str(), ws["attention"].as_str()), (Some("done"), Some("quiet")), "done, and nothing to review");
    std::fs::write(agent.join("limits.txt"), "10/s\n").unwrap();
    assert_eq!(f.get(&agent)["attention"], "review", "done, leaving an uncommitted file");

    // The attention queue across repositories: agents only, under every root
    // that shows them (two tabs on one repository each get theirs).
    let roots = [f.work.to_str().unwrap().to_string(), agent.to_str().unwrap().to_string()];
    let queue = workspaces::attention(&roots);
    let mine: Vec<_> = queue.iter().filter(|q| q.path == agent.to_str().unwrap()).collect();
    assert_eq!(mine.iter().map(|q| q.root.as_str()).collect::<Vec<_>>(), roots, "{queue:?}");
    assert!(mine.iter().all(|q| q.attention == "review" && q.agent.as_deref() == Some("claude-code")));
    // Its reading is reused while nothing changes in its git directory…
    std::fs::write(agent.join("more.txt"), "x\n").unwrap();
    std::fs::remove_file(agent.join("limits.txt")).unwrap();
    std::fs::remove_file(agent.join("more.txt")).unwrap();
    assert_eq!(workspaces::attention(&roots[..1])[0..].iter().find(|q| q.path == agent.to_str().unwrap()).unwrap().attention, "review", "cached");
    // …and read again when it does (here: the record is rewritten).
    std::thread::sleep(std::time::Duration::from_millis(1100));
    session::update(&agent, "done", None).unwrap();
    let again = workspaces::attention(&roots[..1]);
    assert_eq!(again.iter().find(|q| q.path == agent.to_str().unwrap()).unwrap().attention, "quiet", "nothing left: {again:?}");
    std::fs::write(agent.join("limits.txt"), "10/s\n").unwrap();
    assert!(queue.iter().all(|q| q.agent.is_some() || q.liveness == "unknown"), "worktrees without an agent are left out");

    // Marked reviewed: out of the queue. Back at work: the mark goes.
    let repo = trellis_core::read::resolve(&f.work).unwrap();
    workspaces::set_reviewed(&repo, agent.to_str().unwrap(), true).unwrap();
    let ws = f.get(&agent);
    assert!(ws["agent"]["reviewed"].as_i64().is_some());
    assert_eq!(ws["attention"], "quiet");
    workspaces::set_reviewed(&repo, agent.to_str().unwrap(), false).unwrap();
    assert_eq!(f.get(&agent)["attention"], "review", "unmarked");
    workspaces::set_reviewed(&repo, agent.to_str().unwrap(), true).unwrap();
    session::update(&agent, "working", None).unwrap();
    let ws = f.get(&agent);
    assert!(ws["agent"]["reviewed"].is_null() && ws["attention"] == "working", "{ws}");

    // Only finished work can be marked: a mark on a working agent would hide what it finishes next.
    assert_eq!(workspaces::set_reviewed(&repo, agent.to_str().unwrap(), true).unwrap_err(), workspaces::NOT_FINISHED);
    assert!(f.get(&agent)["agent"]["reviewed"].is_null());
    // Done, marked, and then its session ends: nothing happened since the mark, so it stays.
    session::update(&agent, "done", None).unwrap();
    workspaces::set_reviewed(&repo, agent.to_str().unwrap(), true).unwrap();
    session::end(&agent).unwrap();
    let ws = f.get(&agent);
    assert!(ws["agent"]["reviewed"].as_i64().is_some() && ws["attention"] == "quiet", "still reviewed: {ws}");
    // Any change of status ends the mark, not only going back to work.
    session::update(&agent, "failed", None).unwrap();
    let ws = f.get(&agent);
    assert!(ws["agent"]["reviewed"].is_null() && ws["attention"] == "trouble", "{ws}");
    // A session that ends while working is finished now: an old mark would not survive it.
    session::update(&agent, "working", None).unwrap();
    session::end(&agent).unwrap();
    assert_eq!(f.get(&agent)["attention"], "review");
    session::update(&agent, "working", None).unwrap();

    // Refusals: a bad status, no record, a pid that names no process.
    assert!(session::update(&agent, "sleeping", None).is_err());
    let bad = session::Start { agent: "x", task: "y", session: None, pid: Some(1) };
    assert!(session::start(&agent, &bad).is_err());
    let empty = session::Start { agent: " ", task: "y", session: None, pid: None };
    assert!(session::start(&agent, &empty).is_err());

    // End keeps the record: finished, its work ready to review.
    let out = session::end(&agent).unwrap();
    assert_eq!((out["record"]["status"].as_str(), out["record"]["model"].as_str()), (Some("done"), Some("some-future-field")));
    let ws = f.get(&agent);
    assert!(ws["agent"]["ended"].as_i64().is_some());
    assert_eq!((ws["agent"]["liveness"].as_str(), ws["attention"].as_str()), (Some("done"), Some("review")));
    // A failed session stays failed when it ends.
    session::update(&agent, "failed", None).unwrap();
    assert_eq!(session::end(&agent).unwrap()["record"]["status"], "failed");
    assert_eq!(f.get(&agent)["attention"], "trouble");

    // Clear removes it; the workspace has no agent again. Clearing twice is fine.
    assert_eq!(session::clear(&agent).unwrap()["removed"], true);
    assert!(f.get(&agent)["agent"].is_null());
    assert_eq!(f.get(&agent)["attention"], "none");
    assert_eq!(session::clear(&agent).unwrap()["removed"], false);
    assert!(session::end(&agent).unwrap()["record"].is_null(), "ending with no record is fine");
    assert!(session::update(&agent, "working", None).unwrap_err().contains("no session record"));
    // An unreadable record is removed when the session ends.
    std::fs::write(&record, "not json").unwrap();
    assert_eq!(session::end(&agent).unwrap()["removed"], true);
    assert!(!record.exists());

    // Without a pid, a session is judged by activity: just started, so live.
    let start = session::Start { agent: "script", task: "Nightly cleanup", session: None, pid: None };
    let out = session::start(&agent, &start).unwrap();
    assert!(out["record"]["session"].as_str().unwrap().starts_with("trellis-"));
    assert_eq!(f.get(&agent)["agent"]["liveness"], "live");

    // The main worktree's record is in the common git directory.
    let start = session::Start { agent: "aider", task: "Main", session: None, pid: None };
    session::start(&f.work, &start).unwrap();
    assert!(f.work.join(".git/trellis-agent.json").is_file());
    assert_eq!(f.get(&f.work)["agent"]["name"], "aider");
}

#[test]
fn a_slow_reading_never_holds_up_the_reply() {
    let f = Fixture::new();
    // Nothing is ready within no time at all: every worktree comes back
    // pending, unknown rather than zero, and the readings carry on.
    let quick = workspaces::list_within(&f.work, std::time::Duration::ZERO).unwrap();
    assert!(quick.list.iter().all(|w| w.pending && w.changed.is_none()), "{:?}", quick.list);
    // A later listing picks up what those readings found.
    let mut later = Vec::new();
    for _ in 0..50 {
        later = workspaces::list_within(&f.work, std::time::Duration::ZERO).unwrap().list;
        if later.iter().all(|w| !w.pending) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert_eq!(later.iter().map(|w| w.changed).collect::<Vec<_>>(), [Some(3), Some(0)]);
}
