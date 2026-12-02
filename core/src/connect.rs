//! Connecting coding agents: Trellis's hooks in an agent's own settings run
//! `<trellis> hook <agent> …`, so every session signs in to the worktree it
//! works in (see [`agent_hook`]). [`AGENTS`] lists the agents Trellis knows
//! how to connect; any other agent writes the record itself
//! (`trellis session …`) or runs under `trellis run`.
//!
//! The settings are the user's. They are only ever changed when asked, and
//! then: nothing but Trellis's own hooks is touched, every other key stays
//! where it was, a file that is not in the shape the agent documents is
//! refused rather than rewritten, the previous file is kept as a backup, and
//! the new one is written through a temporary file renamed over it. An agent
//! that reads a folder of hook files (Copilot CLI) gets a file of Trellis's
//! own instead.

use crate::{session, workspaces};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// What one of an agent's hook events says about its session.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Meaning {
    /// The session starts or resumes: it signs in, with nothing asked yet.
    Start,
    /// The user asked something: working, and the prompt's first line is the task.
    Prompt,
    /// It waits for the user: its turn ended, or it asks for a permission.
    Waiting,
    /// A tool ran: working again, if it was waiting (a permission was granted).
    Resumed,
    /// The session is over: finished, its work ready to review.
    End,
}

use Meaning::*;

/// Which notifications mean the agent waits for the user, for an event that
/// says what kind of notification it is.
pub enum Notices {
    AllBut(&'static [&'static str]),
    Only(&'static [&'static str]),
}

/// Where an agent keeps the hooks it runs.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Layout {
    /// Among the user's own, in a settings file Trellis edits:
    /// `{"hooks": {"<event>": [{"hooks": [{"type": "command", "command": …}]}]}}`.
    Shared,
    /// A file of Trellis's own, in a folder of hook files the agent reads:
    /// `{"version": 1, "hooks": {"<event>": [{"type": "command", "bash": …}]}}`.
    Own,
}

/// Where an agent's configuration folder is.
pub enum Home {
    /// `$<var>`, else `~/<folder>`.
    Folder { var: &'static str, folder: &'static str },
    /// `<folder>` in `$<var>`, else in the home folder.
    Under { var: &'static str, folder: &'static str },
}

/// An agent Trellis can connect.
pub struct Agent {
    /// Its name in session records, and in its hook command: `hook <id>`.
    pub id: &'static str,
    /// What it is called on screen.
    pub name: &'static str,
    home: Home,
    /// The file the hooks go in, in its configuration folder.
    file: &'static str,
    pub layout: Layout,
    /// The events Trellis hooks, in the order they are written, and what each means.
    pub events: &'static [(&'static str, Meaning)],
    /// Written with each hook: the key, and how long the agent may let it run
    /// in that key's unit. Long enough for a slow disk, short enough that a
    /// stuck one doesn't hold a session up.
    timeout: (&'static str, u64),
    /// Its hook commands name the event they are for (`hook <id> <event>`).
    /// Claude Code's don't: its hooks' input says which event fired.
    event_arg: bool,
    notices: Notices,
    /// Where the session works comes from the hook's input (`cwd`). Claude
    /// Code's hooks run there, which is what was checked, so they use their own.
    input_cwd: bool,
    /// What is still to do once it is connected.
    pub note: Option<&'static str>,
}

pub const CLAUDE_CODE: &str = "claude-code";

