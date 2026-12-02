//! The agent session record: one small JSON file in a worktree's own git
//! directory saying which agent works there, on what, and how it is doing.
//! The format is a public contract (see the README): the app reads it for
//! the workspace list, and the `trellis` command-line tool writes it, both
//! through this module.
//!
//! A record is untrusted input. Reading caps its size, never follows a link
//! or blocks on a special file, checks every field on its own (a bad field
//! is dropped, not the record) and cleans every string for display. Nothing
//! in a record is ever run, or used as a path or an argument.
//!
//! Writing is atomic (a temporary file renamed over the record), so a reader
//! never sees half a record, and keeps fields it does not know about.

use crate::read;
use serde_json::{json, Map, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// The session record's file name, in a worktree's git directory
/// (`git rev-parse --absolute-git-dir`).
pub const RECORD_FILE: &str = "trellis-agent.json";
/// The record format this Trellis reads.
pub const RECORD_VERSION: u64 = 1;
const RECORD_MAX_BYTES: u64 = 16 * 1024;

// ---- the session record --------------------------------------------------------

/// The fields of a session record that passed their checks.
#[derive(Debug, Default, PartialEq)]
pub struct Record {
    pub agent: Option<String>,
    pub session: Option<String>,
    pub task: Option<String>,
    pub started: Option<i64>,
    pub pid: Option<u32>,
    pub status: Option<&'static str>,
    pub problems: Vec<String>,
}

pub const STATUSES: [&str; 4] = ["working", "waiting", "done", "failed"];

/// Characters that change how text around them is displayed without being
/// visible themselves: bidirectional overrides, zero-width characters.
fn invisible(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{061C}' | '\u{FEFF}')
}

/// One line of display text: control characters and line breaks become
/// spaces, runs of space collapse, invisible formatting characters go, and
/// anything past `max` characters is cut off with an ellipsis.
pub fn clean(text: &str, max: usize) -> String {
    let mut out = String::new();
    let mut count = 0;
    let mut space = false;
    for c in text.chars() {
        if invisible(c) {
            continue;
        }
        if c.is_whitespace() || c.is_control() {
            space = true;
            continue;
        }
        if count == max {
            out.push('…');
            break;
        }
        if space && !out.is_empty() {
            out.push(' ');
            count += 1;
        }
        space = false;
        out.push(c);
        count += 1;
    }
    out
}

/// Parses a session record. Unknown fields are ignored; a field of the wrong
/// type or out of range is left out and named in `problems`. The record as
/// a whole is refused only when it is not a JSON object or its `version` is
/// missing or one this Trellis does not read.
pub fn parse_record(bytes: &[u8]) -> Result<Record, String> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| "it is not valid JSON".to_string())?;
    let obj = value.as_object().ok_or("it is not a JSON object")?;
    match obj.get("version") {
        Some(v) if v.as_u64() == Some(RECORD_VERSION) => {}
        Some(v) => {
            return Err(match v.as_u64() {
                Some(n) => format!("it has format version {n}; this Trellis reads version {RECORD_VERSION}"),
                None => "its \"version\" is not a number".into(),
            })
        }
        None => return Err("it has no \"version\"".into()),
    }
    let mut r = Record::default();
    let mut problems = Vec::new();
    let mut text = |key: &str, max: usize| -> Option<String> {
        match obj.get(key) {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(clean(s, max)).filter(|s| !s.is_empty()),
            Some(_) => {
                problems.push(format!("\"{key}\" is not text"));
                None
            }
        }
    };
    r.agent = text("agent", 40);
    r.session = text("session", 100);
    r.task = text("task", 200);
    let status = text("status", 20);
    r.status = status.as_deref().and_then(|s| STATUSES.iter().find(|k| **k == s).copied());
    match (&status, r.status) {
        (Some(s), None) => problems.push(format!("\"status\" {s:?} is not one of working, waiting, done, failed")),
        (None, _) => problems.push("there is no \"status\"".into()),
        _ => {}
    }
    r.started = match obj.get("started") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_f64().filter(|n| n.is_finite() && *n > 0.0) {
            // Milliseconds, as `Date.now()` gives them.
            Some(n) if n > 1e11 => Some((n / 1000.0) as i64),
            Some(n) => Some(n as i64),
            None => {
                problems.push("\"started\" is not a time in seconds".into());
                None
            }
        },
    };
    r.pid = match obj.get("pid") {
        None | Some(Value::Null) => None,
        // 0 and 1 are never an agent; negative numbers name process groups.
        Some(v) => match v.as_u64().filter(|n| (2..=i32::MAX as u64).contains(n)) {
            Some(n) => Some(n as u32),
            None => {
                problems.push("\"pid\" is not a process id".into());
                None
            }
        },
    };
    r.problems = problems;
    Ok(r)
}

