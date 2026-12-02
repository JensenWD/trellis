//! Agent workspaces: every worktree of a repository with what is going on in
//! it, for the sidebar's workspace list, the review panel and discarding.
//!
//! Two kinds of state are shown:
//!
//! * **Passive**, read from git and the file system and needing nothing from
//!   an agent: uncommitted files, a merge or rebase in progress, commits ahead
//!   of and behind the worktree's base, and when anything last happened.
//! * **The agent session record**: `trellis-agent.json` in the worktree's own
//!   git directory, which any agent, hook or script may write (the format is
//!   documented in docs/guide.md). It is untrusted input. It is size-capped and
//!   read without following links, every field is checked and cleaned, its
//!   strings are only ever displayed (never run, never used as a path or an
//!   argument), and whether the agent is still there is decided here, from
//!   its process id and recent activity, not taken from the record.
//!
//! Each worktree is read on a thread of its own with short git timeouts, and
//! a reply never waits long for a slow one: whatever is not ready within
//! [`DEADLINE`] comes back as last read (or unknown) and is picked up by a
//! later call.

use crate::git::{self, FS, RS};
use crate::read::{self, RepoInfo, Worktree};
pub use crate::session::{now, RECORD_FILE};
use crate::session::{modified, read_record};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// How long a listing waits for slow worktrees.
const DEADLINE: Duration = Duration::from_millis(2500);
/// Timeout of each git call made for the listing.
const GIT_TIMEOUT: u64 = 15;
/// Activity this recent (seconds) counts as an agent working.
pub const ACTIVE_WINDOW: i64 = 15 * 60;
/// With no process to check, an agent waiting for input this long with
/// nothing happening is taken to be gone (a terminal closed without the
/// session ending): waiting is quiet, but not for this long.
pub const WAITING_WINDOW: i64 = 12 * 3600;
/// A process that started this much later than the session it is named in
/// is another program that was given the same process id.
const START_SLACK: i64 = 120;
/// Changed files looked at for the latest modification time.
const MAX_STAT: usize = 2000;
/// Commits listed in a review.
const REVIEW_COMMITS: usize = 200;
/// Git's empty tree, the base of a branch with no commits.
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// The start of the error when discarding is refused because an agent is
/// still running there; the UI asks again before passing `agentRunning`.
pub const AGENT_RUNNING: &str = "An agent is still running in this workspace: ";
/// The start of the error when the workspace holds more than the user was
/// told about; the UI shows the new counts and asks again.
pub const MORE_TO_LOSE: &str = "The workspace changed since you confirmed: ";

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    /// Not read yet: every count below is unknown for now.
    pub pending: bool,
    /// Why some of the state below could not be read.
    pub error: Option<String>,
    /// Files with uncommitted changes (staged, unstaged or untracked).
    pub changed: Option<u32>,
    pub conflicted: Option<u32>,
    /// `merge`, `rebase`, `cherry-pick` or `revert` while one is in progress.
    pub op_state: Option<&'static str>,
    /// The ref `ahead` and `behind` count against, by its short name.
    pub base: Option<String>,
    pub ahead: Option<u32>,
    pub behind: Option<u32>,
    /// Seconds since the epoch: the latest of the last commit, a change to
    /// the index or HEAD, and the newest modified file.
    pub last_activity: Option<i64>,
    pub agent: Option<Agent>,
    /// Where it stands in the attention queue: see [`bucket`].
    pub attention: &'static str,
}

/// An agent session record as Trellis understood it, with its own verdict
/// on whether the agent is still there.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub name: Option<String>,
    pub session: Option<String>,
    pub task: Option<String>,
    /// Seconds since the epoch.
    pub started: Option<i64>,
    pub pid: Option<u32>,
    /// What the record says: `working`, `waiting`, `done` or `failed`.
    pub status: Option<&'static str>,
    /// When the record file was last written.
    pub written: Option<i64>,
    /// When the session ended; its work then waits for review.
    pub ended: Option<i64>,
    /// When its work was marked as reviewed.
    pub reviewed: Option<i64>,
    /// Trellis's verdict: `live` (working), `waiting` (for input: someone
    /// has to answer it), `idle` (working, but quiet for a while), `stale`,
    /// `done`, `failed` or `unknown` (no status it understands, or an
    /// unreadable record).
    pub liveness: &'static str,
    /// The verdict in words.
    pub reason: String,
    /// Fields left out because they were malformed; or, when `unreadable`,
    /// why the record could not be used at all.
    pub problems: Vec<String>,
    pub unreadable: bool,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Workspaces {
    /// The repository's default branch (short name), if one was found.
    pub default_branch: Option<String>,
    pub list: Vec<Workspace>,
}

// ---- is the agent still there? --------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Process {
    /// Running; when it started, if that can be found out.
    Running(Option<i64>),
    Gone,
    /// No process id, or no way to check one here.
    Unknown,
}

/// Whether process `pid` exists, without signalling it (`kill(pid, 0)`).
#[cfg(unix)]
pub fn process(pid: u32) -> Process {
    if pid < 2 || pid > i32::MAX as u32 {
        return Process::Unknown;
    }
    // SAFETY: signal 0 performs only the existence and permission checks.
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    match result {
        0 => Process::Running(process_start(pid)),
        // It exists but belongs to someone else.
        _ if std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) => Process::Running(process_start(pid)),
        _ if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) => Process::Gone,
        _ => Process::Unknown,
    }
}

#[cfg(not(unix))]
pub fn process(_pid: u32) -> Process {
    Process::Unknown
}

/// When a process started, in seconds since the epoch.
#[cfg(target_os = "macos")]
fn process_start(pid: u32) -> Option<i64> {
    // SAFETY: proc_pidinfo writes at most `size` bytes into `info`.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe {
        libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut libc::c_void, size)
    };
    (n == size).then_some(info.pbi_start_tvsec as i64)
}

