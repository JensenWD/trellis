//! Connecting Claude Code: four hooks in the user's Claude Code settings
//! that run `<trellis> hook claude-code`, so every session signs in to the
//! worktree it works in (see [`crate::session::claude_hook`]).
//!
//! The settings file is the user's. It is only ever changed when asked, and
//! then: nothing but Trellis's own hooks is touched, every other key stays
//! where it was, a file that is not what Claude Code documents is refused
//! rather than rewritten, the previous file is kept as a backup, and the
//! new one is written through a temporary file renamed over it.

use crate::session;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// The events Trellis hooks, in the order they are written.
pub const EVENTS: [&str; 4] = ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"];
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

/// `hook claude-code [--pid <n>]`, for the app and the `trellis` tool alike:
/// reads the hook's JSON from standard input and updates the session record
/// of the worktree at `cwd`. It prints nothing and never fails: Claude Code
/// adds a hook's output to the conversation and reports its errors, and a
/// session record is worth neither.
pub fn run_hook(args: &[String], cwd: &Path) {
    if args.first().map(String::as_str) != Some(session::CLAUDE_CODE) {
        return;
    }
    let pid = args
        .iter()
        .position(|a| a == "--pid")
        .and_then(|i| args.get(i + 1))
        .and_then(|text| text.parse::<u64>().ok());
    let mut input = Vec::new();
    if std::io::stdin().take(HOOK_INPUT_MAX).read_to_end(&mut input).is_err() {
        return;
    }
    if let Ok(payload) = serde_json::from_slice::<Value>(&input) {
        let _ = session::claude_hook(cwd, &payload, pid);
    }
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
/// `trellis-app` (quoted or not) and its first argument `hook` or `session`.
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
    if !["trellis", "trellis-app", "trellis.exe", "trellis-app.exe"].contains(&name) {
        return None;
    }
    let word = rest.split_whitespace().next()?;
    match word {
        "hook" => Some(Found { program: program.to_string(), current: true }),
        "session" => Some(Found { program: program.to_string(), current: false }),
        _ => None,
    }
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
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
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
    let _ = std::fs::remove_file(&tmp);
    let result = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut file| {
            if let Some(meta) = &previous {
                file.set_permissions(meta.permissions())?;
            }
            file.write_all(text.as_bytes())?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&tmp, &path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| fail("write", e))
}

// ---- status, connect, disconnect -----------------------------------------------------

/// Whether Claude Code is connected, for the workspace list.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    /// `connected`: all four hooks are there and the program they run
    /// exists. `outdated`: some Trellis hooks are there, but not those (an
    /// older form, a few missing, or their program is gone): connecting
    /// again repairs it. `none`: no Trellis hooks.
    pub state: &'static str,
    /// The settings file the hooks are in, or would go in.
    pub settings: String,
    /// Where connecting keeps the previous settings file.
    pub backup: String,
    /// The program a new connection would run; `None` when this build can't connect.
    pub program: Option<String>,
    /// Why the settings can't be read or edited, when they can't.
    pub problem: Option<String>,
}

fn is_file(program: &str) -> bool {
    std::fs::metadata(program).is_ok_and(|m| m.is_file())
}

/// The state the hooks in `settings` add up to.
fn state_of(settings: &Map<String, Value>) -> Result<&'static str, String> {
    let hooks = found(settings)?;
    if hooks.is_empty() {
        return Ok("none");
    }
    let complete = EVENTS.iter().all(|event| hooks.iter().any(|(e, f)| e == event && f.current && is_file(&f.program)));
    let stray = hooks.iter().any(|(e, f)| !f.current || !EVENTS.contains(&e.as_str()));
    Ok(if complete && !stray { "connected" } else { "outdated" })
}

pub fn status_at(path: &Path, program: Option<&Path>) -> Setup {
    let (state, problem) = match read_settings(path).and_then(|s| state_of(&s)) {
        Ok(state) => (state, None),
        Err(why) => ("none", Some(why)),
    };
    let shown = path.to_string_lossy().into_owned();
    Setup {
        state,
        backup: format!("{shown}{BACKUP_SUFFIX}"),
        settings: shown,
        program: program.map(|p| p.to_string_lossy().into_owned()),
        problem,
    }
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
    let mut settings = before.clone();
    strip(&mut settings, false)?;
    let hooks = settings.entry("hooks").or_insert_with(|| json!({}));
    let Value::Object(hooks) = hooks else {
        return Err("\"hooks\" in the settings is not an object, so Trellis leaves the file alone".into());
    };
    for event in EVENTS {
        let Value::Array(groups) = hooks.entry(event).or_insert_with(|| json!([])) else {
            return Err(format!("\"hooks.{event}\" in the settings is not a list, so Trellis leaves the file alone"));
        };
        // The timeout (seconds) keeps a stuck disk from holding a session up.
        groups.push(json!({ "hooks": [{ "type": "command", "command": command, "timeout": 5 }] }));
    }
    if settings != before {
        write_settings(path, &settings)?;
    }
    Ok(status_at(path, Some(program)))
}

/// Takes Trellis's hooks out of the settings at `path`.
pub fn disconnect_at(path: &Path, program: Option<&Path>) -> Result<Setup, String> {
    let before = read_settings(path)?;
    let mut settings = before.clone();
    strip(&mut settings, true)?;
    if settings != before {
        write_settings(path, &settings)?;
    }
    Ok(status_at(path, program))
}

pub fn status() -> Setup {
    match settings_path() {
        Ok(path) => status_at(&path, PROGRAM.get().map(PathBuf::as_path)),
        Err(why) => Setup { state: "none", settings: String::new(), backup: String::new(), program: None, problem: Some(why) },
    }
}

pub fn connect() -> Result<Setup, String> {
    let program = PROGRAM.get().ok_or("This build of Trellis has nothing for the hooks to run. Build the trellis tool (cargo build -p trellis-cli) and start Trellis again.")?;
    connect_at(&settings_path()?, program)
}

pub fn disconnect() -> Result<Setup, String> {
    disconnect_at(&settings_path()?, PROGRAM.get().map(PathBuf::as_path))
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
        for other in ["", "trellis", "trellis status --json", "/bin/trellis-sync hook x", "echo trellis hook claude-code", "'unterminated hook", "npx trellis-lint session"] {
            assert!(hook(other).is_none(), "{other:?}");
        }
    }

    #[test]
    fn a_path_that_can_not_be_quoted_is_refused() {
        assert!(hook_command(Path::new("/Users/o'neil/trellis")).is_err());
        assert_eq!(hook_command(Path::new("/a b/trellis")).unwrap(), "'/a b/trellis' hook claude-code --pid \"$PPID\" >/dev/null 2>&1 || true");
    }
}
