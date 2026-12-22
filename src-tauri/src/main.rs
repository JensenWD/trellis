// Trellis desktop shell: a thin Tauri wrapper around `trellis-core`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, UserAttentionType};
use trellis_core::workspaces::{self, Queued, Seen};

/// The repository being watched: which (its git directory and top folder),
/// and its watcher once that is set up.
#[derive(Default)]
struct Watched {
    target: Option<(String, String)>,
    watcher: Option<RecommendedWatcher>,
}

#[derive(Default)]
struct WatchState(Arc<Mutex<Watched>>);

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

/// What a file event means for the repository on screen.
#[derive(Debug, PartialEq)]
enum Change {
    /// Refs, HEAD, the index…: always a reload.
    Git,
    /// A path in the working tree, relative to its top: a reload unless git
    /// ignores it.
    File(PathBuf),
}

/// Sorts a changed path: `git` and `tree` are the shared git directory and
/// the top of the working tree, each as given and canonicalised. `None` needs
/// no reload.
fn change(git: &[PathBuf], tree: &[PathBuf], path: &Path) -> Option<Change> {
    let in_tree = tree.iter().find_map(|b| path.strip_prefix(b).ok());
    // A worktree kept inside its bare repository's folder: its files are not git's.
    let nested = in_tree.is_some() && tree.iter().any(|t| git.iter().any(|g| t.starts_with(g)));
    if !nested && git.iter().any(|b| path.starts_with(b)) {
        return (!is_noise(git, path)).then_some(Change::Git);
    }
    let Some(rel) = in_tree else {
        return Some(Change::Git);
    };
    // The top folder itself says nothing its files don't, and a nested
    // repository's git directory is its own business.
    if rel.as_os_str().is_empty() || rel.iter().any(|c| c == ".git") {
        return None;
    }
    Some(Change::File(rel.to_path_buf()))
}

/// Changes are reported once they pause this long…
const QUIET: Duration = Duration::from_millis(250);
/// …or after this long when they don't pause: an install or a build writing
/// ignored files without end must not hold back a real change.
const AT_MOST: Duration = Duration::from_secs(1);
/// How old an index lock may be and still mean git is at work: one left by a
/// crash, or held by a commit whose message is being written, doesn't count.
const LOCK_HOLDS: Duration = Duration::from_secs(30);

/// Whether git is rewriting the working tree (a checkout, a merge, a stash):
/// until it is done the files and the index don't belong together.
fn being_rewritten(index_lock: &Path) -> bool {
    std::fs::metadata(index_lock)
        .and_then(|m| m.modified())
        .is_ok_and(|at| at.elapsed().map_or(true, |age| age < LOCK_HOLDS))
}

/// Watches a repository's git directory and working tree, and calls `changed`
/// (debounced) when either changes in a way the UI shows. Stops when the
/// returned watcher is dropped.
fn watch_repo(git: &Path, root: &Path, changed: impl Fn() + Send + 'static) -> notify::Result<RecommendedWatcher> {
    // Events may name a directory by its canonical path (/private/var/...).
    let both = |p: &Path| {
        let mut bases = vec![p.to_path_buf()];
        bases.extend(std::fs::canonicalize(p).ok().filter(|c| c != p));
        bases
    };
    let (git_bases, tree_bases) = (both(git), both(root));
    let (tx, rx) = mpsc::channel::<Change>();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        // Reading a file (as every reload does) is no change; events the
        // system dropped may have been anything.
        if event.kind.is_access() {
            return;
        }
        if event.need_rescan() {
            let _ = tx.send(Change::Git);
            return;
        }
        for change in event.paths.iter().filter_map(|p| change(&git_bases, &tree_bases, p)) {
            let _ = tx.send(change);
        }
    })?;
    watcher.watch(git, RecursiveMode::Recursive)?;
    // Without the working tree (say, too many folders for the system to
    // watch) the git directory is still worth watching.
    if let Err(e) = watcher.watch(root, RecursiveMode::Recursive) {
        eprintln!("Not watching the files of {}: {e}", root.display());
    }

    // The thread ends when the watcher (and with it the sender) is dropped.
    let root = root.to_path_buf();
    let index_lock = trellis_core::read::locate(&root).map_or_else(|| git.to_path_buf(), |r| PathBuf::from(r.git_dir)).join("index.lock");
    std::thread::spawn(move || {
        while let Ok(first) = rx.recv() {
            let mut reload = false;
            let mut files = HashSet::new();
            let mut take = |change| match change {
                Change::Git => reload = true,
                Change::File(path) => {
                    files.insert(path);
                }
            };
            take(first);
            loop {
                let begun = Instant::now();
                while begun.elapsed() < AT_MOST {
                    match rx.recv_timeout(QUIET) {
                        Ok(change) => take(change),
                        Err(mpsc::RecvTimeoutError::Timeout) => break,
                        Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    }
                }
                if !being_rewritten(&index_lock) {
                    break;
                }
            }
            if reload || trellis_core::ignore::any_visible(&root, &files) {
                changed();
            }
        }
    });
    Ok(watcher)
}