#[cfg(target_os = "linux")]
fn process_start(pid: u32) -> Option<i64> {
    // Field 22 of /proc/<pid>/stat, in clock ticks after boot. The command
    // name (field 2) may hold spaces, so count from the last ')'.
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let ticks: u64 = stat.rsplit_once(')')?.1.split_whitespace().nth(19)?.parse().ok()?;
    // SAFETY: sysconf has no preconditions.
    let per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    let boot: i64 = std::fs::read_to_string("/proc/stat")
        .ok()?
        .lines()
        .find_map(|l| l.strip_prefix("btime "))?
        .trim()
        .parse()
        .ok()?;
    (per_second > 0).then(|| boot + (ticks / per_second as u64) as i64)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn process_start(_pid: u32) -> Option<i64> {
    None
}

/// A process's parent and command name (`zsh`, `codex`, `node`).
#[cfg(target_os = "macos")]
pub fn parent(pid: u32) -> Option<(u32, String)> {
    // SAFETY: proc_pidinfo writes at most `size` bytes into `info`.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe {
        libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut libc::c_void, size)
    };
    if n != size {
        return None;
    }
    let name: Vec<u8> = info.pbi_comm.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    Some((info.pbi_ppid, String::from_utf8_lossy(&name).into_owned()))
}

#[cfg(target_os = "linux")]
pub fn parent(pid: u32) -> Option<(u32, String)> {
    // `<pid> (<name>) <state> <ppid> …`: the name may hold spaces and parentheses.
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (head, rest) = stat.rsplit_once(')')?;
    let name = head.split_once('(')?.1.to_string();
    let ppid = rest.split_whitespace().nth(1)?.parse().ok()?;
    Some((ppid, name))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn parent(_pid: u32) -> Option<(u32, String)> {
    None
}

/// Trellis's verdict on an agent: `(liveness, reason)`. `activity` is the
/// latest sign of work in the worktree (or of the record being written).
/// `asked`: something has been asked in the session; a new one waiting for
/// its first question is idle, not waiting for you.
pub fn judge(
    status: Option<&str>,
    started: Option<i64>,
    pid: Option<u32>,
    process: Process,
    activity: Option<i64>,
    now: i64,
    asked: bool,
) -> (&'static str, String) {
    let waiting = match status {
        Some("done") => return ("done", "The agent says it is done.".into()),
        Some("failed") => return ("failed", "The agent says it failed.".into()),
        Some("waiting") => true,
        Some("working") => false,
        _ => return ("unknown", "The record has no status Trellis understands.".into()),
    };
    let recent = activity.is_some_and(|a| now - a <= ACTIVE_WINDOW);
    let minutes = ACTIVE_WINDOW / 60;
    let pid = pid.map(|p| p.to_string()).unwrap_or_default();
    match process {
        Process::Gone => ("stale", format!("Process {pid} is not running: the agent stopped without saying it was done.")),
        Process::Running(Some(began)) if started.is_some_and(|s| began > s + START_SLACK) => (
            "stale",
            format!("Process {pid} started after this session did, so it is another program: the agent is gone."),
        ),
        Process::Running(_) if waiting && !asked => ("idle", format!("A new session, with nothing asked yet. Process {pid} is running.")),
        Process::Running(_) if waiting => ("waiting", format!("Waiting for your input. Process {pid} is running.")),
        Process::Running(_) if recent => ("live", format!("Working. Process {pid} is running.")),
        Process::Running(_) => {
            ("idle", format!("Process {pid} is running, but nothing has changed in the last {minutes} minutes."))
        }
        // Nothing happening is what waiting looks like, so it goes stale
        // only after a long while.
        Process::Unknown if waiting && activity.is_some_and(|a| now - a <= WAITING_WINDOW) => {
            if asked {
                ("waiting", "Waiting for your input (no process to check).".into())
            } else {
                ("idle", "A new session, with nothing asked yet (no process to check).".into())
            }
        }
        Process::Unknown if waiting => (
            "stale",
            format!("No process to check, and nothing has changed in the last {} hours: the agent is gone.", WAITING_WINDOW / 3600),
        ),
        Process::Unknown if !recent => {
            ("stale", format!("No process to check, and nothing has changed in the last {minutes} minutes."))
        }
        Process::Unknown => ("live", "Working (no process to check; recent activity).".into()),
    }
}

/// The agent in `admin`'s record, judged with `activity`; `None` without a record.
fn agent(admin: Option<&Path>, activity: Option<i64>, now: i64) -> Option<Agent> {
    let (parsed, written) = read_record(admin?)?;
    let record = match parsed {
        Ok(r) => r,
        Err(why) => {
            return Some(Agent {
                written,
                liveness: "unknown",
                reason: format!("The agent record can't be used: {why}."),
                problems: vec![why],
                unreadable: true,
                ..Agent::default()
            })
        }
    };
    let proc = record.pid.map_or(Process::Unknown, process);
    let activity = activity.max(written);
    let asked = record.prompted.unwrap_or(true);
    let (liveness, reason) = judge(record.status, record.started, record.pid, proc, activity, now, asked);
    Some(Agent {
        name: record.agent,
        session: record.session,
        task: record.task,
        started: record.started,
        pid: record.pid,
        status: record.status,
        written,
        ended: record.ended,
        reviewed: record.reviewed,
        liveness,
        reason,
        problems: record.problems,
        unreadable: false,
    })
}

/// Whether the agent counts as present: discarding the workspace asks again.
pub fn is_running(agent: Option<&Agent>) -> bool {
    agent.is_some_and(|a| matches!(a.liveness, "live" | "idle" | "waiting"))
}

/// The attention queue, most urgent first. Lists sort by it and the dock
/// badge counts the first two.
pub const ATTENTION: [&str; 6] = ["needs-you", "review", "trouble", "working", "quiet", "none"];

/// Where a workspace stands in the attention queue:
///
/// * `needs-you`: its agent is waiting for your input;
/// * `review`: its agent finished (or ended its session) and left work, commits
///   ahead of its base or uncommitted files, that nobody marked reviewed;
/// * `trouble`: its agent failed, crashed (stale) or wrote a record Trellis can't use;
/// * `working`: its agent is at work (idle included);
/// * `quiet`: finished with nothing left to review, or reviewed;
/// * `none`: no agent.
///
/// `has_work` is `None` when the counts are unknown; that counts as work, so
/// nothing finished slips out of the queue unseen.
pub fn bucket(agent: Option<&Agent>, has_work: Option<bool>) -> &'static str {
    let Some(a) = agent else { return "none" };
    let finished = matches!(a.liveness, "done" | "failed" | "stale");
    if finished && a.reviewed.is_some() {
        return "quiet";
    }
    match a.liveness {
        "waiting" => "needs-you",
        "done" if has_work.unwrap_or(true) => "review",
        "done" => "quiet",
        "failed" | "stale" | "unknown" => "trouble",
        _ => "working",
    }
}

