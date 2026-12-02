//! The agent session record: one small JSON file in a worktree's own git
//! directory saying which agent works there, on what, and how it is doing.
//! The format is a public contract (see docs/guide.md): the app reads it for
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
use std::io::Read;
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
    /// When the session ended (`trellis session end`): its work waits for review.
    pub ended: Option<i64>,
    /// When someone marked its work as reviewed (Trellis does, on request).
    pub reviewed: Option<i64>,
    /// `false` while nothing has been asked in the session yet (a hook
    /// writes it); absent counts as asked.
    pub prompted: Option<bool>,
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
    let mut time = |key: &str| match obj.get(key) {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_f64().filter(|n| n.is_finite() && *n > 0.0) {
            // Milliseconds, as `Date.now()` gives them.
            Some(n) if n > 1e11 => Some((n / 1000.0) as i64),
            Some(n) => Some(n as i64),
            None => {
                problems.push(format!("\"{key}\" is not a time in seconds"));
                None
            }
        },
    };
    r.started = time("started");
    r.ended = time("ended");
    r.reviewed = time("reviewed");
    r.prompted = match obj.get("prompted") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => {
            problems.push("\"prompted\" is not true or false".into());
            None
        }
    };
    r.pid = match obj.get("pid") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_u64().filter(|n| valid_pid(*n)) {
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
    // At a worktree's root (where agents run) no git process is needed.
    let repo = match read::locate(cwd) {
        Some(repo) => repo,
        None => read::resolve(cwd)?,
    };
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

/// A process id an agent can have: 0 and 1 never are, and anything past
/// `i32::MAX` is not a process id (negative numbers name process groups).
pub fn valid_pid(pid: u64) -> bool {
    (2..=i32::MAX as u64).contains(&pid)
}

/// A session id as records hold it: cleaned, not empty, at most 100 characters.
pub fn session_id(id: &str) -> Result<String, String> {
    let id = required("session", id, 100)?;
    if id.ends_with('…') {
        return Err("--session is longer than 100 characters".into());
    }
    Ok(id)
}

/// A new record for `agent`'s `session`, started now. The caller adds the rest.
pub fn new_record(agent: &str, session: &str) -> Map<String, Value> {
    let mut record = Map::new();
    record.insert("version".into(), json!(RECORD_VERSION));
    record.insert("agent".into(), json!(agent));
    record.insert("session".into(), json!(session));
    record.insert("started".into(), json!(now()));
    record
}

/// Writes `record` to `path` through a temporary file next to it, renamed
/// over it: a reader sees the old record or the new one, never half of one.
pub fn write(path: &Path, record: &Map<String, Value>) -> Result<(), String> {
    // Named like the record plus a suffix, which the app's file watcher
    // ignores along with the record itself.
    let tmp = path.with_file_name(format!("{RECORD_FILE}.{}.tmp", std::process::id()));
    let mut text = serde_json::to_string_pretty(record).map_err(|e| e.to_string())?;
    text.push('\n');
    crate::write_atomic(path, &tmp, text.as_bytes(), None).map_err(|e| format!("Could not write {}: {e}", path.display()))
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
        Some(id) => session_id(id)?,
        None => format!("trellis-{:x}-{:x}", now(), std::process::id()),
    };
    let pid = match s.pid {
        Some(pid) if valid_pid(pid) => Some(pid),
        Some(_) => return Err("--pid is not a process id".into()),
        None => None,
    };
    let mut record = new_record(&agent, &session);
    record.insert("task".into(), json!(task));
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
    let mut record = load(&path)
        .map_err(|why| format!("The session record can't be updated: {why}"))?
        .ok_or("There is no session record in this worktree. Start one with: trellis session start")?;
    // A review mark is for the work as it stood: any change of status ends it.
    if record.get("status").and_then(Value::as_str) != Some(status) {
        record.remove("reviewed");
    }
    record.insert("status".into(), json!(status));
    if let Some(task) = task {
        record.insert("task".into(), json!(required("task", task, 200)?));
    }
    if status == "working" || status == "waiting" {
        reopen(&mut record);
    }
    write(&path, &record)?;
    Ok(json!({ "path": path, "record": record }))
}

