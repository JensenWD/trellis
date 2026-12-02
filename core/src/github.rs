//! Pull requests and their checks, through the user's own `gh` command-line
//! login. Only repositories with a github.com remote are asked about, always
//! by explicit `owner/name`. (The UI reads the list when a repository opens,
//! at most once a minute while it is in use, and after fetch, pull and push.)
//!
//! The repository pull requests are opened against is the one `gh` itself
//! was told to use (`gh repo set-default`), else the `upstream` remote (the
//! usual name for the original of a fork), else `origin`, else the first
//! GitHub remote.

use crate::avatars::{gh, github_repo};
use crate::git;
use crate::read;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

const TIMEOUT: u64 = 30;
/// Open pull requests listed at most.
const LIMIT: &str = "50";

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PullRequests {
    /// `owner/name` of the GitHub repository; `None`: not on GitHub.
    pub repo: Option<String>,
    /// The local remote that points at it.
    pub remote: Option<String>,
    pub default_branch: Option<String>,
    /// Every GitHub remote's owner (`remote → owner`), so a branch can be
    /// matched with its pull request when it lives on a fork.
    pub owners: HashMap<String, String>,
    pub prs: Vec<PullRequest>,
    /// Why the list could not be read (`gh` missing, not logged in, offline).
    pub error: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub name: String,
    /// `pass`, `fail`, `pending` or `skipped`.
    pub state: &'static str,
    pub url: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub body: String,
    pub author: String,
    pub url: String,
    pub draft: bool,
    /// Branch name on the head repository.
    pub head: String,
    /// Owner of the head repository (differs from the base for forks).
    pub head_owner: String,
    pub cross_repository: bool,
    pub head_sha: String,
    pub base: String,
    pub updated_at: String,
    /// `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED` or empty.
    pub review: String,
    pub checks: Vec<Check>,
    /// All checks together: `pass`, `fail`, `pending` or `none`.
    pub ci: &'static str,
}

/// The GitHub repository pull requests go to: `(remote, owner, name)`.
pub fn base_repo(root: &Path) -> Option<(String, String, String)> {
    let remotes = read::remote_info(root).ok()?;
    let github: Vec<(String, String, String)> = remotes
        .iter()
        .filter_map(|r| github_repo(&r.fetch_url).map(|(o, n)| (r.name.clone(), o, n)))
        .collect();
    let resolved = |name: &str| {
        git::try_read(root, &["config", "--get", &format!("remote.{name}.gh-resolved")]).as_deref() == Some("base")
    };
    github
        .iter()
        .find(|(name, ..)| resolved(name))
        .or_else(|| github.iter().find(|(name, ..)| name == "upstream"))
        .or_else(|| github.iter().find(|(name, ..)| name == "origin"))
        .or_else(|| github.first())
        .cloned()
}

/// What `gh` said when it failed, as something to show the user.
fn gh_error(e: String) -> String {
    if e.starts_with("Could not run") {
        "GitHub CLI (gh) is not installed. Install it and run gh auth login to see pull requests.".into()
    } else if e.contains("auth login") || e.contains("not logged") {
        "GitHub CLI is not logged in. Run gh auth login to see pull requests.".into()
    } else if e.trim().is_empty() {
        "GitHub CLI failed".into()
    } else {
        e
    }
}

fn str_at<'a>(v: &'a Value, pointer: &str) -> &'a str {
    v.pointer(pointer).and_then(Value::as_str).unwrap_or("")
}

/// Links are offered only as `https://` pages. Checks from other services
/// (CI hosts, deploy previews) link to their own sites, so any host is kept.
fn web_url(url: &str) -> Option<String> {
    url.starts_with("https://").then(|| url.to_string())
}

