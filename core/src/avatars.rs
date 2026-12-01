//! Author pictures from GitHub, the way a GitHub-aware client finds them:
//! for a repository whose remote is on github.com, GitHub is asked which
//! account made a few commits (one per author) through the user's own `gh`
//! command-line login. Only commit ids are sent, for commits on that
//! remote's tracking branches (so GitHub has them); email addresses never
//! leave the machine. Answers, including "no account", are cached in the
//! repository's git directory for a week.
//!
//! Anything missing (no GitHub remote, `gh` not installed or not logged in,
//! no network) simply yields no pictures, never an error.

use crate::git;
use crate::read::{self, RepoInfo};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const CACHE_FILE: &str = "trellis-avatars.json";
const MAX_AGE_SECS: u64 = 7 * 24 * 3600;
/// Commits asked about per GraphQL request, and per call at most.
const BATCH: usize = 50;
const MAX_LOOKUPS: usize = 200;
/// How far back the remote's history is searched for an author's pushed commit.
const RECENT_COMMITS: usize = 20_000;

/// Raised when older caches can't be trusted. Version 1: earlier builds
/// recorded "no account" for authors whose commit GitHub didn't have yet.
const CACHE_VERSION: u32 = 1;

#[derive(Serialize, Deserialize, Default)]
struct Cache {
    #[serde(default)]
    version: u32,
    /// `owner/name` the entries belong to.
    repo: String,
    /// Lower-cased address → picture URL (None: no GitHub account) and when.
    entries: HashMap<String, (Option<String>, u64)>,
}