fn seconds(t: SystemTime) -> Option<i64> {
    t.duration_since(UNIX_EPOCH).ok().map(|d| d.as_secs() as i64)
}

pub fn now() -> i64 {
    seconds(SystemTime::now()).unwrap_or(0)
}

pub(crate) fn modified(path: &Path) -> Option<i64> {
    std::fs::symlink_metadata(path).ok()?.modified().ok().and_then(seconds)
}

/// Reads the record in `admin` (a worktree's git directory): `None` when
/// there is none, else the parsed record (or why it can't be used) and the
/// file's modification time. Never follows a link and never blocks on a
/// special file.
pub fn read_record(admin: &Path) -> Option<(Result<Record, String>, Option<i64>)> {
    let (bytes, written) = read_bytes(&admin.join(RECORD_FILE))?;
    Some((bytes.and_then(|b| parse_record(&b)), written))
}

/// The bytes of the record file at `path` (`None`: there is none) and its
/// modification time.
fn read_bytes(path: &Path) -> Option<(Result<Vec<u8>, String>, Option<i64>)> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    let written = meta.modified().ok().and_then(seconds);
    if !meta.file_type().is_file() {
        return Some((Err("it is not a regular file".into()), written));
    }
    let too_large = || format!("it is larger than {} KB", RECORD_MAX_BYTES / 1024);
    if meta.len() > RECORD_MAX_BYTES {
        return Some((Err(too_large()), written));
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut bytes = Vec::new();
    let read = options.open(path).and_then(|file| {
        // Replaced by something else since it was looked at: not read.
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::other("not a file"));
        }
        file.take(RECORD_MAX_BYTES + 1).read_to_end(&mut bytes)
    });
    if read.is_err() {
        return Some((Err("it could not be read".into()), written));
    }
    if bytes.len() as u64 > RECORD_MAX_BYTES {
        return Some((Err(too_large()), written));
    }
    Some((Ok(bytes), written))
}

// ---- writing (the `trellis session` commands) --------------------------------------

/// The record of the worktree at (or containing) `cwd`.
pub fn record_path(cwd: &Path) -> Result<PathBuf, String> {
    let repo = read::resolve(cwd)?;
    Ok(Path::new(&repo.git_dir).join(RECORD_FILE))
}

/// A required piece of text, cleaned the way readers clean it.
fn required(name: &str, value: &str, max: usize) -> Result<String, String> {
    let text = clean(value, max);
    if text.is_empty() {
        Err(format!("--{name} must not be empty"))
    } else {
        Ok(text)
    }
}

/// Writes `record` to `path` through a temporary file next to it, renamed
/// over it: a reader sees the old record or the new one, never half of one.
fn write(path: &Path, record: &Map<String, Value>) -> Result<(), String> {
    let dir = path.parent().ok_or("The record has no folder")?;
    // Named like the record plus a suffix, which the app's file watcher
    // ignores along with the record itself.
    let tmp = dir.join(format!("{RECORD_FILE}.{}.tmp", std::process::id()));
    let mut text = serde_json::to_string_pretty(record).map_err(|e| e.to_string())?;
    text.push('\n');
    let _ = std::fs::remove_file(&tmp);
    let result = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut file| {
            file.write_all(text.as_bytes())?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| format!("Could not write {}: {e}", path.display()))
}

pub struct Start<'a> {
    pub agent: &'a str,
    pub task: &'a str,
    pub session: Option<&'a str>,
    pub pid: Option<u64>,
}