/// One entry of GitHub's status rollup: a check run or a commit status.
pub fn check(item: &Value) -> Check {
    if item.get("__typename").and_then(Value::as_str) == Some("StatusContext") {
        let state = match str_at(item, "/state") {
            "SUCCESS" => "pass",
            "FAILURE" | "ERROR" => "fail",
            _ => "pending",
        };
        return Check { name: str_at(item, "/context").to_string(), state, url: web_url(str_at(item, "/targetUrl")) };
    }
    let state = if str_at(item, "/status") != "COMPLETED" {
        "pending"
    } else {
        match str_at(item, "/conclusion") {
            "SUCCESS" | "NEUTRAL" => "pass",
            "SKIPPED" => "skipped",
            _ => "fail",
        }
    };
    let (workflow, name) = (str_at(item, "/workflowName"), str_at(item, "/name"));
    Check {
        name: if workflow.is_empty() || workflow == name { name.to_string() } else { format!("{workflow} / {name}") },
        state,
        url: web_url(str_at(item, "/detailsUrl")),
    }
}

pub fn overall(checks: &[Check]) -> &'static str {
    if checks.iter().any(|c| c.state == "fail") {
        "fail"
    } else if checks.iter().any(|c| c.state == "pending") {
        "pending"
    } else if checks.iter().any(|c| c.state == "pass") {
        "pass"
    } else {
        "none"
    }
}

fn parse(list: &Value) -> Vec<PullRequest> {
    let Some(items) = list.as_array() else { return Vec::new() };
    items
        .iter()
        .filter_map(|p| {
            let checks: Vec<Check> =
                p.get("statusCheckRollup").and_then(Value::as_array).map(|a| a.iter().map(check).collect()).unwrap_or_default();
            Some(PullRequest {
                number: p.get("number")?.as_u64()?,
                title: str_at(p, "/title").to_string(),
                body: str_at(p, "/body").to_string(),
                author: str_at(p, "/author/login").to_string(),
                url: web_url(str_at(p, "/url"))?,
                draft: p.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
                head: str_at(p, "/headRefName").to_string(),
                head_owner: str_at(p, "/headRepositoryOwner/login").to_string(),
                cross_repository: p.get("isCrossRepository").and_then(Value::as_bool).unwrap_or(false),
                head_sha: str_at(p, "/headRefOid").to_string(),
                base: str_at(p, "/baseRefName").to_string(),
                updated_at: str_at(p, "/updatedAt").to_string(),
                review: str_at(p, "/reviewDecision").to_string(),
                ci: overall(&checks),
                checks,
            })
        })
        .collect()
}

/// The repository's open pull requests with their checks.
pub fn pull_requests(root: &Path) -> PullRequests {
    let Some((remote, owner, name)) = base_repo(root) else { return PullRequests::default() };
    let slug = format!("{owner}/{name}");
    let fields = "number,title,body,author,url,isDraft,headRefName,headRepositoryOwner,isCrossRepository,headRefOid,baseRefName,updatedAt,reviewDecision,statusCheckRollup";
    let program = gh();
    let (listed, default_branch) = std::thread::scope(|s| {
        let list = s.spawn(|| {
            git::run_program(
                &program,
                &["pr", "list", "--repo", &slug, "--state", "open", "--limit", LIMIT, "--json", fields],
                TIMEOUT,
            )
        });
        let repo = s.spawn(|| {
            git::run_program(&program, &["repo", "view", &slug, "--json", "defaultBranchRef"], TIMEOUT)
                .ok()
                .and_then(|out| serde_json::from_str::<Value>(&out).ok())
                .map(|v| str_at(&v, "/defaultBranchRef/name").to_string())
                .filter(|b| !b.is_empty())
        });
        (list.join().unwrap_or_else(|_| Err(String::new())), repo.join().ok().flatten())
    });
    let owners = read::remote_info(root)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|r| github_repo(&r.fetch_url).map(|(owner, _)| (r.name, owner)))
        .collect();
    let mut out =
        PullRequests { repo: Some(slug), remote: Some(remote), default_branch, owners, ..PullRequests::default() };
    match listed {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(list) => out.prs = parse(&list),
            Err(_) => out.error = Some("GitHub CLI gave an answer Trellis could not read".into()),
        },
        Err(e) => out.error = Some(gh_error(e)),
    }
    out
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Created {
    pub url: String,
    pub number: Option<u64>,
}

