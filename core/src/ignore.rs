//! Adding ignore rules for files: to the shared `.gitignore` at the top of
//! the repository, or to `info/exclude`, which only this clone reads.

use crate::git;
use crate::read;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// A path written so that gitignore matching treats it literally: glob
/// characters and backslashes are escaped, as are trailing spaces (which git
/// would otherwise drop). Leading `#` and `!` need nothing, since every rule
/// built here starts with `/` or `*`.
pub fn escape(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for c in path.chars() {
        if matches!(c, '*' | '?' | '[' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    let kept = out.trim_end_matches(' ').len();
    let spaces = out.len() - kept;
    out.truncate(kept);
    out.extend(std::iter::repeat_n("\\ ", spaces));
    out
}

/// The rule for `path`: exactly this file, every file with its extension, or
/// its folder.
pub fn rule(path: &str, scope: &str) -> Result<String, String> {
    // A line break in a name would start a second rule.
    if !read::is_inside(path) || path.chars().any(char::is_control) {
        return Err(format!("Invalid path {path:?}"));
    }
    match scope {
        "file" => Ok(format!("/{}", escape(path))),
        "extension" => {
            let name = path.rsplit('/').next().unwrap_or(path);
            match name.rsplit_once('.') {
                Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => Ok(format!("*.{}", escape(ext))),
                _ => Err(format!("{name} has no extension")),
            }
        }
        "folder" => match path.rsplit_once('/') {
            Some((dir, _)) => Ok(format!("/{}/", escape(dir))),
            None => Err(format!("{path} is not inside a folder")),
        },
        other => Err(format!("Unknown ignore scope {other}")),
    }
}

/// `.gitignore` at the top of the working tree, or this clone's `info/exclude`.
pub fn target(root: &Path, place: &str) -> Result<PathBuf, String> {
    match place {
        "gitignore" => Ok(root.join(".gitignore")),
        "exclude" => {
            let path = git::read(root, &["rev-parse", "--git-path", "info/exclude"])?;
            let path = PathBuf::from(path.trim());
            Ok(if path.is_absolute() { path } else { root.join(path) })
        }
        other => Err(format!("Unknown ignore file {other}")),
    }
}

/// Appends `rules` that are not in `file` yet, keeping its line endings and
/// making sure the last existing line is terminated first. Returns how many
/// were added.
pub fn append(file: &Path, rules: &[String]) -> Result<usize, String> {
    // A repository can commit `.gitignore` as a link to anywhere; never write through one.
    match std::fs::symlink_metadata(file) {
        Ok(m) if !m.file_type().is_file() => return Err(format!("{} is not a regular file", file.display())),
        _ => {}
    }
    let existing = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("{}: {e}", file.display())),
    };
    let text = String::from_utf8_lossy(&existing);
    let crlf = text.contains("\r\n");
    let present: Vec<&str> = text.lines().map(|l| l.trim_end_matches('\r')).collect();
    let mut fresh: Vec<&String> = Vec::new();
    for rule in rules {
        if !present.contains(&rule.as_str()) && !fresh.contains(&rule) {
            fresh.push(rule);
        }
    }
    if fresh.is_empty() {
        return Ok(0);
    }
    let newline = if crlf { "\r\n" } else { "\n" };
    let mut out = existing.clone();
    if !out.is_empty() && !out.ends_with(b"\n") {
        out.extend_from_slice(newline.as_bytes());
    }
    for rule in &fresh {
        out.extend_from_slice(rule.as_bytes());
        out.extend_from_slice(newline.as_bytes());
    }
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    std::fs::write(file, out).map_err(|e| format!("{}: {e}", file.display()))?;
    Ok(fresh.len())
}

