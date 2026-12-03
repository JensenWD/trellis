//! Thin runner around the system `git` binary.
//!
//! Every call uses an argument array (never a shell string), disables
//! interactive prompts and editors, and is killed if it exceeds its timeout so
//! a credential prompt can never hang the app.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;
use wait_timeout::ChildExt;

pub const FS: char = '\x1f';
pub const RS: char = '\x1e';

pub const READ_TIMEOUT: u64 = 60;
pub const WRITE_TIMEOUT: u64 = 120;
pub const NETWORK_TIMEOUT: u64 = 300;

pub struct Output {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub struct RawOutput {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

fn search_path() -> String {
    let mut path = std::env::var("PATH").unwrap_or_default();
    // Apps launched from Finder get a minimal PATH; make Homebrew's git reachable.
    if cfg!(unix) {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
            if !path.split(':').any(|p| p == extra) {
                if !path.is_empty() {
                    path.push(':');
                }
                path.push_str(extra);
            }
        }
    }
    path
}

/// Runs git and returns its raw output regardless of exit code.
pub fn run(cwd: &Path, args: &[&str], write: bool, timeout_secs: u64) -> Result<Output, String> {
    let raw = run_raw(cwd, args, write, timeout_secs, None)?;
    Ok(Output {
        code: raw.code,
        stdout: String::from_utf8_lossy(&raw.stdout).into_owned(),
        stderr: raw.stderr,
    })
}

/// Like [`run`], but keeps stdout as bytes (file contents and patches are not
/// always UTF-8) and can feed `input` to the command's stdin.
pub fn run_raw(
    cwd: &Path,
    args: &[&str],
    write: bool,
    timeout_secs: u64,
    input: Option<&[u8]>,
) -> Result<RawOutput, String> {
    run_raw_env(cwd, args, write, timeout_secs, input, &[])
}

/// Mutating local call with extra environment variables (a temporary index
/// file, an identity for internal commits). Returns stdout.
pub fn write_env(cwd: &Path, args: &[&str], env: &[(&str, &str)]) -> Result<String, String> {
    let out = run_raw_env(cwd, args, true, WRITE_TIMEOUT, None, env)?;
    if out.code == 0 { Ok(String::from_utf8_lossy(&out.stdout).into_owned()) } else { Err(raw_error(args, &out)) }
}

fn run_raw_env(
    cwd: &Path,
    args: &[&str],
    write: bool,
    timeout_secs: u64,
    input: Option<&[u8]>,
    env: &[(&str, &str)],
) -> Result<RawOutput, String> {
    let mut cmd = Command::new("git");
    cmd.envs(env.iter().copied());
    cmd.args(["-c", "core.quotepath=off", "-c", "color.ui=false"])
        .args(args)
        .current_dir(cwd)
        .env("PATH", search_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true")
        .env("GIT_MERGE_AUTOEDIT", "no")
        .env("GIT_PAGER", "cat")
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !write {
        // Read-only calls must not rewrite the index (would retrigger the file watcher).
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not run git: {e}. Is git installed and on your PATH?"))?;

    // Feed stdin from its own thread and close it, so a large patch cannot
    // deadlock against git filling its output pipes.
    let in_thread = child.stdin.take().zip(input.map(<[u8]>::to_vec)).map(|(mut pipe, data)| {
        std::thread::spawn(move || {
            let _ = pipe.write_all(&data);
        })
    });
    let mut out_pipe = child.stdout.take().expect("stdout piped");
    let mut err_pipe = child.stderr.take().expect("stderr piped");
    let out_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out_pipe.read_to_end(&mut buf);
        buf
    });
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = err_pipe.read_to_end(&mut buf);
        buf
    });

    let status = match child
        .wait_timeout(Duration::from_secs(timeout_secs))
        .map_err(|e| e.to_string())?
    {
        Some(status) => status,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "git {} timed out after {timeout_secs}s. If this was a network operation, check your credentials and connection.",
                command(args)
            ));
        }
    };
    if let Some(thread) = in_thread {
        let _ = thread.join();
    }
    let stdout = out_thread.join().unwrap_or_default();
    let stderr = String::from_utf8_lossy(&err_thread.join().unwrap_or_default()).into_owned();
    Ok(RawOutput { code: status.code().unwrap_or(-1), stdout, stderr })
}

/// The git command an argument list runs, past global options such as
/// `--literal-pathspecs`, for error messages.
fn command<'a>(args: &[&'a str]) -> &'a str {
    // Past the options, and the value each `-c` takes (`-c key=value clone`).
    let mut rest = args.iter().copied();
    while let Some(a) = rest.next() {
        if a == "-c" || a == "-C" {
            rest.next();
        } else if !a.starts_with('-') {
            return a;
        }
    }
    ""
}

