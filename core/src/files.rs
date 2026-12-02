//! Working-tree file contents kept as git objects, so that actions which
//! overwrite files (discards, restoring a file from a commit, applying a file
//! from a stash) can be undone.
//!
//! Contents are stored raw (`hash-object --no-filters`), exactly as they were
//! on disk, and written back byte for byte, so line-ending conversion, LFS
//! and other filters never change what comes back. The objects are not
//! referenced by any ref: like a dropped stash, they stay in the object store
//! until git's garbage collection prunes unreachable objects (two weeks by
//! default).

use crate::git;
use crate::read;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Content {
    pub blob: String,
    /// `100644`, `100755` or `120000` (a symbolic link).
    pub mode: String,
}

/// One file before and after an action. `None`: the file did not exist.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FileChange {
    pub path: String,
    pub before: Option<Content>,
    pub after: Option<Content>,
}

#[cfg(unix)]
fn link_bytes(target: &Path) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    target.as_os_str().as_bytes().to_vec()
}

#[cfg(not(unix))]
fn link_bytes(target: &Path) -> Vec<u8> {
    target.to_string_lossy().into_owned().into_bytes()
}

#[cfg(unix)]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(_: &std::fs::Metadata) -> bool {
    false
}

/// Refuses paths that leave the repository, including through a symbolic
/// link in a parent folder.
fn checked(root: &Path, path: &str) -> Result<std::path::PathBuf, String> {
    if !read::is_inside(path) {
        return Err(format!("Invalid path {path}"));
    }
    let full = root.join(path);
    let mut dir = full.parent();
    while let Some(d) = dir {
        if d == root || !d.starts_with(root) {
            break;
        }
        if std::fs::symlink_metadata(d).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(format!("{path} is inside a symbolic link"));
        }
        dir = d.parent();
    }
    Ok(full)
}

fn hash_bytes(root: &Path, data: &[u8], write: bool) -> Result<String, String> {
    let args: &[&str] = if write {
        &["hash-object", "-w", "--no-filters", "--stdin"]
    } else {
        &["hash-object", "--no-filters", "--stdin"]
    };
    let out = git::write_stdin(root, args, data)?;
    Ok(String::from_utf8_lossy(&out).trim().to_string())
}

/// The files at `paths` as they are on disk now. With `write`, their
/// contents are added to the object store so they can be restored later.
/// Fails for anything that cannot be restored byte for byte (a folder, such
/// as a submodule).
pub fn read_all(root: &Path, paths: &[&str], write: bool) -> Result<Vec<Option<Content>>, String> {
    let mut found: Vec<Option<Content>> = vec![None; paths.len()];
    // Regular files are hashed by one git process; links one at a time.
    let mut batch: Vec<(usize, &str, &'static str)> = Vec::new();
    for (i, path) in paths.iter().enumerate() {
        let full = checked(root, path)?;
        let meta = match std::fs::symlink_metadata(&full) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("{path}: {e}")),
        };
        if meta.file_type().is_symlink() {
            let target = std::fs::read_link(&full).map_err(|e| format!("{path}: {e}"))?;
            let blob = hash_bytes(root, &link_bytes(&target), write)?;
            found[i] = Some(Content { blob, mode: "120000".into() });
        } else if meta.is_file() {
            let mode = if is_executable(&meta) { "100755" } else { "100644" };
            // `--stdin-paths` reads a line starting with `"` as a C-quoted
            // name and drops a trailing CR: hash those names one at a time.
            if path.contains(['\n', '\r']) || path.starts_with('"') {
                let data = std::fs::read(&full).map_err(|e| format!("{path}: {e}"))?;
                found[i] = Some(Content { blob: hash_bytes(root, &data, write)?, mode: mode.into() });
            } else {
                batch.push((i, path, mode));
            }
        } else {
            return Err(format!("{path} is not a file"));
        }
    }
    if !batch.is_empty() {
        let mut args = vec!["hash-object"];
        if write {
            args.push("-w");
        }
        args.extend(["--no-filters", "--stdin-paths"]);
        let input: String = batch.iter().map(|(_, p, _)| format!("{p}\n")).collect();
        let out = git::write_stdin(root, &args, input.as_bytes())?;
        let out = String::from_utf8_lossy(&out);
        let shas: Vec<&str> = out.lines().map(str::trim).collect();
        if shas.len() != batch.len() {
            return Err("Could not save the files' contents".into());
        }
        for ((i, _, mode), sha) in batch.iter().zip(shas) {
            found[*i] = Some(Content { blob: sha.to_string(), mode: mode.to_string() });
        }
    }
    Ok(found)
}

