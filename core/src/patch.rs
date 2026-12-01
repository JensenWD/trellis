//! Builds patches that stage, unstage or discard part of a file.
//!
//! The input is the file's own diff. To act on one hunk, or on selected lines
//! inside it, the hunk is rewritten so that it only describes the wanted
//! change and is then handed to `git apply`:
//!
//! * forward (stage): unselected `+` lines are dropped and unselected `-`
//!   lines become context, because the index still contains them;
//! * reverse (unstage, discard): unselected `+` lines become context, because
//!   the target already contains them, and unselected `-` lines are dropped.
//!
//! Everything works on bytes, so files that are not valid UTF-8 survive intact.

pub struct Hunk {
    pub header: Vec<u8>,
    old_start: u32,
    new_start: u32,
    /// Body lines including their one-character prefix, without the newline.
    pub lines: Vec<Vec<u8>>,
}

pub struct FileDiff {
    /// Everything before the first hunk (`diff --git`, modes, `---`/`+++`).
    head: Vec<u8>,
    pub hunks: Vec<Hunk>,
}

fn starts(header: &[u8]) -> Option<(u32, u32)> {
    // @@ -a[,b] +c[,d] @@
    let text = std::str::from_utf8(header).ok()?;
    let mut parts = text.strip_prefix("@@ -")?.split(' ');
    let old = parts.next()?.split(',').next()?.parse().ok()?;
    let new = parts.next()?.strip_prefix('+')?.split(',').next()?.parse().ok()?;
    Some((old, new))
}

pub fn parse(diff: &[u8]) -> FileDiff {
    let mut file = FileDiff { head: Vec::new(), hunks: Vec::new() };
    let mut lines: Vec<&[u8]> = diff.split(|b| *b == b'\n').collect();
    if lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    for line in lines {
        if line.starts_with(b"@@ ") {
            if let Some((old_start, new_start)) = starts(line) {
                file.hunks.push(Hunk { header: line.to_vec(), old_start, new_start, lines: Vec::new() });
                continue;
            }
        }
        match file.hunks.last_mut() {
            Some(hunk) => hunk.lines.push(line.to_vec()),
            None => {
                file.head.extend_from_slice(line);
                file.head.push(b'\n');
            }
        }
    }
    file
}

pub struct Patch {
    pub text: Vec<u8>,
    /// True when the hunk has no context lines, which `git apply` only
    /// accepts with `--unidiff-zero`.
    pub zero_context: bool,
}

