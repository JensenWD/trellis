//! Connecting Claude Code: six hooks in the user's Claude Code settings
//! that run `<trellis> hook claude-code`, so every session signs in to the
//! worktree it works in (see [`claude_hook`]).
//!
//! The settings file is the user's. It is only ever changed when asked, and
//! then: nothing but Trellis's own hooks is touched, every other key stays
//! where it was, a file that is not what Claude Code documents is refused
//! rather than rewritten, the previous file is kept as a backup, and the
//! new one is written through a temporary file renamed over it.

use crate::session;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// The agent name the hooks write.
pub const CLAUDE_CODE: &str = "claude-code";
/// The Claude Code events Trellis hooks and handles, in the order they are
/// written. `Notification` is how Claude Code says it waits for a permission
/// (or has sat idle after an interrupt); `PostToolUse` says it got going again.
pub const EVENTS: [&str; 6] = ["SessionStart", "UserPromptSubmit", "Notification", "PostToolUse", "Stop", "SessionEnd"];
/// The previous settings file, kept next to it on every change.
pub const BACKUP_SUFFIX: &str = ".trellis-backup";
/// More than any hook input Trellis reads a task from.
const HOOK_INPUT_MAX: u64 = 8 * 1024 * 1024;

static PROGRAM: OnceLock<PathBuf> = OnceLock::new();

/// Tells the core which program the hooks should run: the desktop app's own
/// binary, or the `trellis` tool. Both answer `hook claude-code`. Set once,
/// at startup.
pub fn set_hook_program(program: PathBuf) {
    let _ = PROGRAM.set(program);
}

// ---- the hook (`<trellis> hook claude-code [--pid <n>]`) ---------------------------

/// Handles `hook …` for the app and the `trellis` tool alike, given the
/// program's arguments: true when that is what they asked for (the caller
/// then exits). Reads the hook's JSON from standard input and updates the
/// session record of the worktree the process is in. It prints nothing and
/// never fails: Claude Code adds a hook's output to the conversation and
/// reports its errors, and a session record is worth neither.
pub fn run_hook(args: &[String]) -> bool {
    if args.first().map(String::as_str) != Some("hook") {
        return false;
    }
    if args.get(1).map(String::as_str) != Some(CLAUDE_CODE) {
        return true;
    }
    let pid = args
        .iter()
        .position(|a| a == "--pid")
        .and_then(|i| args.get(i + 1))
        .and_then(|text| text.parse::<u64>().ok());
    let mut input = Vec::new();
    if std::io::stdin().take(HOOK_INPUT_MAX).read_to_end(&mut input).is_err() {
        return true;
    }
    if let (Ok(cwd), Ok(payload)) = (std::env::current_dir(), serde_json::from_slice::<Value>(&input)) {
        let _ = claude_hook(&cwd, &payload, pid);
    }
    true
}

/// A task line from what the user asked: the first line of the prompt.
/// Commands and replies too short to say what the work is ("yes", "go on")
/// are not a task.
fn prompt_task(prompt: &str) -> Option<String> {
    let line = prompt.lines().map(str::trim).find(|l| !l.is_empty())?;
    if line.starts_with('/') || line.starts_with('<') {
        return None;
    }
    let task = session::clean(line, 200);
    (task.chars().count() >= 16).then_some(task)
}

