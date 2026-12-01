//! Merge conflicts: reading the conflict markers out of a working file and
//! writing back a resolution.
//!
//! Files are handled as bytes throughout, so CRLF line endings, a missing
//! final newline and non-UTF-8 content survive a resolution exactly. The UI
//! receives text for display only; a resolution comes back as one choice per
//! conflict and is rebuilt here from the bytes on disk, after checking that
//! the file has not changed since it was shown.

use crate::git;
use crate::read::{self, RepoInfo};
use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Shortest marker git writes (`conflict-marker-size` can make them longer).
const MIN_MARKER: usize = 7;

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    /// The text after the marker, e.g. `HEAD` or `feature/login`.
    pub label: String,
    pub text: String,
}

#[derive(Serialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Part {
    Text { text: String },
    Conflict { ours: Side, base: Option<Side>, theirs: Side },
}

/// Names for the two sides of every conflict in the repository, derived from
/// the operation in progress. Used where a file has no markers to read labels
/// from (binary files, modify/delete conflicts).
#[derive(Serialize, Debug, Clone, Default, PartialEq)]
pub struct Sides {
    pub ours: String,
    pub theirs: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub path: String,
    /// Identifies the bytes that were read; a resolution must send it back.
    pub fingerprint: String,
    pub parts: Vec<Part>,
    pub conflicts: usize,
    /// Why the file can only be resolved by taking one side whole.
    pub whole_file: Option<String>,
    /// Which index stages exist: base, ours, theirs.
    pub stages: [bool; 3],
    pub sides: Sides,
}

/// How to resolve one conflict.
#[derive(Debug, Clone, PartialEq)]
pub enum Choice {
    Ours,
    Theirs,
    OursThenTheirs,
    TheirsThenOurs,
    /// Edited text; line endings are converted to the file's.
    Text(String),
}

impl Choice {
    pub fn from_json(value: &serde_json::Value) -> Result<Choice, String> {
        if let Some(text) = value.get("text").and_then(|t| t.as_str()) {
            return Ok(Choice::Text(text.to_string()));
        }
        match value.get("take").and_then(|t| t.as_str()) {
            Some("ours") => Ok(Choice::Ours),
            Some("theirs") => Ok(Choice::Theirs),
            Some("ours-theirs") => Ok(Choice::OursThenTheirs),
            Some("theirs-ours") => Ok(Choice::TheirsThenOurs),
            _ => Err("Every conflict needs a choice".into()),
        }
    }
}

// ---- parsing ------------------------------------------------------------------

struct Raw<'a> {
    ours_label: String,
    base_label: Option<String>,
    theirs_label: String,
    ours: Vec<&'a [u8]>,
    base: Option<Vec<&'a [u8]>>,
    theirs: Vec<&'a [u8]>,
    /// Line ending of the marker lines, used for edited text.
    eol: &'static [u8],
    /// The closing marker is the last line of the file.
    at_eof: bool,
}