fn has_work(ws: &Workspace) -> Option<bool> {
    match (ws.changed, ws.ahead) {
        (Some(c), _) if c > 0 => Some(true),
        (_, Some(a)) if a > 0 => Some(true),
        (Some(0), Some(0)) => Some(false),
        // No base to be ahead of: only uncommitted files count.
        (Some(0), None) if ws.base.is_none() => Some(false),
        _ => None,
    }
}

/// The latest change git itself made in a worktree's git directory.
const GIT_FILES: [&str; 3] = ["index", "logs/HEAD", "HEAD"];

fn git_activity(admin: Option<&Path>, since: Option<i64>) -> Option<i64> {
    GIT_FILES.iter().map(|f| admin.and_then(|a| modified(&a.join(f)))).fold(since, Option::max)
}

// ---- refs, base and default branch -----------------------------------------------

/// Local and remote branches: upstreams, commit times and remote HEADs.
#[derive(Default)]
struct RefTable {
    /// Every `refs/heads/…` and `refs/remotes/…` name.
    names: HashSet<String>,
    /// Branch (short name) → its upstream's full name.
    upstream: HashMap<String, String>,
    /// Branch (short name) → its tip's commit time.
    time: HashMap<String, i64>,
    /// `(remote, full name of the branch its HEAD points at)`.
    remote_heads: Vec<(String, String)>,
    /// The configured remotes.
    remotes: Vec<String>,
}

impl RefTable {
    fn read(root: &Path) -> RefTable {
        let mut t = RefTable { remotes: read::remotes(root), ..RefTable::default() };
        let format = "--format=%(refname)%1f%(upstream)%1f%(committerdate:raw)%1f%(symref)";
        let Ok(out) = git::read(root, &["for-each-ref", format, "refs/heads", "refs/remotes"]) else { return t };
        for line in out.lines() {
            let f: Vec<&str> = line.split(FS).collect();
            if f.len() < 4 {
                continue;
            }
            if let Some(branch) = f[0].strip_prefix("refs/heads/") {
                if !f[1].is_empty() {
                    t.upstream.insert(branch.to_string(), f[1].to_string());
                }
                if let Some(time) = f[2].split(' ').next().and_then(|s| s.parse().ok()) {
                    t.time.insert(branch.to_string(), time);
                }
            } else if let Some(remote) = f[0].strip_prefix("refs/remotes/").and_then(|r| r.strip_suffix("/HEAD")) {
                if !f[3].is_empty() {
                    t.remote_heads.push((remote.to_string(), f[3].to_string()));
                }
                continue;
            }
            t.names.insert(f[0].to_string());
        }
        t
    }

    fn has(&self, name: &str) -> bool {
        self.names.contains(name)
    }

    /// The default branch: the one a remote's HEAD names (origin first),
    /// else `main`, else `master`. The local branch when there is one, since
    /// that is what work is merged into here. Full ref name.
    fn default_branch(&self) -> Option<String> {
        let mut heads: Vec<&(String, String)> = self.remote_heads.iter().collect();
        heads.sort_by_key(|(remote, _)| remote != "origin");
        for (remote, target) in heads {
            let Some(name) = target.strip_prefix(&format!("refs/remotes/{remote}/")) else { continue };
            let local = format!("refs/heads/{name}");
            if self.has(&local) {
                return Some(local);
            }
            if self.has(target) {
                return Some(target.clone());
            }
        }
        ["refs/heads/main", "refs/heads/master", "refs/remotes/origin/main", "refs/remotes/origin/master"]
            .iter()
            .find(|n| self.has(n))
            .map(|n| n.to_string())
    }

    /// What a worktree on `branch` is compared with: its upstream when it
    /// has one, else the default branch. An upstream that is the branch's
    /// own published copy (`agent/x` tracking `origin/agent/x`) says only
    /// what is unpushed, so for any branch but the default one the default
    /// branch is the base instead. `None` for the default branch itself
    /// without an upstream, or when there is nothing to compare with.
    fn base(&self, branch: Option<&str>, default: Option<&str>) -> Option<String> {
        if let Some(b) = branch {
            let local = format!("refs/heads/{b}");
            let is_default = default == Some(local.as_str());
            if let Some(up) = self.upstream.get(b).filter(|up| self.has(up)) {
                // Exactly `refs/remotes/<a remote>/<b>`: `x` tracking
                // `origin/feature/x` tracks another branch.
                let own_copy = self.remotes.iter().any(|r| *up == format!("refs/remotes/{r}/{b}"));
                if !own_copy || is_default {
                    return Some(up.clone());
                }
            }
            if is_default {
                return None;
            }
        }
        default.map(str::to_string)
    }
}

pub fn short_ref(name: &str) -> &str {
    name.strip_prefix("refs/heads/").or_else(|| name.strip_prefix("refs/remotes/")).unwrap_or(name)
}

// ---- reading one worktree --------------------------------------------------------

/// The git directory of each worktree: the common directory for the main
/// one, `worktrees/<id>` for the others. Taken from git's own bookkeeping
/// (`worktrees/<id>/gitdir`), never from the worktree's `.git` file or any
/// record, and found even when the worktree's folder is gone.
fn admin_dirs(repo: &RepoInfo, list: &[Worktree]) -> HashMap<String, PathBuf> {
    let common = Path::new(&repo.common_dir);
    let mut by_path: HashMap<String, PathBuf> = HashMap::new();
    if let Ok(entries) = std::fs::read_dir(common.join("worktrees")) {
        for entry in entries.flatten() {
            let admin = entry.path();
            let Ok(text) = std::fs::read_to_string(admin.join("gitdir")) else { continue };
            let Some(dir) = Path::new(text.trim()).parent().and_then(Path::to_str) else { continue };
            by_path.insert(read::canonical(dir), admin);
        }
    }
    list.iter()
        .filter_map(|w| {
            let admin = if w.main { Some(common.to_path_buf()) } else { by_path.get(&read::canonical(&w.path)).cloned() };
            admin.map(|a| (w.path.clone(), a))
        })
        .collect()
}

