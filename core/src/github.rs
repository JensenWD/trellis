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

/// What `gh` printed, as JSON, or why there is none, in words.
fn gh_json(answer: Result<String, String>) -> Result<Value, String> {
    serde_json::from_str(&answer.map_err(gh_error)?).map_err(|_| "GitHub CLI gave an answer Trellis could not read".to_string())
}

/// What `gh api --paginate` printed for a list: one JSON array per page, one
/// after another, as one array.
fn gh_pages(answer: Result<String, String>) -> Result<Value, String> {
    let text = answer.map_err(gh_error)?;
    let mut all = Vec::new();
    for page in serde_json::Deserializer::from_str(&text).into_iter::<Value>() {
        match page {
            Ok(Value::Array(items)) => all.extend(items),
            _ => return Err("GitHub CLI gave an answer Trellis could not read".into()),
        }
    }
    Ok(Value::Array(all))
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
    match gh_json(listed) {
        Ok(list) => out.prs = parse(&list),
        Err(e) => out.error = Some(e),
    }
    out
}

// ---- a pull request's conversation -------------------------------------------------

/// One comment on a pull request: on the conversation, a review, or a review
/// comment on a line of the diff. Everything in it comes from GitHub and is
/// only ever shown (as rich text built from React elements).
#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    /// `comment`, `review` or `inline`.
    pub kind: &'static str,
    pub author: String,
    pub body: String,
    /// As GitHub gives it (ISO 8601, UTC).
    pub date: String,
    /// The comment on GitHub: `https://` only.
    pub url: Option<String>,
    /// A review's verdict: `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`.
    pub state: Option<String>,
    /// An inline comment's file and line (`None`: the line is gone from the diff).
    pub path: Option<String>,
    pub line: Option<u64>,
    /// The last lines of the diff it was left on.
    pub hunk: Option<String>,
    /// Inline comments: its id, and the comment it answers (a thread).
    pub id: Option<u64>,
    pub reply_to: Option<u64>,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    /// Oldest first.
    pub comments: Vec<Comment>,
    /// Why some or all of it could not be read.
    pub error: Option<String>,
}

/// Lines of diff context kept with an inline comment.
const HUNK_LINES: usize = 6;
/// Review comments read (GitHub's largest page).
/// Review comments read per page (GitHub's largest); every page is read.
const INLINE_PAGE: &str = "100";

/// The comments, reviews and review comments of `gh pr view --json
/// comments,reviews` (`view`) and of the review-comments API (`inline`).
pub fn parse_conversation(view: &Value, inline: &Value) -> Vec<Comment> {
    let login = |v: &Value, at: &str| v.pointer(at).and_then(Value::as_str).unwrap_or("ghost").to_string();
    let text = |v: &Value, at: &str| v.pointer(at).and_then(Value::as_str).map(str::to_string);
    let mut out = Vec::new();
    for c in view.get("comments").and_then(Value::as_array).into_iter().flatten() {
        out.push(Comment {
            kind: "comment",
            author: login(c, "/author/login"),
            body: str_at(c, "/body").to_string(),
            date: str_at(c, "/createdAt").to_string(),
            url: web_url(str_at(c, "/url")),
            ..Comment::default()
        });
    }
    for r in view.get("reviews").and_then(Value::as_array).into_iter().flatten() {
        let state = str_at(r, "/state").to_string();
        let body = str_at(r, "/body").to_string();
        // A bare "commented" review only carries its inline comments.
        if body.trim().is_empty() && (state == "COMMENTED" || state == "PENDING") {
            continue;
        }
        out.push(Comment {
            kind: "review",
            author: login(r, "/author/login"),
            body,
            date: str_at(r, "/submittedAt").to_string(),
            state: Some(state).filter(|s| !s.is_empty()),
            ..Comment::default()
        });
    }
    for c in inline.as_array().into_iter().flatten() {
        let hunk = text(c, "/diff_hunk").map(|h| {
            let lines: Vec<&str> = h.lines().filter(|l| !l.starts_with("@@")).collect();
            lines[lines.len().saturating_sub(HUNK_LINES)..].join("\n")
        });
        out.push(Comment {
            kind: "inline",
            author: login(c, "/user/login"),
            body: str_at(c, "/body").to_string(),
            date: str_at(c, "/created_at").to_string(),
            url: web_url(str_at(c, "/html_url")),
            path: text(c, "/path"),
            line: c.get("line").and_then(Value::as_u64),
            hunk: hunk.filter(|h| !h.is_empty()),
            id: c.get("id").and_then(Value::as_u64),
            reply_to: c.get("in_reply_to_id").and_then(Value::as_u64),
            ..Comment::default()
        });
    }
    // ISO 8601 times in UTC sort as text.
    out.sort_by(|a, b| a.date.cmp(&b.date));
    out
}

