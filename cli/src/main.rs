//! `trellis`: repository state and agent session records, as JSON, for
//! agents and hook scripts. Run it anywhere inside a worktree.
//!
//!   trellis status --json
//!   trellis worktrees --json
//!   trellis session start --agent <name> --task <text> [--session <id>] [--pid <n>]
//!   trellis session update --status <working|waiting|done|failed> [--task <text>]
//!   trellis session end      # keeps the record: finished, ready to review
//!   trellis session clear    # removes the record
//!   trellis hook claude-code [--pid <n>]
//!
//! `hook claude-code` is what Trellis's Claude Code hooks run: it reads the
//! hook's JSON on standard input, keeps the session record in step with the
//! session, prints nothing and always exits 0.
//!
//! Output is JSON on stdout. Errors are JSON on stderr (`{"error": "..."}`,
//! plus `"usage"` for a mistake in the command line) with exit code 1. Never
//! 2: Claude Code takes exit code 2 from some hooks (Stop) as "don't stop". Nothing here
//! changes the repository: the only file written is the session record in
//! the worktree's git directory, which the Trellis app shows.

use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use trellis_core::{read, session, workspaces};

const USAGE: &str = "usage: trellis status --json
       trellis worktrees --json
       trellis session start --agent <name> --task <text> [--session <id>] [--pid <n>]
       trellis session update --status <working|waiting|done|failed> [--task <text>]
       trellis session end
       trellis session clear
       trellis hook claude-code [--pid <n>]   (run by Claude Code hooks; reads the hook's JSON on stdin)";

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

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Silent and always successful: see `connect::run_hook`.
    if trellis_core::connect::run_hook(&args) {
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{USAGE}");
        return;
    }
    let result = match std::env::current_dir() {
        Ok(cwd) => run(&args, &cwd),
        Err(e) => Err(Failure::Error(format!("Could not read the current folder: {e}"))),
    };
    match result {
        Ok(value) => println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default()),
        Err(Failure::Usage(error)) => {
            eprintln!("{}", json!({ "error": error, "usage": USAGE }));
            std::process::exit(1);
        }
        Err(Failure::Error(error)) => {
            eprintln!("{}", json!({ "error": error }));
            std::process::exit(1);
        }
    }
}
