// Workspaces and pull requests that have sat still for weeks, and a
// workspace's Ghostty tab: brought forward by its agent's process or by its
// folder, or opened anew. Ghostty is answered by fake-osascript.mjs; no real
// terminal is touched.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, idle, open } from './lib.mjs';

const cli = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'target/debug/trellis');
const DAY = 86400;

const pr = (number, title, head, updatedAt) => ({
  number,
  title,
  body: '',
  author: { login: 'grace' },
  url: `https://github.com/acme/widgets/pull/${number}`,
  isDraft: false,
  headRefName: head,
  headRepositoryOwner: { login: 'acme' },
  isCrossRepository: false,
  headRefOid: '',
  baseRefName: 'main',
  updatedAt,
  reviewDecision: '',
  statusCheckRollup: [],
});

export default async function ({ page, port, work, check, ghState }) {
  const dir = path.dirname(work);
  const hotfix = path.join(dir, 'work-hotfix');
  const old = path.join(dir, 'work-old');
  const busy = path.join(dir, 'work-busy');
  git(work, 'worktree', 'add', '-q', '-b', 'old-idea', old, 'feature/search');
  git(work, 'worktree', 'add', '-q', '-b', 'busy', busy, 'main');
  // Nothing has moved in work-old for a month: its commits are the fixture's
  // (January) and its git files are aged to match.
  const month = Date.now() / 1000 - 30.5 * DAY;
  for (const f of ['index', 'logs/HEAD', 'HEAD']) fs.utimesSync(path.join(work, '.git/worktrees/work-old', f), month, month);
  // An agent at work in work-busy: this test runner is its process.
  execFileSync(cli, ['session', 'start', '--agent', 'codex', '--task', 'Make the importer resumable', '--pid', String(process.pid)], { cwd: busy });

  const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY * 1000).toISOString();
  fs.writeFileSync(ghState, JSON.stringify({ prs: [pr(5, 'Forgotten refactor', 'old-idea', iso(40.5)), pr(6, 'Fresh fix', 'busy', iso(1))] }));
  const origin = git(work, 'remote', 'get-url', 'origin').trim();
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  git(work, 'remote', 'set-url', '--push', 'origin', origin);

  const terminalState = path.join(dir, 'osascript-state.json');
  const ghostty = (state) => fs.writeFileSync(terminalState, JSON.stringify(state));
  const calls = () => (fs.existsSync(terminalState) ? JSON.parse(fs.readFileSync(terminalState, 'utf8')).calls ?? [] : []);
  const nextCall = async (before) => {
    for (let i = 0; i < 50 && calls().length === before; i++) await page.waitForTimeout(100);
    return calls()[before];
  };
  ghostty({
    terminals: [
      // The agent's process is this tab's foreground process, whatever its folder says.
      { id: 'T-agent', title: 'codex', dir: '/somewhere/else', pid: process.pid },
      { id: 'T-old', title: 'zsh', dir: path.join(old, 'src'), pid: 999_991 },
      { id: 'T-main', title: 'zsh', dir: work, pid: 999_992 },
    ],
  });

  await open(page, port, work);
  await page.click('.sidebar [data-section="worktrees"]');
  const item = (p) => page.locator(`.sidebar .ws-item[data-worktree="${p}"]`);
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${busy}"][data-liveness="live"]`);
  // The tab counts the agents at work, apart from those that need you.
  await page.waitForSelector('.tab.active .attn-badge.working');
  check((await page.locator('.tab.active .attn-badge.working').textContent()) === '1' && (await page.locator('.tab.active .attn-badge').count()) === 1, 'the tab counts one agent at work, in green');
  check((await page.locator('.tab.active .attn-badge.working').getAttribute('data-tip')) === 'Workspaces: 1 working', 'and says so');

  // ---- inactive for weeks ----------------------------------------------------------------
  check((await item(old).getAttribute('data-stale')) === 'true', 'a workspace still for a month is marked');
  check((await item(old).locator('.ws-age.inactive').textContent()) === '30d', 'its age, as a warning', await item(old).locator('.ws-meta').textContent());
  check((await item(old).getAttribute('data-tip')).includes('Inactive: no changes for 30 days'), 'and says so', await item(old).getAttribute('data-tip'));
  for (const [p, why] of [
    [work, 'the main worktree is the repository itself'],
    [busy, 'an agent at work'],
    [hotfix, 'recent changes'],
  ]) {
    check((await item(p).locator('.inactive').count()) === 0 && (await item(p).getAttribute('data-stale')) === null, `not marked: ${why}`);
  }
  await item(old).click();
  await page.waitForSelector('.ws-panel .chip.inactive');
  check((await page.locator('.ws-panel .chip.inactive').textContent()) === 'No changes for 30 days', 'the panel says how long');

  await page.click('.sidebar [data-section="prs"]');
  const prItem = (n) => page.locator(`.sidebar .side-pr-item[data-pr="${n}"]`);
  await prItem(5).waitFor();
  check((await prItem(5).locator('.chip.inactive').textContent()) === '40d' && (await prItem(5).getAttribute('data-tip')).includes('No updates for 40 days'), 'a pull request not updated for weeks');
  check((await prItem(6).locator('.chip.inactive').count()) === 0, 'a fresh one is not');
  await prItem(5).click();
  await page.waitForSelector('.pr-meta .chip.inactive');
  check((await page.locator('.pr-meta .chip.inactive').textContent()) === 'No updates for 40 days', 'the pull request view says how long');
  await page.click('button[aria-label="Close pull request"]');

  // ---- Ghostty --------------------------------------------------------------------------
  // The agent's tab: found by its process, from the row's terminal button.
  let n = calls().length;
  await item(busy).hover();
  await item(busy).locator('.ws-term').click();
  check(JSON.stringify(await nextCall(n)) === JSON.stringify({ do: 'focus', id: 'T-agent' }), "the agent's own tab is brought forward", calls());
  check((await page.locator(`.ws-panel[data-workspace="${busy}"]`).count()) === 0, 'the button does not select the row');

  // No agent: the tab in its folder, from the menu.
  n = calls().length;
  await item(old).click({ button: 'right' });
  await page.click('.menu-item:text-is("Open in Ghostty")');
  check(JSON.stringify(await nextCall(n)) === JSON.stringify({ do: 'focus', id: 'T-old' }), 'a tab in a folder inside the workspace', calls());

  // A crashed agent with no tab anywhere: a new tab in its folder, from the panel.
  n = calls().length;
  await item(hotfix).click();
  await page.click(`.ws-panel[data-workspace="${hotfix}"] button:has-text("Ghostty")`);
  check(JSON.stringify(await nextCall(n)) === JSON.stringify({ do: 'newTab', dir: hotfix }), 'a new tab where nothing runs', calls());
  await page.waitForSelector('.toast:has-text("Opened a Ghostty tab in work-hotfix")');

  // Refusals in words.
  ghostty({ error: 'Not authorized to send Apple events to Ghostty. (-1743)' });
  await item(old).locator('.ws-term').click();
  await page.waitForSelector('.toast.error:has-text("Privacy & Security → Automation")');
  ghostty({});
  await item(old).locator('.ws-term').click();
  await page.waitForSelector(`.toast.error:has-text("Ghostty isn't running.")`);
  check(calls().length === 0, 'nothing done when Ghostty refuses or is closed');
  await idle(page);
}