pub static AGENTS: [Agent; 4] = [
    Agent {
        id: CLAUDE_CODE,
        name: "Claude Code",
        home: Home::Folder { var: "CLAUDE_CONFIG_DIR", folder: ".claude" },
        file: "settings.json",
        layout: Layout::Shared,
        // `Notification` is how Claude Code says it waits for a permission (or
        // has sat idle after an interrupt); `PostToolUse` says it got going again.
        events: &[
            ("SessionStart", Start),
            ("UserPromptSubmit", Prompt),
            ("Notification", Waiting),
            ("PostToolUse", Resumed),
            ("Stop", Waiting),
            ("SessionEnd", End),
        ],
        timeout: ("timeout", 5),
        event_arg: false,
        // A "login worked" notice asks nothing of anyone.
        notices: Notices::AllBut(&["auth_success"]),
        input_cwd: false,
        note: None,
    },
    Agent {
        id: "codex",
        name: "Codex",
        home: Home::Folder { var: "CODEX_HOME", folder: ".codex" },
        file: "hooks.json",
        layout: Layout::Shared,
        // `PermissionRequest` comes before Codex asks for an approval; a hook
        // that says nothing leaves the question to the user. `Interrupt`: the
        // user stopped a turn, and Codex waits for what comes next.
        events: &[
            ("SessionStart", Start),
            ("UserPromptSubmit", Prompt),
            ("PermissionRequest", Waiting),
            ("PostToolUse", Resumed),
            ("Stop", Waiting),
            ("Interrupt", Waiting),
            ("SessionEnd", End),
        ],
        // Seconds. Codex allows SessionEnd and Interrupt hooks 3 at most.
        timeout: ("timeout", 3),
        event_arg: true,
        notices: Notices::AllBut(&[]),
        input_cwd: true,
        note: Some("Codex runs a hook only once you trust it: in Codex, type /hooks and trust Trellis’s. Each time Trellis’s hooks change (say, after reconnecting), trust them again."),
    },
    Agent {
        id: "gemini-cli",
        name: "Gemini CLI",
        home: Home::Under { var: "GEMINI_CLI_HOME", folder: ".gemini" },
        file: "settings.json",
        layout: Layout::Shared,
        // `BeforeAgent` comes with each prompt, `AfterAgent` when the turn is
        // done; `Notification` is a permission to grant.
        events: &[
            ("SessionStart", Start),
            ("BeforeAgent", Prompt),
            ("Notification", Waiting),
            ("AfterTool", Resumed),
            ("AfterAgent", Waiting),
            ("SessionEnd", End),
        ],
        // Milliseconds.
        timeout: ("timeout", 5000),
        event_arg: true,
        notices: Notices::AllBut(&[]),
        input_cwd: true,
        note: None,
    },
    Agent {
        id: "copilot-cli",
        name: "Copilot CLI",
        home: Home::Folder { var: "COPILOT_HOME", folder: ".copilot" },
        file: "hooks/trellis.json",
        layout: Layout::Own,
        events: &[
            ("sessionStart", Start),
            ("userPromptSubmitted", Prompt),
            ("notification", Waiting),
            ("postToolUse", Resumed),
            ("agentStop", Waiting),
            ("sessionEnd", End),
        ],
        // Seconds.
        timeout: ("timeoutSec", 5),
        event_arg: true,
        // Copilot also notifies when a background shell or agent finishes, or
        // a background agent goes idle (`agent_idle`), which asks nothing of the user.
        notices: Notices::Only(&["permission_prompt", "elicitation_dialog"]),
        input_cwd: true,
        note: None,
    },
];

/// The agent called `id`.
pub fn agent(id: &str) -> Result<&'static Agent, String> {
    AGENTS.iter().find(|a| a.id == id).ok_or_else(|| format!("Trellis does not know how to connect \"{id}\""))
}

impl Agent {
    fn meaning(&self, event: &str) -> Option<Meaning> {
        self.events.iter().find(|(e, _)| *e == event).map(|(_, m)| *m)
    }

    /// Whether a notification of this kind means it waits for the user.
    fn waits(&self, kind: Option<&str>) -> bool {
        match (kind, &self.notices) {
            (None, _) => true,
            (Some(kind), Notices::AllBut(list)) => !list.contains(&kind),
            (Some(kind), Notices::Only(list)) => list.contains(&kind),
        }
    }
}

/// The previous settings file, kept next to it on every change.
pub const BACKUP_SUFFIX: &str = ".trellis-backup";
/// More than any hook input Trellis reads a task from.
const HOOK_INPUT_MAX: u64 = 8 * 1024 * 1024;
/// Programs agents run hook commands through, which end with the hook.
const SHELLS: [&str; 9] = ["sh", "bash", "zsh", "dash", "ksh", "fish", "tcsh", "csh", "env"];

static PROGRAM: OnceLock<PathBuf> = OnceLock::new();

/// Tells the core which program the hooks should run: the desktop app's own
/// binary, or the `trellis` tool. Both answer `hook …`. Set once, at startup.
pub fn set_hook_program(program: PathBuf) {
    let _ = PROGRAM.set(program);
}

// ---- the hook (`<trellis> hook <agent> [<event>] [--pid <n>]`) ----------------------