/// Watches the repository on screen (its shared git directory `dir` and the
/// working tree at `root`) and emits `repo-changed` when it changes, including
/// from outside the app. Setting it up can take a while in a large tree, so
/// that happens on a thread of its own.
#[tauri::command]
fn watch(app: AppHandle, state: State<WatchState>, dir: String, root: String) -> Result<(), String> {
    let target = Some((dir, root));
    let mut watched = state.0.lock().map_err(|e| e.to_string())?;
    if watched.target == target {
        return Ok(());
    }
    watched.target = target.clone();
    let previous = watched.watcher.take();
    drop(watched);

    let shared = state.0.clone();
    std::thread::spawn(move || {
        drop(previous);
        let Some((dir, root)) = &target else { return };
        let begun = Instant::now();
        let reporter = app.clone();
        let made = watch_repo(Path::new(dir), Path::new(root), move || {
            let _ = reporter.emit("repo-changed", ());
        });
        let Ok(mut watched) = shared.lock() else { return };
        // Another tab was shown meanwhile: this one is no longer wanted.
        if watched.target != target {
            return;
        }
        match made {
            Ok(watcher) => watched.watcher = Some(watcher),
            Err(e) => {
                eprintln!("Not watching {root}: {e}");
                watched.target = None; // tried again the next time it is shown
            }
        }
        drop(watched);
        // What changed while it was being set up went unseen.
        if begun.elapsed() > QUIET {
            let _ = app.emit("repo-changed", ());
        }
    });
    Ok(())
}

// ---- the attention queue ---------------------------------------------------------

/// How often the open repositories' agents are read for the attention queue.
const ATTENTION_EVERY: Duration = Duration::from_secs(10);

/// The repositories open in the window (the UI says which), and a way to
/// make the attention thread read them right away.
struct Attention {
    roots: Mutex<Vec<String>>,
    wake: Mutex<mpsc::Sender<()>>,
}

/// The repositories whose agents feed the attention queue: every open tab.
#[tauri::command]
fn attention_roots(state: State<Arc<Attention>>, roots: Vec<String>) {
    if let Ok(mut r) = state.roots.lock() {
        *r = roots;
    }
    if let Ok(wake) = state.wake.lock() {
        let _ = wake.send(());
    }
}

/// Reads the queue every [`ATTENTION_EVERY`] (and whenever the open
/// repositories change) on a thread of its own, so it keeps going while the
/// window is hidden: sets the dock badge to how many workspaces need you or
/// are ready to review, bounces the dock icon once when one arrives while
/// the window isn't focused, and sends every reading to the UI.
fn watch_attention(app: AppHandle, state: Arc<Attention>, wake: mpsc::Receiver<()>) {
    std::thread::spawn(move || {
        let mut seen: Option<Seen> = None;
        let mut last: Option<Vec<Queued>> = None;
        let mut badge = None;
        let mut woken = true;
        loop {
            let roots = state.roots.lock().map(|r| r.clone()).unwrap_or_default();
            let items = workspaces::attention(&roots);
            let arrived = workspaces::arrivals(seen.as_ref(), &items);
            let count = workspaces::urgent_count(&items) as i64;
            if let Some(window) = app.get_webview_window("main") {
                let next = (count > 0).then_some(count);
                if next != badge {
                    let _ = window.set_badge_count(next);
                    badge = next;
                }
                if !arrived.is_empty() && !window.is_focused().unwrap_or(true) {
                    let _ = window.request_user_attention(Some(UserAttentionType::Informational));
                }
            }
            // Only news goes to the UI: a change, an arrival, or an answer to
            // a wake-up (new tabs, the window coming back).
            if woken || !arrived.is_empty() || last.as_ref() != Some(&items) {
                let _ = app.emit("attention", json!({ "items": items, "arrivals": arrived, "urgent": count }));
            }
            if !roots.is_empty() {
                seen = Some(Seen::of(&roots, &items));
            }
            last = Some(items);
            // Wait for the next reading; drain wake-ups that came meanwhile.
            woken = match wake.recv_timeout(ATTENTION_EVERY) {
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
                Err(mpsc::RecvTimeoutError::Timeout) => false,
                Ok(()) => {
                    while wake.try_recv().is_ok() {}
                    true
                }
            };
        }
    });
}

