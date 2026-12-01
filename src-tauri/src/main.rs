// Trellis desktop shell: a thin Tauri wrapper around `trellis-core`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::Value;
use std::path::Path;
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

fn is_noise(path: &Path) -> bool {
    let text = path.to_string_lossy();
    text.ends_with(".lock")
        || text.contains("/objects/")
        || text.contains("trellis-journal")
        || text.ends_with("/objects")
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
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(event) = res {
            if event.paths.iter().any(|p| !is_noise(p)) {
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
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(WatchState::default())
        .invoke_handler(tauri::generate_handler![core, initial_repo, watch])
        .run(tauri::generate_context!())
        .expect("error while running Trellis");
}