/// Everything one worktree needs read, owned so it can move to a thread.
#[derive(Clone)]
struct Job {
    wt: Worktree,
    admin: Option<PathBuf>,
    base: Option<String>,
    commit_time: Option<i64>,
    timeout: u64,
}

fn inspect(job: &Job, now: i64) -> Workspace {
    let wt = &job.wt;
    let dir = Path::new(&wt.path);
    let mut ws = Workspace {
        path: wt.path.clone(),
        branch: wt.branch.clone(),
        head: wt.head.clone(),
        base: job.base.as_deref().map(|b| short_ref(b).to_string()),
        op_state: job.admin.as_deref().and_then(|a| a.to_str()).and_then(read::op_state),
        ..Workspace::default()
    };
    let mut activity = git_activity(job.admin.as_deref(), job.commit_time);
    if wt.prunable || !dir.is_dir() {
        ws.error = Some("The worktree's folder is missing.".into());
    } else {
        match git::read_within(dir, &read::STATUS_ARGS, job.timeout) {
            Ok(out) => {
                let st = read::parse_status(&out);
                ws.changed = Some(st.files.len() as u32);
                ws.conflicted = Some(st.files.iter().filter(|f| f.conflicted).count() as u32);
                let newest = st.files.iter().take(MAX_STAT).filter_map(|f| modified(&dir.join(&f.path))).max();
                activity = activity.max(newest);
            }
            Err(e) => ws.error = Some(e),
        }
        if let (Some(base), Some(_)) = (&job.base, &wt.head) {
            let range = format!("HEAD...{base}");
            let counted = git::read_within(dir, &["rev-list", "--left-right", "--count", &range, "--"], job.timeout);
            if let Some((a, b)) = counted.ok().as_deref().and_then(|o| o.trim().split_once('\t')) {
                ws.ahead = a.parse().ok();
                ws.behind = b.parse().ok();
            }
        }
        if wt.detached {
            let time = git::read_within(dir, &["show", "-s", "--format=%ct", "HEAD"], job.timeout);
            activity = activity.max(time.ok().and_then(|t| t.trim().parse().ok()));
        }
    }
    ws.last_activity = activity;
    ws.agent = agent(job.admin.as_deref(), activity, now);
    // Work to review is work done during the session: a branch that was
    // already ahead, or files already changed, when it started are not its.
    let during = match (ws.last_activity, ws.agent.as_ref().and_then(|a| a.started)) {
        (Some(last), Some(started)) => last >= started,
        _ => true,
    };
    ws.attention = bucket(ws.agent.as_ref(), if during { has_work(&ws) } else { Some(false) });
    ws
}

/// The worktrees of the repository at `root` with what is needed to read each.
fn jobs(repo: &RepoInfo, timeout: u64) -> (Vec<Job>, Option<String>) {
    let root = Path::new(&repo.root);
    let list = read::worktrees(root, &repo.root);
    let table = RefTable::read(root);
    let default = table.default_branch();
    let mut admins = admin_dirs(repo, &list);
    let jobs = list
        .into_iter()
        .filter(|w| !w.path.is_empty() && !w.bare)
        .map(|wt| Job {
            admin: admins.remove(&wt.path),
            base: table.base(wt.branch.as_deref(), default.as_deref()),
            commit_time: wt.branch.as_ref().and_then(|b| table.time.get(b).copied()),
            timeout,
            wt,
        })
        .collect();
    (jobs, default)
}

/// Readings in progress or finished, by worktree path, shared by every
/// listing: a worktree still being read is not read again in parallel, and
/// a reading that finishes after its listing gave up is used by the next.
#[derive(Default)]
struct Slot {
    running: bool,
    last: Option<Workspace>,
}

fn slots() -> &'static Mutex<HashMap<String, Slot>> {
    static SLOTS: OnceLock<Mutex<HashMap<String, Slot>>> = OnceLock::new();
    SLOTS.get_or_init(Default::default)
}

/// Every worktree of the repository at `path` with its state, in
/// `git worktree list` order (the main worktree first). Worktrees not read
/// within [`DEADLINE`] come back as last read, or pending.
pub fn list(path: &Path) -> Result<Workspaces, String> {
    list_within(path, DEADLINE)
}

/// [`list`], waiting up to `deadline` for slow worktrees (the command-line
/// tool has no later call to pick them up).
pub fn list_within(path: &Path, deadline: Duration) -> Result<Workspaces, String> {
    let repo = read::resolve(path)?;
    let (jobs, default) = jobs(&repo, GIT_TIMEOUT);
    let now = now();
    let (tx, rx) = mpsc::channel::<(String, Workspace)>();
    let mut waiting: HashSet<String> = HashSet::new();
    for job in &jobs {
        let key = job.wt.path.clone();
        let start = {
            let mut slots = slots().lock().unwrap_or_else(|e| e.into_inner());
            let slot = slots.entry(key.clone()).or_default();
            !std::mem::replace(&mut slot.running, true)
        };
        if !start {
            continue;
        }
        waiting.insert(key.clone());
        let (job, tx) = (job.clone(), tx.clone());
        std::thread::spawn(move || {
            let ws = inspect(&job, now);
            let mut slots = slots().lock().unwrap_or_else(|e| e.into_inner());
            let slot = slots.entry(key.clone()).or_default();
            slot.running = false;
            slot.last = Some(ws.clone());
            drop(slots);
            let _ = tx.send((key, ws));
        });
    }
    drop(tx);
    let deadline = Instant::now() + deadline;
    let mut fresh: HashMap<String, Workspace> = HashMap::new();
    while !waiting.is_empty() {
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok((key, ws)) => {
                waiting.remove(&key);
                fresh.insert(key, ws);
            }
            Err(_) => break,
        }
    }
    let slots = slots().lock().unwrap_or_else(|e| e.into_inner());
    let list = jobs
        .into_iter()
        .map(|job| {
            let key = &job.wt.path;
            fresh
                .remove(key)
                .or_else(|| slots.get(key).and_then(|s| s.last.clone()))
                .unwrap_or_else(|| Workspace {
                    path: key.clone(),
                    branch: job.wt.branch.clone(),
                    head: job.wt.head.clone(),
                    pending: true,
                    attention: "none",
                    ..Workspace::default()
                })
        })
        .collect();
    Ok(Workspaces { default_branch: default.as_deref().map(|d| short_ref(d).to_string()), list })
}