fn main() {
    // `trellis-app hook <agent> …`: run by the hooks connecting an agent
    // installs. Updates a session record and exits
    // without ever starting the app.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if trellis_core::connect::run_hook(&args) {
        return;
    }
    // The hooks run this very binary, so they always match the app.
    if let Ok(exe) = std::env::current_exe() {
        trellis_core::connect::set_hook_program(exe);
    }
    let (wake, woken) = mpsc::channel();
    let attention = Arc::new(Attention { roots: Mutex::new(Vec::new()), wake: Mutex::new(wake) });
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(WatchState::default())
        .manage(attention.clone())
        .setup(move |app| {
            watch_attention(app.handle().clone(), attention, woken);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![core, initial_repo, watch, attention_roots])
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

    #[test]
    fn working_tree_paths_are_told_from_the_git_directory() {
        let git = [PathBuf::from("/work/app/.git")];
        let tree = [PathBuf::from("/work/app")];
        let of = |p: &str| change(&git, &tree, Path::new(p));
        assert_eq!(of("/work/app/.git/HEAD"), Some(Change::Git));
        assert_eq!(of("/work/app/.git/trellis-cache.json.tmp"), None, "Trellis's own files never reload it");
        assert_eq!(of("/work/app/src/a.txt"), Some(Change::File("src/a.txt".into())));
        assert_eq!(of("/work/app/.gitignore"), Some(Change::File(".gitignore".into())));
        assert_eq!(of("/work/app"), None);
        assert_eq!(of("/work/app/vendor/lib/.git/index"), None, "a nested repository's");
        // A linked worktree: its `.git` is a file, the git directory elsewhere.
        let linked = [PathBuf::from("/work/app-agent")];
        assert_eq!(change(&git, &linked, Path::new("/work/app-agent/.git")), None);
        assert_eq!(change(&git, &linked, Path::new("/work/app-agent/a.txt")), Some(Change::File("a.txt".into())));
        assert_eq!(change(&git, &linked, Path::new("/work/app/.git/worktrees/app-agent/index")), Some(Change::Git));
        // A worktree inside its bare repository's folder.
        let bare = [PathBuf::from("/work/proj.git")];
        let inside = [PathBuf::from("/work/proj.git/main")];
        let of = |p: &str| change(&bare, &inside, Path::new(p));
        assert_eq!(of("/work/proj.git/main/yarn.lock"), Some(Change::File("yarn.lock".into())));
        assert_eq!(of("/work/proj.git/refs/heads/main"), Some(Change::Git));
        assert_eq!(of("/work/proj.git/worktrees/main/index"), Some(Change::Git));
    }

    /// A fixture repository ignoring `/build/`, watched with real file events.
    struct WatchedRepo {
        dir: PathBuf,
        work: PathBuf,
        reloads: mpsc::Receiver<()>,
        _watcher: RecommendedWatcher,
    }

    impl WatchedRepo {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("trellis-watch-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let work = trellis_core::fixture::build(&dir).expect("fixture builds");
            std::fs::write(work.join(".git/info/exclude"), "/build/\n").unwrap();
            std::fs::create_dir_all(work.join("build")).unwrap();
            let (tx, reloads) = mpsc::channel();
            let watcher = watch_repo(&work.join(".git"), &work, move || {
                let _ = tx.send(());
            })
            .unwrap();
            let watched = WatchedRepo { dir, work, reloads, _watcher: watcher };
            watched.settle();
            watched
        }
        /// Lets the reloads of what came before pass.
        fn settle(&self) {
            while self.reloads.recv_timeout(Duration::from_millis(1500)).is_ok() {}
        }
        fn reloads_within(&self, secs: u64) -> bool {
            self.reloads.recv_timeout(Duration::from_secs(secs)).is_ok()
        }
    }

    impl Drop for WatchedRepo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn edits_in_the_working_tree_reload() {
        let w = WatchedRepo::new("edits");
        std::fs::write(w.work.join("README.md"), "edited by an agent\n").unwrap();
        assert!(w.reloads_within(10), "an edit");
        w.settle();
        std::fs::write(w.work.join("brand-new.txt"), "new\n").unwrap();
        assert!(w.reloads_within(10), "a new file");
        w.settle();
        std::fs::remove_file(w.work.join("brand-new.txt")).unwrap();
        assert!(w.reloads_within(10), "a deleted file");
    }

    #[test]
    fn a_reload_and_ignored_files_never_reload() {
        let w = WatchedRepo::new("quiet");
        trellis_core::read::snapshot(&w.work, 100).unwrap();
        std::fs::write(w.work.join("build/out.txt"), "x").unwrap();
        assert!(!w.reloads_within(3));
    }

    #[test]
    fn endless_ignored_writes_do_not_hold_back_an_edit() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let w = WatchedRepo::new("busy");
        let stop = Arc::new(AtomicBool::new(false));
        let (busy, stopped) = (w.work.join("build/busy.txt"), stop.clone());
        let writer = std::thread::spawn(move || {
            while !stopped.load(Ordering::Relaxed) {
                std::fs::write(&busy, "x").unwrap();
                std::thread::sleep(Duration::from_millis(50));
            }
        });
        std::fs::write(w.work.join("README.md"), "edited\n").unwrap();
        let reloaded = w.reloads_within(8);
        stop.store(true, Ordering::Relaxed);
        writer.join().unwrap();
        assert!(reloaded);
    }

    #[test]
    fn nothing_reloads_while_git_rewrites_the_files() {
        let w = WatchedRepo::new("rewrite");
        let lock = w.work.join(".git/index.lock");
        std::fs::write(&lock, "").unwrap();
        std::fs::write(w.work.join("README.md"), "half way\n").unwrap();
        assert!(!w.reloads_within(3), "while the index is locked");
        std::fs::remove_file(&lock).unwrap();
        assert!(w.reloads_within(8), "once it is done");
    }
}