/// Puts `content` at `path` (`None` removes the file).
///
/// The new content is read and written beside the file first, then renamed
/// over it, so a failure never leaves the file missing.
pub fn write(root: &Path, path: &str, content: Option<&Content>) -> Result<(), String> {
    let full = checked(root, path)?;
    let existing = std::fs::symlink_metadata(&full).ok();
    if existing.as_ref().is_some_and(|m| m.is_dir()) {
        return Err(format!("{path} is a folder"));
    }
    let Some(content) = content else {
        if existing.is_some() {
            std::fs::remove_file(&full).map_err(|e| format!("{path}: {e}"))?;
        }
        return Ok(());
    };
    let bytes = git::read_bytes(root, &["cat-file", "blob", &content.blob])?;
    let parent = full.parent().ok_or_else(|| format!("Invalid path {path}"))?;
    std::fs::create_dir_all(parent).map_err(|e| format!("{path}: {e}"))?;
    let name = full.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let temp = parent.join(format!(".{name}.trellis-{}", std::process::id()));
    let _ = std::fs::remove_file(&temp);
    let written = if content.mode == "120000" {
        make_link(&bytes, &temp)
    } else {
        std::fs::write(&temp, &bytes).and_then(|_| set_executable(&temp, content.mode == "100755"))
    };
    let placed = written.and_then(|_| std::fs::rename(&temp, &full));
    if let Err(e) = placed {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("{path}: {e}"));
    }
    Ok(())
}

#[cfg(unix)]
fn make_link(target: &[u8], at: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    std::os::unix::fs::symlink(std::ffi::OsStr::from_bytes(target), at)
}

#[cfg(not(unix))]
fn make_link(target: &[u8], at: &Path) -> std::io::Result<()> {
    // Git checks links out as plain files holding the target where links are unsupported.
    std::fs::write(at, target)
}

#[cfg(unix)]
fn set_executable(path: &Path, exec: bool) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = std::fs::metadata(path)?.permissions();
    let mode = perms.mode();
    perms.set_mode(if exec { mode | ((mode & 0o444) >> 2) } else { mode & !0o111 });
    std::fs::set_permissions(path, perms)
}

#[cfg(not(unix))]
fn set_executable(_: &Path, _: bool) -> std::io::Result<()> {
    Ok(())
}

/// Pairs the recorded contents with the files as they are after the action,
/// leaving out files the action did not change.
pub fn changes(root: &Path, paths: &[&str], before: Option<Vec<Option<Content>>>) -> Option<Vec<FileChange>> {
    let before = before?;
    let after = read_all(root, paths, true).ok()?;
    let list: Vec<FileChange> = paths
        .iter()
        .zip(before)
        .zip(after)
        .filter(|((_, b), a)| b != a)
        .map(|((path, before), after)| FileChange { path: path.to_string(), before, after })
        .collect();
    (!list.is_empty()).then_some(list)
}

/// Why `files` can't be taken from one side of their change to the other
/// (`undo`: back to `before`): a file no longer holds what the other side
/// left there, or the content to put back was pruned by git. `None`: they can.
pub fn obstacle(root: &Path, files: &[FileChange], undo: bool) -> Result<Option<String>, String> {
    let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
    let now = read_all(root, &paths, false)?;
    for (f, current) in files.iter().zip(&now) {
        let expected = if undo { &f.after } else { &f.before };
        if current != expected {
            return Ok(Some(format!("{} has changed since", f.path)));
        }
    }
    for f in files {
        let target = if undo { &f.before } else { &f.after };
        if let Some(c) = target {
            if git::read(root, &["cat-file", "-e", &c.blob]).is_err() {
                return Ok(Some(format!("the saved content of {} is gone (git has cleaned it up)", f.path)));
            }
        }
    }
    Ok(None)
}

/// Writes every file's `before` (`undo`) or `after` content. Check
/// [`obstacle`] first.
pub fn apply(root: &Path, files: &[FileChange], undo: bool) -> Result<(), String> {
    for f in files {
        write(root, &f.path, if undo { f.before.as_ref() } else { f.after.as_ref() })?;
    }
    Ok(())
}
