//! Trellis core: everything the UI needs from Git, with no GUI dependencies.
//!
//! The desktop shell and the dev server both funnel requests through
//! [`dispatch`], so the two always behave identically.

pub mod avatars;
pub mod clone;
pub mod conflict;
pub mod connect;
pub mod files;
pub mod fixture;
pub mod git;
pub mod github;
pub mod graph;
pub mod ignore;
pub mod ops;
pub mod patch;
pub mod read;
pub mod session;
pub mod terminal;
pub mod workspaces;

use serde_json::{json, Value};
use std::path::Path;

fn text<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key).and_then(Value::as_str).ok_or_else(|| format!("Missing \"{key}\""))
}

fn opt<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

/// Writes `bytes` to `path` through `tmp` (a new file next to it, given
/// `permissions` if any), renamed over it: a reader sees the old file or the
/// new one, never half of one. On failure nothing is left behind.
pub(crate) fn write_atomic(path: &Path, tmp: &Path, bytes: &[u8], permissions: Option<std::fs::Permissions>) -> std::io::Result<()> {
    use std::io::Write;
    let _ = std::fs::remove_file(tmp);
    let result = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp)
        .and_then(|mut file| {
            if let Some(permissions) = permissions {
                file.set_permissions(permissions)?;
            }
            file.write_all(bytes)?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

pub fn dispatch(cmd: &str, args: &Value) -> Result<Value, String> {
    match cmd {
        "resolve" => to_value(read::resolve(Path::new(text(args, "path")?))?),
        // The welcome screen's recent repositories: where they are and on what branch.
        "recents" => {
            let paths: Vec<String> = ops::list(args, "paths").into_iter().map(str::to_string).collect();
            to_value(clone::recents(&paths))
        }
        "clone" => to_value(clone::clone(text(args, "url")?, text(args, "parent")?, opt(args, "name"))?),
        "snapshot" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(read::DEFAULT_LIMIT);
            let fast = args.get("fast").and_then(Value::as_bool).unwrap_or(false);
            // A malformed filter is ignored rather than failing the load.
            let filter: read::GraphFilter =
                args.get("filter").and_then(|f| serde_json::from_value(f.clone()).ok()).unwrap_or_default();
            to_value(read::snapshot_filtered(Path::new(text(args, "root")?), limit, fast, &filter)?)
        }
        "cached" => Ok(read::cached(Path::new(text(args, "path")?)).map_or(Value::Null, Value::String)),
        "detail" => to_value(read::commit_detail(Path::new(text(args, "root")?), text(args, "sha")?)?),
        "diff" => read::diff(
            Path::new(text(args, "root")?),
            text(args, "kind")?,
            text(args, "path")?,
            opt(args, "orig"),
            opt(args, "sha"),
            opt(args, "parent"),
        )
        .map(Value::String),
        "fileHistory" => {
            let limit = args.get("limit").and_then(Value::as_u64).map_or(read::HISTORY_LIMIT, |n| n as usize);
            to_value(read::file_history(Path::new(text(args, "root")?), text(args, "path")?, opt(args, "rev"), limit)?)
        }
        "avatars" => {
            let repo = read::resolve(Path::new(text(args, "root")?))?;
            let authors: Vec<(String, String)> = args
                .get("authors")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|a| Some((a.get("email")?.as_str()?.to_string(), a.get("sha")?.as_str()?.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            to_value(avatars::github_avatars(&repo, &authors))
        }
        "remotes" => to_value(read::remote_info(Path::new(text(args, "root")?))?),
        "pullRequests" => {
            let repo = read::resolve(Path::new(text(args, "root")?))?;
            to_value(github::pull_requests(Path::new(&repo.root)))
        }
        // Everything said on one pull request, read when it is shown.
        "pullRequestComments" => {
            let repo = read::resolve(Path::new(text(args, "root")?))?;
            let number = args.get("number").and_then(Value::as_u64).ok_or("Missing \"number\"")?;
            to_value(github::conversation(Path::new(&repo.root), number))
        }
        "createPullRequest" => {
            let repo = read::resolve(Path::new(text(args, "root")?))?;
            to_value(github::create(Path::new(&repo.root), args)?)
        }
        "openUrl" => github::open_url(text(args, "url")?).map(|_| Value::Null),
        // Agent workspaces: every worktree with its state and agent record.
        // Read separately from the snapshot, so it never slows a load.
        "workspaces" => to_value(workspaces::list(Path::new(text(args, "root")?))?),
        "workspaceReview" => {
            let repo = read::resolve(Path::new(text(args, "root")?))?;
            to_value(workspaces::review(&repo, text(args, "path")?)?)
        }
        // What discarding a workspace would lose, counted now.
        "workspaceLoss" => {
            let repo = read::resolve(Path::new(text(args, "root")?))?;
            to_value(workspaces::loss(&repo, text(args, "path")?)?)
        }
        // Coding agents' hooks, which sign their sessions in to their worktrees.
        "agentSetup" => to_value(connect::status()),
        "agentConnect" => to_value(connect::connect(text(args, "agent")?)?),
        "agentDisconnect" => to_value(connect::disconnect(text(args, "agent")?)?),
        // A workspace's Ghostty tab, brought forward (or opened).
        "openTerminal" => {
            let others: Vec<std::path::PathBuf> = ops::list(args, "others").into_iter().map(std::path::PathBuf::from).collect();
            let pid = args.get("pid").and_then(Value::as_u64).and_then(|p| u32::try_from(p).ok());
            to_value(terminal::open_in_ghostty(Path::new(text(args, "path")?), pid, &others)?)
        }
        // The attention queue across open repositories: agents only, cheap.
        // `since` is the `seen` of the previous reading: what arrived since.
        "attention" => {
            let roots: Vec<String> = ops::list(args, "roots").into_iter().map(str::to_string).collect();
            let since: Option<workspaces::Seen> = args.get("since").and_then(|v| serde_json::from_value(v.clone()).ok());
            let items = workspaces::attention(&roots);
            let arrivals = workspaces::arrivals(since.as_ref(), &items);
            to_value(json!({
                "items": items,
                "arrivals": arrivals,
                "urgent": workspaces::urgent_count(&items),
                "seen": workspaces::Seen::of(&roots, &items),
            }))
        }
        "commitInfo" => to_value(read::commit_info(Path::new(text(args, "root")?))),
        "blame" => to_value(read::blame(Path::new(text(args, "root")?), text(args, "path")?, opt(args, "rev"))?),
        "conflict" => {
            let repo = read::resolve(Path::new(text(args, "root")?))?;
            to_value(conflict::read(&repo, text(args, "path")?)?)
        }
        "op" => ops::run(
            Path::new(text(args, "root")?),
            text(args, "op")?,
            args.get("params").unwrap_or(&json!({})),
        ),
        "reveal" => reveal(text(args, "path")?).map(|_| Value::Null),
        other => Err(format!("Unknown command {other}")),
    }
}

/// Shows a path in the platform file manager.
fn reveal(path: &str) -> Result<(), String> {
    // Only existing absolute directories: never a URL, an option or a file to launch.
    let dir = Path::new(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(format!("{path} is not a directory"));
    }
    let program = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "windows") {
        "explorer"
    } else {
        "xdg-open"
    };
    std::process::Command::new(program)
        .arg(path)
        .spawn()
        .map(drop)
        .map_err(|e| e.to_string())
}