// ---- the attention queue -----------------------------------------------------------

/// A workspace with an agent, for the attention queue across repositories.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Queued {
    /// The repository root it was listed under.
    pub root: String,
    pub path: String,
    pub branch: Option<String>,
    /// See [`bucket`].
    pub attention: &'static str,
    pub agent: Option<String>,
    pub task: Option<String>,
    pub session: Option<String>,
    pub liveness: &'static str,
}

/// How long a finished workspace's "did it leave work?" answer is trusted
/// while nothing in its git directory changes (edits to files alone don't
/// show there).
const FINISHED_RECHECK: i64 = 60;

/// A finished workspace's last full reading: when, its git files' and
/// record's times then, and what it found (the agent and its place).
type Finished = (i64, Vec<Option<i64>>, Agent, &'static str);

fn finished_cache() -> &'static Mutex<HashMap<String, Finished>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Finished>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Whether any worktree of the repository whose common git directory is
/// `common` has a session record: a file look per worktree, no git.
fn has_records(common: &Path) -> bool {
    let has = |dir: &Path| std::fs::symlink_metadata(dir.join(RECORD_FILE)).is_ok();
    has(common) || std::fs::read_dir(common.join("worktrees")).is_ok_and(|d| d.flatten().any(|e| has(&e.path())))
}

/// The agents in every worktree of the repositories at `roots`, for the
/// attention queue (the dock badge, notifications, tab badges). Cheap enough
/// to run every few seconds: a repository with no session record costs a
/// few file looks and no git at all; one with records, a worktree listing
/// and its refs, then records, process ids and file times. Only agents that
/// finished and weren't reviewed have their worktree read (git status), to
/// tell whether they left work, and only again when its record, index or
/// HEAD changed or a minute has passed. Each repository is read once however
/// many roots (tabs) show it, and its worktrees listed under each root;
/// count a worktree once by its path.
///
/// Without a process id to check, "recent activity" here only counts git's
/// own files (not changed files' times), so such an agent may read as stale
/// a little sooner than in the full listing.
pub fn attention(roots: &[String]) -> Vec<Queued> {
    let now = now();
    let mut by_repo: HashMap<String, Vec<Queued>> = HashMap::new();
    let mut finished = HashSet::new();
    let mut out = Vec::new();
    for root in roots {
        let path = Path::new(root);
        let Some(info) = read::locate(path).or_else(|| read::resolve(path).ok()) else { continue };
        let found = by_repo.entry(read::canonical(&info.common_dir)).or_insert_with(|| {
            if has_records(Path::new(&info.common_dir)) {
                queue_of(path, now, &mut finished)
            } else {
                Vec::new()
            }
        });
        out.extend(found.iter().map(|q| Queued { root: root.clone(), ..q.clone() }));
    }
    // Forget finished workspaces that are gone, reviewed or back at work.
    // A reading of a repository this call did not look at is kept while it
    // still holds: readers with different roots (the queue, the welcome
    // screen's recent repositories) share the cache.
    finished_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|path, (at, ..)| finished.contains(path) || now - *at < FINISHED_RECHECK);
    out
}

/// The agents in the worktrees of the repository at `root`; `finished`
/// collects the paths of finished ones.
fn queue_of(root: &Path, now: i64, finished: &mut HashSet<String>) -> Vec<Queued> {
    let Ok(repo) = read::resolve(root) else { return Vec::new() };
    let mut out = Vec::new();
    for job in jobs(&repo, GIT_TIMEOUT).0 {
        let admin = job.admin.as_deref();
        let activity = git_activity(admin, job.commit_time);
        let Some(mut agent) = agent(admin, activity, now) else { continue };
        let mut attention = bucket(Some(&agent), None);
        if attention == "review" {
            // Finished: did it leave anything? Read the worktree for real,
            // unless a recent reading still holds.
            let key = job.wt.path.clone();
            finished.insert(key.clone());
            let times: Vec<Option<i64>> =
                GIT_FILES.iter().chain([&RECORD_FILE]).map(|f| admin.and_then(|a| modified(&a.join(f)))).collect();
            let mut cache = finished_cache().lock().unwrap_or_else(|e| e.into_inner());
            let fresh = cache.get(&key).filter(|(at, t, ..)| *t == times && now - at < FINISHED_RECHECK);
            if let Some((.., cached, place)) = fresh {
                (agent, attention) = (cached.clone(), place);
            } else {
                drop(cache);
                let ws = inspect(&job, now);
                if let Some(full) = ws.agent {
                    (agent, attention) = (full, ws.attention);
                }
                cache = finished_cache().lock().unwrap_or_else(|e| e.into_inner());
                cache.insert(key, (now, times, agent.clone(), attention));
            }
        }
        out.push(Queued {
            root: repo.root.clone(),
            path: job.wt.path,
            branch: job.wt.branch,
            attention,
            agent: agent.name,
            task: agent.task,
            session: agent.session,
            liveness: agent.liveness,
        });
    }
    out
}

/// The first two places in the queue: an agent waiting for you, work ready
/// to review. The dock badge counts these, and arriving in them is news.
pub fn urgent(q: &Queued) -> bool {
    ATTENTION[..2].contains(&q.attention)
}

/// How many worktrees need you or are ready to review, each counted once
/// (two tabs on one repository list it twice).
pub fn urgent_count(items: &[Queued]) -> usize {
    items.iter().filter(|q| urgent(q)).map(|q| q.path.as_str()).collect::<HashSet<_>>().len()
}

