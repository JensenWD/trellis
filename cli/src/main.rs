//! `trellis`: repository state and agent session records, as JSON, for
//! agents and hook scripts. Run it anywhere inside a worktree.
//!
//!   trellis status --json
//!   trellis worktrees --json
//!   trellis session start --agent <name> --task <text> [--session <id>] [--pid <n>]
//!   trellis session update --status <working|waiting|done|failed> [--task <text>]
//!   trellis session end      # keeps the record: finished, ready to review
//!   trellis session clear    # removes the record
//!   trellis run [--agent <name>] [--task <text>] -- <command> [<args>…]
//!   trellis hook <agent> [<event>] [--pid <n>]
//!
//! `run` runs an agent that has no hooks Trellis can connect, signed in for
//! as long as it runs: working while it runs, then finished or failed by how
//! it exited. It prints nothing of its own and exits as the command did.
//!
//! `hook <agent>` is what the hooks Trellis connects to an agent run (see
//! `connect::AGENTS`): it reads the hook's JSON on standard input, keeps the
//! session record in step with the session, prints nothing and always exits 0.
//!
//! Output is JSON on stdout. Errors are JSON on stderr (`{"error": "..."}`,
//! plus `"usage"` for a mistake in the command line) with exit code 1. Never
//! 2: agents take exit code 2 from a hook as "block" (Claude Code's Stop:
//! "don't stop"). `run` exits as its command did. Nothing here changes the repository: the only file written is the session record in
//! the worktree's git directory, which the Trellis app shows.

use serde_json::{json, Value};
use std::path::Path;
use std::process::{Command, ExitStatus};
use std::time::Duration;
use trellis_core::{read, session, workspaces};

const USAGE: &str = "usage: trellis status --json
       trellis worktrees --json
       trellis session start --agent <name> --task <text> [--session <id>] [--pid <n>]
       trellis session update --status <working|waiting|done|failed> [--task <text>]
       trellis session end
       trellis session clear
       trellis run [--agent <name>] [--task <text>] -- <command> [<args>...]
       trellis hook <agent> [<event>] [--pid <n>]   (run by the hooks Trellis connects; reads the hook's JSON on stdin)";

/// How long `worktrees` waits for a slow worktree before reporting it as
/// pending (each git call it makes has its own, shorter timeout).
const WORKTREES_WAIT: Duration = Duration::from_secs(60);

enum Failure {
    /// The command line is wrong.
    Usage(String),
    /// The command failed.
    Error(String),
}

/// `--name value` and `--name=value` options, and `--flag`s.
struct Options {
    values: Vec<(String, String)>,
}

impl Options {
    fn parse(args: &[String], with_value: &[&str], flags: &[&str]) -> Result<Options, Failure> {
        let mut values: Vec<(String, String)> = Vec::new();
        let mut rest = args.iter();
        while let Some(arg) = rest.next() {
            let Some(option) = arg.strip_prefix("--") else {
                return Err(Failure::Usage(format!("unexpected argument {arg:?}")));
            };
            let (name, inline) = match option.split_once('=') {
                Some((name, value)) => (name, Some(value.to_string())),
                None => (option, None),
            };
            if flags.contains(&name) && inline.is_none() {
                continue;
            }
            if !with_value.contains(&name) {
                return Err(Failure::Usage(format!("unknown option --{name}")));
            }
            let value = match inline {
                Some(value) => value,
                None => rest.next().cloned().ok_or_else(|| Failure::Usage(format!("--{name} needs a value")))?,
            };
            if values.iter().any(|(n, _)| n == name) {
                return Err(Failure::Usage(format!("--{name} is given twice")));
            }
            values.push((name.to_string(), value));
        }
        Ok(Options { values })
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.values.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    fn need(&self, name: &str) -> Result<&str, Failure> {
        self.get(name).ok_or_else(|| Failure::Usage(format!("--{name} is required")))
    }
}

fn run(args: &[String], cwd: &Path) -> Result<Value, Failure> {
    let words: Vec<&str> = args.iter().map(String::as_str).take_while(|a| !a.starts_with("--")).collect();
    let options = &args[words.len()..];
    let fail = Failure::Error;
    match words.as_slice() {
        ["status"] => {
            Options::parse(options, &[], &["json"])?;
            serde_json::to_value(read::brief(cwd).map_err(fail)?).map_err(|e| Failure::Error(e.to_string()))
        }
        ["worktrees"] => {
            Options::parse(options, &[], &["json"])?;
            serde_json::to_value(workspaces::list_within(cwd, WORKTREES_WAIT).map_err(fail)?).map_err(|e| Failure::Error(e.to_string()))
        }
        ["session", "start"] => {
            let o = Options::parse(options, &["agent", "task", "session", "pid"], &["json"])?;
            let pid = match o.get("pid") {
                Some(text) => Some(text.parse().map_err(|_| Failure::Usage(format!("--pid {text:?} is not a number")))?),
                None => None,
            };
            let start = session::Start { agent: o.need("agent")?, task: o.need("task")?, session: o.get("session"), pid };
            session::start(cwd, &start).map_err(fail)
        }
        ["session", "update"] => {
            let o = Options::parse(options, &["status", "task"], &["json"])?;
            session::update(cwd, o.need("status")?, o.get("task")).map_err(fail)
        }
        ["session", "end"] => {
            Options::parse(options, &[], &["json"])?;
            session::end(cwd).map_err(fail)
        }
        ["session", "clear"] => {
            Options::parse(options, &[], &["json"])?;
            session::clear(cwd).map_err(fail)
        }
        [] => Err(Failure::Usage("no command given".into())),
        other => Err(Failure::Usage(format!("unknown command \"{}\"", other.join(" ")))),
    }
}

/// `trellis run [--agent <name>] [--task <text>] -- <command> [<args>…]`:
/// runs the command in this terminal, signed in to this worktree as an
/// agent session while it runs. Returns how the command ended.
fn run_agent(args: &[String], cwd: &Path) -> Result<ExitStatus, Failure> {
    let split = args.iter().position(|a| a == "--").ok_or_else(|| Failure::Usage("put -- before the command to run".into()))?;
    let o = Options::parse(&args[..split], &["agent", "task"], &[])?;
    let command = &args[split + 1..];
    let program = command.first().ok_or_else(|| Failure::Usage("no command to run after --".into()))?;
    let name = match o.get("agent") {
        Some(name) => name.to_string(),
        None => Path::new(program).file_name().map_or_else(|| program.clone(), |n| n.to_string_lossy().into_owned()),
    };
    // Not the command line: what follows the program may be a key or a password.
    let task = o.get("task").unwrap_or(&name).to_string();
    // Signed in before anything runs, so a worktree, a name or a task that
    // can't be used is said first. Its process is this one, which lasts
    // exactly as long as the command.
    // A record already there (another session's) comes back if nothing runs.
    let record = session::record_path(cwd).map_err(Failure::Error)?;
    let previous = std::fs::read(&record).ok();
    let start = session::Start { agent: &name, task: &task, session: None, pid: Some(std::process::id() as u64) };
    let started = session::start(cwd, &start).map_err(Failure::Error)?;
    let id = started["record"]["session"].as_str().unwrap_or_default().to_string();
    let mut child = match Command::new(program).args(&command[1..]).spawn() {
        Ok(child) => child,
        Err(e) => {
            // Nothing ran: no session of its own to show.
            let _ = match &previous {
                Some(bytes) => std::fs::write(&record, bytes).map(drop),
                None => session::clear(cwd).map(drop).map_err(std::io::Error::other),
            };
            return Err(Failure::Error(format!("Could not run {program}: {e}")));
        }
    };
    // Ctrl-C, or closing the terminal, is for the agent: this stays to say how it ended.
    keep_running();
    let status = child.wait().map_err(|e| Failure::Error(format!("Lost track of {program}: {e}")))?;
    let _ = session::end_session(cwd, &id, ended_well(&status));
    Ok(status)
}

/// Leaves as the command did: with its exit code, or, when a signal ended
/// it, by that same signal, so a shell running a loop stops on Ctrl-C.
fn exit_as(status: &ExitStatus) -> ! {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            // SAFETY: restoring a signal's default action and raising it have no preconditions.
            unsafe {
                libc::signal(signal, libc::SIG_DFL);
                libc::raise(signal);
            }
        }
    }
    std::process::exit(exit_code(status))
}

