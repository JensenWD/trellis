//! Connecting agents: what their hooks do to a worktree's session record,
//! and what connecting and disconnecting do to a settings file.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use trellis_core::connect::{agent, agent_hook, connect_at, disconnect_at, status_at, Agent, Meaning, AGENTS, BACKUP_SUFFIX};
use trellis_core::{dispatch, fixture};

static COUNTER: AtomicU32 = AtomicU32::new(0);

fn temp(name: &str) -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("trellis-connect-{name}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::canonicalize(&dir).unwrap()
}

fn record(work: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(work.join(".git/trellis-agent.json")).ok()?;
    Some(serde_json::from_str(&text).expect("the record is JSON"))
}

fn claude() -> &'static Agent {
    agent("claude-code").unwrap()
}

fn events() -> Vec<&'static str> {
    claude().events.iter().map(|(e, _)| *e).collect()
}

/// What Claude Code's hooks run: the event is named in the hook's input.
fn claude_hook(work: &Path, payload: &Value, pid: Option<u64>) -> Result<(), String> {
    let event = payload["hook_event_name"].as_str().ok_or("No hook_event_name")?;
    agent_hook(claude(), event, work, payload, pid)
}

fn event(name: &str, session: &str) -> Value {
    json!({ "hook_event_name": name, "session_id": session, "cwd": "/elsewhere", "transcript_path": "/x.jsonl" })
}

fn prompt(session: &str, text: &str) -> Value {
    let mut e = event("UserPromptSubmit", session);
    e["prompt"] = json!(text);
    e
}

