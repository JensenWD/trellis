// A workspace's pull request: created from the workspace panel (its branch
// pushed from the workspace first), then shown with its checks on the
// workspace, through the stand-in for `gh` (nothing reaches GitHub).
import fs from 'node:fs';
import path from 'node:path';
import { git, idle, open } from './lib.mjs';

export default async function ({ page, port, work, check, ghState }) {
  const origin = path.join(path.dirname(work), 'origin.git');
  fs.writeFileSync(ghState, JSON.stringify({ prs: [] }));
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  git(work, 'remote', 'set-url', '--push', 'origin', origin);
  const agent = `${work}-agent`;
  git(work, 'worktree', 'add', '-q', '-b', 'agent/pr-me', agent, 'main');
  fs.writeFileSync(path.join(agent, 'pr.txt'), 'pull me\n');
  git(agent, 'add', 'pr.txt');
  git(agent, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-qm', 'Add the pull-me file');

  await open(page, port, work);
  await page.waitForSelector('.sidebar [data-section="prs"]');
  await page.click('.sidebar [data-section="worktrees"]');
  const item = page.locator(`.sidebar .ws-item[data-worktree="${agent}"]`);
  await item.click();
  await page.waitForSelector('.ws-panel .ws-status');
  check((await item.locator('.ws-pr').count()) === 0, 'no pull request yet');

  // Not pushed yet: pushed from the workspace (its branch is not checked out here).
  // Creating one is behind the panel's ••• button.
  await page.click('.ws-panel button[aria-label="More workspace actions"]');
  await page.click('.menu-item:text-is("Create pull request…")');
  check((await page.locator('.dialog h2').textContent()) === 'Pull request for agent/pr-me', 'create dialog for the workspace branch');
  check((await page.locator('.dialog button[type=submit]').textContent()) === 'Push and open pull request', 'says it pushes first');
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector('.pr-view .pr-number-chip:text-is("#100")');
  await idle(page);
  check(git(origin, 'rev-parse', 'agent/pr-me').trim() === git(agent, 'rev-parse', 'HEAD').trim(), 'pushed from the workspace');
  check(git(work, 'branch', '--show-current').trim() === 'main', 'this window stays on its branch');
  const created = JSON.parse(fs.readFileSync(ghState, 'utf8')).created?.[0] ?? {};
  check(created.head === 'agent/pr-me' && created.base === 'main' && created.title === 'Add the pull-me file', 'gh asked for it', created);

  // Its checks show on the workspace, in the list and the panel.
  const state = JSON.parse(fs.readFileSync(ghState, 'utf8'));
  state.prs[0].statusCheckRollup = [
    { __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/widgets/actions/runs/1' },
  ];
  fs.writeFileSync(ghState, JSON.stringify(state));
  await page.click('.sidebar button[aria-label="Refresh pull requests"]');
  await page.waitForSelector(`.sidebar .ws-item[data-worktree="${agent}"] .ws-pr .ci-fail`);
  check((await item.locator('.ws-pr').textContent()) === '#100', 'list shows the pull request and its failing checks');
  await item.click();
  await page.waitForSelector('.ws-panel .ws-status .pr-chip:has-text("#100")');
  check((await page.locator('.ws-panel .ws-status .pr-chip.ci-fail').count()) === 1, 'panel shows it with its checks, on its status line');
  await page.click('.ws-panel .ws-status .pr-chip');
  await page.waitForSelector('.pr-view .pr-title:text-is("Add the pull-me file")');
  check(true, 'and opens it');
}