/// Keeps the session record of the worktree at `cwd` in step with a Claude
/// Code session, from the JSON one of its hooks hands over (`payload`) and
/// the `claude` process (`pid`):
///
/// * `SessionStart`: the session signs in, waiting for its first question
///   (`prompted` false: nobody is waiting on it yet).
/// * `UserPromptSubmit`: working, and the prompt's first line is the task.
/// * `Notification`: waiting for input (a permission to grant, or idle after
///   an interrupt), except the one saying a login worked.
/// * `PostToolUse`: working again, after waiting (a permission was granted);
///   otherwise nothing is written, since it comes after every tool.
/// * `Stop`: waiting for input.
/// * `SessionEnd`: finished (`done`, ended now), if the record is this session's.
///
/// Any of them signs the session in when the record is missing or another
/// session's. Other events change nothing.
pub fn claude_hook(cwd: &Path, payload: &Value, pid: Option<u64>) -> Result<(), String> {
    let field = |name: &str| payload.get(name).and_then(Value::as_str);
    let event = field("hook_event_name").ok_or("No hook_event_name")?;
    if !EVENTS.contains(&event) {
        return Ok(());
    }
    let id = session::session_id(field("session_id").ok_or("No session_id")?)?;
    let path = session::record_path(cwd)?;
    // A record that is unreadable, or another agent's or session's, is replaced.
    let mine = session::load(&path).ok().flatten().filter(|r| {
        let text = |key: &str| r.get(key).and_then(Value::as_str);
        text("agent") == Some(CLAUDE_CODE) && text("session") == Some(id.as_str())
    });
    if event == "SessionEnd" {
        // Finished, as `trellis session end` does: what it left is ready to
        // review. Another session's record (two agents in one worktree) stays.
        let Some(mut record) = mine else { return Ok(()) };
        session::finish(&mut record);
        return session::write(&path, &record);
    }
    let fresh = mine.is_none();
    let status = mine.as_ref().and_then(|r| r.get("status")).and_then(Value::as_str).map(str::to_string);
    match event {
        // After every tool: only news when it was waiting.
        "PostToolUse" if !fresh && status.as_deref() != Some("waiting") => return Ok(()),
        "Notification" if field("notification_type") == Some("auth_success") => return Ok(()),
        _ => {}
    }
    let mut record = mine.unwrap_or_else(|| session::new_record(CLAUDE_CODE, &id));
    session::reopen(&mut record);
    // A resumed session is a new process: `started` goes with the process
    // id, which is how a reused id is told from the agent's.
    if let Some(pid) = pid.filter(|p| session::valid_pid(*p)) {
        if record.get("pid").and_then(Value::as_u64) != Some(pid) {
            record.insert("pid".into(), json!(pid));
            record.insert("started".into(), json!(session::now()));
        }
    }
    match event {
        "UserPromptSubmit" => {
            record.insert("status".into(), json!("working"));
            record.insert("prompted".into(), json!(true));
            if let Some(task) = field("prompt").and_then(prompt_task) {
                record.insert("task".into(), json!(task));
            }
        }
        "PostToolUse" => {
            record.insert("status".into(), json!("working"));
        }
        // Compacting happens in the middle of work: the status stands.
        "SessionStart" if !fresh && field("source") == Some("compact") => {}
        _ => {
            record.insert("status".into(), json!("waiting"));
            // A session that signs in has been asked nothing yet; one already
            // signed in keeps what it had.
            if fresh && event == "SessionStart" {
                record.insert("prompted".into(), json!(false));
            }
        }
    }
    session::write(&path, &record)
}

// ---- the settings file ------------------------------------------------------------

/// Claude Code's user settings: `$CLAUDE_CONFIG_DIR/settings.json`, else
/// `~/.claude/settings.json`.
pub fn settings_path() -> Result<PathBuf, String> {
    let env = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    let dir = match env("CLAUDE_CONFIG_DIR") {
        Some(dir) => dir,
        None => env("HOME").or_else(|| env("USERPROFILE")).ok_or("Could not find your home folder")?.join(".claude"),
    };
    Ok(dir.join("settings.json"))
}

/// The hook command for `program`. `$PPID` is the `claude` process, which
/// lives for the whole session. Silent and never failing, whatever happens
/// to the program later.
fn hook_command(program: &Path) -> Result<String, String> {
    let text = program.to_str().ok_or("The path of Trellis is not valid text")?;
    if text.contains('\'') || text.chars().any(char::is_control) {
        return Err(format!("Trellis can't be connected from {text}: the path has an apostrophe or a control character in it"));
    }
    Ok(format!("'{text}' hook claude-code --pid \"$PPID\" >/dev/null 2>&1 || true"))
}

/// One of Trellis's hooks, as found in a settings file.
struct Found {
    /// The program it runs.
    program: String,
    /// `trellis hook …`; false for the `trellis session …` hooks older
    /// instructions had people write by hand.
    current: bool,
}