/// `owner` and `name` of a github.com remote URL (https, ssh or scp-like).
pub fn github_repo(url: &str) -> Option<(String, String)> {
    let url = url.trim();
    let rest = ["https://github.com/", "http://github.com/", "ssh://git@github.com/", "git@github.com:", "git://github.com/"]
        .iter()
        .find_map(|p| url.strip_prefix(p))
        .or_else(|| url.strip_prefix("https://").and_then(|u| u.split_once('@')).and_then(|(_, u)| u.strip_prefix("github.com/")))?;
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let (owner, name) = rest.split_once('/')?;
    let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    (ok(owner) && ok(name) && !name.contains('/')).then(|| (owner.to_string(), name.to_string()))
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub(crate) fn gh() -> String {
    // Overridable so tests can stand in for GitHub.
    std::env::var("TRELLIS_GH").unwrap_or_else(|_| "gh".into())
}

/// One GraphQL query asking for the author account of each commit.
pub fn query(shas: &[&str]) -> String {
    let fields: String = shas
        .iter()
        .enumerate()
        .map(|(i, sha)| format!("c{i}: object(oid: \"{sha}\") {{ ... on Commit {{ author {{ user {{ avatarUrl(size: 64) }} }} }} }} "))
        .collect();
    format!("query($owner: String!, $name: String!) {{ repository(owner: $owner, name: $name) {{ {fields}}} }}")
}

/// GitHub's answer for each commit: `None` when GitHub doesn't have the
/// commit, `Some(None)` when it has no account for its author. `None` overall
/// when there is no answer at all (no gh, no login, no network).
fn ask_github(owner: &str, name: &str, shas: &[&str]) -> Option<Vec<Option<Option<String>>>> {
    let q = query(shas);
    let out = git::run_program(
        &gh(),
        &["api", "graphql", "-f", &format!("query={q}"), "-f", &format!("owner={owner}"), "-f", &format!("name={name}")],
        30,
    )
    .ok()?;
    let json: Value = serde_json::from_str(&out).ok()?;
    let repo = json.get("data")?.get("repository")?;
    Some(
        (0..shas.len())
            .map(|i| {
                let commit = repo.get(format!("c{i}")).filter(|c| !c.is_null())?;
                Some(
                    commit
                        .pointer("/author/user/avatarUrl")
                        .and_then(Value::as_str)
                        .filter(|u| u.starts_with("https://"))
                        .map(str::to_string),
                )
            })
            .collect(),
    )
}

/// The given authors with a commit of theirs that GitHub has, meaning one on
/// the remote's tracking branches. An author's given commit (their newest) is
/// often not pushed yet; they get their newest commit in the remote's recent
/// history instead, and are left out if there is none.
fn pushed(root: &Path, remote: &str, wanted: Vec<(String, String)>) -> Vec<(String, String)> {
    // Without tracking branches nothing is known to be pushed (and the walk
    // below would cover the whole history).
    let tracking_refs = format!("refs/remotes/{remote}");
    if git::try_read(root, &["for-each-ref", "--count=1", "--format=%(refname)", &tracking_refs]).is_none() {
        return Vec::new();
    }
    let tracking = format!("--remotes={remote}");
    // The given commits the remote doesn't have (with their unpushed ancestors).
    let input: String = wanted.iter().map(|(_, sha)| format!("{sha}\n")).collect();
    let unpushed = match git::run_raw(
        root,
        &["rev-list", "--ignore-missing", "--stdin", "--not", &tracking],
        false,
        git::READ_TIMEOUT,
        Some(input.as_bytes()),
    ) {
        Ok(out) if out.code == 0 => String::from_utf8_lossy(&out.stdout).into_owned(),
        _ => return Vec::new(),
    };
    let unpushed: HashSet<&str> = unpushed.lines().collect();
    if wanted.iter().all(|(_, sha)| !unpushed.contains(sha.as_str())) {
        return wanted;
    }
    // One bounded walk of the remote's newest history: each address's newest commit.
    let count = format!("-n{RECENT_COMMITS}");
    let history = git::read(root, &["log", &tracking, &count, "--format=%H%x1f%ae"]).unwrap_or_default();
    let mut newest: HashMap<String, &str> = HashMap::new();
    for line in history.lines() {
        if let Some((sha, email)) = line.split_once('\x1f') {
            if sha.len() == 40 {
                newest.entry(email.trim().to_lowercase()).or_insert(sha);
            }
        }
    }
    wanted
        .into_iter()
        .filter_map(|(email, sha)| {
            if !unpushed.contains(sha.as_str()) {
                return Some((email, sha));
            }
            let sha = newest.get(&email)?.to_string();
            Some((email, sha))
        })
        .collect()
}

/// GitHub pictures for the given authors, as `address → URL`, or `None` for
/// an author with no GitHub account. Each author comes with their newest
/// commit. Authors missing from the answer could not be looked up this time
/// (no pushed commit yet, over the per-call limit, or no answer from GitHub)
/// and are worth asking about again later.
pub fn github_avatars(repo: &RepoInfo, authors: &[(String, String)]) -> HashMap<String, Option<String>> {
    let root = Path::new(&repo.root);
    let remotes = read::remote_info(root).unwrap_or_default();
    let Some((remote, owner, name)) = remotes
        .iter()
        .filter(|r| r.name == "origin")
        .chain(remotes.iter())
        .find_map(|r| github_repo(&r.fetch_url).map(|(owner, name)| (r.name.clone(), owner, name)))
    else {
        return HashMap::new();
    };
    let slug = format!("{owner}/{name}");
    let path = Path::new(&repo.git_dir).join(CACHE_FILE);
    let mut cache: Cache = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .filter(|c: &Cache| c.repo == slug && c.version == CACHE_VERSION)
        .unwrap_or_else(|| Cache { version: CACHE_VERSION, repo: slug, ..Cache::default() });

    let now = now();
    let mut wanted: Vec<(String, String)> = Vec::new();
    for (email, sha) in authors {
        let email = email.trim().to_lowercase();
        let fresh = cache.entries.get(&email).is_some_and(|(_, at)| now.saturating_sub(*at) < MAX_AGE_SECS);
        let valid = sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit());
        if !email.is_empty() && !fresh && valid && !wanted.iter().any(|(e, _)| *e == email) {
            wanted.push((email, sha.to_lowercase()));
        }
    }
    let mut wanted = if wanted.is_empty() { wanted } else { pushed(root, &remote, wanted) };
    wanted.truncate(MAX_LOOKUPS);
    let mut changed = false;
    for batch in wanted.chunks(BATCH) {
        let shas: Vec<&str> = batch.iter().map(|(_, sha)| sha.as_str()).collect();
        // No answer at all (no gh, no login, no network): try again next time.
        let Some(found) = ask_github(&owner, &name, &shas) else { break };
        for ((email, _), answer) in batch.iter().zip(found) {
            // A commit GitHub doesn't have says nothing about its author.
            if let Some(url) = answer {
                cache.entries.insert(email.clone(), (url, now));
                changed = true;
            }
        }
    }
    if changed {
        if let Ok(text) = serde_json::to_string(&cache) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }
    cache.entries.into_iter().map(|(email, (url, _))| (email, url)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_remotes_are_recognised() {
        let want = Some(("acme".to_string(), "widgets".to_string()));
        for url in [
            "https://github.com/acme/widgets.git",
            "https://github.com/acme/widgets",
            "https://token@github.com/acme/widgets.git",
            "git@github.com:acme/widgets.git",
            "ssh://git@github.com/acme/widgets.git",
        ] {
            assert_eq!(github_repo(url), want, "{url}");
        }
        for url in ["https://gitlab.com/acme/widgets.git", "/srv/git/widgets.git", "https://github.com/acme", "https://github.com/acme/w\"x"] {
            assert_eq!(github_repo(url), None, "{url}");
        }
    }

    #[test]
    fn the_query_names_only_commit_ids() {
        let q = query(&["0123456789abcdef0123456789abcdef01234567"]);
        assert!(q.contains("c0: object(oid: \"0123456789abcdef0123456789abcdef01234567\")"));
        assert!(q.contains("repository(owner: $owner, name: $name)"));
    }
}