/// Everything said on pull request `number`: its conversation, its reviews
/// and the review comments on its diff, oldest first.
pub fn conversation(root: &Path, number: u64) -> Conversation {
    let Some((_, owner, name)) = base_repo(root) else {
        return Conversation { error: Some("This repository has no GitHub remote".into()), ..Conversation::default() };
    };
    let slug = format!("{owner}/{name}");
    let n = number.to_string();
    let program = gh();
    let api = format!("repos/{slug}/pulls/{n}/comments?per_page={INLINE_PAGE}");
    let (view, inline) = std::thread::scope(|s| {
        let view = s.spawn(|| git::run_program(&program, &["pr", "view", &n, "--repo", &slug, "--json", "comments,reviews"], TIMEOUT));
        let inline = s.spawn(|| git::run_program(&program, &["api", &api, "--paginate"], TIMEOUT));
        (view.join().unwrap_or_else(|_| Err(String::new())), inline.join().unwrap_or_else(|_| Err(String::new())))
    });
    let (view, inline) = (gh_json(view), gh_pages(inline));
    let error = match (&view, &inline) {
        (Err(e), _) => Some(e.clone()),
        (Ok(_), Err(e)) => Some(format!("Comments on the diff could not be read: {e}")),
        _ => None,
    };
    Conversation {
        comments: parse_conversation(view.as_ref().unwrap_or(&Value::Null), inline.as_ref().unwrap_or(&Value::Null)),
        error,
    }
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

/// Whether `url` is a web link: `http://` or `https://` in any case, the
/// links rich text shows, with no white space or control characters.
fn web_link(url: &str) -> bool {
    let scheme = |s: &str| url.get(..s.len()).is_some_and(|p| p.eq_ignore_ascii_case(s));
    (scheme("https://") || scheme("http://")) && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Opens a web page in the default browser: only web links.
pub fn open_url(url: &str) -> Result<(), String> {
    let ok = web_link(url);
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
    fn only_web_links_open() {
        for url in ["https://example.com/a?b=c#d", "http://example.com/docs", "HTTPS://EXAMPLE.COM", "Http://example.com"] {
            assert!(web_link(url), "{url}");
        }
        for url in ["", "http", "file:///etc/passwd", "javascript:alert(1)", "ftp://example.com", "-https://example.com", "https://a b", "https://a\nb", "mailto:a@example.com"] {
            assert!(!web_link(url), "{url}");
        }
    }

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
    fn a_conversation_reads_oldest_first() {
        let view = json!({
            "comments": [{ "author": { "login": "grace" }, "body": "Looks **good**", "createdAt": "2026-11-30T12:00:00Z", "url": "https://github.com/a/b/pull/7#issuecomment-1" }],
            "reviews": [
                { "author": { "login": "ann" }, "body": "", "state": "APPROVED", "submittedAt": "2026-11-30T13:00:00Z" },
                { "author": { "login": "bob" }, "body": "", "state": "COMMENTED", "submittedAt": "2026-11-30T11:30:00Z" }
            ]
        });
        let inline = json!([{
            "id": 5, "user": { "login": "bob" }, "body": "Why?", "created_at": "2026-11-30T11:00:00Z",
            "html_url": "javascript:alert(1)", "path": "src/a.rs", "line": 12,
            "diff_hunk": "@@ -1,3 +1,9 @@\n a\n+b\n+c\n+d\n+e\n+f\n+g\n+h"
        }, { "id": 6, "in_reply_to_id": 5, "user": null, "body": "Because", "created_at": "2026-11-30T11:10:00Z", "path": "src/a.rs", "line": null }]);
        let c = parse_conversation(&view, &inline);
        let kinds: Vec<(&str, &str)> = c.iter().map(|c| (c.kind, c.author.as_str())).collect();
        assert_eq!(kinds, [("inline", "bob"), ("inline", "ghost"), ("comment", "grace"), ("review", "ann")], "a bare COMMENTED review is left out");
        assert_eq!(c[0].hunk.as_deref(), Some("+c\n+d\n+e\n+f\n+g\n+h"), "the last lines of the diff");
        assert_eq!((c[0].url.as_deref(), c[0].line, c[1].reply_to, c[1].line), (None, Some(12), Some(5), None), "only web links");
        assert_eq!(c[3].state.as_deref(), Some("APPROVED"));
        assert!(parse_conversation(&Value::Null, &Value::Null).is_empty());
    }

    #[test]
    fn every_page_of_review_comments_is_read() {
        let pages = gh_pages(Ok("[{\"id\":1},{\"id\":2}]\n[{\"id\":3}]".into())).unwrap();
        assert_eq!(pages.as_array().unwrap().len(), 3);
        assert_eq!(gh_pages(Ok("[]".into())).unwrap(), json!([]));
        assert!(gh_pages(Ok("[1] {".into())).is_err());
    }

    #[test]
    fn only_web_links_are_opened() {
        assert!(open_url("file:///etc/passwd").is_err());
        assert!(open_url("https://github.com/a/b/pull/1 --foo").is_err());
        assert!(open_url("-a Calculator").is_err());
    }
}
