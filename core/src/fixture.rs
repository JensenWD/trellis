//! Builds a small throwaway repository that exercises every feature: merged
//! and diverged branches, a tag, a remote that is both ahead and behind, a
//! stash, a second worktree and uncommitted changes. Used by the tests and by
//! the dev server's `--fixture` flag; never touches real repositories.

use std::path::{Path, PathBuf};
use std::process::Command;

struct Builder {
    clock: u64,
}

impl Builder {
    fn git(&mut self, cwd: &Path, args: &[&str]) -> Result<(), String> {
        self.clock += 3600;
        let date = format!("{} +0000", self.clock);
        let out = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_AUTHOR_DATE", &date)
            .env("GIT_COMMITTER_DATE", &date)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_EDITOR", "true")
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            Ok(())
        } else {
            Err(format!("git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr)))
        }
    }

    fn identity(&mut self, repo: &Path, name: &str) -> Result<(), String> {
        self.git(repo, &["config", "user.name", name])?;
        self.git(repo, &["config", "user.email", "fixture@example.com"])?;
        self.git(repo, &["config", "commit.gpgsign", "false"])?;
        self.git(repo, &["config", "tag.gpgsign", "false"])
    }

    fn commit(&mut self, repo: &Path, file: &str, body: &str, message: &str) -> Result<(), String> {
        write(repo, file, body)?;
        self.git(repo, &["add", "-A"])?;
        self.git(repo, &["commit", "-q", "-m", message])
    }
}

fn write(repo: &Path, file: &str, body: &str) -> Result<(), String> {
    let path = repo.join(file);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, body).map_err(|e| e.to_string())
}

/// A page whose diff pairs two lines full of markup and entities, so the UI
/// can be checked to show them as text with highlighting and word changes.
pub const PAGE_V1: &str = "<!doctype html>\n<p>Hello <img src=x onerror=window.__xss=1> &lt;world&gt;</p>\n<p>footer</p>\n";
pub const PAGE_V2: &str = "<!doctype html>\n<p>Goodbye <img src=x onerror=window.__xss=2> &lt;there&gt;</p>\n<p>footer</p>\n";

/// A process id no system hands out (above Linux's and macOS's limits).
pub const STALE_PID: u32 = 4_194_305;

/// Creates the fixture inside `dir` (which must be empty or missing) and
/// returns the path of the main working repository.
pub fn build(dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let dir = std::fs::canonicalize(dir).map_err(|e| e.to_string())?;
    let origin = dir.join("origin.git");
    let work = dir.join("work");
    let other = dir.join("other");
    let mut b = Builder { clock: 1_767_225_600 };

    b.git(&dir, &["init", "-q", "--bare", "-b", "main", "origin.git"])?;
    b.git(&dir, &["init", "-q", "-b", "main", "work"])?;
    b.identity(&work, "Ada Fixture")?;
    b.git(&work, &["remote", "add", "origin", origin.to_str().unwrap()])?;

    b.commit(&work, "README.md", "# Fixture\n", "Initial commit")?;
    // Markup that must always be displayed as text, never interpreted.
    write(&work, "web/page.html", PAGE_V1)?;
    b.commit(&work, "src/app.txt", "app v1\n", "Add app skeleton")?;

    b.git(&work, &["checkout", "-q", "-b", "feature/login"])?;
    b.commit(&work, "src/login.txt", "login form\n", "Add login form")?;
    b.commit(&work, "src/login.txt", "login form\nvalidation\n", "Validate login input")?;
    b.git(&work, &["checkout", "-q", "main"])?;
    write(&work, "web/page.html", PAGE_V2)?;
    b.commit(&work, "src/app.txt", "app v2\n", "Bump app to v2")?;
    b.git(&work, &["merge", "-q", "--no-ff", "-m", "Merge branch 'feature/login'", "feature/login"])?;
    b.git(&work, &["tag", "v0.1.0"])?;
    b.git(&work, &["push", "-q", "-u", "origin", "main"])?;
    b.git(&work, &["push", "-q", "-u", "origin", "feature/login"])?;

    b.git(&work, &["checkout", "-q", "-b", "feature/search"])?;
    b.commit(&work, "src/search.txt", "search box\n", "Add search box")?;
    b.commit(&work, "src/search.txt", "search box\nranking\n", "Rank search results")?;

    b.git(&work, &["checkout", "-q", "main"])?;
    b.git(&work, &["branch", "hotfix"])?;
    let hotfix = dir.join("work-hotfix");
    b.git(&work, &["worktree", "add", "-q", hotfix.to_str().unwrap(), "hotfix"])?;
    b.identity(&hotfix, "Ada Fixture")?;
    b.commit(&hotfix, "HOTFIX.md", "urgent fix\n", "Fix crash on startup")?;
    // An agent worked there and crashed: its session record still says
    // "working", but its process (an id no system hands out) is gone.
    write(
        &work,
        ".git/worktrees/work-hotfix/trellis-agent.json",
        &format!(
            r#"{{"version":1,"agent":"claude-code","session":"fixture-session-1","task":"Fix the crash on startup","started":{},"pid":{STALE_PID},"status":"working"}}"#,
            b.clock
        ),
    )?;

    // A teammate pushes to main, so the local branch ends up behind.
    b.git(&dir, &["clone", "-q", origin.to_str().unwrap(), "other"])?;
    b.identity(&other, "Grace Remote")?;
    b.commit(&other, "REMOTE.md", "from a teammate\n", "Document the release process")?;
    b.git(&other, &["push", "-q", "origin", "main"])?;
    b.git(&work, &["fetch", "-q", "origin"])?;

    // ...and a local commit puts it ahead as well.
    b.commit(&work, "local.txt", "local work\n", "Tune startup performance")?;

    write(&work, "scratch.txt", "an experiment\n")?;
    b.git(&work, &["stash", "push", "-q", "-u", "-m", "Experiment with caching"])?;

    // Uncommitted changes: one staged, one unstaged, one untracked.
    write(&work, "src/app.txt", "app v3\n")?;
    b.git(&work, &["add", "src/app.txt"])?;
    write(&work, "README.md", "# Fixture\n\nEdited but not staged.\n")?;
    write(&work, "notes.txt", "remember to write tests\n")?;

    Ok(work)
}
