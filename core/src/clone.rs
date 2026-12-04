//! Repositories from outside any open one: cloning a new one, and the recent
//! ones as the welcome screen lists them (where they are, on what branch).

use crate::git;
use crate::read;
use serde::Serialize;
use std::path::{Path, PathBuf};

/// The user's home folder, for `~` in paths shown and typed.
pub fn home() -> Option<PathBuf> {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var).map(PathBuf::from).filter(|p| p.is_absolute())
}

/// `path` with the home folder written as `~`, as a shell would show it.
pub fn tilde(path: &str, home: Option<&Path>) -> String {
    let Some(home) = home.and_then(Path::to_str).map(|h| h.trim_end_matches('/')).filter(|h| !h.is_empty()) else {
        return path.to_string();
    };
    match path.strip_prefix(home) {
        Some("") => "~".to_string(),
        Some(rest) if rest.starts_with('/') => format!("~{rest}"),
        _ => path.to_string(),
    }
}

/// `~/x` typed for a folder, made absolute.
fn expand(path: &str, home: Option<&Path>) -> PathBuf {
    match (path.strip_prefix('~'), home) {
        (Some(""), Some(home)) => home.to_path_buf(),
        (Some(rest), Some(home)) if rest.starts_with('/') => home.join(rest.trim_start_matches('/')),
        _ => PathBuf::from(path),
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    pub path: String,
    /// The path with the home folder as `~`.
    pub display: String,
    /// Its branch, or `detached at abc1234`; none when it can't be read.
    pub head: Option<String>,
    /// The folder is gone, or no longer a repository.
    pub missing: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Recents {
    pub home: Option<String>,
    pub repos: Vec<Recent>,
}

/// Where each of `paths` is and what is checked out there, read side by side
/// (each is one quick git call).
pub fn recents(paths: &[String]) -> Recents {
    let home = home();
    let repos = std::thread::scope(|scope| {
        let reads: Vec<_> = paths
            .iter()
            .map(|path| {
                let home = home.as_deref();
                scope.spawn(move || {
                    let dir = Path::new(path);
                    // A repository of its own, not a folder inside another
                    // (its .git gone, under a repository at ~).
                    let root = git::try_read(dir, &["rev-parse", "--show-toplevel"]);
                    let same = |root: &str| match (Path::new(root).canonicalize(), dir.canonicalize()) {
                        (Ok(a), Ok(b)) => a == b,
                        _ => false,
                    };
                    let missing = !dir.is_dir() || !root.as_deref().is_some_and(same);
                    let head = if missing {
                        None
                    } else {
                        git::try_read(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).or_else(|| {
                            git::try_read(dir, &["rev-parse", "--short=7", "HEAD"]).map(|sha| format!("detached at {sha}"))
                        })
                    };
                    Recent { path: path.clone(), display: tilde(path, home), head, missing }
                })
            })
            .collect();
        reads.into_iter().filter_map(|r| r.join().ok()).collect()
    });
    Recents { home: home.map(|h| h.to_string_lossy().into_owned()), repos }
}

/// The folder `git clone` makes for `url`: the last part of its path,
/// without `.git` (`git@github.com:owner/repo.git` → `repo`).
pub fn folder_name(url: &str) -> Option<String> {
    let mut rest = url.trim().trim_end_matches(['/', '\\']);
    rest = rest.strip_suffix("/.git").unwrap_or(rest).trim_end_matches(['/', '\\']);
    let last = rest.rsplit(['/', '\\', ':']).next()?;
    let name = last.strip_suffix(".git").unwrap_or(last);
    valid_name(name).then(|| name.to_string())
}

/// One plain folder name: not a path, not `.` or `..`, not an option.
fn valid_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.starts_with('-') && !name.contains(['/', '\\', '\0'])
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Cloned {
    /// The new repository's root, to open.
    pub root: String,
    pub name: String,
}

/// A clone of a big repository over a slow link takes a while: an hour, not
/// the five minutes of a fetch.
const CLONE_TIMEOUT: u64 = 3600;

/// Clones `url` into a new folder in `parent` (named `name`, or after the
/// repository). Credentials come from git's own helpers; it never prompts.
pub fn clone(url: &str, parent: &str, name: Option<&str>) -> Result<Cloned, String> {
    let url = url.trim();
    if url.is_empty() {
        return Err("Enter the address of the repository to clone".into());
    }
    if url.starts_with('-') {
        return Err(format!("{url} is not a repository address"));
    }
    let name = match name.map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) if valid_name(n) => n.to_string(),
        Some(n) => return Err(format!("{n} is not a folder name")),
        None => folder_name(url).ok_or_else(|| format!("Couldn't tell a folder name from {url}"))?,
    };
    let parent = expand(parent.trim(), home().as_deref());
    if !parent.is_absolute() {
        return Err(format!("{} is not a full path: start it at / or ~", parent.display()));
    }
    if !parent.is_dir() {
        return Err(format!("{} is not a folder", parent.display()));
    }
    let target = parent.join(&name);
    // git clones into an empty folder, but not over anything else.
    if target.exists() && std::fs::read_dir(&target).map_or(true, |mut d| d.next().is_some()) {
        return Err(format!("{} already exists. Choose another folder.", target.display()));
    }
    let target_text = target.to_str().ok_or("The folder's path is not valid text")?;
    let existed = target.exists();
    // The folder is claimed before git starts, so that what is cleared after
    // a failure is this call's: if something else makes it first, this fails
    // here and touches nothing.
    if !existed {
        std::fs::create_dir(&target).map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => format!("{} already exists. Choose another folder.", target.display()),
            _ => format!("Couldn't create {}: {e}", target.display()),
        })?;
    }
    // The `ext::` transport runs commands: never from a typed address.
    let cloned = git::network_within(&parent, &["-c", "protocol.ext.allow=never", "clone", "--", url, target_text], CLONE_TIMEOUT);
    if let Err(e) = cloned {
        // Something else filled the folder before git got to it: theirs.
        if e.contains("already exists and is not an empty directory") {
            return Err(e);
        }
        // git tidies up after itself, but not when it is stopped (timed out):
        // what it left would block every retry. Only what this call made, or
        // filled, goes: the folder was not there, or was empty.
        // A stopped git's helpers may still be writing for a moment: try a
        // few times, and say so if something stays.
        let left = |t: &Path| if existed { std::fs::read_dir(t).map_or(false, |mut d| d.next().is_some()) } else { t.exists() };
        for _ in 0..5 {
            if let Ok(entries) = std::fs::read_dir(&target) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let _ = if entry.file_type().is_ok_and(|t| t.is_dir()) { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
                }
            }
            if !existed {
                let _ = std::fs::remove_dir(&target);
            }
            if !left(&target) {
                return Err(e);
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        return Err(format!("{e}\n\nPart of the clone is left in {}: delete it before trying again.", target.display()));
    }
    let repo = read::resolve(&target)?;
    Ok(Cloned { root: repo.root, name: repo.name })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_names_follow_git() {
        let cases = [
            ("https://github.com/JensenWD/trellis.git", Some("trellis")),
            ("https://github.com/JensenWD/trellis", Some("trellis")),
            ("https://github.com/JensenWD/trellis/", Some("trellis")),
            ("git@github.com:JensenWD/trellis.git", Some("trellis")),
            ("ssh://git@host:22/team/api.git", Some("api")),
            ("/srv/git/project/.git", Some("project")),
            ("file:///srv/git/tools.git", Some("tools")),
            ("https://example.com/", Some("example.com")),
            ("..", None),
            ("", None),
        ];
        for (url, want) in cases {
            assert_eq!(folder_name(url).as_deref(), want, "{url}");
        }
    }

    #[test]
    fn home_is_shown_as_a_tilde() {
        let home = Path::new("/Users/ada");
        assert_eq!(tilde("/Users/ada/projects/trellis", Some(home)), "~/projects/trellis");
        assert_eq!(tilde("/Users/ada", Some(home)), "~");
        assert_eq!(tilde("/Users/adam/x", Some(home)), "/Users/adam/x");
        assert_eq!(tilde("/srv/x", Some(home)), "/srv/x");
        assert_eq!(tilde("/srv/x", None), "/srv/x");
        assert_eq!(expand("~/code", Some(home)), PathBuf::from("/Users/ada/code"));
        assert_eq!(expand("~", Some(home)), PathBuf::from("/Users/ada"));
        assert_eq!(expand("/srv", Some(home)), PathBuf::from("/srv"));
    }

    #[test]
    fn clone_refuses_what_it_should_not_run() {
        let dir = std::env::temp_dir();
        let parent = dir.to_str().unwrap();
        assert!(clone("", parent, None).is_err());
        assert!(clone("--upload-pack=touch /tmp/x", parent, None).unwrap_err().contains("not a repository address"));
        assert!(clone("https://example.com/a.git", "relative/dir", None).unwrap_err().contains("not a full path"));
        assert!(clone("https://example.com/a.git", parent, Some("../x")).unwrap_err().contains("not a folder name"));
    }
}