/// Builds a one-hunk patch. `selected` holds indices into the hunk's body
/// lines; `None` means the whole hunk.
pub fn build(
    file: &FileDiff,
    hunk_index: usize,
    selected: Option<&[usize]>,
    reverse: bool,
) -> Result<Patch, String> {
    let hunk = file.hunks.get(hunk_index).ok_or("That change no longer exists; reopen the diff.")?;
    let is_selected = |i: usize| selected.map_or(true, |s| s.contains(&i));
    let changed = |l: &[u8]| matches!(l.first(), Some(b'+' | b'-'));
    let all = hunk.lines.iter().enumerate().all(|(i, l)| !changed(l) || is_selected(i));

    // A "\ No newline at end of file" marker ties a line to the end of the
    // file; rewriting around it line by line cannot be done safely.
    let eof_change = hunk
        .lines
        .windows(2)
        .any(|w| w[1].starts_with(b"\\") && changed(&w[0]));
    if !all && eof_change {
        return Err(
            "This change touches the newline at the end of the file. Use the whole hunk instead of single lines."
                .into(),
        );
    }

    let mut body: Vec<Vec<u8>> = Vec::with_capacity(hunk.lines.len());
    let (mut old_count, mut new_count, mut changes, mut context) = (0u32, 0u32, 0u32, 0u32);
    let mut dropped_previous = false;
    for (i, line) in hunk.lines.iter().enumerate() {
        let (prefix, rest) = match line.split_first() {
            Some((p, rest)) => (*p, rest),
            None => (b' ', &line[..]), // a blank context line whose space was stripped
        };
        let keep_as = match prefix {
            b'\\' => {
                if !dropped_previous {
                    body.push(line.clone());
                }
                continue;
            }
            b'+' | b'-' if is_selected(i) => Some(prefix),
            b'+' => reverse.then_some(b' '),
            b'-' => (!reverse).then_some(b' '),
            _ => Some(b' '),
        };
        dropped_previous = keep_as.is_none();
        let Some(kind) = keep_as else { continue };
        match kind {
            b'+' => {
                new_count += 1;
                changes += 1;
            }
            b'-' => {
                old_count += 1;
                changes += 1;
            }
            _ => {
                old_count += 1;
                new_count += 1;
                context += 1;
            }
        }
        let mut out = Vec::with_capacity(rest.len() + 1);
        out.push(kind);
        out.extend_from_slice(rest);
        body.push(out);
    }
    if changes == 0 {
        return Err("Select at least one changed line.".into());
    }

    // Start positions stay those of the original hunk: git locates a forward
    // patch by its old side and a reversed one by its new side, and neither
    // moves when other lines of the same hunk are left out. A side with no
    // lines is addressed by the line before it.
    let start = |original: u32, count: u32, was_empty: bool| {
        if count == 0 && !was_empty { original.saturating_sub(1) } else { original }
    };
    let old_was_empty = !hunk.lines.iter().any(|l| matches!(l.first(), Some(b' ' | b'-') | None));
    let new_was_empty = !hunk.lines.iter().any(|l| matches!(l.first(), Some(b' ' | b'+') | None));
    let header = format!(
        "@@ -{},{} +{},{} @@\n",
        start(hunk.old_start, old_count, old_was_empty),
        old_count,
        start(hunk.new_start, new_count, new_was_empty),
        new_count
    );

    let mut text = file.head.clone();
    text.extend_from_slice(header.as_bytes());
    for line in body {
        text.extend_from_slice(&line);
        text.push(b'\n');
    }
    Ok(Patch { text, zero_context: context == 0 })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIFF: &str = "diff --git a/f.txt b/f.txt\nindex 1..2 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,4 +1,5 @@\n one\n-two\n+TWO\n+two and a half\n three\n four\n";

    fn body(patch: &Patch) -> String {
        let text = String::from_utf8(patch.text.clone()).unwrap();
        text[text.find("@@").unwrap()..].to_string()
    }

    #[test]
    fn whole_hunk_is_unchanged() {
        let file = parse(DIFF.as_bytes());
        let patch = build(&file, 0, None, false).unwrap();
        assert_eq!(String::from_utf8(patch.text).unwrap(), DIFF);
    }

    #[test]
    fn forward_keeps_unselected_removals_as_context() {
        let file = parse(DIFF.as_bytes());
        // Only "+two and a half" (index 3).
        let patch = build(&file, 0, Some(&[3]), false).unwrap();
        assert_eq!(body(&patch), "@@ -1,4 +1,5 @@\n one\n two\n+two and a half\n three\n four\n");
    }

    #[test]
    fn reverse_keeps_unselected_additions_as_context() {
        let file = parse(DIFF.as_bytes());
        // Only "-two" (index 1): the new side still holds both added lines.
        let patch = build(&file, 0, Some(&[1]), true).unwrap();
        assert_eq!(body(&patch), "@@ -1,6 +1,5 @@\n one\n-two\n TWO\n two and a half\n three\n four\n");
    }

    #[test]
    fn nothing_selected_is_an_error() {
        let file = parse(DIFF.as_bytes());
        assert!(build(&file, 0, Some(&[0, 4]), false).is_err());
        assert!(build(&file, 7, None, false).is_err());
    }

    #[test]
    fn end_of_file_newline_changes_need_the_whole_hunk() {
        let diff = "--- a/f\n+++ b/f\n@@ -1,2 +1,3 @@\n a\n-b\n\\ No newline at end of file\n+b\n+c\n";
        let file = parse(diff.as_bytes());
        assert!(build(&file, 0, Some(&[4]), false).is_err());
        let whole = build(&file, 0, None, false).unwrap();
        assert!(String::from_utf8(whole.text).unwrap().ends_with(diff.split("+++ b/f\n").nth(1).unwrap()));
    }
}
