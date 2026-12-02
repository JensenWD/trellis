// Agent workspaces: the workspace list (agents, liveness, counts), reviewing
// a workspace's changes, merging it, discarding it, and starting a new one.
// Session records are written by the real `trellis` command-line tool.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, idle, open, refresh } from './lib.mjs';

const cli = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'target/debug/trellis');
const trellis = (cwd, ...args) => JSON.parse(execFileSync(cli, args, { cwd, encoding: 'utf8' }));
const exists = (work, ref) => {
  try {
    git(work, 'rev-parse', '--verify', '-q', ref);
    return true;
  } catch {
    return false;
  }
};

export default async function ({ page, port, work, check }) {
  const dir = path.dirname(work);
  const hotfix = path.join(dir, 'work-hotfix');
  const agent = `${work}-agent`;
  git(work, 'worktree', 'add', '-q', '-b', 'agent/search', agent, 'main');
  const commit = (file, body) => {
    fs.writeFileSync(path.join(agent, file), body);
    git(agent, 'add', file);
    git(agent, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-qm', `Add ${file}`);
  };
  commit('rank.txt', 'rank by recency\n');
  commit('boost.txt', 'boost exact matches\n');
  fs.writeFileSync(path.join(agent, 'rank.txt'), 'rank by recency\nand by popularity\n');
  fs.writeFileSync(path.join(agent, 'scratch.md'), 'notes\n');
  // This test runner is the agent's process: running, and started before the session.
  const started = trellis(agent, 'session', 'start', '--agent', 'claude-code', '--task', 'Tune search <b>ranking</b>', '--pid', String(process.pid));
  check(started.record.status === 'working' && started.path.endsWith('/worktrees/work-agent/trellis-agent.json'), 'trellis session start writes the record', started);

  await open(page, port, work);
  await page.click('.sidebar [data-section="worktrees"]');
  const item = (p) => page.locator(`.sidebar .ws-item[data-worktree="${p}"]`);
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${agent}"][data-liveness="live"]`);
  check((await page.locator('.sidebar .ws-item').count()) === 3, 'every worktree is listed');
  check((await page.locator('.sidebar .agent-queue .queue-title').textContent()) === 'Agents' && (await page.locator('.sidebar .agent-queue .ws-item').count()) === 2, 'agents pinned in their own queue');
  check((await page.locator('.sidebar [data-section="worktrees"] span').first().textContent()) === 'Worktrees', 'the plain worktree beside the branches');
  check((await page.locator(`.side-section:has([data-section="worktrees"]) [data-worktree="${work}"]`).count()) === 1, 'listed there');

  // The live agent: task, agent name, commits ahead of main, uncommitted files.
  const live = item(agent);
  check((await live.locator('.ws-title').textContent()) === 'Tune search <b>ranking</b>', 'task shown as text');
  check(!(await live.locator('b').count()), 'markup in the record never renders');
  check((await live.locator('.ws-state').textContent()) === 'Working', 'its state in a word');
  check((await live.locator('.ws-sub').textContent()) === 'claude-code · 2 commits, 2 uncommitted', 'who, and its work so far, in one line', await live.locator('.ws-sub').textContent());
  check((await live.locator('.chip').count()) === 0, 'no row of chips');
  // The fixture's crashed agent: its record says working, its process is gone.
  check((await item(hotfix).getAttribute('data-liveness')) === 'stale', 'a crashed agent shows as stale');
  check((await item(hotfix).getAttribute('data-tip')).includes('is not running'), 'and says why');
  // No record: passive state only.
  check((await item(work).getAttribute('data-liveness')) === 'none' && (await item(work).locator('.ws-changed').textContent()) === '3', 'no agent, counts only');

  // The tool's status and list are the same data, as JSON.
  const listed = trellis(agent, 'worktrees', '--json');
  const mine = listed.list.find((w) => w.path === agent);
  check(mine?.agent?.liveness === 'live' && mine.ahead === 2 && mine.changed === 2, 'trellis worktrees --json matches the list', mine);
  const status = trellis(agent, 'status', '--json');
  check(status.branch === 'agent/search' && status.files.length === 2 && !('rows' in status), 'trellis status --json is lean', status);

  // Review: commits and files since the base, committed or not.
  await live.click();
  await page.waitForSelector('.ws-panel .file-row[data-path="scratch.md"]');
  check((await page.locator('.ws-panel .ws-pill').textContent()) === 'Working', 'panel shows the verdict');
  check((await page.locator('.ws-panel .ws-heading h2').textContent()) === 'Tune search <b>ranking</b>', 'the task is its title');
  check((await page.locator('.ws-panel .ws-where').textContent()) === 'agent/search · 2 ahead, 0 behind', 'branch and counts on the status line');
  check((await page.locator('.ws-panel .ws-actions .btn.primary').textContent()).trim() === 'Open in Ghostty', 'at work: the terminal is the next step');
  check(!(await page.locator('.ws-panel .ws-details').evaluate((el) => el.open)), 'session details folded');
  check((await page.locator('.ws-panel .ws-details dd.mono').textContent()) === String(process.pid), 'with the process in them');
  check((await page.locator('.ws-commits header').textContent()).includes('2 commits since main'), 'its commits');
  const files = await page.locator('.ws-panel .file-row[data-path]').evaluateAll((els) => els.map((e) => e.getAttribute('data-path')));
  check(JSON.stringify(files) === JSON.stringify(['boost.txt', 'rank.txt', 'scratch.md']), 'committed and uncommitted files', files);
  check((await page.locator('.ws-panel .file-row[data-path="rank.txt"] .ws-uncommitted').count()) === 1, 'uncommitted marked');
  await page.click('.ws-panel .file-row[data-path="rank.txt"]');
  await page.waitForSelector('.diff .diff-body table');
  const diffText = await page.locator('.diff .diff-body').textContent();
  check(diffText.includes('rank by recency') && diffText.includes('and by popularity'), 'diff from the base to the working tree');
  check((await page.locator('.diff header .chip').textContent()) === 'Since main', 'labelled with the base');
  check((await page.locator('.diff button:has-text("Stage"), .diff button:has-text("Discard")').count()) === 0, 'read-only: nothing acts on this window');
  await page.click('button[aria-label="Close diff"]');

  // The attention queue. Waiting for input is its own state, first in the list.
  const order = () => page.locator('.sidebar .ws-item').evaluateAll((els) => els.map((e) => e.getAttribute('data-worktree')));
  const states = () => page.locator('.sidebar .agent-queue .ws-state').allTextContents();
  const badge = () => page.evaluate(() => document.documentElement.dataset.attention);
  check(JSON.stringify(await order()) === JSON.stringify([hotfix, agent, work]), 'failed or stale before working, then the rest', await order());
  trellis(agent, 'session', 'update', '--status', 'waiting');
  await page.click('button[aria-label="Refresh workspaces"]');
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${agent}"][data-liveness="waiting"][data-attention="needs-you"]`);
  check(true, 'waiting for input is not idle: it needs you');
  check((await order())[0] === agent, 'needs you comes first', await order());
  check(JSON.stringify(await states()) === JSON.stringify(['Needs you', 'Stopped']), 'each says what it needs in a word', await states());
  check((await live.locator('.ws-sub').textContent()).startsWith('claude-code · asked '), 'and when it asked', await live.locator('.ws-sub').textContent());
  await page.waitForSelector('.ws-panel[data-attention="needs-you"]');
  check((await page.locator('.ws-panel .ws-pill').textContent()) === 'Needs you', 'panel verdict');
  check((await page.locator('.ws-panel .ws-summary').textContent()).startsWith('claude-code is waiting for your answer'), 'said once, in a sentence');
  // The queue across tabs: the badge counts it (the dock's, in the app), so do the section and the tab.
  await refresh(page);
  await page.waitForFunction(() => document.documentElement.dataset.attention === '1');
  check((await page.locator('.tab.active .attn-badge.needs-you').textContent()) === '1', 'the tab counts it');
  check((await page.locator('.toast:has-text("claude-code is waiting for you in work-agent")').count()) === 1, 'a notice when it starts waiting');

  // A session that ends keeps its record: finished, ready to review.
  const ended = trellis(agent, 'session', 'end');
  check(ended.record?.status === 'done' && typeof ended.record.ended === 'number', 'trellis session end keeps the record', ended);
  await page.click('button[aria-label="Refresh workspaces"]');
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${agent}"][data-liveness="done"][data-attention="review"]`);
  check((await live.locator('.ws-title').textContent()) === 'Tune search <b>ranking</b>', 'still named by its task');
  check(JSON.stringify(await states()) === JSON.stringify(['Review', 'Stopped']), 'ready to review, still first', await states());
  check((await live.locator('.ws-sub').textContent()) === 'claude-code · 2 commits, 2 uncommitted', 'what there is to review', await live.locator('.ws-sub').textContent());
  await page.waitForSelector('.ws-panel[data-attention="review"]');
  check((await page.locator('.ws-panel .ws-pill').textContent()) === 'Ready to review', 'ready to review');
  check((await page.locator('.ws-panel .ws-actions .btn.primary').textContent()).trim() === 'Review changes', 'reviewing is the next step');
  await page.click('.ws-panel .ws-actions button:has-text("Review changes")');
  await page.waitForSelector('.diff .diff-body table');
  check((await page.locator('.diff header .chip').textContent()) === 'Since main', 'it opens the first change');
  await page.click('button[aria-label="Close diff"]');
  await refresh(page);
  await page.waitForFunction(() => document.documentElement.dataset.attention === '1');
  check((await page.locator('.tab.active .attn-badge.review').count()) === 1, 'still counted, as work to review');
  // Marking it reviewed takes it out; putting it back returns it.
  await page.click('.ws-panel .ws-actions button:has-text("Mark reviewed")');
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${agent}"][data-attention="quiet"]`);
  check((await live.locator('.ws-state').textContent()) === 'Reviewed' && (await live.locator('.ws-sub').textContent()) === 'claude-code · reviewed just now', 'marked reviewed', await live.textContent());
  await page.click('.ws-panel .ws-actions button:has-text("Put back in review")');
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${agent}"][data-attention="review"]`);
  check(true, 'back in the review queue');

  // Merge into main through the ordinary, undoable merge: the work leaves the queue.
  // Merging, opening a pull request and discarding are behind •••.
  await page.click('.ws-panel button[aria-label="More workspace actions"]');
  await page.click('.menu-item:text-is("Merge agent/search into main…")');
  const mergeText = await page.locator('.dialog').textContent();
  check(mergeText.includes('2 uncommitted files are not included'), 'merge says uncommitted work stays behind');
  check(mergeText.includes('Its work leaves the review queue'), 'and that it leaves the queue');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(git(work, 'merge-base', '--is-ancestor', 'agent/search', 'main') === '', 'branch merged into main');
  check((await page.locator('.tool-btn:has-text("Undo")').getAttribute('data-tip')).includes('Merge agent/search'), 'and undoable');
  await page.waitForSelector('.toast:has-text("Merged agent/search into main")');
  check((await page.locator('.toast:has-text("Merged agent/search into main") .toast-detail').textContent()) === 'Undo with ⌘Z.', 'the notice says what happened and how to undo it');
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${agent}"][data-attention="quiet"]`);
  const record = JSON.parse(fs.readFileSync(path.join(work, '.git/worktrees/work-agent/trellis-agent.json'), 'utf8'));
  check(typeof record.reviewed === 'number' && record.task === 'Tune search <b>ranking</b>', 'merged: marked reviewed in the record, the rest kept', record);

  // Discard: says exactly what is lost, and asks again while an agent runs.
  trellis(agent, 'session', 'start', '--agent', 'claude-code', '--task', 'Tune search', '--pid', String(process.pid));
  await page.click('button[aria-label="Refresh workspaces"]');
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${agent}"][data-liveness="live"]`);
  await page.click('.ws-panel button[aria-label="More workspace actions"]');
  await page.click('.menu-item:text-is("Discard workspace…")');
  await page.waitForSelector('.dialog h2:text-is("Discard workspace work-agent?")');
  const first = await page.locator('.dialog').textContent();
  check(first.includes('Lost for good: 2 uncommitted files (1 untracked)'), 'states the uncommitted files', first);
  check(first.includes('All its commits are on other branches too'), 'merged: no commits lost');
  check(first.includes('An agent is still running here'), 'warns about the agent');
  await page.locator('.dialog label.check:has-text("Also delete branch agent/search") input').check();
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector('.dialog h2:text-is("An agent is still running in work-agent")');
  check(fs.existsSync(agent), 'nothing removed before the second yes');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(!fs.existsSync(agent) && !exists(work, 'refs/heads/agent/search'), 'folder and branch removed');
  check((await item(agent).count()) === 0, 'gone from the list');

  // More to lose than the dialog said: refused, nothing removed.
  await item(hotfix).click({ button: 'right' });
  await page.click('.menu-item:text-is("Discard workspace…")');
  await page.waitForSelector('.dialog h2:text-is("Discard workspace work-hotfix?")');
  const hot = await page.locator('.dialog').textContent();
  check(hot.includes('It has 1 commit on no other branch'), 'unmerged commits stated', hot);
  check(!hot.includes('agent is still running'), 'a stale agent needs no second yes');
  await page.locator('.dialog label.check:has-text("and its 1 unmerged commit") input').check();
  fs.writeFileSync(path.join(hotfix, 'late.txt'), 'written while the dialog was open\n');
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector('.toast.error:has-text("Nothing was discarded: work-hotfix changed since you confirmed")');
  check(fs.existsSync(hotfix) && exists(work, 'refs/heads/hotfix'), 'refused: nothing discarded');

  // A new agent workspace, beside the main worktree.
  await page.click('.sidebar button[aria-label="New agent workspace"]');
  await page.fill('.dialog input[type=text]', 'agent/new-idea');
  await page.locator('.dialog select').selectOption('main');
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector('.dialog h2:text-is("Workspace ready")');
  const created = await page.locator('.dialog .ws-path-box').textContent();
  check(created === path.join(dir, 'work-agent-new-idea') && fs.existsSync(path.join(created, 'README.md')), 'created where it says', created);
  check(git(created, 'branch', '--show-current').trim() === 'agent/new-idea', 'on the new branch');
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${created}"].active`);
  check((await page.locator('.ws-panel').getAttribute('data-workspace')) === created, 'selected, panel open');
}