/// Opens a pull request from `head_branch` (as it is named on `head_remote`)
/// into `base` of the base repository.
pub fn create(root: &Path, p: &Value) -> Result<Created, String> {
    let text = |key: &str| p.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let (_, owner, name) = base_repo(root).ok_or("This repository has no GitHub remote")?;
    let base = text("base").ok_or("Choose a base branch")?;
    let head_branch = text("head").ok_or("Missing the branch to merge")?;
    let title = text("title").ok_or("Enter a title")?;
    let body = p.get("body").and_then(Value::as_str).unwrap_or("");
    // A branch on a fork is named `owner:branch`.
    let head_owner = text("headRemote")
        .and_then(|remote| read::remote_info(root).ok()?.into_iter().find(|r| r.name == remote))
        .and_then(|r| github_repo(&r.fetch_url))
        .map(|(o, _)| o);
    let head = match head_owner {
        Some(o) if !o.eq_ignore_ascii_case(&owner) => format!("{o}:{head_branch}"),
        _ => head_branch.to_string(),
    };
    let slug = format!("{owner}/{name}");
    // `--flag=value`, so a title or body starting with `-` is never an option.
    let (base_arg, head_arg) = (format!("--base={base}"), format!("--head={head}"));
    let (title_arg, body_arg) = (format!("--title={title}"), format!("--body={body}"));
    let mut args = vec!["pr", "create", "--repo", &slug, &base_arg, &head_arg, &title_arg, &body_arg];
    if p.get("draft").and_then(Value::as_bool).unwrap_or(false) {
        args.push("--draft");
    }
    let out = git::run_program(&gh(), &args, 60).map_err(gh_error)?;
    let url = out
        .lines()
        .map(str::trim)
        .rev()
        .find(|l| l.starts_with("https://"))
        .ok_or("GitHub CLI did not say where the pull request is")?
        .to_string();
    let number = url.rsplit('/').next().and_then(|n| n.parse().ok());
    Ok(Created { url, number })
}

/// Opens a web page in the default browser: only `https://` links.
pub fn open_url(url: &str) -> Result<(), String> {
    let ok = url.starts_with("https://") && !url.chars().any(|c| c.is_whitespace() || c.is_control());
    if !ok {
        return Err(format!("Not a web link: {url}"));
    }
    let program = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "windows") {
        "explorer"
    } else {
        "xdg-open"
    };
    std::process::Command::new(program).arg(url).spawn().map(drop).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn check_states_roll_up() {
        let run = |status: &str, conclusion: &str| {
            check(&json!({ "__typename": "CheckRun", "name": "test", "workflowName": "CI", "status": status, "conclusion": conclusion, "detailsUrl": "https://github.com/a/b/actions/runs/1" }))
        };
        assert_eq!(run("COMPLETED", "SUCCESS").state, "pass");
        assert_eq!(run("COMPLETED", "SUCCESS").name, "CI / test");
        assert_eq!(run("COMPLETED", "SKIPPED").state, "skipped");
        assert_eq!(run("COMPLETED", "TIMED_OUT").state, "fail");
        assert_eq!(run("IN_PROGRESS", "").state, "pending");
        let status = check(&json!({ "__typename": "StatusContext", "context": "deploy", "state": "ERROR", "targetUrl": "javascript:alert(1)" }));
        assert_eq!((status.name.as_str(), status.state, status.url), ("deploy", "fail", None));

        assert_eq!(overall(&[run("COMPLETED", "SUCCESS"), run("IN_PROGRESS", "")]), "pending");
        assert_eq!(overall(&[run("IN_PROGRESS", ""), run("COMPLETED", "FAILURE")]), "fail");
        assert_eq!(overall(&[run("COMPLETED", "SKIPPED")]), "none");
        assert_eq!(overall(&[]), "none");
    }

    #[test]
    fn only_web_links_are_opened() {
        assert!(open_url("file:///etc/passwd").is_err());
        assert!(open_url("https://github.com/a/b/pull/1 --foo").is_err());
        assert!(open_url("-a Calculator").is_err());
    }
}