/// Recognises a hook command as Trellis's: the program is `trellis` or
/// `trellis-app` (quoted or not) and what follows is what Trellis writes
/// (`hook claude-code`) or once documented (`session start|update|end`).
fn trellis_hook(command: &str) -> Option<Found> {
    let command = command.trim_start();
    let (program, rest) = match command.chars().next()? {
        quote @ ('\'' | '"') => {
            let end = command[1..].find(quote)? + 1;
            (&command[1..end], &command[end + 1..])
        }
        _ => {
            let end = command.find(char::is_whitespace).unwrap_or(command.len());
            (&command[..end], &command[end..])
        }
    };
    let name = Path::new(program).file_name()?.to_str()?;
    if !["trellis", "trellis-app"].contains(&name) {
        return None;
    }
    let mut words = rest.split_whitespace();
    let current = match (words.next()?, words.next()?) {
        ("hook", CLAUDE_CODE) => true,
        ("session", "start" | "update" | "end") => false,
        _ => return None,
    };
    Some(Found { program: program.to_string(), current })
}

fn command_of(hook: &Value) -> Option<&str> {
    hook.get("command").and_then(Value::as_str)
}

/// The settings in `path`: an empty object when there is no file, an error
/// when it is not a JSON object.
fn read_settings(path: &Path) -> Result<Map<String, Value>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(e) => return Err(format!("Could not read {}: {e}", path.display())),
    };
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(format!("{} is not a JSON object, so Trellis leaves it alone", path.display())),
        Err(e) => Err(format!("{} is not valid JSON ({e}), so Trellis leaves it alone", path.display())),
    }
}

/// The `hooks` object of the settings, if any; an error when it is not an
/// object of event → list, the shape Trellis knows how to edit.
fn hooks_of(settings: &Map<String, Value>) -> Result<Option<&Map<String, Value>>, String> {
    let hooks = match settings.get("hooks") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(hooks)) => hooks,
        Some(_) => return Err("\"hooks\" in the settings is not an object, so Trellis leaves the file alone".into()),
    };
    for (event, groups) in hooks {
        if !groups.is_array() {
            return Err(format!("\"hooks.{event}\" in the settings is not a list, so Trellis leaves the file alone"));
        }
    }
    Ok(Some(hooks))
}

/// Every Trellis hook in the settings, with the event it is under.
fn found(settings: &Map<String, Value>) -> Result<Vec<(String, Found)>, String> {
    let mut list = Vec::new();
    for (event, groups) in hooks_of(settings)?.into_iter().flatten() {
        for group in groups.as_array().into_iter().flatten() {
            for hook in group.get("hooks").and_then(Value::as_array).into_iter().flatten() {
                if let Some(f) = command_of(hook).and_then(trellis_hook) {
                    list.push((event.clone(), f));
                }
            }
        }
    }
    Ok(list)
}

/// Takes every Trellis hook out of the settings, and with it the groups that
/// leaves empty. With `tidy`, the events and the `hooks` object that leaves
/// empty go too (connecting is about to fill them again, where they are).
/// Nothing that was empty before is removed, and nothing changes place.
fn strip(settings: &mut Map<String, Value>, tidy: bool) -> Result<(), String> {
    hooks_of(settings)?;
    let Some(Value::Object(hooks)) = settings.get_mut("hooks") else {
        return Ok(());
    };
    let mut emptied: Vec<String> = Vec::new();
    for (event, groups) in hooks.iter_mut() {
        let Value::Array(groups) = groups else { continue };
        let mut touched = false;
        groups.retain_mut(|group| {
            let Some(Value::Array(list)) = group.get_mut("hooks") else {
                return true;
            };
            let before = list.len();
            list.retain(|hook| command_of(hook).and_then(trellis_hook).is_none());
            touched |= list.len() != before;
            list.len() == before || !list.is_empty()
        });
        if touched && groups.is_empty() {
            emptied.push(event.clone());
        }
    }
    if !tidy {
        return Ok(());
    }
    // shift_remove: the keys after a removed one keep their order.
    for event in &emptied {
        hooks.shift_remove(event);
    }
    if !emptied.is_empty() && hooks.is_empty() {
        settings.shift_remove("hooks");
    }
    Ok(())
}