/// Handles `hook …` for the app and the `trellis` tool alike, given the
/// program's arguments: true when that is what they asked for (the caller
/// then exits). Reads the hook's JSON from standard input and updates the
/// session record of the worktree the session works in. It prints nothing and
/// never fails: agents add a hook's output to the conversation (or read it as
/// a decision) and report its errors, and a session record is worth neither.
pub fn run_hook(args: &[String]) -> bool {
    if args.first().map(String::as_str) != Some("hook") {
        return false;
    }
    let Some(agent) = args.get(1).and_then(|id| agent(id).ok()) else {
        return true;
    };
    let named = args.get(2).filter(|a| !a.starts_with('-')).cloned();
    let pid = args
        .iter()
        .position(|a| a == "--pid")
        .and_then(|i| args.get(i + 1))
        .and_then(|text| text.parse::<u64>().ok())
        .or_else(agent_process);
    let mut input = Vec::new();
    if std::io::stdin().take(HOOK_INPUT_MAX).read_to_end(&mut input).is_err() {
        return true;
    }
    let Ok(payload) = serde_json::from_slice::<Value>(&input) else {
        return true;
    };
    let event = named.or_else(|| payload.get("hook_event_name").and_then(Value::as_str).map(str::to_string));
    // Where the session works, as the agent says; else where the hook runs.
    let said = payload.get("cwd").and_then(Value::as_str).map(PathBuf::from).filter(|p| p.is_absolute() && p.is_dir());
    let cwd = said.filter(|_| agent.input_cwd).or_else(|| std::env::current_dir().ok());
    if let (Some(event), Some(cwd)) = (event, cwd) {
        let _ = agent_hook(agent, &event, &cwd, &payload, pid);
    }
    true
}