fn raw_error(args: &[&str], out: &RawOutput) -> String {
    if !out.stderr.trim().is_empty() {
        out.stderr.trim().to_string()
    } else {
        format!("git {} failed with exit code {}", command(args), out.code)
    }
}

/// Read-only call returning stdout bytes.
pub fn read_bytes(cwd: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = run_raw(cwd, args, false, READ_TIMEOUT, None)?;
    if out.code == 0 { Ok(out.stdout) } else { Err(raw_error(args, &out)) }
}

/// Mutating local call that reads `input` on stdin. Returns stdout.
pub fn write_stdin(cwd: &Path, args: &[&str], input: &[u8]) -> Result<Vec<u8>, String> {
    let out = run_raw(cwd, args, true, WRITE_TIMEOUT, Some(input))?;
    if out.code == 0 { Ok(out.stdout) } else { Err(raw_error(args, &out)) }
}

fn check(args: &[&str], out: Output) -> Result<String, String> {
    if out.code == 0 {
        return Ok(out.stdout);
    }
    let msg = if !out.stderr.trim().is_empty() {
        out.stderr.trim().to_string()
    } else if !out.stdout.trim().is_empty() {
        out.stdout.trim().to_string()
    } else {
        format!("git {} failed with exit code {}", command(args), out.code)
    };
    Err(msg)
}

/// Read-only git call. Fails on a non-zero exit code.
pub fn read(cwd: &Path, args: &[&str]) -> Result<String, String> {
    check(args, run(cwd, args, false, READ_TIMEOUT)?)
}

/// Read-only git call with its own timeout, for background reads that must
/// give up sooner than [`READ_TIMEOUT`].
pub fn read_within(cwd: &Path, args: &[&str], timeout_secs: u64) -> Result<String, String> {
    check(args, run(cwd, args, false, timeout_secs)?)
}

/// Read-only call that yields `None` on failure (missing ref, unborn HEAD, ...).
pub fn try_read(cwd: &Path, args: &[&str]) -> Option<String> {
    read(cwd, args).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Mutating local git call.
pub fn write(cwd: &Path, args: &[&str]) -> Result<String, String> {
    check(args, run(cwd, args, true, WRITE_TIMEOUT)?)
}

/// Mutating call that talks to a remote. Returns stdout and stderr combined,
/// since git reports network progress and results on stderr.
pub fn network(cwd: &Path, args: &[&str]) -> Result<String, String> {
    network_within(cwd, args, NETWORK_TIMEOUT)
}

/// [`network`], with a timeout of its own (a clone can take far longer).
pub fn network_within(cwd: &Path, args: &[&str], timeout_secs: u64) -> Result<String, String> {
    let out = run(cwd, args, true, timeout_secs)?;
    let combined = format!("{}{}", out.stdout, out.stderr).trim().to_string();
    check(args, out).map(|_| combined)
}

/// Runs another command-line program (not git) the same way: argument array,
/// the extended PATH, no stdin, prompts disabled, and a timeout. Returns
/// stdout when it exits with 0.
pub fn run_program(program: &str, args: &[&str], timeout_secs: u64) -> Result<String, String> {
    let mut child = Command::new(program)
        .args(args)
        .env("PATH", search_path())
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run {program}: {e}"))?;
    let mut out_pipe = child.stdout.take().expect("stdout piped");
    let mut err_pipe = child.stderr.take().expect("stderr piped");
    let out_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out_pipe.read_to_end(&mut buf);
        buf
    });
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = err_pipe.read_to_end(&mut buf);
        buf
    });
    let status = match child.wait_timeout(Duration::from_secs(timeout_secs)).map_err(|e| e.to_string())? {
        Some(status) => status,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("{program} timed out"));
        }
    };
    let stdout = String::from_utf8_lossy(&out_thread.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&err_thread.join().unwrap_or_default()).into_owned();
    if status.success() { Ok(stdout) } else { Err(stderr.trim().to_string()) }
}

#[cfg(test)]
mod tests {
    use super::command;

    #[test]
    fn errors_name_the_git_command_past_its_options() {
        assert_eq!(command(&["-c", "protocol.ext.allow=never", "clone", "--", "url"]), "clone");
        assert_eq!(command(&["-C", "/repo", "fetch", "--all"]), "fetch");
        assert_eq!(command(&["--no-pager", "log"]), "log");
    }
}