enum RawPart<'a> {
    Text(Vec<&'a [u8]>),
    Conflict(Raw<'a>),
}

/// Lines including their terminators; the last one may have none.
fn lines(bytes: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut start = 0;
    for (i, b) in bytes.iter().enumerate() {
        if *b == b'\n' {
            out.push(&bytes[start..=i]);
            start = i + 1;
        }
    }
    if start < bytes.len() {
        out.push(&bytes[start..]);
    }
    out
}

fn run(line: &[u8], ch: u8) -> usize {
    line.iter().take_while(|b| **b == ch).count()
}

fn ends_marker(line: &[u8], at: usize) -> bool {
    line.get(at).is_none_or(|b| b.is_ascii_whitespace())
}

/// A marker of exactly `size` characters, followed by whitespace or the end.
fn is_marker(line: &[u8], ch: u8, size: usize) -> bool {
    run(line, ch) == size && ends_marker(line, size)
}

fn label(line: &[u8], size: usize) -> String {
    String::from_utf8_lossy(&line[size..]).trim().to_string()
}

fn parse(bytes: &[u8]) -> Result<Vec<RawPart<'_>>, String> {
    let all = lines(bytes);
    let mut parts = Vec::new();
    let mut text: Vec<&[u8]> = Vec::new();
    let mut i = 0;
    while i < all.len() {
        let line = all[i];
        let size = run(line, b'<');
        if size < MIN_MARKER || !ends_marker(line, size) {
            text.push(line);
            i += 1;
            continue;
        }
        let (mut ours, mut base, mut theirs) = (Vec::new(), None::<Vec<&[u8]>>, Vec::new());
        let mut base_label = None;
        let mut section = 0; // 0 ours, 1 base, 2 theirs
        let mut closed = None;
        let mut j = i + 1;
        while j < all.len() {
            let l = all[j];
            match section {
                0 if is_marker(l, b'|', size) => {
                    section = 1;
                    base_label = Some(label(l, size));
                    base = Some(Vec::new());
                }
                0 | 1 if is_marker(l, b'=', size) => section = 2,
                2 if is_marker(l, b'>', size) => {
                    closed = Some(label(l, size));
                    break;
                }
                0 => ours.push(l),
                1 => base.as_mut().expect("base section").push(l),
                _ => theirs.push(l),
            }
            j += 1;
        }
        let theirs_label = closed.ok_or("A conflict marker is never closed")?;
        if !text.is_empty() {
            parts.push(RawPart::Text(std::mem::take(&mut text)));
        }
        parts.push(RawPart::Conflict(Raw {
            ours_label: label(line, size),
            base_label,
            theirs_label,
            ours,
            base,
            theirs,
            eol: if line.ends_with(b"\r\n") { b"\r\n" } else { b"\n" },
            at_eof: j + 1 == all.len(),
        }));
        i = j + 1;
    }
    if !text.is_empty() {
        parts.push(RawPart::Text(text));
    }
    Ok(parts)
}

fn joined(lines: &[&[u8]]) -> Vec<u8> {
    lines.concat()
}

fn shown(lines: &[&[u8]]) -> String {
    String::from_utf8_lossy(&joined(lines)).into_owned()
}

/// FNV-1a over the bytes, plus their length.
pub fn fingerprint(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}-{}", bytes.len())
}

// ---- paths ----------------------------------------------------------------------

/// The absolute path of a working-tree file that may be read or replaced:
/// `path` must be a plain relative path, the directory holding it must
/// resolve inside the repository, and the file itself must not be a link.
pub fn confined(root: &Path, path: &str) -> Result<PathBuf, String> {
    if !read::is_inside(path) {
        return Err(format!("Invalid path {path}"));
    }
    let root = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let full = root.join(path);
    let (Some(parent), Some(name)) = (full.parent(), full.file_name()) else {
        return Err(format!("Invalid path {path}"));
    };
    let parent = std::fs::canonicalize(parent).map_err(|_| format!("{path} does not exist"))?;
    if !parent.starts_with(&root) || parent.starts_with(root.join(".git")) {
        return Err(format!("{path} is outside the working tree"));
    }
    let target = parent.join(name);
    match std::fs::symlink_metadata(&target) {
        Ok(meta) if meta.file_type().is_symlink() => Err(format!("{path} is a symbolic link")),
        Ok(meta) if !meta.is_file() => Err(format!("{path} is not a regular file")),
        _ => Ok(target),
    }
}

/// Which stages (base, ours, theirs) the index holds for `path`.
pub fn stages(root: &Path, path: &str) -> Result<[bool; 3], String> {
    let out = git::read(root, &["--literal-pathspecs", "ls-files", "-u", "-z", "--", path])?;
    let mut found = [false; 3];
    for entry in out.split('\0') {
        // <mode> <object> <stage>\t<path>
        let Some((meta, name)) = entry.split_once('\t') else { continue };
        if name != path {
            continue;
        }
        if let Some(stage) = meta.rsplit(' ').next().and_then(|s| s.parse::<usize>().ok()) {
            if (1..=3).contains(&stage) {
                found[stage - 1] = true;
            }
        }
    }
    Ok(found)
}

fn conflicted(root: &Path, path: &str) -> Result<[bool; 3], String> {
    let found = stages(root, path)?;
    if found.iter().any(|s| *s) { Ok(found) } else { Err(format!("{path} is not in conflict")) }
}