/// The agent's own process, for a hook that wasn't told it: the first
/// process up from this one that is not a shell (agents run hook commands
/// through one, and it ends with the hook).
fn agent_process() -> Option<u64> {
    #[cfg(unix)]
    {
        let mut pid = std::os::unix::process::parent_id();
        for _ in 0..8 {
            let (ppid, name) = workspaces::parent(pid)?;
            // A login shell's name starts with a dash.
            if !SHELLS.contains(&name.trim_start_matches('-')) {
                return session::valid_pid(pid as u64).then_some(pid as u64);
            }
            pid = ppid;
        }
    }
    None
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

/// Keeps the session record of the worktree at `cwd` in step with one of
/// `agent`'s sessions, from the hook `event` that fired, the JSON it handed
/// over (`payload`) and the agent's process (`pid`). What the event means
/// ([`Meaning`]) decides:
///
/// * `Start`: the session signs in, waiting for its first question
///   (`prompted` false: nobody is waiting on it yet). After compacting, the
///   status stands.
/// * `Prompt`: working, and the prompt's first line is the task.
/// * `Waiting`: waiting for input, unless it is a notification that asks
///   nothing (a login that worked, a background shell that finished).
/// * `Resumed`: working again, after waiting (a permission was granted);
///   otherwise nothing is written, since it comes after every tool.
/// * `End`: finished (`done`, ended now), if the record is this session's.
///
/// Any of them signs the session in when the record is missing or another
/// session's. Events the agent's entry doesn't list change nothing.
pub fn agent_hook(agent: &Agent, event: &str, cwd: &Path, payload: &Value, pid: Option<u64>) -> Result<(), String> {
    let field = |names: &[&str]| names.iter().find_map(|n| payload.get(*n).and_then(Value::as_str));
    let Some(meaning) = agent.meaning(event) else {
        return Ok(());
    };
    let id = session::session_id(field(&["session_id", "sessionId"]).ok_or("No session id")?)?;
    let path = session::record_path(cwd)?;
    // A record that is unreadable, or another agent's or session's, is replaced.
    let mine = session::load(&path).ok().flatten().filter(|r| {
        let text = |key: &str| r.get(key).and_then(Value::as_str);
        text("agent") == Some(agent.id) && text("session") == Some(id.as_str())
    });
    if meaning == End {
        // Finished, as `trellis session end` does: what it left is ready to
        // review. Another session's record (two agents in one worktree) stays.
        let Some(mut record) = mine else { return Ok(()) };
        session::finish(&mut record);
        return session::write(&path, &record);
    }
    let fresh = mine.is_none();
    let status = mine.as_ref().and_then(|r| r.get("status")).and_then(Value::as_str).map(str::to_string);
    match meaning {
        // After every tool: only news when it was waiting.
        Resumed if !fresh && status.as_deref() != Some("waiting") => return Ok(()),
        Waiting if !agent.waits(field(&["notification_type", "notificationType"])) => return Ok(()),
        _ => {}
    }
    let mut record = mine.unwrap_or_else(|| session::new_record(agent.id, &id));
    session::reopen(&mut record);
    // A resumed session is a new process: `started` goes with the process
    // id, which is how a reused id is told from the agent's.
    if let Some(pid) = pid.filter(|p| session::valid_pid(*p)) {
        if record.get("pid").and_then(Value::as_u64) != Some(pid) {
            record.insert("pid".into(), json!(pid));
            record.insert("started".into(), json!(session::now()));
        }
    }
    match meaning {
        Prompt => {
            record.insert("status".into(), json!("working"));
            record.insert("prompted".into(), json!(true));
            if let Some(task) = field(&["prompt"]).and_then(prompt_task) {
                record.insert("task".into(), json!(task));
            }
        }
        Resumed => {
            record.insert("status".into(), json!("working"));
        }
        // Compacting happens in the middle of work: the status stands.
        Start if !fresh && field(&["source"]) == Some("compact") => {}
        _ => {
            record.insert("status".into(), json!("waiting"));
            // A session that signs in has been asked nothing yet; one already
            // signed in keeps what it had.
            if fresh && meaning == Start {
                record.insert("prompted".into(), json!(false));
            }
        }
    }
    session::write(&path, &record)
}

// ---- the settings file ------------------------------------------------------------

/// The agent's configuration folder.
fn config_dir(agent: &Agent) -> Result<PathBuf, String> {
    let env = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    let home = || env("HOME").or_else(|| env("USERPROFILE")).ok_or_else(|| "Could not find your home folder".to_string());
    Ok(match agent.home {
        Home::Folder { var, folder } => match env(var) {
            Some(dir) => dir,
            None => home()?.join(folder),
        },
        Home::Under { var, folder } => env(var).map_or_else(home, Ok)?.join(folder),
    })
}

/// The file the agent's hooks go in: `~/.claude/settings.json` (or in
/// `$CLAUDE_CONFIG_DIR`), `~/.codex/hooks.json` (or in `$CODEX_HOME`),
/// `~/.gemini/settings.json` (or under `$GEMINI_CLI_HOME`),
/// `~/.copilot/hooks/trellis.json` (or in `$COPILOT_HOME`).
pub fn settings_path(agent: &Agent) -> Result<PathBuf, String> {
    Ok(config_dir(agent)?.join(agent.file))
}

/// The hook command for `program`, run for `event`. Claude Code's says which
/// process is the agent: `$PPID` is the `claude` process, which lives for the
/// whole session. Other agents' hooks find it themselves. Silent and never
/// failing, whatever happens to the program later.
fn hook_command(agent: &Agent, event: &str, program: &Path) -> Result<String, String> {
    let text = program.to_str().ok_or("The path of Trellis is not valid text")?;
    if text.contains('\'') || text.chars().any(char::is_control) {
        return Err(format!("Trellis can't be connected from {text}: the path has an apostrophe or a control character in it"));
    }
    let id = agent.id;
    Ok(if agent.event_arg {
        format!("'{text}' hook {id} {event} >/dev/null 2>&1 || true")
    } else {
        format!("'{text}' hook {id} --pid \"$PPID\" >/dev/null 2>&1 || true")
    })
}

/// One of Trellis's hooks, as found in a settings file.
struct Found {
    /// The program it runs.
    program: String,
    /// The agent it is for (`hook <agent>`); none for the `trellis session …`
    /// hooks older instructions had people write by hand.
    agent: Option<&'static str>,
    /// The event it names (`hook <agent> <event>`), if any.
    event: Option<String>,
}

impl Found {
    /// Whether it is the hook Trellis writes for `agent`'s `event`.
    fn current(&self, agent: &Agent, event: &str) -> bool {
        self.agent == Some(agent.id)
            && match self.event.as_deref() {
                Some(named) => named == event,
                None => !agent.event_arg,
            }
    }
}

/// Recognises a hook command as Trellis's: the program is `trellis` or
/// `trellis-app` (quoted or not) and what follows is what Trellis writes
/// (`hook <agent>`, for an agent it knows) or once documented
/// (`session start|update|end`).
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
    let (agent, event) = match (words.next()?, words.next()?) {
        ("hook", id) => {
            let agent = AGENTS.iter().find(|a| a.id == id)?;
            let event = words.next().filter(|w| !w.is_empty() && w.chars().all(|c| c.is_ascii_alphanumeric()));
            (Some(agent.id), event.map(str::to_string))
        }
        ("session", "start" | "update" | "end") => (None, None),
        _ => return None,
    };
    Some(Found { program: program.to_string(), agent, event })
}

