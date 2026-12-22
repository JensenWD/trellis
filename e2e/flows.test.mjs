// The everyday flows still work end to end: stage and commit, undo and redo,
// stash and pop, branch, fetch / pull / push (to the fixture's own bare
// remote) and tabs.
import fs from 'node:fs';
import path from 'node:path';
import { expandSidebar, git, idle, open, redo, refresh, stashMenu, undo } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  const origin = path.join(path.dirname(work), 'origin.git');
  const head = () => git(work, 'rev-parse', 'HEAD').trim();
  const subject = () => git(work, 'log', '-1', '--format=%s').trim();
  const tool = (label) => page.locator(`.app:not([hidden]) .tool-btn:has-text("${label}")`);
  await open(page, port, work);

  // Ticking Amend fills the empty box with the last commit's message;
  // unticking it takes that away again, so it can't be reused by mistake.
  await page.click('.row.wip');
  const message = page.locator('textarea[aria-label="Commit message"]');
  const amend = page.locator('.commit-form input[type=checkbox]');
  // The box is ticked once the message has loaded, so click and wait.
  const toggle = async (on) => {
    await amend.click();
    await page.waitForFunction((on) => document.querySelector('.commit-form input[type=checkbox]').checked === on, on);
  };
  await toggle(true);
  check((await message.inputValue()).startsWith(subject()), 'amend loads the previous message');
  await toggle(false);
  check((await message.inputValue()) === '', 'unticking amend clears the loaded message');
  await message.fill('My own words');
  await toggle(true);
  await toggle(false);
  check((await message.inputValue()) === 'My own words', 'a message of my own is kept');
  await message.fill('');

  // Stage all and commit.
  await page.click('.file-group header button:text-is("Stage all")');
  await idle(page);
  check((await page.locator('.file-group:has(header:has-text("Staged")) .file-row').count()) === 3, 'stage all');
  await page.fill('textarea[aria-label="Commit message"]', 'Smoke commit');
  await page.click('.commit-form button.primary');
  await idle(page);
  const committed = head();
  check(subject() === 'Smoke commit', 'committed');
  check((await page.locator('.row.wip').count()) === 0, 'working tree clean');

  // Undo / redo.
  await undo(page);
  await idle(page);
  check(subject() !== 'Smoke commit' && git(work, 'diff', '--cached', '--name-only').trim().split('\n').length === 3, 'undo puts the changes back in the index');
  await redo(page);
  await idle(page);
  check(head() === committed, 'redo restores the commit');

  // Stash and pop.
  fs.writeFileSync(`${work}/scratch.md`, 'temporary\n');
  await refresh(page);
  await page.waitForSelector('.row.wip'); // a menu opened before then has nothing to stash
  await stashMenu(page, 'Stash changes…');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(!fs.existsSync(`${work}/scratch.md`) && git(work, 'stash', 'list').trim().split('\n').length === 2, 'stash');
  await stashMenu(page, 'Pop latest stash');
  await idle(page);
  check(fs.existsSync(`${work}/scratch.md`) && git(work, 'stash', 'list').trim().split('\n').length === 1, 'pop');
  fs.rmSync(`${work}/scratch.md`);
  await refresh(page);

  // Branch (and undo it).
  await tool('Branch').click();
  await page.fill('.dialog input[type=text]', 'smoke/branch');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(git(work, 'branch', '--show-current').trim() === 'smoke/branch', 'branch created and checked out');
  await undo(page);
  await idle(page);
  check(git(work, 'branch', '--show-current').trim() === 'main' && !git(work, 'branch', '--list', 'smoke/branch').trim(), 'branch undone');

  // Merge from a branch's menu while a tag of the same name exists: the
  // branch is merged, not the tag (which main already contains).
  git(work, 'tag', 'feature/search', 'main');
  await refresh(page);
  await expandSidebar(page);
  await page.locator('.sidebar [data-ref="refs/heads/feature/search"]').click({ button: 'right' });
  await page.click('.menu-item:text-is("Merge feature/search into main")');
  await idle(page);
  check(git(work, 'branch', '--merged', 'HEAD', '--list', 'feature/search').trim() !== '', 'the branch is merged, not the tag');
  await undo(page);
  await idle(page);
  check(head() === committed, 'merge undone');
  git(work, 'tag', '-d', 'feature/search');
  await refresh(page);

  // Fetch, pull, push: main is ahead and behind origin/main.
  await tool('Fetch').click();
  await idle(page);
  await tool('Pull').click();
  await idle(page);
  check(git(work, 'rev-list', '--count', 'HEAD..origin/main').trim() === '0', 'pull merged the remote commit');
  await tool('Push').click();
  await idle(page);
  check(git(origin, 'rev-parse', 'main').trim() === head(), 'push updated the fixture remote');
  check((await page.locator('.repo-btn.static .chip').count()) === 0, 'in sync: no ahead/behind');

  // Tabs: open the other worktree, switch, close.
  await expandSidebar(page);
  await page.locator('.ws-item[data-worktree$="/work-hotfix"]').dblclick();
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
  await page.waitForSelector('.app:not([hidden]) .row');
  await idle(page);
  check((await page.locator('.tab.active .tab-name').innerText()) === 'work-hotfix', 'worktree opened in a new tab');
  check((await page.locator('.app:not([hidden]) .repo-btn.static .repo-name').innerText()).includes('hotfix'), 'second tab shows its branch');
  await page.locator('.tab', { hasText: /^work$/ }).click();
  check((await page.locator('.app:not([hidden]) .repo-btn.static .repo-name').innerText()).includes('main'), 'switched back');
  const other = page.locator('.tab', { hasText: 'work-hotfix' });
  await other.hover();
  await other.locator('.tab-close').click();
  check((await page.locator('.tab').count()) === 1, 'tab closed');
}