/// Starts a session in the worktree at `cwd`: a new record, status
/// `working`, started now. Replaces any record that was there.
pub fn start(cwd: &Path, s: &Start) -> Result<Value, String> {
    let path = record_path(cwd)?;
    let agent = required("agent", s.agent, 40)?;
    let task = required("task", s.task, 200)?;
    let session = match s.session {
        Some(id) => {
            let id = required("session", id, 100)?;
            if id.ends_with('…') {
                return Err("--session is longer than 100 characters".into());
            }
            id
        }
        None => format!("trellis-{:x}-{:x}", now(), std::process::id()),
    };
    let pid = match s.pid {
        // 0 and 1 are never an agent; negative numbers name process groups.
        Some(pid) if (2..=i32::MAX as u64).contains(&pid) => Some(pid),
        Some(_) => return Err("--pid is not a process id".into()),
        None => None,
    };
    let mut record = Map::new();
    record.insert("version".into(), json!(RECORD_VERSION));
    record.insert("agent".into(), json!(agent));
    record.insert("session".into(), json!(session));
    record.insert("task".into(), json!(task));
    record.insert("started".into(), json!(now()));
    if let Some(pid) = pid {
        record.insert("pid".into(), json!(pid));
    }
    record.insert("status".into(), json!("working"));
    write(&path, &record)?;
    Ok(json!({ "path": path, "record": record }))
}

/// Sets the status (and optionally the task) of the session in the worktree
/// at `cwd`, keeping every other field, including ones this tool doesn't know.
pub fn update(cwd: &Path, status: &str, task: Option<&str>) -> Result<Value, String> {
    let path = record_path(cwd)?;
    if !STATUSES.contains(&status) {
        return Err(format!("--status must be one of {}", STATUSES.join(", ")));
    }
    let bytes = match read_bytes(&path) {
        None => return Err("There is no session record in this worktree. Start one with: trellis session start".into()),
        Some((bytes, _)) => bytes.map_err(|why| format!("The session record can't be updated: {why}"))?,
    };
    let mut record = match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(map)) => map,
        _ => return Err("The session record can't be updated: it is not a JSON object. Start a new session.".into()),
    };
    match record.get("version").and_then(Value::as_u64) {
        Some(RECORD_VERSION) => {}
        _ => return Err(format!("The session record is not format version {RECORD_VERSION}. Start a new session.")),
    }
    record.insert("status".into(), json!(status));
    if let Some(task) = task {
        record.insert("task".into(), json!(required("task", task, 200)?));
    }
    write(&path, &record)?;
    Ok(json!({ "path": path, "record": record }))
}

/// Removes the session record of the worktree at `cwd`, if there is one.
pub fn end(cwd: &Path) -> Result<Value, String> {
    let path = record_path(cwd)?;
    let removed = match std::fs::remove_file(&path) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(format!("Could not remove {}: {e}", path.display())),
    };
    Ok(json!({ "path": path, "removed": removed }))
}

// ---- Claude Code hooks (`trellis hook claude-code`) --------------------------------

/// The agent name hooks installed by Trellis write.
pub const CLAUDE_CODE: &str = "claude-code";

/// A task line from what the user asked: the first line of the prompt.
/// Commands and replies too short to say what the work is ("yes", "go on")
/// are not a task.
fn prompt_task(prompt: &str) -> Option<String> {
    let line = prompt.lines().map(str::trim).find(|l| !l.is_empty())?;
    if line.starts_with('/') || line.starts_with('<') {
        return None;
    }
    let task = clean(line, 200);
    (task.chars().count() >= 16).then_some(task)
}