/// Writes the settings: the file it replaces is first copied to a backup
/// next to it, and the new one is renamed into place with the old one's
/// permissions. A link is followed, so the file it points to is the one
/// replaced, never the link.
fn write_settings(path: &Path, settings: &Map<String, Value>) -> Result<(), String> {
    let path = target(path)?;
    let dir = path.parent().ok_or("The settings file has no folder")?;
    let fail = |what: &str, e: std::io::Error| format!("Could not {what} {}: {e}", path.display());
    std::fs::create_dir_all(dir).map_err(|e| fail("make the folder of", e))?;
    let name = path.file_name().and_then(|n| n.to_str()).ok_or("The settings file has no name")?;
    let previous = std::fs::metadata(&path).ok();
    if previous.is_some() {
        std::fs::copy(&path, dir.join(format!("{name}{BACKUP_SUFFIX}"))).map_err(|e| fail("back up", e))?;
    }
    let mut text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    text.push('\n');
    let tmp = dir.join(format!("{name}.trellis-{}.tmp", std::process::id()));
    crate::write_atomic(&path, &tmp, text.as_bytes(), previous.map(|m| m.permissions())).map_err(|e| fail("write", e))
}

/// The file `path` names: where a link points, or `path` itself (which may
/// not exist yet). A link to nothing is refused rather than replaced by a file.
fn target(path: &Path) -> Result<PathBuf, String> {
    match std::fs::canonicalize(path) {
        Ok(real) => Ok(real),
        Err(_) if std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) => {
            Err(format!("{} is a link to a file that isn't there, so Trellis leaves it alone", path.display()))
        }
        Err(_) => Ok(path.to_path_buf()),
    }
}

/// Whether `program` can be run: a path to a file, or a bare name found on `PATH`.
fn runnable(program: &str) -> bool {
    runnable_on(program, std::env::var_os("PATH"))
}

fn runnable_on(program: &str, path: Option<std::ffi::OsString>) -> bool {
    if program.contains('/') {
        return Path::new(program).is_file();
    }
    path.is_some_and(|dirs| std::env::split_paths(&dirs).any(|d| d.join(program).is_file()))
}

// ---- status, connect, disconnect -----------------------------------------------------

/// Whether Claude Code is connected, for the workspace list.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    /// `connected`: all of Trellis's hooks are there and the program they run
    /// exists. `outdated`: some Trellis hooks are there, but not those (an
    /// older form, a few missing, or their program is gone): connecting
    /// again repairs it. `none`: no Trellis hooks.
    pub state: &'static str,
    /// The settings file the hooks are in, or would go in.
    pub settings: String,
    /// Where connecting keeps the previous settings file.
    pub backup: String,
    /// Why connecting can't work, when it can't: the settings can't be read
    /// or edited, or this build has nothing for the hooks to run.
    pub problem: Option<String>,
}

const NO_PROGRAM: &str = "This build of Trellis has nothing for the hooks to run. Build the trellis tool (cargo build -p trellis-cli) and start Trellis again.";

/// The state the hooks in `settings` add up to.
fn state_of(settings: &Map<String, Value>) -> Result<&'static str, String> {
    let hooks = found(settings)?;
    if hooks.is_empty() {
        return Ok("none");
    }
    let complete = EVENTS.iter().all(|event| hooks.iter().any(|(e, f)| e == event && f.current && runnable(&f.program)));
    let stray = hooks.iter().any(|(e, f)| !f.current || !EVENTS.contains(&e.as_str()));
    Ok(if complete && !stray { "connected" } else { "outdated" })
}

fn setup(path: &Path, state: Result<&'static str, String>) -> Setup {
    let settings = path.to_string_lossy().into_owned();
    let (state, problem) = match state {
        Ok(state) => (state, None),
        Err(why) => ("none", Some(why)),
    };
    // The backup is kept next to the file a link points to.
    let real = target(path).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| settings.clone());
    Setup { state, backup: format!("{real}{BACKUP_SUFFIX}"), settings, problem }
}

pub fn status_at(path: &Path) -> Setup {
    setup(path, read_settings(path).and_then(|s| state_of(&s)))
}

