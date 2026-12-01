// The commit form's extras (skip hooks, co-authors, templates, commit and
// push) and the file actions next to it: ignore, stop tracking, and
// restoring a file from a commit.
import fs from 'node:fs';
import path from 'node:path';
import { git, idle, open, refresh } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  const origin = path.join(path.dirname(work), 'origin.git');
  const tool = (label) => page.locator(`.app:not([hidden]) .tool-btn:has-text("${label}")`);
  const message = page.locator('textarea[aria-label="Commit message"]');
  const caret = page.locator('.commit-form button[aria-label="More commit options"]');
  const menuItem = (label) => page.locator(`.menu-item:text-is("${label}"), .menu-item:has(.menu-label:text-is("${label}"))`);
  const fileRow = (p) => page.locator(`.wip-panel .file-row[data-path="${p}"]`).first();

  // A failing hook, and a repository commit template.
  fs.writeFileSync(`${work}/.git/hooks/pre-commit`, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(`${work}/.git/commit-template`, 'Area: summary\n\n# Why was this needed?\nWhy:\n');
  git(work, 'config', 'commit.template', '.git/commit-template');
  // Someone else in the history, to pick as a co-author.
  const theirs = git(work, '-c', 'user.name=Grace Remote', '-c', 'user.email=grace@example.com', 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Pairing').trim();
  git(work, 'branch', 'people', theirs);

  await open(page, port, work);
  await page.click('.row.wip');

  // Ignore an untracked file (exactly that file, in .gitignore).
  await fileRow('notes.txt').click({ button: 'right' });
  await page.click('.menu-item:text-is("Ignore…")');
  check((await page.locator('.dialog select').first().locator('option').count()) === 2, 'ignore offers the file and its extension');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(fs.readFileSync(`${work}/.gitignore`, 'utf8') === '/notes.txt\n', '.gitignore gets an anchored rule');
  check((await fileRow('notes.txt').count()) === 0, 'the file is no longer listed');

  // Stop tracking a modified file: it stays on disk, staged as deleted.
  await fileRow('README.md').click({ button: 'right' });
  await page.click('.menu-item:text-is("Stop tracking…")');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(fs.existsSync(`${work}/README.md`), 'the file stays on disk');
  check(git(work, 'diff', '--cached', '--name-status').includes('D\tREADME.md'), 'its removal is staged');
  check(fs.readFileSync(`${work}/.gitignore`, 'utf8').includes('/README.md'), 'and it is ignored');
  git(work, 'reset', '-q', 'HEAD', '--', 'README.md', '.gitignore');
  fs.rmSync(`${work}/.gitignore`);
  await refresh(page);

  // Templates: the repository's (comments removed) and a saved one.
  await caret.click();
  await menuItem('Insert repository template').click();
  check((await message.inputValue()) === 'Area: summary\n\nWhy:', 'repository template inserted without comments');
  await message.fill('Fix: crash on start');
  await caret.click();
  await menuItem('Save message as template…').click();
  await page.fill('.dialog input[type=text]', 'Fix');
  await page.click('.dialog button[type=submit]');
  await message.fill('');
  await caret.click();
  await menuItem('Insert template: Fix').click();
  check((await message.inputValue()) === 'Fix: crash on start', 'saved template inserted');

  // Skip hooks and co-authors show as chips and go into the commit.
  await caret.click();
  await menuItem('Skip hooks (--no-verify)').click();
  check(await page.locator('.commit-chips .chip:has-text("Skipping hooks")').count() === 1, 'skip-hooks chip');
  await caret.click();
  await menuItem('Add co-authors…').click();
  check(await page.locator('.dialog .checklist-item:has-text("Ada Fixture")').count() === 0, 'you are not offered as your own co-author');
  await page.locator('.dialog .checklist-item:has-text("Grace Remote") input').check();
  await page.fill('.dialog input[placeholder^="Name"]', 'Lin Pair <lin@example.com>');
  await page.click('.dialog button[type=submit]');
  check(await page.locator('.commit-chips .chip').count() === 3, 'co-author chips');
  const amend = page.locator('.commit-form label.check:has-text("Amend") input');
  await amend.check();
  await amend.uncheck();
  check(await page.locator('.commit-chips .chip').count() === 3, 'toggling Amend keeps co-authors and skip hooks');
  check((await message.inputValue()) === 'Fix: crash on start', 'and the message');
  await page.click('.commit-form button.primary');
  await idle(page);
  const body = git(work, 'log', '-1', '--format=%B').trim();
  check(body.startsWith('Fix: crash on start'), 'committed despite the failing hook', body);
  check(body.includes('Co-authored-by: Grace Remote <') && body.includes('Co-authored-by: Lin Pair <lin@example.com>'), 'co-author trailers', body);
  // Hooks run again for the next commit; co-authors stay.
  fs.writeFileSync(`${work}/more.txt`, 'more\n');
  await refresh(page);
  await page.click('.row.wip');
  check(await page.locator('.commit-chips .chip:has-text("Skipping hooks")').count() === 0, 'skip hooks resets after a commit');
  check(await page.locator('.commit-chips .chip').count() === 2, 'co-authors stay for the next commit');
  await page.click('.commit-chips button[aria-label="Remove co-author Lin Pair"]');
  await page.click('.commit-chips button[aria-label^="Remove co-author"]');

  // Commit and push (⌘⇧↩) on a new branch publishes it.
  fs.rmSync(`${work}/.git/hooks/pre-commit`);
  git(work, 'checkout', '-q', '-b', 'e2e/push');
  await refresh(page);
  await page.click('.row.wip');
  await message.fill('Pushed straight away');
  await message.press('Meta+Shift+Enter');
  await idle(page);
  const head = git(work, 'rev-parse', 'HEAD').trim();
  check(git(work, 'log', '-1', '--format=%s').trim() === 'Pushed straight away', 'committed');
  check(git(origin, 'rev-parse', 'e2e/push').trim() === head, 'and pushed');

  // An unchanged tracked file can stop being tracked from a commit's files.
  await page.click('.row:has(.cell.subject:text-is("Initial commit"))');
  await page.locator('.detail .file-row:has(.file-name:text-is("README.md"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("Stop tracking…")');
  await page.locator('.dialog label.check input').uncheck();
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(git(work, 'diff', '--cached', '--name-status').trim() === 'D\tREADME.md' && fs.existsSync(`${work}/README.md`), 'stop tracking from a commit');
  git(work, 'reset', '-q', 'HEAD', '--', 'README.md');

  // Restore a file from an older commit; undo puts the current one back.
  const current = fs.readFileSync(`${work}/src/app.txt`, 'utf8');
  await page.click('.row:has(.cell.subject:text-is("Bump app to v2"))');
  await page.locator('.detail .file-row:has(.file-name:text-is("app.txt"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("Restore this version")');
  await idle(page);
  check(fs.readFileSync(`${work}/src/app.txt`, 'utf8') === 'app v2\n', 'file restored from the commit');
  check(git(work, 'diff', '--cached', '--name-only').trim() === '', 'as an unstaged change');
  await tool('Undo').click();
  await idle(page);
  check(fs.readFileSync(`${work}/src/app.txt`, 'utf8') === current, 'undo brings the newer content back');
}