/// A hook's command: `command`, or for a file of Trellis's own, `bash`.
fn command_of(hook: &Value, layout: Layout) -> Option<&str> {
    let text = |key: &str| hook.get(key).and_then(Value::as_str);
    match layout {
        Layout::Shared => text("command"),
        Layout::Own => text("bash").or_else(|| text("command")),
    }
}

/// The hooks listed under one event: in groups (`[{"hooks": [ … ]}]`), or
/// one after the other in a file of Trellis's own.
fn hooks_under(groups: &Value, layout: Layout) -> Vec<&Value> {
    let list = groups.as_array().into_iter().flatten();
    match layout {
        Layout::Shared => list.flat_map(|g| g.get("hooks").and_then(Value::as_array).into_iter().flatten()).collect(),
        Layout::Own => list.collect(),
    }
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
fn found(settings: &Map<String, Value>, layout: Layout) -> Result<Vec<(String, Found)>, String> {
    let mut list = Vec::new();
    for (event, groups) in hooks_of(settings)?.into_iter().flatten() {
        for hook in hooks_under(groups, layout) {
            if let Some(f) = command_of(hook, layout).and_then(trellis_hook) {
                list.push((event.clone(), f));
            }
        }
    }
    Ok(list)
}

/// Takes every Trellis hook out of the settings, and with it the groups that
/// leaves empty. With `tidy`, the events and the `hooks` object that leaves
/// empty go too (connecting is about to fill them again, where they are).
/// Nothing that was empty before is removed, and nothing changes place.
fn strip(settings: &mut Map<String, Value>, layout: Layout, tidy: bool) -> Result<(), String> {
    hooks_of(settings)?;
    let Some(Value::Object(hooks)) = settings.get_mut("hooks") else {
        return Ok(());
    };
    let ours = |hook: &Value| command_of(hook, layout).and_then(trellis_hook).is_some();
    let mut emptied: Vec<String> = Vec::new();
    for (event, groups) in hooks.iter_mut() {
        let Value::Array(groups) = groups else { continue };
        let before = groups.len();
        let mut touched = false;
        match layout {
            Layout::Shared => groups.retain_mut(|group| {
                let Some(Value::Array(list)) = group.get_mut("hooks") else {
                    return true;
                };
                let count = list.len();
                list.retain(|hook| !ours(hook));
                touched |= list.len() != count;
                list.len() == count || !list.is_empty()
            }),
            Layout::Own => groups.retain(|hook| !ours(hook)),
        }
        touched |= groups.len() != before;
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

/// Writes the settings: with `backup`, the file it replaces is first copied
/// next to it, and the new one is renamed into place with the old one's
/// permissions. A link is followed, so the file it points to is the one
/// replaced, never the link.
fn write_settings(path: &Path, settings: &Map<String, Value>, backup: bool) -> Result<(), String> {
    let path = target(path)?;
    let dir = path.parent().ok_or("The settings file has no folder")?;
    let fail = |what: &str, e: std::io::Error| format!("Could not {what} {}: {e}", path.display());
    std::fs::create_dir_all(dir).map_err(|e| fail("make the folder of", e))?;
    let name = path.file_name().and_then(|n| n.to_str()).ok_or("The settings file has no name")?;
    let previous = std::fs::metadata(&path).ok();
    if backup && previous.is_some() {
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

/// Whether an agent is connected, for the workspace list.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    /// Which agent (its `id`), and what it is called.
    pub agent: &'static str,
    pub name: &'static str,
    /// `connected`: all of Trellis's hooks are there and the program they run
    /// exists. `outdated`: some Trellis hooks are there, but not those (an
    /// older form, a few missing, or their program is gone): connecting
    /// again repairs it. `none`: no Trellis hooks.
    pub state: &'static str,
    /// The file the hooks are in, or would go in.
    pub settings: String,
    /// Where connecting keeps the previous settings file; none when the
    /// hooks have a file of their own.
    pub backup: Option<String>,
    /// Why connecting can't work, when it can't: the settings can't be read
    /// or edited, or this build has nothing for the hooks to run.
    pub problem: Option<String>,
    /// Whether the agent's configuration folder is there: it has been used
    /// on this computer.
    pub installed: bool,
    /// What is still to do once it is connected.
    pub note: Option<&'static str>,
}

const NO_PROGRAM: &str = "This build of Trellis has nothing for the hooks to run. Build the trellis tool (cargo build -p trellis-cli) and start Trellis again.";

/// The state the hooks in `settings` add up to.
fn state_of(agent: &Agent, settings: &Map<String, Value>) -> Result<&'static str, String> {
    let hooks = found(settings, agent.layout)?;
    if hooks.is_empty() {
        return Ok("none");
    }
    let complete = agent
        .events
        .iter()
        .all(|(event, _)| hooks.iter().any(|(e, f)| e == event && f.current(agent, e) && runnable(&f.program)));
    let stray = hooks.iter().any(|(e, f)| !f.current(agent, e) || agent.meaning(e).is_none());
    Ok(if complete && !stray { "connected" } else { "outdated" })
}

/// Whether the agent has been used here: its configuration folder holds
/// something besides what Trellis writes there (connecting makes the folder).
fn used_in(agent: &Agent, dir: &Path) -> bool {
    let ours = Path::new(agent.file).components().next().map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
    std::fs::read_dir(dir).is_ok_and(|entries| {
        entries.flatten().any(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name != ours && !name.starts_with(&format!("{ours}{BACKUP_SUFFIX}")) && !name.starts_with(&format!("{ours}.trellis-"))
        })
    })
}

fn setup(agent: &Agent, path: &Path, state: Result<&'static str, String>) -> Setup {
    let settings = path.to_string_lossy().into_owned();
    let (state, problem) = match state {
        Ok(state) => (state, None),
        Err(why) => ("none", Some(why)),
    };
    // The backup is kept next to the file a link points to.
    let backup = (agent.layout == Layout::Shared).then(|| {
        let real = target(path).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| settings.clone());
        format!("{real}{BACKUP_SUFFIX}")
    });
    let installed = config_dir(agent).is_ok_and(|dir| used_in(agent, &dir));
    Setup { agent: agent.id, name: agent.name, state, settings, backup, problem, installed, note: agent.note }
}

pub fn status_at(agent: &Agent, path: &Path) -> Setup {
    setup(agent, path, read_settings(path).and_then(|s| state_of(agent, &s)))
}

/// Puts Trellis's hooks for `agent` in the settings at `path`, running
/// `program`, in place of any Trellis hooks already there. Changes nothing
/// when they are there already.
pub fn connect_at(agent: &Agent, path: &Path, program: &Path) -> Result<Setup, String> {
    if cfg!(windows) {
        return Err(format!("Connecting {} is not supported on Windows yet.", agent.name));
    }
    if !program.is_file() {
        return Err(format!("{} is not there to run", program.display()));
    }
    let before = read_settings(path)?;
    // Already there, running this program: nothing to change (rewriting
    // would only move them, and replace the backup).
    let program_text = program.to_string_lossy();
    if state_of(agent, &before)? == "connected" && found(&before, agent.layout)?.iter().all(|(_, f)| f.program == program_text) {
        return Ok(setup(agent, path, Ok("connected")));
    }
    let mut settings = before.clone();
    // Checks the shape, and leaves emptied events where they are to be refilled.
    strip(&mut settings, agent.layout, false)?;
    if agent.layout == Layout::Own && !settings.contains_key("version") {
        settings.insert("version".into(), json!(1));
    }
    let hooks = settings.entry("hooks").or_insert(Value::Null);
    if hooks.is_null() {
        *hooks = json!({});
    }
    let (timeout_key, timeout) = agent.timeout;
    for (event, _) in agent.events {
        let command = hook_command(agent, event, program)?;
        let entry = match agent.layout {
            Layout::Shared => json!({ "hooks": [{ "type": "command", "command": command, timeout_key: timeout }] }),
            Layout::Own => json!({ "type": "command", "bash": command, timeout_key: timeout }),
        };
        if let Some(list) = hooks.as_object_mut().and_then(|h| h.entry(*event).or_insert_with(|| json!([])).as_array_mut()) {
            list.push(entry);
        }
    }
    if settings != before {
        write_settings(path, &settings, agent.layout == Layout::Shared)?;
    }
    Ok(setup(agent, path, state_of(agent, &settings)))
}

/// Takes Trellis's hooks for `agent` out of the settings at `path`. A file
/// of Trellis's own that has nothing else in it goes.
pub fn disconnect_at(agent: &Agent, path: &Path) -> Result<Setup, String> {
    let before = read_settings(path)?;
    let mut settings = before.clone();
    strip(&mut settings, agent.layout, true)?;
    if agent.layout == Layout::Own && settings.keys().all(|k| k == "version") {
        // The file, or the link to it (a dotfiles copy behind it stays).
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("Could not remove {}: {e}", path.display())),
            _ => {}
        }
        return Ok(setup(agent, path, Ok("none")));
    }
    if settings != before {
        write_settings(path, &settings, agent.layout == Layout::Shared)?;
    }
    Ok(setup(agent, path, state_of(agent, &settings)))
}