/// One entry per agent session: a new session in the same worktree is new.
fn session_key(q: &Queued) -> String {
    format!("{}\n{}", q.path, q.session.as_deref().unwrap_or(""))
}

/// What a reading saw, to tell the next one what is new.
#[derive(Serialize, serde::Deserialize, Debug, Default, Clone, PartialEq)]
pub struct Seen {
    /// Each session's place in the queue.
    pub places: HashMap<String, String>,
    /// The roots that were read.
    pub roots: HashSet<String>,
}

impl Seen {
    pub fn of(roots: &[String], items: &[Queued]) -> Seen {
        Seen {
            places: items.iter().map(|q| (session_key(q), q.attention.to_string())).collect(),
            roots: roots.iter().cloned().collect(),
        }
    }
}

/// The workspaces that moved into the first two places since `before`, each
/// once. Nothing arrives without an earlier reading, nor from a repository
/// that was not read last time: those were already there.
pub fn arrivals<'a>(before: Option<&Seen>, now: &'a [Queued]) -> Vec<&'a Queued> {
    let Some(before) = before else { return Vec::new() };
    let mut seen = HashSet::new();
    now.iter()
        .filter(|q| urgent(q))
        .filter(|q| match before.places.get(&session_key(q)) {
            Some(was) => was != q.attention,
            None => before.roots.contains(&q.root),
        })
        .filter(|q| seen.insert(session_key(q)))
        .collect()
}

/// Why work can't be marked reviewed while its agent is still going.
pub const NOT_FINISHED: &str = "The agent in this workspace is not finished, so there is nothing to mark as reviewed yet.";

/// Marks the work of the agent in the worktree at `path` as reviewed, which
/// takes it out of the review queue (or, with `reviewed` false, puts it back).
pub fn set_reviewed(repo: &RepoInfo, path: &str, reviewed: bool) -> Result<(), String> {
    let job = find(repo, path, git::READ_TIMEOUT)?;
    // Only finished work can be reviewed: a mark on an agent that is back at
    // work would hide what it finishes next.
    if reviewed {
        if let Some(agent) = inspect(&job, now()).agent {
            if !agent.unreadable && !matches!(agent.liveness, "done" | "failed" | "stale") {
                return Err(NOT_FINISHED.into());
            }
        }
    }
    let admin = job.admin.ok_or("Trellis can't find this worktree's git directory")?;
    crate::session::set_reviewed(&admin, reviewed)
}

/// The listed worktree at `path` (compared after resolving links), with its
/// git directory and base.
fn find(repo: &RepoInfo, path: &str, timeout: u64) -> Result<Job, String> {
    let wanted = read::canonical(path);
    jobs(repo, timeout)
        .0
        .into_iter()
        .find(|j| j.wt.path == path || read::canonical(&j.wt.path) == wanted)
        .ok_or_else(|| format!("{path} is not a worktree of this repository"))
}

// ---- discarding ------------------------------------------------------------------

/// What discarding a workspace throws away, read when it is about to happen.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Loss {
    pub path: String,
    pub branch: Option<String>,
    pub main: bool,
    pub locked: bool,
    /// Files with uncommitted changes, untracked ones included.
    pub changed: u32,
    pub untracked: u32,
    /// Commits reachable from this workspace and from no other branch,
    /// remote branch or tag: lost if the branch is deleted (or HEAD is
    /// detached, which keeps them only in the worktree).
    pub unmerged: u32,
    pub agent: Option<Agent>,
}

/// Commits reachable from `head` and from no branch other than `branch`,
/// remote branch or tag.
fn unmerged(root: &Path, head: &str, branch: Option<&str>) -> Result<u32, String> {
    let mut args = vec!["rev-list", "--count", head, "--not"];
    // Branch names can't hold glob characters, so this excludes exactly one.
    let exclude = branch.map(|b| format!("--exclude={b}"));
    args.extend(exclude.as_deref());
    args.extend(["--branches", "--remotes", "--tags", "--"]);
    git::read(root, &args)?.trim().parse().map_err(|_| "Could not count the commits".to_string())
}

/// Reads exactly what discarding the worktree at `path` would lose.
pub fn loss(repo: &RepoInfo, path: &str) -> Result<Loss, String> {
    let job = find(repo, path, git::READ_TIMEOUT)?;
    let wt = &job.wt;
    let root = Path::new(&repo.root);
    let dir = Path::new(&wt.path);
    let (changed, untracked) = if dir.is_dir() {
        let st = read::status(dir)?;
        (st.files.len() as u32, st.files.iter().filter(|f| f.untracked).count() as u32)
    } else {
        (0, 0)
    };
    let unmerged = match &wt.head {
        Some(head) => unmerged(root, head, wt.branch.as_deref())?,
        None => 0,
    };
    Ok(Loss {
        path: wt.path.clone(),
        branch: wt.branch.clone(),
        main: wt.main,
        locked: wt.locked,
        changed,
        untracked,
        unmerged,
        agent: inspect(&job, now()).agent,
    })
}

// ---- reviewing --------------------------------------------------------------------

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCommit {
    pub sha: String,
    pub author: String,
    pub date: i64,
    pub subject: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFile {
    pub status: String,
    pub path: String,
    pub orig: Option<String>,
    /// It has uncommitted changes (and so differs from the branch's tip).
    pub uncommitted: bool,
    pub untracked: bool,
}

/// Everything a workspace changed since it left its base: its commits, and
/// the files that differ between the base and its working tree.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    /// The base's short name.
    pub base: Option<String>,
    /// The commit the files are compared with: where the workspace left its
    /// base (their merge base), else HEAD itself (so: uncommitted changes).
    pub from: String,
    pub commits: Vec<ReviewCommit>,
    pub more_commits: bool,
    pub files: Vec<ReviewFile>,
}

