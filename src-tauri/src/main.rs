// Trellis desktop shell: a thin Tauri wrapper around `trellis-core`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
struct WatchState(Mutex<Option<(String, RecommendedWatcher)>>);

/// Runs a core command off the UI thread so slow git calls never freeze the window.
#[tauri::command]
async fn core(cmd: String, args: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || trellis_core::dispatch(&cmd, &args))
        .await
        .map_err(|e| e.to_string())?
}

/// Repository path passed on the command line, if any.
#[tauri::command]
fn initial_repo() -> Option<String> {
    std::env::args().skip(1).find(|a| !a.starts_with('-') && Path::new(a).is_dir())
}

/// Files Trellis itself keeps in a git directory (each also written through
/// a temporary copy next to it), and agent session records, which agents
/// rewrite as often as they like: the workspace list reads those on a timer
/// of its own, so they must never reload the repository.
const OWN_FILES: [&str; 4] = ["trellis-cache.json", "trellis-journal.json", "trellis-avatars.json", "trellis-agent.json"];

/// Whether a change under the watched git directory needs no reload: lock
/// files, the object store, and the files Trellis writes itself (in the git
/// directory or a worktree's). Only the path below the watched directory is
/// looked at, so where the repository lives never matters. `bases` is the
/// watched directory as given and canonicalised; a path under neither counts.
fn is_noise(bases: &[PathBuf], path: &Path) -> bool {
    fn text(c: Option<&std::ffi::OsStr>) -> &str {
        c.and_then(|n| n.to_str()).unwrap_or("")
    }
    if text(path.file_name()).ends_with(".lock") {
        return true;
    }
    let Some(rel) = bases.iter().find_map(|b| path.strip_prefix(b).ok()) else {
        return false;
    };
    let parts: Vec<&str> = rel.iter().map(|c| text(Some(c))).collect();
    let own = |file: &str| OWN_FILES.iter().any(|f| file.strip_prefix(f).is_some_and(|rest| rest.is_empty() || rest.starts_with('.')));
    match parts.as_slice() {
        ["objects", ..] => true,
        [file] => own(file),
        ["worktrees", _, file] => own(file),
        _ => false,
    }
}

/// Watches a repository's git directory and emits `repo-changed` (debounced)
/// when refs, HEAD or the index change, including from outside the app.
#[tauri::command]
fn watch(app: AppHandle, state: State<WatchState>, dir: String) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if guard.as_ref().is_some_and(|(current, _)| *current == dir) {
        return Ok(());
    }
    *guard = None;

    let (tx, rx) = mpsc::channel::<()>();
    // Events may name the directory by its canonical path (/private/var/...).
    let mut bases = vec![PathBuf::from(&dir)];
    bases.extend(std::fs::canonicalize(&dir).ok().filter(|c| *c != bases[0]));
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(event) = res {
            if event.paths.iter().any(|p| !is_noise(&bases, p)) {
                let _ = tx.send(());
            }
        }
    })
    .map_err(|e| e.to_string())?;
    watcher.watch(Path::new(&dir), RecursiveMode::Recursive).map_err(|e| e.to_string())?;

    // The thread ends when the watcher (and with it the sender) is dropped.
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            while rx.recv_timeout(Duration::from_millis(250)).is_ok() {}
            let _ = app.emit("repo-changed", ());
        }
    });

    *guard = Some((dir, watcher));
    Ok(())
}

fn main() {
    // `trellis-app hook claude-code`: run by the Claude Code hooks that
    // "Connect Claude Code" installs. Updates a session record and exits
    // without ever starting the app.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("hook") {
        if let Ok(cwd) = std::env::current_dir() {
            trellis_core::connect::run_hook(&args[1..], &cwd);
        }
        return;
    }
    // The hooks run this very binary, so they always match the app.
    if let Ok(exe) = std::env::current_exe() {
        trellis_core::connect::set_hook_program(exe);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(WatchState::default())
        .invoke_handler(tauri::generate_handler![core, initial_repo, watch])
        .run(tauri::generate_context!())
        .expect("error while running Trellis");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noise_is_judged_below_the_watched_directory() {
        // A repository whose own path contains "trellis-" and "objects".
        let base = PathBuf::from("/work/objects/trellis-fork/.git");
        let bases = [base.clone()];
        let noise = |rel: &str| is_noise(&bases, &base.join(rel));
        for rel in [
            "objects/ab/cdef",
            "objects",
            "index.lock",
            "refs/heads/main.lock",
            "trellis-cache.json",
            "trellis-cache.json.tmp",
            "trellis-journal.json",
            "trellis-avatars.json.tmp",
            "worktrees/trellis-feature/trellis-avatars.json",
            "trellis-agent.json",
            "worktrees/agent-1/trellis-agent.json",
            "worktrees/agent-1/trellis-agent.json.tmp",
        ] {
            assert!(noise(rel), "{rel} is noise");
        }
        for rel in [
            "HEAD",
            "index",
            "refs/heads/main",
            "refs/heads/trellis-cache.json",
            "refs/heads/objects/x",
            "packed-refs",
            "worktrees/trellis-feature/HEAD",
            "worktrees/trellis-feature/index",
            "worktrees/agent-1/trellis-agent.jsonx",
        ] {
            assert!(!noise(rel), "{rel} is a change");
        }
        // Anything outside the watched directory reloads.
        assert!(!is_noise(&bases, Path::new("/elsewhere/objects/ab")));
    }
}