/// Keeps the session record of the worktree at `cwd` in step with a Claude
/// Code session, from the JSON one of its hooks hands over (`payload`) and
/// the `claude` process (`pid`):
///
/// * `SessionStart`: the session signs in, waiting for input.
/// * `UserPromptSubmit`: working, and the prompt's first line is the task.
/// * `Stop`: waiting for input.
/// * `SessionEnd`: the record goes, if it is this session's.
///
/// Any of them signs the session in when the record is missing or another
/// session's, so sessions that were already running show up at their next
/// prompt. Other events change nothing.
pub fn claude_hook(cwd: &Path, payload: &Value, pid: Option<u64>) -> Result<(), String> {
    let event = payload.get("hook_event_name").and_then(Value::as_str).ok_or("No hook_event_name")?;
    if !["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"].contains(&event) {
        return Ok(());
    }
    let id = clean(payload.get("session_id").and_then(Value::as_str).ok_or("No session_id")?, 100);
    if id.is_empty() || id.ends_with('…') {
        return Err("The session id is empty or too long".into());
    }
    let path = record_path(cwd)?;
    let existing = match read_bytes(&path) {
        Some((Ok(bytes), _)) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Object(map)) => Some(map),
            _ => None,
        },
        _ => None,
    };
    let text = |r: &Map<String, Value>, key: &str| r.get(key).and_then(Value::as_str).map(str::to_string);
    let mine = existing.filter(|r| {
        r.get("version").and_then(Value::as_u64) == Some(RECORD_VERSION)
            && text(r, "agent").as_deref() == Some(CLAUDE_CODE)
            && text(r, "session").as_deref() == Some(id.as_str())
    });
    if event == "SessionEnd" {
        // Another session's record (two agents in one worktree) stays.
        if mine.is_some() {
            let _ = std::fs::remove_file(&path);
        }
        return Ok(());
    }
    let fresh = mine.is_none();
    let mut record = mine.unwrap_or_else(|| {
        let mut record = Map::new();
        record.insert("version".into(), json!(RECORD_VERSION));
        record.insert("agent".into(), json!(CLAUDE_CODE));
        record.insert("session".into(), json!(id));
        record.insert("started".into(), json!(now()));
        record
    });
    // A resumed session is a new process: `started` goes with the process
    // id, which is how a reused id is told from the agent's.
    let pid = pid.filter(|p| (2..=i32::MAX as u64).contains(p));
    if let Some(pid) = pid {
        if record.get("pid").and_then(Value::as_u64) != Some(pid) {
            record.insert("pid".into(), json!(pid));
            record.insert("started".into(), json!(now()));
        }
    }
    match event {
        "UserPromptSubmit" => {
            record.insert("status".into(), json!("working"));
            if let Some(task) = payload.get("prompt").and_then(Value::as_str).and_then(prompt_task) {
                record.insert("task".into(), json!(task));
            }
        }
        // Compacting happens in the middle of work: the status stands.
        "SessionStart" if !fresh && payload.get("source").and_then(Value::as_str) == Some("compact") => {}
        _ => {
            record.insert("status".into(), json!("waiting"));
        }
    }
    write(&path, &record)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_are_checked_field_by_field() {
        let r = parse_record(r#"{"version":1,"agent":"claude-code","session":"abc","task":"Fix\nthe\u202e login  bug","started":1767225600,"pid":4242,"status":"working","extra":{"anything":true}}"#.as_bytes()).unwrap();
        assert_eq!(r.agent.as_deref(), Some("claude-code"));
        assert_eq!(r.task.as_deref(), Some("Fix the login bug"), "line breaks and bidi controls cleaned");
        assert_eq!((r.started, r.pid, r.status), (Some(1_767_225_600), Some(4242), Some("working")));
        assert!(r.problems.is_empty(), "unknown fields are ignored: {:?}", r.problems);

        // Bad fields are dropped and named; the rest is kept.
        let r = parse_record(br#"{"version":1,"agent":7,"pid":-1,"started":"yesterday","status":"sleeping","task":"ok"}"#).unwrap();
        assert_eq!((r.agent, r.pid, r.started, r.status), (None, None, None, None));
        assert_eq!(r.task.as_deref(), Some("ok"));
        assert_eq!(r.problems.len(), 4, "{:?}", r.problems);
        assert!(parse_record(br#"{"version":1,"pid":1,"status":"done"}"#).unwrap().pid.is_none(), "pid 1 is never an agent");
        assert_eq!(parse_record(br#"{"version":1,"started":1767225600123,"status":"done"}"#).unwrap().started, Some(1_767_225_600));

        assert!(parse_record(b"not json").is_err());
        assert!(parse_record(b"[1]").is_err());
        assert!(parse_record(br#"{"agent":"x","status":"working"}"#).is_err(), "version is required");
        assert!(parse_record(br#"{"version":2,"status":"working"}"#).unwrap_err().contains("version 2"));

        let long = "x".repeat(500);
        assert_eq!(clean(&long, 200).chars().count(), 201);
        assert_eq!(clean("  a \t\u{0}b\u{2066}c  ", 10), "a bc");
    }

}
