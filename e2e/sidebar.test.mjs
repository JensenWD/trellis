// Sidebar: sections start collapsed; names with slashes are grouped into
// collapsible, nested folders; what is open is remembered.
import fs from 'node:fs';
import { git, idle, open, refresh } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  git(work, 'branch', 'astra/feature-101', 'main');
  git(work, 'branch', 'astra/feature-102', 'main');
  git(work, 'branch', 'astra/deep/spike', 'main');
  git(work, 'tag', 'release/1.0', 'main');
  // A commit only astra/feature-101 has, to see the folder hidden in the graph.
  git(work, 'worktree', 'add', '-q', `${work}-astra`, 'astra/feature-101');
  fs.writeFileSync(`${work}-astra/astra.txt`, 'astra\n');
  git(`${work}-astra`, 'add', 'astra.txt');
  git(`${work}-astra`, '-c', 'user.name=Astra', '-c', 'user.email=astra@example.com', 'commit', '-qm', 'Astra feature work');

  await open(page, port, work);
  const toggles = page.locator('.sidebar .side-toggle');
  const states = await toggles.evaluateAll((els) => els.map((e) => e.getAttribute('aria-expanded')));
  const titles = await toggles.locator('span:not(.count)').allTextContents();
  check(JSON.stringify(titles) === JSON.stringify(['Branches', 'Worktrees', 'Remotes', 'Tags and stashes']), 'branches first, then worktrees, remotes, tags and stashes', titles);
  check(states.every((s) => s === 'false'), 'every section starts collapsed', states);
  check((await page.locator('.sidebar > .agent-queue + .side-filter').count()) === 1, 'the agents queue pinned above them');
  check((await page.locator('.sidebar [data-ref]').count()) === 0, 'no refs shown while collapsed');

  await page.click('.sidebar [data-section="local"]');
  const folder = (key) => page.locator(`.sidebar [data-folder="${key}"]`);
  const ref = (name) => page.locator(`.sidebar [data-ref="${name}"]`);
  check((await folder('local:astra/').count()) === 1 && (await folder('local:feature/').count()) === 1, 'astra/ and feature/ folders');
  check((await folder('local:astra/').getAttribute('aria-expanded')) === 'false', 'folders start collapsed');
  const astraCount = await folder('local:astra/').locator('.count').textContent();
  check(astraCount === '3', 'folder counts its branches', astraCount);
  check((await ref('refs/heads/astra/feature-101').count()) === 0, 'branches inside a collapsed folder are hidden');
  check((await ref('refs/heads/main').count()) === 1, 'top-level branches are listed');

  await folder('local:astra/').click();
  const leaf = await ref('refs/heads/astra/feature-101').locator('.side-label').textContent();
  check(leaf === 'feature-101', 'leaf shows its own name', leaf);
  check((await folder('local:astra/deep/').count()) === 1, 'nested folder');
  check((await ref('refs/heads/astra/deep/spike').count()) === 0, 'nested folder collapsed');
  await folder('local:astra/deep/').click();
  check((await ref('refs/heads/astra/deep/spike').count()) === 1, 'nested folder expands');
  await folder('local:astra/').click();
  check((await ref('refs/heads/astra/feature-102').count()) === 0, 'folder collapses');

  // Remembered across reloads.
  await page.reload();
  await page.waitForSelector('.row');
  check((await page.locator('.sidebar [data-section="local"]').getAttribute('aria-expanded')) === 'true', 'section state remembered');
  check((await folder('local:astra/').getAttribute('aria-expanded')) === 'false', 'folder state remembered');
  await folder('local:astra/').click();
  check((await folder('local:astra/deep/').getAttribute('aria-expanded')) === 'true', 'nested folder state remembered');

  // The folder holding the checked-out branch opens by default.
  git(work, 'stash', '-q', '-u');
  git(work, 'checkout', '-q', '-b', 'zeta/current');
  await refresh(page);
  check((await folder('local:zeta/').getAttribute('aria-expanded')) === 'true', 'checked-out branch folder open');
  check((await ref('refs/heads/zeta/current').getAttribute('class')).includes('current'), 'checked-out branch visible');
  git(work, 'checkout', '-q', 'main');
  git(work, 'stash', 'pop', '-q');
  await refresh(page);

  // Filtering opens whatever holds a match, then the state comes back.
  await page.click('.sidebar [data-section="local"]');
  check((await ref('refs/heads/astra/feature-101').count()) === 0, 'local collapsed again');
  await page.fill('.side-filter', 'feature-10');
  check((await ref('refs/heads/astra/feature-101').count()) === 1 && (await ref('refs/heads/astra/feature-102').count()) === 1, 'filter shows matches inside folders');
  check((await ref('refs/heads/main').count()) === 0, 'non-matches filtered out');
  await page.fill('.side-filter', '');
  check((await ref('refs/heads/astra/feature-101').count()) === 0, 'clearing the filter restores collapsed state');

  // Remote branches and tags are grouped too.
  await page.click('.sidebar [data-section="remote"]');
  check((await page.locator('.sidebar [data-remote="origin"]').getAttribute('aria-expanded')) === 'true', 'remote open by default');
  await folder('remote:origin:feature/').click();
  check((await ref('refs/remotes/origin/feature/login').locator('.side-label').textContent()) === 'login', 'remote branch inside its folder');
  await page.click('.sidebar [data-section="tags"]');
  await folder('tag:release/').click();
  check((await ref('refs/tags/release/1.0').count()) === 1, 'tag folder');

  // A folder can be hidden from the graph.
  await page.click('.sidebar [data-section="local"]');
  const subjects = () => page.locator('.row .cell.subject').allTextContents();
  check((await subjects()).includes('Astra feature work'), 'astra commit drawn');
  await folder('local:astra/').click({ button: 'right' });
  await page.click('.menu-item:text-is("Hide astra/ in graph")');
  await idle(page);
  check(!(await subjects()).includes('Astra feature work'), 'hiding the folder hides its branches\' commits');
  check((await folder('local:astra/').getAttribute('class')).includes('filtered'), 'folder marked hidden');
  await page.click('.graph-filter button:text-is("Show all")');
  await idle(page);
  check((await subjects()).includes('Astra feature work'), 'shown again');
}