// ---- labels ---------------------------------------------------------------------

/// A branch, remote branch or tag at `rev`, or its short hash.
fn name_of(root: &Path, rev: &str) -> String {
    git::try_read(
        root,
        &["for-each-ref", "--points-at", rev, "--format=%(refname:short)", "refs/heads", "refs/remotes", "refs/tags"],
    )
    .and_then(|out| out.lines().next().map(str::to_string))
    .or_else(|| git::try_read(root, &["rev-parse", "--short", rev]))
    .unwrap_or_else(|| rev.to_string())
}

/// `abc1234 (subject)`, the way git labels a commit in conflict markers.
fn described(root: &Path, rev: &str) -> String {
    git::try_read(root, &["log", "-1", "--format=%h (%s)", rev, "--"]).unwrap_or_else(|| rev.to_string())
}

pub fn sides(repo: &RepoInfo, state: Option<&str>) -> Sides {
    let root = Path::new(&repo.root);
    let branch = || git::try_read(root, &["symbolic-ref", "--short", "-q", "HEAD"]).unwrap_or_else(|| "HEAD".into());
    match state {
        Some("merge") => Sides { ours: branch(), theirs: name_of(root, "MERGE_HEAD") },
        Some("rebase") => {
            let git_dir = Path::new(&repo.git_dir);
            let onto = ["rebase-merge/onto", "rebase-apply/onto"]
                .iter()
                .find_map(|f| std::fs::read_to_string(git_dir.join(f)).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && !s.starts_with('-'));
            Sides {
                ours: match onto {
                    Some(onto) => format!("HEAD (rebasing onto {})", name_of(root, &onto)),
                    None => "HEAD".into(),
                },
                theirs: described(root, "REBASE_HEAD"),
            }
        }
        Some("cherry-pick") => Sides { ours: branch(), theirs: described(root, "CHERRY_PICK_HEAD") },
        Some("revert") => Sides { ours: branch(), theirs: format!("parent of {}", described(root, "REVERT_HEAD")) },
        _ => Sides { ours: format!("{} (current)", branch()), theirs: "incoming changes".into() },
    }
}

// ---- reading ----------------------------------------------------------------------

pub fn read(repo: &RepoInfo, path: &str) -> Result<ConflictFile, String> {
    let root = Path::new(&repo.root);
    let stages = conflicted(root, path)?;
    let sides = sides(repo, read::op_state(&repo.git_dir));
    let mut file = ConflictFile {
        path: path.to_string(),
        fingerprint: String::new(),
        parts: Vec::new(),
        conflicts: 0,
        whole_file: None,
        stages,
        sides,
    };
    let target = match confined(root, path) {
        Ok(target) => target,
        Err(e) if e.ends_with("symbolic link") || e.ends_with("regular file") => {
            file.whole_file = Some(format!("{e}, so it can only be resolved by taking one side."));
            return Ok(file);
        }
        Err(e) if e.ends_with("does not exist") => {
            file.whole_file = Some("The file was deleted on one side.".into());
            return Ok(file);
        }
        Err(e) => return Err(e),
    };
    let bytes = match std::fs::read(&target) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            file.whole_file = Some("The file was deleted on one side.".into());
            return Ok(file);
        }
        Err(e) => return Err(e.to_string()),
    };
    file.fingerprint = fingerprint(&bytes);
    if bytes.iter().take(8000).any(|b| *b == 0) {
        file.whole_file = Some("Binary file: choose one side for the whole file.".into());
        return Ok(file);
    }
    let parts = match parse(&bytes) {
        Ok(parts) => parts,
        Err(e) => {
            file.whole_file = Some(format!("{e}: choose one side for the whole file."));
            return Ok(file);
        }
    };
    for part in parts {
        file.parts.push(match part {
            RawPart::Text(lines) => Part::Text { text: shown(&lines) },
            RawPart::Conflict(c) => {
                file.conflicts += 1;
                Part::Conflict {
                    ours: Side { label: c.ours_label, text: shown(&c.ours) },
                    base: c.base.map(|b| Side { label: c.base_label.unwrap_or_default(), text: shown(&b) }),
                    theirs: Side { label: c.theirs_label, text: shown(&c.theirs) },
                }
            }
        });
    }
    if file.conflicts == 0 {
        file.whole_file = Some("The file has no conflict markers: choose one side for the whole file.".into());
    }
    Ok(file)
}