/// Whether the agent ended as agents do: exiting 0, or stopped by the user
/// (Ctrl-C, or the terminal closing) rather than crashing.
fn ended_well(status: &ExitStatus) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if matches!(status.signal(), Some(libc::SIGINT | libc::SIGHUP)) {
            return true;
        }
    }
    matches!(status.code(), Some(0 | 130))
}

/// The exit code a shell would report for `status`: 128 plus the signal
/// that ended it, if one did.
fn exit_code(status: &ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    status.code().unwrap_or(1)
}

/// Ignores the terminal's interrupt, quit and hang-up signals from here on.
/// The agent, already started, still gets them as usual.
fn keep_running() {
    #[cfg(unix)]
    // SAFETY: setting a signal to be ignored has no preconditions.
    unsafe {
        libc::signal(libc::SIGINT, libc::SIG_IGN);
        libc::signal(libc::SIGQUIT, libc::SIG_IGN);
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
    }
}

fn fail(failure: Failure) -> ! {
    match failure {
        Failure::Usage(error) => eprintln!("{}", json!({ "error": error, "usage": USAGE })),
        Failure::Error(error) => eprintln!("{}", json!({ "error": error })),
    }
    std::process::exit(1);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Silent and always successful: see `connect::run_hook`.
    if trellis_core::connect::run_hook(&args) {
        return;
    }
    let cwd = || std::env::current_dir().unwrap_or_else(|e| fail(Failure::Error(format!("Could not read the current folder: {e}"))));
    // Everything after `run`, `--help` included, is the agent's.
    if args.first().map(String::as_str) == Some("run") {
        match run_agent(&args[1..], &cwd()) {
            Ok(status) => exit_as(&status),
            Err(failure) => fail(failure),
        }
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{USAGE}");
        return;
    }
    match run(&args, &cwd()) {
        Ok(value) => println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default()),
        Err(failure) => fail(failure),
    }
}