pub fn review(repo: &RepoInfo, path: &str) -> Result<Review, String> {
    let job = find(repo, path, git::READ_TIMEOUT)?;
    let wt = &job.wt;
    let dir = Path::new(&wt.path);
    if !dir.is_dir() {
        return Err(format!("{} is missing", wt.path));
    }
    let head = git::try_read(dir, &["rev-parse", "--verify", "-q", "HEAD"]);
    let from = match (&head, &job.base) {
        (None, _) => EMPTY_TREE.to_string(),
        (Some(h), Some(base)) => git::try_read(dir, &["merge-base", h, base]).unwrap_or_else(|| h.clone()),
        (Some(h), None) => h.clone(),
    };
    let mut commits = Vec::new();
    let mut more_commits = false;
    if let Some(h) = head.as_ref().filter(|h| **h != from) {
        let count = format!("-n{}", REVIEW_COMMITS + 1);
        let range = format!("{from}..{h}");
        let out = git::read(dir, &["log", &count, "--format=%H%x1f%an%x1f%at%x1f%s%x1e", &range, "--"])?;
        for record in out.split(RS) {
            let f: Vec<&str> = record.trim_start_matches('\n').splitn(4, FS).collect();
            if f.len() == 4 {
                commits.push(ReviewCommit {
                    sha: f[0].to_string(),
                    author: f[1].to_string(),
                    date: f[2].parse().unwrap_or(0),
                    subject: f[3].to_string(),
                });
            }
        }
        more_commits = commits.len() > REVIEW_COMMITS;
        commits.truncate(REVIEW_COMMITS);
    }
    let st = read::status(dir)?;
    let dirty: HashSet<&str> = st.files.iter().flat_map(|f| std::iter::once(f.path.as_str()).chain(f.orig.as_deref())).collect();
    // The base against the working tree: committed and uncommitted changes
    // to tracked files together.
    let names = git::read(dir, &["diff", "--no-ext-diff", "--no-color", "--name-status", "-z", "-M", &from, "--"])?;
    let mut files: Vec<ReviewFile> = read::parse_name_status(&names)
        .into_iter()
        .map(|f| ReviewFile {
            uncommitted: dirty.contains(f.path.as_str()) || f.orig.as_deref().is_some_and(|o| dirty.contains(o)),
            status: f.status,
            path: f.path,
            orig: f.orig,
            untracked: false,
        })
        .collect();
    files.extend(st.files.iter().filter(|f| f.untracked).map(|f| ReviewFile {
        status: "?".into(),
        path: f.path.clone(),
        orig: None,
        uncommitted: true,
        untracked: true,
    }));
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(Review {
        path: wt.path.clone(),
        branch: wt.branch.clone(),
        head,
        base: job.base.as_deref().map(|b| short_ref(b).to_string()),
        from,
        commits,
        more_commits,
        files,
    })
}

// ---- creating ---------------------------------------------------------------------

