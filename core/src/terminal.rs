//! Bringing a workspace's terminal forward: the Ghostty tab its agent runs
//! in, through Ghostty's scripting (Apple events, macOS). Ghostty says for
//! each terminal its folder, its title and the process in the foreground,
//! so the tab is found by the agent's process first, then by folder; with
//! no tab there, a new one is opened in the workspace's folder.
//!
//! The scripts are fixed text: the terminal id and the folder are passed as
//! arguments, never written into them.

use crate::{git, workspaces};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Long enough for the user to answer macOS's question the first time
/// (may Trellis control Ghostty?), which holds the script until they do.
const TIMEOUT: u64 = 120;

/// What runs the scripts: macOS's `osascript`, or a stand-in the browser
/// tests name in `TRELLIS_OSASCRIPT` (so they never drive a real Ghostty).
fn osascript() -> String {
    std::env::var("TRELLIS_OSASCRIPT").ok().filter(|p| !p.is_empty()).unwrap_or_else(|| "/usr/bin/osascript".into())
}

/// Every terminal: its id, title, folder and foreground process. Nothing
/// when Ghostty isn't running (asking would start it).
const LIST: &str = r#"function run() {
  const app = Application('Ghostty')
  if (!app.running()) return 'null'
  return JSON.stringify(app.terminals().map(t => ({ id: t.id(), title: t.name(), dir: t.workingDirectory(), pid: t.pid() })))
}"#;

/// Focuses the terminal `argv[0]`, bringing its window and Ghostty forward.
const FOCUS: &str = r#"function run(argv) {
  const app = Application('Ghostty')
  const terminal = app.terminals().find(t => t.id() === argv[0])
  if (!terminal) return 'gone'
  app.focus(terminal)
  app.activate()
  return 'ok'
}"#;

/// A new tab (or window, with none open) in the folder `argv[0]`.
const NEW_TAB: &str = r#"function run(argv) {
  const app = Application('Ghostty')
  const config = { initialWorkingDirectory: argv[0] }
  if (app.windows().length) app.newTab({ withConfiguration: config })
  else app.newWindow({ withConfiguration: config })
  app.activate()
  return 'ok'
}"#;

/// A Ghostty terminal, as its scripting describes it.
#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct Terminal {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub dir: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
}

/// What opening the terminal did.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    /// `focused`: an open tab was brought forward. `opened`: a new tab.
    pub how: &'static str,
    /// The tab's title, when one was focused.
    pub title: Option<String>,
}

/// Runs a script; Ghostty's and macOS's refusals in words.
fn script(source: &str, args: &[&str]) -> Result<String, String> {
    let mut argv = vec!["-l", "JavaScript", "-e", source, "--"];
    argv.extend_from_slice(args);
    git::run_program(&osascript(), &argv, TIMEOUT).map(|out| out.trim().to_string()).map_err(|e| {
        // -1743: the Automation permission was declined (or never asked).
        if e.contains("-1743") || e.contains("Not authorized") || e.contains("not allowed") {
            "macOS blocked Trellis from controlling Ghostty. Allow it under System Settings → Privacy & Security → Automation.".into()
        } else if e.contains("-600") || e.contains("isn’t running") || e.contains("isn't running") {
            "Ghostty isn't running.".into()
        } else if e.contains("-1728") || e.contains("Can’t get") || e.contains("Can't get") {
            "This Ghostty can't be scripted the way Trellis asks (checked with Ghostty 1.4).".into()
        } else if e.contains("timed out") {
            "Ghostty did not answer. If macOS asked whether Trellis may control Ghostty, allow it and try again.".into()
        } else {
            format!("Ghostty did not answer: {e}")
        }
    })
}

/// The agent's process and those above it: a terminal whose foreground
/// process is one of them runs the agent (the agent itself, or the
/// launcher that started it).
fn lineage(pid: u32) -> Vec<u32> {
    let mut chain = vec![pid];
    let mut at = pid;
    for _ in 0..16 {
        match workspaces::parent(at) {
            Some((parent, _)) if parent > 1 && !chain.contains(&parent) => {
                chain.push(parent);
                at = parent;
            }
            _ => break,
        }
    }
    chain
}

/// Whether `dir` is `root` or inside it.
fn within(dir: &Path, root: &Path) -> bool {
    dir.starts_with(root)
}

/// Whether a title looks like an agent's: Claude Code puts a glyph before
/// its session's name (`✳ Fix the login`, a spinner while it works).
fn agent_title(title: &str) -> bool {
    title.trim_start().chars().next().is_some_and(|c| !c.is_alphanumeric() && !c.is_ascii())
}