#[test]
fn a_session_signs_in_works_waits_and_leaves() {
    let dir = temp("hook");
    let work = fixture::build(&dir).unwrap();
    let me = std::process::id() as u64;

    let mut start = event("SessionStart", "s-1");
    start["source"] = json!("startup");
    claude_hook(&work, &start, Some(me)).unwrap();
    let r = record(&work).unwrap();
    assert_eq!((r["version"].as_u64(), r["agent"].as_str(), r["session"].as_str()), (Some(1), Some("claude-code"), Some("s-1")));
    assert_eq!((r["status"].as_str(), r["pid"].as_u64(), r["prompted"].as_bool()), (Some("waiting"), Some(me), Some(false)), "signed in, nothing asked yet");
    let ws = dispatch("workspaces", &json!({ "root": work })).unwrap();
    assert_eq!((ws["list"][0]["agent"]["liveness"].as_str(), ws["list"][0]["attention"].as_str()), (Some("idle"), Some("working")), "a new session doesn't need you yet");
    assert!(r.get("task").is_none(), "no made-up task");
    let started = r["started"].as_i64().unwrap();

    // The prompt's first line is the task.
    claude_hook(&work, &prompt("s-1", "\n  Add rate limiting to the\tupload endpoint  \nand tests, and docs"), Some(me)).unwrap();
    let r = record(&work).unwrap();
    assert_eq!((r["status"].as_str(), r["task"].as_str(), r["prompted"].as_bool()), (Some("working"), Some("Add rate limiting to the upload endpoint"), Some(true)));
    assert_eq!(r["started"].as_i64(), Some(started), "the same process: started stands");

    claude_hook(&work, &event("Stop", "s-1"), Some(me)).unwrap();
    assert_eq!(record(&work).unwrap()["status"], "waiting");

    // Replies and commands don't say what the work is: the task stands.
    for reply in ["yes", "go on then", "/compact", "<local-command-stdout>ok and more text</local-command-stdout>"] {
        claude_hook(&work, &prompt("s-1", reply), Some(me)).unwrap();
        let r = record(&work).unwrap();
        assert_eq!((r["status"].as_str(), r["task"].as_str()), (Some("working"), Some("Add rate limiting to the upload endpoint")), "{reply}");
    }

    // Compacting in the middle of work is not waiting for input.
    let mut compact = event("SessionStart", "s-1");
    compact["source"] = json!("compact");
    claude_hook(&work, &compact, Some(me)).unwrap();
    assert_eq!(record(&work).unwrap()["status"], "working");

    // Asking for a permission is waiting for you; the tool running after it
    // is work again. A login message is neither.
    claude_hook(&work, &event("Notification", "s-1"), Some(me)).unwrap();
    assert_eq!(record(&work).unwrap()["status"], "waiting");
    claude_hook(&work, &event("PostToolUse", "s-1"), Some(me)).unwrap();
    assert_eq!(record(&work).unwrap()["status"], "working");
    let mut login = event("Notification", "s-1");
    login["notification_type"] = json!("auth_success");
    claude_hook(&work, &login, Some(me)).unwrap();
    claude_hook(&work, &event("PostToolUse", "s-1"), Some(me)).unwrap();
    assert_eq!(record(&work).unwrap()["status"], "working");

    // The app reads it as an agent that is there.
    let ws = dispatch("workspaces", &json!({ "root": work })).unwrap();
    let agent = &ws["list"][0]["agent"];
    assert_eq!((agent["name"].as_str(), agent["liveness"].as_str()), (Some("claude-code"), Some("live")), "{agent}");
    assert_eq!(agent["problems"], json!([]));

    // Resumed: a new process, the same session. The task is kept.
    let mut resume = event("SessionStart", "s-1");
    resume["source"] = json!("resume");
    claude_hook(&work, &resume, Some(me + 1)).unwrap();
    let r = record(&work).unwrap();
    assert_eq!((r["pid"].as_u64(), r["status"].as_str(), r["task"].as_str()), (Some(me + 1), Some("waiting"), Some("Add rate limiting to the upload endpoint")));

    // Events Trellis doesn't follow change nothing; a broken one is an error and changes nothing.
    let before = record(&work);
    claude_hook(&work, &event("PreToolUse", "s-1"), Some(me)).unwrap();
    assert!(claude_hook(&work, &json!({ "hook_event_name": "Stop" }), Some(me)).is_err());
    assert!(claude_hook(&work, &json!({ "session_id": "s-1" }), Some(me)).is_err());
    assert_eq!(record(&work), before);

    // A second session in the same worktree takes the record over; the first
    // one ending then leaves it alone.
    claude_hook(&work, &prompt("s-2", "Rename the upload module to ingest"), None).unwrap();
    let r = record(&work).unwrap();
    assert_eq!((r["session"].as_str(), r["task"].as_str(), r["status"].as_str()), (Some("s-2"), Some("Rename the upload module to ingest"), Some("working")));
    assert!(r.get("pid").is_none());
    claude_hook(&work, &event("SessionEnd", "s-1"), Some(me)).unwrap();
    assert_eq!(record(&work).unwrap()["session"], "s-2");
    claude_hook(&work, &event("SessionEnd", "s-2"), None).unwrap();
    let r = record(&work).unwrap();
    assert_eq!((r["status"].as_str(), r["task"].as_str()), (Some("done"), Some("Rename the upload module to ingest")), "its own session ending finishes it");
    assert!(r["ended"].as_i64().is_some(), "ready to review from now");
    // Back at work in the same session: not finished any more.
    claude_hook(&work, &prompt("s-2", "One more thing: rename the tests too"), None).unwrap();
    let r = record(&work).unwrap();
    assert_eq!(r["status"], "working");
    assert!(r.get("ended").is_none());
    claude_hook(&work, &event("SessionEnd", "s-2"), None).unwrap();
    std::fs::remove_file(work.join(".git/trellis-agent.json")).unwrap();
    claude_hook(&work, &event("SessionEnd", "s-2"), None).unwrap();
    assert!(record(&work).is_none(), "ending a session with no record writes none");

    // Outside a repository there is nowhere to sign in: an error, nothing written.
    let outside = temp("outside");
    assert!(claude_hook(&outside, &start, Some(me)).is_err());
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);

    // A record someone else wrote by hand is replaced, not merged into.
    std::fs::write(work.join(".git/trellis-agent.json"), r#"{"version":1,"agent":"aider","session":"s-1","task":"Theirs","status":"working","mine":true}"#).unwrap();
    claude_hook(&work, &event("Stop", "s-1"), Some(me)).unwrap();
    let r = record(&work).unwrap();
    assert_eq!(r["agent"], "claude-code");
    assert!(r.get("task").is_none() && r.get("mine").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

/// The event of `agent` that means `meaning` (the first, if several do).
fn named(agent: &Agent, meaning: Meaning) -> &'static str {
    agent.events.iter().find(|(_, m)| *m == meaning).map(|(e, _)| *e).unwrap()
}

#[test]
fn every_agent_signs_in_works_waits_and_finishes_through_its_own_events() {
    let dir = temp("agents");
    let work = fixture::build(&dir).unwrap();
    let me = std::process::id() as u64;
    for agent in AGENTS.iter().filter(|a| a.id != "claude-code") {
        // Copilot CLI's camelCase events carry `sessionId`; the others `session_id`.
        let id_key = if agent.id == "copilot-cli" { "sessionId" } else { "session_id" };
        let input = |extra: Value| {
            let mut v = json!({ id_key: format!("{}-1", agent.id), "cwd": work });
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            v
        };
        let fire = |meaning: Meaning, extra: Value| agent_hook(agent, named(agent, meaning), &work, &input(extra), Some(me)).unwrap();
        let status = || record(&work).unwrap()["status"].as_str().unwrap().to_string();

        fire(Meaning::Start, json!({ "source": "startup" }));
        let r = record(&work).unwrap();
        assert_eq!((r["agent"].as_str(), r["prompted"].as_bool(), r["pid"].as_u64()), (Some(agent.id), Some(false), Some(me)), "{}", agent.id);
        fire(Meaning::Prompt, json!({ "prompt": "Make the importer resumable after a crash" }));
        assert_eq!(record(&work).unwrap()["task"], "Make the importer resumable after a crash", "{}", agent.id);
        assert_eq!(status(), "working", "{}", agent.id);
        fire(Meaning::Resumed, json!({}));
        assert_eq!(status(), "working", "{}: a tool ran mid-turn", agent.id);
        // Every event meaning waiting does so.
        for (event, _) in agent.events.iter().filter(|(_, m)| *m == Meaning::Waiting) {
            fire(Meaning::Prompt, json!({ "prompt": "yes" }));
            agent_hook(agent, event, &work, &input(json!({})), Some(me)).unwrap();
            assert_eq!(status(), "waiting", "{} {event}", agent.id);
            fire(Meaning::Resumed, json!({}));
            assert_eq!(status(), "working", "{} {event}: working again", agent.id);
        }
        fire(Meaning::End, json!({ "reason": "exit" }));
        let r = record(&work).unwrap();
        assert_eq!((r["status"].as_str(), r["task"].as_str()), (Some("done"), Some("Make the importer resumable after a crash")), "{}", agent.id);
        assert!(r["ended"].as_i64().is_some());
        // Another agent's events, or events not listed, are nothing to it.
        let before = record(&work);
        agent_hook(agent, "PreToolUse", &work, &input(json!({})), Some(me)).unwrap();
        assert_eq!(record(&work), before);
    }
    // Copilot CLI's notice that a shell finished asks nothing of you.
    let copilot = agent("copilot-cli").unwrap();
    let input = |extra: Value| {
        let mut v = json!({ "sessionId": "c-2" });
        v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        v
    };
    agent_hook(copilot, "userPromptSubmitted", &work, &input(json!({ "prompt": "Bump the version and tag it" })), Some(me)).unwrap();
    agent_hook(copilot, "notification", &work, &input(json!({ "notification_type": "shell_completed" })), Some(me)).unwrap();
    assert_eq!(record(&work).unwrap()["status"], "working");
    agent_hook(copilot, "notification", &work, &input(json!({ "notification_type": "permission_prompt" })), Some(me)).unwrap();
    assert_eq!(record(&work).unwrap()["status"], "waiting");
    let _ = std::fs::remove_dir_all(&dir);
}

const THEIRS: &str = r#"{
  "model": "opus",
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "say done" }] }
    ],
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "./check.sh" }] }
    ],
    "PreCompact": []
  },
  "permissions": { "allow": ["Bash(git status)"] }
}
"#;