/// Puts Trellis's four hooks in the settings at `path`, running `program`,
/// in place of any Trellis hooks already there. Changes nothing when they
/// are there already.
pub fn connect_at(path: &Path, program: &Path) -> Result<Setup, String> {
    if cfg!(windows) {
        return Err("Connecting Claude Code is not supported on Windows yet.".into());
    }
    if !program.is_file() {
        return Err(format!("{} is not there to run", program.display()));
    }
    let command = hook_command(program)?;
    let before = read_settings(path)?;
    // Already there, running this program: nothing to change (rewriting
    // would only move them, and replace the backup).
    let program_text = program.to_string_lossy();
    if state_of(&before)? == "connected" && found(&before)?.iter().all(|(_, f)| f.program == program_text) {
        return Ok(setup(path, Ok("connected")));
    }
    let mut settings = before.clone();
    // Checks the shape, and leaves emptied events where they are to be refilled.
    strip(&mut settings, false)?;
    let hooks = settings.entry("hooks").or_insert(Value::Null);
    if hooks.is_null() {
        *hooks = json!({});
    }
    for event in EVENTS {
        // The timeout (seconds) keeps a stuck disk from holding a session up.
        let group = json!({ "hooks": [{ "type": "command", "command": command, "timeout": 5 }] });
        if let Some(groups) = hooks.as_object_mut().and_then(|h| h.entry(event).or_insert_with(|| json!([])).as_array_mut()) {
            groups.push(group);
        }
    }
    if settings != before {
        write_settings(path, &settings)?;
    }
    Ok(setup(path, state_of(&settings)))
}

/// Takes Trellis's hooks out of the settings at `path`.
pub fn disconnect_at(path: &Path) -> Result<Setup, String> {
    let before = read_settings(path)?;
    let mut settings = before.clone();
    strip(&mut settings, true)?;
    if settings != before {
        write_settings(path, &settings)?;
    }
    Ok(setup(path, state_of(&settings)))
}

pub fn status() -> Setup {
    let mut status = match settings_path() {
        Ok(path) => status_at(&path),
        Err(why) => return Setup { state: "none", settings: String::new(), backup: String::new(), problem: Some(why) },
    };
    if status.problem.is_none() && PROGRAM.get().is_none() {
        status.problem = Some(NO_PROGRAM.into());
    }
    status
}

pub fn connect() -> Result<Setup, String> {
    connect_at(&settings_path()?, PROGRAM.get().ok_or(NO_PROGRAM)?)
}

pub fn disconnect() -> Result<Setup, String> {
    disconnect_at(&settings_path()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_trellis_hooks_are_recognised() {
        let hook = |c: &str| trellis_hook(c).map(|f| (f.program, f.current));
        assert_eq!(hook("'/Apps/My Trellis.app/Contents/MacOS/trellis-app' hook claude-code --pid \"$PPID\" >/dev/null 2>&1 || true"), Some(("/Apps/My Trellis.app/Contents/MacOS/trellis-app".into(), true)));
        assert_eq!(hook("trellis hook claude-code"), Some(("trellis".into(), true)));
        assert_eq!(hook("/Users/me/.cargo/bin/trellis session update --status waiting >/dev/null 2>&1 || true"), Some(("/Users/me/.cargo/bin/trellis".into(), false)));
        assert_eq!(hook("\"/opt/trellis\" session end"), Some(("/opt/trellis".into(), false)));
        for other in ["", "trellis", "trellis hook", "trellis hook other-agent", "trellis session list", "trellis status --json", "/bin/trellis-sync hook claude-code", "echo trellis hook claude-code", "'unterminated hook claude-code", "npx trellis-lint session end"] {
            assert!(hook(other).is_none(), "{other:?}");
        }
    }

    #[test]
    fn a_bare_program_name_is_looked_for_on_path() {
        let dir = std::env::temp_dir().join(format!("trellis-runnable-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("trellis"), "").unwrap();
        let on = |path: &Path| runnable_on("trellis", Some(path.as_os_str().to_owned()));
        assert!(on(&dir), "found on PATH");
        assert!(!on(&dir.join("nowhere")));
        assert!(!runnable_on("trellis", None));
        assert!(runnable_on(dir.join("trellis").to_str().unwrap(), None), "a path is checked as it is");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_path_that_can_not_be_quoted_is_refused() {
        assert!(hook_command(Path::new("/Users/o'neil/trellis")).is_err());
        assert_eq!(hook_command(Path::new("/a b/trellis")).unwrap(), "'/a b/trellis' hook claude-code --pid \"$PPID\" >/dev/null 2>&1 || true");
    }
}