/// The terminal to bring forward for the workspace at `path`: one running
/// the agent (`lineage`, nearest the agent first), else one in the
/// workspace's folder (not in another worktree inside it, from `others`),
/// an agent's tab before a plain shell.
pub fn pick<'a>(terminals: &'a [Terminal], path: &Path, others: &[PathBuf], lineage: &[u32]) -> Option<&'a Terminal> {
    for pid in lineage {
        if let Some(t) = terminals.iter().find(|t| t.pid == Some(*pid)) {
            return Some(t);
        }
    }
    let nested: Vec<&PathBuf> = others.iter().filter(|o| o.as_path() != path && within(o, path)).collect();
    let here: Vec<&Terminal> = terminals
        .iter()
        .filter(|t| t.dir.as_deref().map(Path::new).is_some_and(|d| within(d, path) && !nested.iter().any(|n| within(d, n))))
        .collect();
    here.iter().find(|t| agent_title(&t.title)).or_else(|| here.first()).copied()
}

/// Brings forward the Ghostty tab of the workspace at `path` (whose agent,
/// if any, is process `pid`; `others` are the repository's other
/// worktrees), or opens a new tab there.
pub fn open_in_ghostty(path: &Path, pid: Option<u32>, others: &[PathBuf]) -> Result<Opened, String> {
    if !cfg!(target_os = "macos") && std::env::var_os("TRELLIS_OSASCRIPT").is_none() {
        return Err("Opening Ghostty tabs works on macOS only.".into());
    }
    if !path.is_absolute() || !path.is_dir() {
        return Err(format!("{} is not a folder", path.display()));
    }
    let path_text = path.to_str().ok_or("The workspace's path is not valid text")?;
    let listed = script(LIST, &[])?;
    let terminals: Vec<Terminal> = match listed.as_str() {
        "null" => return Err("Ghostty isn't running.".into()),
        text => serde_json::from_str(text).map_err(|_| "Ghostty's answer could not be read.".to_string())?,
    };
    let chain = pid.filter(|p| *p > 1).map(lineage).unwrap_or_default();
    if let Some(terminal) = pick(&terminals, path, others, &chain) {
        if script(FOCUS, &[&terminal.id])? == "ok" {
            return Ok(Opened { how: "focused", title: Some(terminal.title.clone()) });
        }
    }
    script(NEW_TAB, &[path_text])?;
    Ok(Opened { how: "opened", title: None })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(id: &str, title: &str, dir: &str, pid: u32) -> Terminal {
        Terminal { id: id.into(), title: title.into(), dir: Some(dir.into()), pid: Some(pid) }
    }

    #[test]
    fn the_agents_own_tab_comes_first() {
        let terminals = [t("a", "zsh", "/w/app-x", 10), t("b", "✳ Fix the login", "/w/app-x/src", 20), t("c", "codex", "/elsewhere", 30)];
        let path = Path::new("/w/app-x");
        // The agent's process is in the foreground of a tab, wherever its folder.
        assert_eq!(pick(&terminals, path, &[], &[30]).map(|t| t.id.as_str()), Some("c"));
        // A launcher above the agent's process counts too, nearest first.
        assert_eq!(pick(&terminals, path, &[], &[99, 30, 10]).map(|t| t.id.as_str()), Some("c"));
        // No process to go by: a tab in the folder, an agent's before a shell.
        assert_eq!(pick(&terminals, path, &[], &[]).map(|t| t.id.as_str()), Some("b"));
        assert_eq!(pick(&terminals[..1], path, &[], &[]).map(|t| t.id.as_str()), Some("a"));
        assert!(pick(&terminals, Path::new("/w/other"), &[], &[]).is_none());
    }

    #[test]
    fn a_tab_in_a_worktree_inside_this_one_is_that_ones() {
        let main = Path::new("/w/app");
        let inner = PathBuf::from("/w/app/.worktrees/x");
        let terminals = [t("in", "zsh", "/w/app/.worktrees/x/src", 1_000), t("main", "zsh", "/w/app", 1_001)];
        assert_eq!(pick(&terminals, main, &[inner.clone(), main.to_path_buf()], &[]).map(|t| t.id.as_str()), Some("main"));
        assert_eq!(pick(&terminals, &inner, &[main.to_path_buf()], &[]).map(|t| t.id.as_str()), Some("in"));
        // `/w/app-x` is not inside `/w/app`.
        assert!(pick(&[t("x", "zsh", "/w/app-x", 5)], main, &[], &[]).is_none());
    }

    #[test]
    fn titles_with_a_glyph_are_agents() {
        assert!(agent_title("✳ Fix the login") && agent_title("◐ PR #993"));
        assert!(!agent_title("zsh") && !agent_title("php artisan solo") && !agent_title("~/w") && !agent_title(""));
    }
}