fn commands(settings: &Value, event: &str) -> Vec<String> {
    settings["hooks"][event]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|g| g["hooks"].as_array().cloned().unwrap_or_default())
        .filter_map(|h| h["command"].as_str().map(str::to_string))
        .collect()
}

fn read(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn connecting_adds_its_hooks_and_touches_nothing_else() {
    let dir = temp("settings");
    let program = dir.join("My Apps").join("trellis");
    std::fs::create_dir_all(program.parent().unwrap()).unwrap();
    std::fs::write(&program, "").unwrap();
    let path = dir.join("claude").join("settings.json");
    let backup = dir.join("claude").join(format!("settings.json{BACKUP_SUFFIX}"));

    // No settings yet: the file and its folder are made.
    assert_eq!(status_at(claude(), &path).state, "none");
    let s = connect_at(claude(), &path, &program).unwrap();
    assert_eq!((s.state, s.problem.as_deref()), ("connected", None));
    assert!(!backup.exists(), "nothing to back up");
    let expected = format!("'{}' hook claude-code --pid \"$PPID\" >/dev/null 2>&1 || true", program.display());
    let made = read(&path);
    for event in events() {
        assert_eq!(commands(&made, event), [expected.clone()], "{event}");
    }
    assert_eq!(disconnect_at(claude(), &path).unwrap().state, "none");
    assert_eq!(read(&path), json!({}));

    // Their settings: everything stays, in the order it was in.
    std::fs::write(&path, THEIRS).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    assert_eq!(connect_at(claude(), &path, &program).unwrap().state, "connected");
    assert_eq!(std::fs::read_to_string(&backup).unwrap(), THEIRS, "the previous file is kept");
    let text = std::fs::read_to_string(&path).unwrap();
    let made = read(&path);
    let keys: Vec<&String> = made.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["model", "hooks", "permissions"], "key order kept");
    assert_eq!(commands(&made, "Stop"), ["say done".to_string(), expected.clone()]);
    assert_eq!(commands(&made, "PreToolUse"), ["./check.sh"]);
    assert_eq!(made["hooks"]["PreToolUse"][0]["matcher"], "Bash");
    assert_eq!(made["hooks"]["PreCompact"], json!([]), "their empty list stays");
    assert_eq!(made["permissions"], json!({ "allow": ["Bash(git status)"] }));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600, "permissions kept");
    }

    // Connecting again changes nothing: not the file, not the backup.
    std::fs::remove_file(&backup).unwrap();
    assert_eq!(connect_at(claude(), &path, &program).unwrap().state, "connected");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    assert!(!backup.exists());

    // Disconnecting leaves exactly what was theirs, the empty list included.
    assert_eq!(disconnect_at(claude(), &path).unwrap().state, "none");
    assert_eq!(read(&path), serde_json::from_str::<Value>(THEIRS).unwrap());
    let keys: Vec<String> = read(&path)["hooks"].as_object().unwrap().keys().cloned().collect();
    assert_eq!(keys, ["Stop", "PreToolUse", "PreCompact"]);
    assert!(std::fs::read_dir(path.parent().unwrap()).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".tmp")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn older_and_broken_connections_are_repaired() {
    let dir = temp("repair");
    let program = dir.join("trellis-app");
    std::fs::write(&program, "").unwrap();
    let path = dir.join("settings.json");

    // The hooks older instructions had people write by hand, next to one of their own.
    let old = "/Users/me/.cargo/bin/trellis";
    let by_hand = json!({ "hooks": {
        "SessionStart": [{ "hooks": [{ "type": "command", "command": format!("{old} session start --agent claude-code --task 'Claude Code session' --pid \"$PPID\" >/dev/null 2>&1 || true") }] }],
        "UserPromptSubmit": [{ "hooks": [
            { "type": "command", "command": "./remember.sh" },
            { "type": "command", "command": format!("{old} session update --status working >/dev/null 2>&1 || true") },
        ] }],
        "Stop": [{ "hooks": [{ "type": "command", "command": format!("{old} session update --status waiting") }] }],
        "SessionEnd": [{ "hooks": [{ "type": "command", "command": format!("{old} session end") }] }],
    } });
    std::fs::write(&path, serde_json::to_string_pretty(&by_hand).unwrap()).unwrap();
    assert_eq!(status_at(claude(), &path).state, "outdated");
    assert_eq!(connect_at(claude(), &path, &program).unwrap().state, "connected");
    let made = read(&path);
    let all: Vec<String> = events().iter().flat_map(|e| commands(&made, e)).collect();
    assert_eq!(all.len(), events().len() + 1, "Trellis's hooks and theirs: {all:?}");
    assert!(all.iter().all(|c| !c.contains(" session ")), "the old ones are gone: {all:?}");
    assert_eq!(commands(&made, "UserPromptSubmit")[0], "./remember.sh");

    // Only Trellis's hooks, in the middle of the file: reconnecting and
    // disconnecting move nothing.
    let middle = dir.join("middle.json");
    let text = format!(r#"{{"model":"opus","hooks":{{"SessionStart":[{{"hooks":[{{"type":"command","command":"{old} session start"}}]}}],"PreToolUse":[{{"hooks":[{{"type":"command","command":"./check.sh"}}]}}],"Stop":[{{"hooks":[{{"type":"command","command":"{old} session end"}}]}}],"Notification":[{{"hooks":[{{"type":"command","command":"say hi"}}]}}]}},"permissions":{{}},"env":{{}}}}"#);
    std::fs::write(&middle, &text).unwrap();
    let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    assert_eq!(connect_at(claude(), &middle, &program).unwrap().state, "connected");
    assert_eq!(keys(&read(&middle)), ["model", "hooks", "permissions", "env"]);
    assert_eq!(keys(&read(&middle)["hooks"]), ["SessionStart", "PreToolUse", "Stop", "Notification", "UserPromptSubmit", "PostToolUse", "SessionEnd"], "events stay where they were; new ones go last");
    assert_eq!(disconnect_at(claude(), &middle).unwrap().state, "none");
    assert_eq!(keys(&read(&middle)), ["model", "hooks", "permissions", "env"]);
    assert_eq!(keys(&read(&middle)["hooks"]), ["PreToolUse", "Notification"]);
    std::fs::write(&middle, format!(r#"{{"model":"opus","hooks":{{"Stop":[{{"hooks":[{{"type":"command","command":"{old} session end"}}]}}]}},"permissions":{{}},"env":{{}}}}"#)).unwrap();
    assert_eq!(disconnect_at(claude(), &middle).unwrap().state, "none");
    assert_eq!(keys(&read(&middle)), ["model", "permissions", "env"], "the emptied hooks object goes, the rest keeps its order");

    // The program moved away: outdated, and connecting from the new place repairs it.
    let moved = dir.join("elsewhere").join("trellis-app");
    std::fs::create_dir_all(moved.parent().unwrap()).unwrap();
    std::fs::rename(&program, &moved).unwrap();
    assert_eq!(status_at(claude(), &path).state, "outdated");
    assert!(connect_at(claude(), &path, &program).is_err(), "nothing there to run");
    assert_eq!(connect_at(claude(), &path, &moved).unwrap().state, "connected");
    assert!(commands(&read(&path), "Stop")[0].contains("/elsewhere/trellis-app'"));
    assert_eq!(commands(&read(&path), "Stop").len(), 1);

    // One hook removed by hand: outdated.
    let mut partial = read(&path);
    partial["hooks"].as_object_mut().unwrap().remove("SessionEnd");
    std::fs::write(&path, partial.to_string()).unwrap();
    assert_eq!(status_at(claude(), &path).state, "outdated");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn settings_trellis_does_not_understand_are_left_alone() {
    let dir = temp("refuse");
    let program = dir.join("trellis");
    std::fs::write(&program, "").unwrap();
    let path = dir.join("settings.json");
    for bad in ["{ not json", "[1, 2]", r#"{"hooks": []}"#, r#"{"hooks": {"Stop": {"hooks": []}}}"#, r#"{"hooks": {"PreToolUse": "x"}}"#] {
        std::fs::write(&path, bad).unwrap();
        let status = status_at(claude(), &path);
        assert_eq!(status.state, "none");
        assert!(status.problem.is_some(), "{bad}");
        assert!(connect_at(claude(), &path, &program).unwrap_err().contains("leaves"), "{bad}");
        assert!(disconnect_at(claude(), &path).is_err(), "{bad}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), bad, "untouched");
    }
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no backup, no temporary file");

    // Groups in a shape Trellis doesn't know are kept as they are.
    std::fs::write(&path, r#"{"hooks": {"Stop": ["odd", {"hooks": "odd"}, {"matcher": "x"}]}}"#).unwrap();
    assert_eq!(connect_at(claude(), &path, &program).unwrap().state, "connected");
    assert_eq!(disconnect_at(claude(), &path).unwrap().state, "none");
    assert_eq!(read(&path), json!({ "hooks": { "Stop": ["odd", { "hooks": "odd" }, { "matcher": "x" }] } }));

    // A settings file that is a link (dotfiles): the file it points to is
    // rewritten, and the link stays a link.
    #[cfg(unix)]
    {
        let real = dir.join("dotfiles").join("claude.json");
        std::fs::create_dir_all(real.parent().unwrap()).unwrap();
        std::fs::write(&real, r#"{"model":"opus"}"#).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(&real, &path).unwrap();
        let setup = connect_at(claude(), &path, &program).unwrap();
        assert_eq!(setup.state, "connected");
        assert!(std::fs::symlink_metadata(&path).unwrap().file_type().is_symlink());
        assert_eq!(read(&real)["model"], "opus");
        assert_eq!(commands(&read(&real), "Stop").len(), 1);
        let real_backup = format!("{}{BACKUP_SUFFIX}", std::fs::canonicalize(&real).unwrap().display());
        assert_eq!(setup.backup.as_deref(), Some(real_backup.as_str()), "the backup is said to be where it is: next to the real file");
        assert!(Path::new(&real_backup).exists());

        // A link to nothing is refused, not replaced by a file.
        std::fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(dir.join("gone.json"), &path).unwrap();
        assert!(connect_at(claude(), &path, &program).unwrap_err().contains("link to a file that isn't there"));
        assert!(std::fs::symlink_metadata(&path).unwrap().file_type().is_symlink());
    }
    let _ = std::fs::remove_dir_all(&dir);
}