// ---- resolving --------------------------------------------------------------------

fn strip_eol(mut bytes: Vec<u8>) -> Vec<u8> {
    if bytes.ends_with(b"\r\n") {
        bytes.truncate(bytes.len() - 2);
    } else if bytes.ends_with(b"\n") {
        bytes.pop();
    }
    bytes
}

/// Rebuilds the file from `bytes` with one choice per conflict.
/// `ends_with_newline(stage)` tells whether that side's version of the file
/// ended with a newline: git adds one inside a conflict at the end of the
/// file, and taking that side must not keep it.
fn assemble(
    bytes: &[u8],
    choices: &[Choice],
    ends_with_newline: &mut dyn FnMut(u8) -> bool,
) -> Result<Vec<u8>, String> {
    let parts = parse(bytes)?;
    let count = parts.iter().filter(|p| matches!(p, RawPart::Conflict(_))).count();
    if count != choices.len() {
        return Err("The file changed since it was opened. Reopen it and resolve again.".into());
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut choices = choices.iter();
    for part in parts {
        let c = match part {
            RawPart::Text(lines) => {
                out.extend(joined(&lines));
                continue;
            }
            RawPart::Conflict(c) => c,
        };
        // Only a conflict at the very end can have lost a missing newline.
        let (ours_nl, theirs_nl) = if c.at_eof { (ends_with_newline(2), ends_with_newline(3)) } else { (true, true) };
        let side = |lines: &[&[u8]], newline: bool| {
            let text = joined(lines);
            if newline { text } else { strip_eol(text) }
        };
        match choices.next().expect("counted above") {
            Choice::Ours => out.extend(side(&c.ours, ours_nl)),
            Choice::Theirs => out.extend(side(&c.theirs, theirs_nl)),
            Choice::OursThenTheirs => {
                out.extend(side(&c.ours, true));
                out.extend(side(&c.theirs, theirs_nl));
            }
            Choice::TheirsThenOurs => {
                out.extend(side(&c.theirs, true));
                out.extend(side(&c.ours, ours_nl));
            }
            Choice::Text(text) => {
                // Edited text ends the way the current version of the file does.
                let text = text.replace("\r\n", "\n");
                if !text.is_empty() {
                    let eol = std::str::from_utf8(c.eol).expect("ascii");
                    out.extend(text.replace('\n', eol).into_bytes());
                    if ours_nl {
                        out.extend_from_slice(c.eol);
                    }
                }
            }
        }
    }
    Ok(out)
}

/// Replaces a file's contents, keeping its permissions (an executable stays
/// executable), via a temporary file and a rename.
fn replace(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let permissions = std::fs::metadata(target).map(|m| m.permissions()).map_err(|e| e.to_string())?;
    let name = target.file_name().ok_or("Invalid path")?.to_string_lossy().into_owned();
    let tmp = target.with_file_name(format!(".{name}.trellis-{}", std::process::id()));
    let written = (|| {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::set_permissions(&tmp, permissions)?;
        std::fs::rename(&tmp, target)
    })();
    written.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Writes the resolved file and stages it.
pub fn resolve(root: &Path, path: &str, seen: &str, choices: &[Choice]) -> Result<(), String> {
    conflicted(root, path)?;
    let target = confined(root, path)?;
    let bytes = std::fs::read(&target).map_err(|e| e.to_string())?;
    if fingerprint(&bytes) != seen {
        return Err("The file changed since it was opened. Reopen it and resolve again.".into());
    }
    let mut cache: [Option<bool>; 4] = [None; 4];
    let mut ends_with_newline = |stage: u8| {
        *cache[stage as usize].get_or_insert_with(|| {
            git::read_bytes(root, &["cat-file", "blob", &format!(":{stage}:{path}")])
                .map(|b| b.is_empty() || b.ends_with(b"\n"))
                .unwrap_or(true)
        })
    };
    let out = assemble(&bytes, choices, &mut ends_with_newline)?;
    replace(&target, &out)?;
    git::write(root, &["--literal-pathspecs", "add", "--", path]).map(drop)
}

/// Resolves a file by taking one side whole. When that side deleted the file
/// (its stage is missing) the file is removed.
pub fn take_side(root: &Path, path: &str, side: &str) -> Result<(), String> {
    if !read::is_inside(path) {
        return Err(format!("Invalid path {path}"));
    }
    let stages = conflicted(root, path)?;
    let (flag, present) = match side {
        "ours" => ("--ours", stages[1]),
        "theirs" => ("--theirs", stages[2]),
        other => return Err(format!("Unknown side {other}")),
    };
    if present {
        git::write(root, &["--literal-pathspecs", "checkout", flag, "--", path])?;
        git::write(root, &["--literal-pathspecs", "add", "--", path])?;
    } else {
        git::write(root, &["--literal-pathspecs", "rm", "-q", "--", path])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(text: &[u8], choices: &[Choice], nl: [bool; 2]) -> Vec<u8> {
        assemble(text, choices, &mut |stage| nl[(stage - 2) as usize]).unwrap()
    }

    #[test]
    fn parses_both_styles_and_labels() {
        let text = b"a\n<<<<<<< HEAD\nours\n||||||| base\nold\n=======\ntheirs\n>>>>>>> topic\nz\n";
        let parts = parse(text).unwrap();
        assert_eq!(parts.len(), 3);
        let RawPart::Conflict(c) = &parts[1] else { panic!() };
        assert_eq!((c.ours_label.as_str(), c.theirs_label.as_str()), ("HEAD", "topic"));
        assert_eq!(c.base_label.as_deref(), Some("base"));
        assert_eq!(joined(&c.base.clone().unwrap()), b"old\n");
        assert!(!c.at_eof);
        assert_eq!(build(text, &[Choice::TheirsThenOurs], [true, true]), b"a\ntheirs\nours\nz\n");
    }

    #[test]
    fn longer_markers_and_lookalikes_are_content() {
        // A 9-character conflict containing 7-character marker lookalikes.
        let text = b"<<<<<<<<< ours\n=======\n>>>>>>>\n========= \nx\n>>>>>>>>> theirs\n";
        let parts = parse(text).unwrap();
        let RawPart::Conflict(c) = &parts[0] else { panic!() };
        assert_eq!(joined(&c.ours), b"=======\n>>>>>>>\n");
        assert_eq!(joined(&c.theirs), b"x\n");
        assert!(c.at_eof);
        assert!(parse(b"<<<<<<< open\nnever closed\n").is_err());
        // Not a marker: too short, or not followed by whitespace.
        assert_eq!(parse(b"<<<<<< a\n<<<<<<<x\n").unwrap().len(), 1);
    }

    #[test]
    fn crlf_and_edited_text() {
        let text = b"a\r\n<<<<<<< HEAD\r\nB1\r\n=======\r\nB2\r\n>>>>>>> t\r\nc\r\n";
        assert_eq!(build(text, &[Choice::Ours], [true, true]), b"a\r\nB1\r\nc\r\n");
        assert_eq!(build(text, &[Choice::Text("x\ny".into())], [true, true]), b"a\r\nx\r\ny\r\nc\r\n");
        assert_eq!(build(text, &[Choice::Text(String::new())], [true, true]), b"a\r\nc\r\n");
    }

    #[test]
    fn missing_final_newline_follows_the_side_taken() {
        let text = b"x\n<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> t\n";
        assert_eq!(build(text, &[Choice::Ours], [false, true]), b"x\nmine");
        assert_eq!(build(text, &[Choice::Theirs], [false, true]), b"x\nyours\n");
        assert_eq!(build(text, &[Choice::OursThenTheirs], [true, false]), b"x\nmine\nyours");
        assert_eq!(build(text, &[Choice::Text("edited".into())], [false, false]), b"x\nedited");
    }
}