/// Every agent Trellis can connect, and whether it is.
pub fn status() -> Vec<Setup> {
    AGENTS
        .iter()
        .map(|agent| {
            let mut status = match settings_path(agent) {
                Ok(path) => status_at(agent, &path),
                Err(why) => setup(agent, Path::new(""), Err(why)),
            };
            if status.problem.is_none() && PROGRAM.get().is_none() {
                status.problem = Some(NO_PROGRAM.into());
            }
            status
        })
        .collect()
}

pub fn connect(id: &str) -> Result<Setup, String> {
    let agent = agent(id)?;
    connect_at(agent, &settings_path(agent)?, PROGRAM.get().ok_or(NO_PROGRAM)?)
}

pub fn disconnect(id: &str) -> Result<Setup, String> {
    let agent = agent(id)?;
    disconnect_at(agent, &settings_path(agent)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claude() -> &'static Agent {
        agent(CLAUDE_CODE).unwrap()
    }

    #[test]
    fn only_trellis_hooks_are_recognised() {
        let hook = |c: &str| trellis_hook(c).map(|f| (f.program, f.agent, f.event));
        assert_eq!(
            hook("'/Apps/My Trellis.app/Contents/MacOS/trellis-app' hook claude-code --pid \"$PPID\" >/dev/null 2>&1 || true"),
            Some(("/Apps/My Trellis.app/Contents/MacOS/trellis-app".into(), Some(CLAUDE_CODE), None))
        );
        assert_eq!(hook("trellis hook claude-code"), Some(("trellis".into(), Some(CLAUDE_CODE), None)));
        assert_eq!(hook("'/bin/trellis' hook codex Stop >/dev/null 2>&1 || true"), Some(("/bin/trellis".into(), Some("codex"), Some("Stop".into()))));
        assert_eq!(hook("/Users/me/.cargo/bin/trellis session update --status waiting >/dev/null 2>&1 || true"), Some(("/Users/me/.cargo/bin/trellis".into(), None, None)));
        assert_eq!(hook("\"/opt/trellis\" session end"), Some(("/opt/trellis".into(), None, None)));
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
        assert!(hook_command(claude(), "Stop", Path::new("/Users/o'neil/trellis")).is_err());
        assert_eq!(hook_command(claude(), "Stop", Path::new("/a b/trellis")).unwrap(), "'/a b/trellis' hook claude-code --pid \"$PPID\" >/dev/null 2>&1 || true");
        assert_eq!(hook_command(agent("codex").unwrap(), "Stop", Path::new("/a b/trellis")).unwrap(), "'/a b/trellis' hook codex Stop >/dev/null 2>&1 || true");
    }

    /// A folder of its own for a test, with a program for the hooks to run.
    fn scratch(name: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("trellis-connect-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let program = dir.join("trellis");
        std::fs::write(&program, "").unwrap();
        (dir, program)
    }

    #[test]
    fn every_agent_connects_and_disconnects_leaving_its_settings_as_they_were() {
        for agent in &AGENTS {
            let (dir, program) = scratch(agent.id);
            let path = dir.join(agent.file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            // Their own hook under one of Trellis's events, and another setting.
            let (first, _) = agent.events[0];
            let theirs = match agent.layout {
                Layout::Shared => json!({ "model": "x", "hooks": { first: [{ "hooks": [{ "type": "command", "command": "true" }] }] } }),
                Layout::Own => json!({ "version": 1, "hooks": { first: [{ "type": "command", "bash": "true" }] } }),
            };
            let text = serde_json::to_string_pretty(&theirs).unwrap();
            std::fs::write(&path, &text).unwrap();

            let made = connect_at(agent, &path, &program).unwrap();
            assert_eq!(made.state, "connected", "{}", agent.id);
            let settings = read_settings(&path).unwrap();
            for (event, _) in agent.events {
                let commands: Vec<&str> = hooks_under(&settings["hooks"][*event], agent.layout).into_iter().filter_map(|h| command_of(h, agent.layout)).collect();
                let ours: Vec<&&str> = commands.iter().filter(|c| c.contains("hook")).collect();
                assert_eq!(ours.len(), 1, "{} {event}: one Trellis hook", agent.id);
                assert!(ours[0].contains(&format!("hook {}", agent.id)));
                assert_eq!(event == &first, commands.contains(&"true"), "{} {event}: theirs stays where it was", agent.id);
            }
            let hook = &hooks_under(&settings["hooks"][first], agent.layout)[1];
            assert_eq!(hook[agent.timeout.0], json!(agent.timeout.1), "{}: its timeout, in its unit", agent.id);
            assert_eq!(std::fs::read_to_string(dir.join(format!("{}{BACKUP_SUFFIX}", agent.file))).is_ok(), agent.layout == Layout::Shared, "{}: a backup of a shared file", agent.id);

            // Connecting again changes nothing.
            let written = std::fs::read_to_string(&path).unwrap();
            connect_at(agent, &path, &program).unwrap();
            assert_eq!(std::fs::read_to_string(&path).unwrap(), written);

            assert_eq!(disconnect_at(agent, &path).unwrap().state, "none");
            assert_eq!(read_settings(&path).unwrap(), theirs.as_object().unwrap().clone(), "{}: theirs, as it was", agent.id);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn a_file_of_trellis_own_goes_when_it_is_disconnected() {
        let agent = agent("copilot-cli").unwrap();
        let (dir, program) = scratch("own");
        let path = dir.join(agent.file);
        connect_at(agent, &path, &program).unwrap();
        let settings = read_settings(&path).unwrap();
        assert_eq!(settings.keys().collect::<Vec<_>>(), ["version", "hooks"]);
        assert_eq!(disconnect_at(agent, &path).unwrap().state, "none");
        assert!(!path.exists(), "the file is gone");
        assert!(!path.with_file_name(format!("trellis.json{BACKUP_SUFFIX}")).exists(), "and keeps no backup");
        // Kept in dotfiles behind a link: the link goes, the dotfiles copy stays,
        // and connecting again works.
        #[cfg(unix)]
        {
            let real = dir.join("dotfiles-trellis.json");
            std::fs::write(&real, "{}").unwrap();
            std::os::unix::fs::symlink(&real, &path).unwrap();
            connect_at(agent, &path, &program).unwrap();
            disconnect_at(agent, &path).unwrap();
            assert!(std::fs::symlink_metadata(&path).is_err() && real.exists(), "the link is removed, not what it points to");
            assert_eq!(connect_at(agent, &path, &program).unwrap().state, "connected");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_folder_only_trellis_wrote_in_is_not_an_agent_used_here() {
        let codex = agent("codex").unwrap();
        let (dir, program) = scratch("used");
        let home = dir.join("codex-home");
        assert!(!used_in(codex, &home), "no folder");
        connect_at(codex, &home.join("hooks.json"), &program).unwrap();
        connect_at(codex, &home.join("hooks.json"), &dir.join("trellis")).unwrap();
        assert!(!used_in(codex, &home), "only Trellis's hooks (and their backup)");
        std::fs::write(home.join("config.toml"), "").unwrap();
        assert!(used_in(codex, &home), "Codex's own configuration");
        let copilot = agent("copilot-cli").unwrap();
        let home = dir.join("copilot-home");
        connect_at(copilot, &home.join(copilot.file), &program).unwrap();
        assert!(!used_in(copilot, &home));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn another_agents_hooks_are_not_this_ones() {
        let (dir, program) = scratch("other");
        let path = dir.join("settings.json");
        let gemini = agent("gemini-cli").unwrap();
        connect_at(gemini, &path, &program).unwrap();
        assert_eq!(status_at(gemini, &path).state, "connected");
        // Claude Code's settings with Gemini CLI's hooks in them: wrong, so repairable.
        assert_eq!(status_at(claude(), &path).state, "outdated");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn notifications_that_ask_nothing_change_nothing() {
        assert!(!claude().waits(Some("auth_success")));
        assert!(claude().waits(Some("permission_prompt")) && claude().waits(None));
        let copilot = agent("copilot-cli").unwrap();
        assert!(copilot.waits(Some("permission_prompt")) && copilot.waits(None));
        assert!(!copilot.waits(Some("shell_completed")) && !copilot.waits(Some("agent_idle")), "a background shell or agent asks nothing");
    }
}