/// The record at `path` as a JSON object of format version 1, to change and
/// write back; `None` when there is none, and why not when it can't be used.
pub fn load(path: &Path) -> Result<Option<Map<String, Value>>, String> {
    let bytes = match read_bytes(path) {
        None => return Ok(None),
        Some((bytes, _)) => bytes?,
    };
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(map)) if map.get("version").and_then(Value::as_u64) == Some(RECORD_VERSION) => Ok(Some(map)),
        Ok(Value::Object(_)) => Err(format!("it is not format version {RECORD_VERSION}")),
        _ => Err("it is not a JSON object".into()),
    }
}

/// Back at work: whatever was finished or reviewed before isn't any more.
pub fn reopen(record: &mut Map<String, Value>) {
    record.remove("ended");
    record.remove("reviewed");
}

/// Marks `record` as a session that has ended: status `done` (unless it
/// failed) and `ended` now. One that had already said it was done or failed
/// keeps its review mark: nothing happened since the mark was made.
pub fn finish(record: &mut Map<String, Value>) {
    let status = record.get("status").and_then(Value::as_str);
    if !matches!(status, Some("done" | "failed")) {
        record.insert("status".into(), json!("done"));
        record.remove("reviewed");
    }
    record.insert("ended".into(), json!(now()));
}

/// Ends the session in the worktree at `cwd`, keeping its record: status
/// `done` (unless it failed) and `ended` now, so the work it left shows as
/// ready to review until it is merged, discarded or marked reviewed. A
/// record that can't be read is removed instead.
pub fn end(cwd: &Path) -> Result<Value, String> {
    let path = record_path(cwd)?;
    let mut record = match load(&path) {
        Ok(Some(record)) => record,
        Ok(None) => return Ok(json!({ "path": path, "record": null, "removed": false })),
        Err(_) => {
            remove(&path)?;
            return Ok(json!({ "path": path, "record": null, "removed": true }));
        }
    };
    finish(&mut record);
    write(&path, &record)?;
    Ok(json!({ "path": path, "record": record }))
}

/// Ends session `id` in the worktree at `cwd` as `end` does, if the record is
/// still its: finished, or `failed` when `ok` is false. For `trellis run`,
/// once the program it ran has exited.
pub fn end_session(cwd: &Path, id: &str, ok: bool) -> Result<(), String> {
    let path = record_path(cwd)?;
    let Some(mut record) = load(&path)? else { return Ok(()) };
    if record.get("session").and_then(Value::as_str) != Some(id) {
        return Ok(());
    }
    if !ok {
        record.insert("status".into(), json!("failed"));
        record.remove("reviewed");
    }
    finish(&mut record);
    write(&path, &record)
}

fn remove(path: &Path) -> Result<bool, String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("Could not remove {}: {e}", path.display())),
    }
}

/// Removes the session record of the worktree at `cwd`, if there is one.
pub fn clear(cwd: &Path) -> Result<Value, String> {
    let path = record_path(cwd)?;
    let removed = remove(&path)?;
    Ok(json!({ "path": path, "removed": removed }))
}

/// Marks (or unmarks) the work of the session recorded in `admin` (a
/// worktree's git directory) as reviewed. A record that can't be read is
/// removed when marking: there is nothing left in it to review.
pub fn set_reviewed(admin: &Path, reviewed: bool) -> Result<(), String> {
    let path = admin.join(RECORD_FILE);
    let mut record = match load(&path) {
        Ok(Some(record)) => record,
        Ok(None) => return Err("This workspace has no agent session record".into()),
        Err(_) if reviewed => return remove(&path).map(drop),
        Err(why) => return Err(format!("The session record can't be changed: {why}")),
    };
    if reviewed {
        record.insert("reviewed".into(), json!(now()));
    } else {
        record.remove("reviewed");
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

        let r = parse_record(br#"{"version":1,"status":"done","ended":1767225700,"reviewed":"soon"}"#).unwrap();
        assert_eq!((r.ended, r.reviewed), (Some(1_767_225_700), None));
        assert_eq!(r.problems, vec!["\"reviewed\" is not a time in seconds".to_string()]);

        let long = "x".repeat(500);
        assert_eq!(clean(&long, 200).chars().count(), 201);
        assert_eq!(clean("  a \t\u{0}b\u{2066}c  ", 10), "a bc");
    }

}