/// Whether git shows any of `paths` (relative to `root`): one that no ignore
/// rule covers, or that is tracked all the same. When git can't tell, yes.
pub fn any_visible(root: &Path, paths: &HashSet<PathBuf>) -> bool {
    if paths.is_empty() {
        return false;
    }
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(path.as_os_str().as_encoded_bytes());
        input.push(0);
    }
    // Prints the ignored ones, leaving out tracked files.
    match git::run_raw(root, &["check-ignore", "-z", "--stdin"], false, 15, Some(&input)) {
        Ok(out) if out.code == 0 => out.stdout.iter().filter(|b| **b == 0).count() < paths.len(),
        // It refuses paths inside a submodule: those are for the submodule to judge.
        Ok(out) if out.code == 128 => {
            let subs = submodules(root);
            let mut inside: HashMap<&PathBuf, HashSet<PathBuf>> = HashMap::new();
            let mut own = HashSet::new();
            for path in paths {
                match subs.iter().find_map(|s| path.strip_prefix(s).ok().filter(|r| !r.as_os_str().is_empty()).map(|r| (s, r))) {
                    Some((sub, rest)) => {
                        inside.entry(sub).or_default().insert(rest.to_path_buf());
                    }
                    None => {
                        own.insert(path.clone());
                    }
                }
            }
            // Nothing set apart: it failed for another reason.
            inside.is_empty() || any_visible(root, &own) || inside.iter().any(|(sub, rest)| any_visible(&root.join(sub), rest))
        }
        _ => true,
    }
}

/// The submodules' folders, as the index lists them.
fn submodules(root: &Path) -> Vec<PathBuf> {
    git::read(root, &["ls-files", "-s", "-z"])
        .unwrap_or_default()
        .split('\0')
        .filter(|entry| entry.starts_with("160000 "))
        .filter_map(|entry| entry.split_once('\t').map(|(_, path)| PathBuf::from(path)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_match_only_the_named_path() {
        assert_eq!(rule("app/[id]/page.tsx", "file").unwrap(), "/app/\\[id]/page.tsx");
        assert_eq!(rule("#notes!.txt", "file").unwrap(), "/#notes!.txt");
        assert_eq!(rule("a*b?.log", "file").unwrap(), "/a*b?.log".replace('*', "\\*").replace('?', "\\?"));
        assert_eq!(rule("dir/trailing  ", "file").unwrap(), "/dir/trailing\\ \\ ");
        assert_eq!(rule("logs/today.log", "extension").unwrap(), "*.log");
        assert_eq!(rule("logs/today.log", "folder").unwrap(), "/logs/");
        assert!(rule(".env", "extension").is_err());
        assert!(rule("top.txt", "folder").is_err());
        assert!(rule("../out.txt", "file").is_err());
        assert!(rule("a\n!important", "file").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rules_are_never_written_through_a_link() {
        let dir = std::env::temp_dir().join(format!("trellis-ignore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let outside = dir.join("outside.txt");
        std::fs::write(&outside, "keep\n").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join(".gitignore")).unwrap();
        assert!(append(&dir.join(".gitignore"), &["/x".into()]).is_err());
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "keep\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tracked_files_are_visible_whatever_the_rules_say() {
        let dir = std::env::temp_dir().join(format!("trellis-visible-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("agent")).unwrap();
        std::fs::write(dir.join("agent/kept.md"), "x").unwrap();
        std::fs::write(dir.join("agent/local.md"), "x").unwrap();
        git::write(&dir, &["init", "-q", "-b", "main"]).unwrap();
        git::write(&dir, &["add", "agent/kept.md"]).unwrap();
        std::fs::write(dir.join(".gitignore"), "agent/\n").unwrap();
        let visible = |paths: &[&str]| any_visible(&dir, &paths.iter().map(PathBuf::from).collect());
        assert!(!visible(&[]));
        assert!(!visible(&["agent/local.md", "agent/gone.md"]));
        assert!(visible(&["agent/kept.md"]), "tracked in an ignored folder");
        assert!(visible(&["agent/local.md", "other é.txt"]));

        // A submodule's files are judged by its own rules.
        let sub = dir.join("sub");
        std::fs::create_dir_all(sub.join("build")).unwrap();
        std::fs::write(sub.join(".gitignore"), "build/\n").unwrap();
        git::write(&sub, &["init", "-q", "-b", "main"]).unwrap();
        git::write(&sub, &["add", "."]).unwrap();
        git::write(&sub, &["-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-qm", "x"]).unwrap();
        git::write(&dir, &["-c", "advice.addEmbeddedRepo=false", "add", "sub"]).unwrap();
        assert!(!visible(&["sub/build/x", "agent/local.md"]));
        assert!(visible(&["sub/build/x", "sub/new.txt"]));
        assert!(visible(&["sub/build/x", "new.txt"]));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