/// Where a new workspace for `branch` goes by default: next to the main
/// worktree, named `<repository>-<branch>` (`-2`, `-3`… if that is taken).
pub fn default_location(repo: &RepoInfo, branch: &str) -> Result<PathBuf, String> {
    let root = Path::new(&repo.root);
    let main = read::worktrees(root, &repo.root).into_iter().find(|w| w.main).map(|w| PathBuf::from(w.path));
    let main = main.unwrap_or_else(|| root.to_path_buf());
    let parent = main.parent().ok_or("The repository has no parent folder")?;
    let name = main.file_name().and_then(|n| n.to_str()).unwrap_or("repo");
    let name = name.strip_suffix(".git").unwrap_or(name);
    let mut slug = String::new();
    for c in branch.chars() {
        let keep = c.is_ascii_alphanumeric() || c == '.' || c == '_';
        if keep {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches(|c| c == '-' || c == '.');
    let stem = if slug.is_empty() { format!("{name}-workspace") } else { format!("{name}-{slug}") };
    (1..1000)
        .map(|n| parent.join(if n == 1 { stem.clone() } else { format!("{stem}-{n}") }))
        .find(|p| std::fs::symlink_metadata(p).is_err())
        .ok_or_else(|| "Could not find a free folder name".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn liveness_is_decided_from_the_process_and_activity() {
        let now = 1_800_000_000;
        let recent = Some(now - 60);
        let quiet = Some(now - ACTIVE_WINDOW - 1);
        let run = Process::Running(Some(now - 3600));
        let j = |status, process, activity| judge(Some(status), Some(now - 600), Some(77), process, activity, now, true).0;
        assert_eq!(j("working", run, recent), "live");
        assert_eq!(j("working", run, quiet), "idle");
        assert_eq!(j("waiting", run, recent), "waiting", "waiting for input is its own verdict, not idle");
        assert_eq!(j("waiting", run, quiet), "waiting", "however long it waits");
        assert_eq!(j("waiting", Process::Unknown, recent), "waiting");
        assert_eq!(j("waiting", Process::Unknown, quiet), "waiting", "with no process to check, quiet is still waiting: it must not leave Needs you");
        assert_eq!(j("working", Process::Gone, recent), "stale", "a crashed agent is stale, whatever its record says");
        assert_eq!(j("working", Process::Running(Some(now - 10)), recent), "stale", "a reused process id");
        assert_eq!(j("working", Process::Unknown, recent), "live");
        assert_eq!(j("working", Process::Unknown, quiet), "stale");
        assert_eq!(j("done", Process::Gone, None), "done");
        assert_eq!(j("failed", run, recent), "failed");
        assert_eq!(judge(None, None, None, Process::Unknown, recent, now, true).0, "unknown");
        let fresh = |process, activity| judge(Some("waiting"), Some(now - 600), Some(77), process, activity, now, false).0;
        assert_eq!(fresh(run, recent), "idle", "a new session with nothing asked is not waiting for you");
        assert_eq!(fresh(Process::Unknown, recent), "idle");
        let long_ago = Some(now - WAITING_WINDOW - 1);
        assert_eq!(j("waiting", Process::Unknown, long_ago), "stale", "with no process to check, waiting ends after a long while");
        assert_eq!(j("waiting", run, long_ago), "waiting", "with a running process, it doesn't");
    }

    #[test]
    fn the_attention_queue_puts_what_needs_you_first() {
        let agent = |liveness: &'static str, reviewed: Option<i64>| Agent { liveness, reviewed, ..Agent::default() };
        assert_eq!(bucket(None, Some(true)), "none");
        assert_eq!(bucket(Some(&agent("waiting", None)), Some(false)), "needs-you");
        assert_eq!(bucket(Some(&agent("done", None)), Some(true)), "review");
        assert_eq!(bucket(Some(&agent("done", None)), None), "review", "unknown counts are no reason to drop it");
        assert_eq!(bucket(Some(&agent("done", None)), Some(false)), "quiet", "nothing left to review");
        assert_eq!(bucket(Some(&agent("done", Some(1))), Some(true)), "quiet", "reviewed");
        assert_eq!(bucket(Some(&agent("failed", None)), Some(true)), "trouble");
        assert_eq!(bucket(Some(&agent("stale", None)), None), "trouble");
        assert_eq!(bucket(Some(&agent("stale", Some(1))), None), "quiet", "a reviewed crash is dealt with");
        assert_eq!(bucket(Some(&agent("unknown", None)), None), "trouble");
        assert_eq!(bucket(Some(&agent("live", None)), None), "working");
        assert_eq!(bucket(Some(&agent("idle", None)), None), "working");
        assert_eq!(bucket(Some(&agent("waiting", Some(1))), None), "needs-you", "a review mark never hides a question");
        assert!(is_running(Some(&agent("waiting", None))), "discarding under a waiting agent asks again");

        let ws = |changed, ahead, base: Option<&str>| Workspace { changed, ahead, base: base.map(String::from), ..Workspace::default() };
        assert_eq!(has_work(&ws(Some(2), Some(0), Some("main"))), Some(true));
        assert_eq!(has_work(&ws(Some(0), Some(3), Some("main"))), Some(true));
        assert_eq!(has_work(&ws(Some(0), Some(0), Some("main"))), Some(false));
        assert_eq!(has_work(&ws(Some(0), None, None)), Some(false), "no base: only uncommitted files count");
        assert_eq!(has_work(&ws(Some(0), None, Some("main"))), None, "the count failed");
        assert_eq!(has_work(&ws(None, None, None)), None);
    }

    #[test]
    fn arrivals_are_moves_into_the_first_two_places() {
        let q = |path: &str, session: &str, attention: &'static str| Queued {
            root: "/r".into(),
            path: path.into(),
            branch: None,
            attention,
            agent: None,
            task: None,
            session: Some(session.into()),
            liveness: "",
        };
        let roots = ["/r".to_string()];
        let before = Seen::of(&roots, &[q("/a", "1", "working"), q("/b", "1", "needs-you")]);
        let now = [q("/a", "1", "needs-you"), q("/b", "1", "needs-you"), q("/c", "1", "review"), q("/d", "1", "working")];
        let got: Vec<&str> = arrivals(Some(&before), &now).iter().map(|x| x.path.as_str()).collect();
        assert_eq!(got, ["/a", "/c"], "moved in, or new in an open repository; not already there");
        assert!(arrivals(None, &now).is_empty(), "nothing arrives on the first reading");
        assert!(arrivals(Some(&Seen::of(&[], &[])), &now[2..3]).is_empty(), "a repository just opened brings nothing new");
        assert_eq!(arrivals(Some(&before), &[q("/b", "2", "needs-you")]).len(), 1, "a new session waiting is new");
        let mut twice = q("/c", "1", "review");
        twice.root = "/r2".into();
        let both = [q("/c", "1", "review"), twice];
        assert_eq!(arrivals(Some(&before), &both).len(), 1, "two tabs on one repository: one arrival");
        assert_eq!(urgent_count(&both), 1, "and counted once");
    }

    #[cfg(unix)]
    #[test]
    fn processes_are_found_without_signalling_them() {
        assert!(matches!(process(std::process::id()), Process::Running(_)));
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            let Process::Running(Some(began)) = process(std::process::id()) else { panic!("start time") };
            assert!(began <= now() && began > now() - 3600);
        }
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert_eq!(process(pid), Process::Gone, "an exited (and reaped) process");
        assert_eq!(process(1), Process::Unknown, "pid 1 is never checked");
    }

    #[test]
    fn base_is_the_upstream_or_the_default_branch() {
        let mut table = RefTable { remotes: vec!["origin".into()], ..RefTable::default() };
        for n in ["refs/heads/main", "refs/heads/agent/x", "refs/remotes/origin/main", "refs/remotes/origin/agent/x", "refs/heads/dev"] {
            table.names.insert(n.into());
        }
        assert_eq!(table.default_branch().as_deref(), Some("refs/heads/main"));
        table.remote_heads.push(("origin".into(), "refs/remotes/origin/dev".into()));
        assert_eq!(table.default_branch().as_deref(), Some("refs/heads/dev"), "the remote's HEAD wins");
        let default = Some("refs/heads/main");
        assert_eq!(table.base(Some("agent/x"), default).as_deref(), Some("refs/heads/main"));
        table.upstream.insert("agent/x".into(), "refs/remotes/origin/agent/x".into());
        assert_eq!(table.base(Some("agent/x"), default).as_deref(), Some("refs/heads/main"), "its own published copy is no base");
        table.names.insert("refs/remotes/origin/feature/x".into());
        table.upstream.insert("agent/x".into(), "refs/remotes/origin/feature/agent/x".into());
        table.names.insert("refs/remotes/origin/feature/agent/x".into());
        assert_eq!(table.base(Some("agent/x"), default).as_deref(), Some("refs/remotes/origin/feature/agent/x"), "a branch of the same last name elsewhere is a base");
        table.upstream.insert("agent/x".into(), "refs/remotes/origin/main".into());
        assert_eq!(table.base(Some("agent/x"), default).as_deref(), Some("refs/remotes/origin/main"), "an upstream is");
        table.upstream.insert("main".into(), "refs/remotes/origin/main".into());
        assert_eq!(table.base(Some("main"), default).as_deref(), Some("refs/remotes/origin/main"));
        table.upstream.clear();
        assert_eq!(table.base(Some("main"), default), None, "the default branch has nothing to compare with");
        assert_eq!(table.base(None, default).as_deref(), Some("refs/heads/main"), "detached");
    }
}
