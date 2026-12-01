// File history (following a rename) and blame, from the commit panel and the
// working tree, and clicking through to the graph.
import fs from 'node:fs';
import { git, idle, open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  git(work, 'reset', '--hard', '-q');
  git(work, 'clean', '-fdq');
  fs.writeFileSync(`${work}/notes.md`, 'one\ntwo\nthree\n');
  git(work, 'add', 'notes.md');
  git(work, 'commit', '-qm', 'Add notes');
  git(work, 'mv', 'notes.md', 'guide.md');
  git(work, 'commit', '-qm', 'Rename notes to guide');
  fs.writeFileSync(`${work}/guide.md`, 'one\nTWO\nthree\n');
  git(work, 'commit', '-qam', 'Edit guide');
  fs.writeFileSync(`${work}/guide.md`, 'one\nTWO\nthree\nfour\n');

  await open(page, port, work);
  const row = (subject) => page.locator(`.row:has(.cell.subject:text-is("${subject}"))`);
  await row('Edit guide').click();
  await page.locator('.file-row:has(.file-name:text-is("guide.md"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("File history")');
  await page.waitForSelector('.history-item');

  const subjects = await page.locator('.history-item .history-subject span:last-child').allInnerTexts();
  check(JSON.stringify(subjects) === JSON.stringify(['Edit guide', 'Rename notes to guide', 'Add notes']), 'history follows the rename', subjects);
  const paths = await page.locator('.history-item .history-path').allInnerTexts();
  check(paths.includes('notes.md → guide.md') && paths.includes('notes.md'), 'entries show the path they had', paths);
  check((await page.locator('.history-item.active .history-subject').innerText()).includes('Edit guide'), 'the commit it was opened from is selected');
  await page.waitForSelector('.history-diff .diff tr.dl.add');
  check((await page.locator('.history-diff .diff tr.dl.add td.code').first().textContent()) === 'TWO', 'diff at the selected commit');

  await page.locator('.history-item', { hasText: 'Add notes' }).click();
  await page.waitForSelector('.history-diff .diff-path:text-is("notes.md")');
  await page.waitForFunction(() => document.querySelectorAll('.history-diff .diff tr.dl.add').length === 3);
  check((await page.locator('.history-diff .diff tr.dl.add td.code').allTextContents()).join('|') === 'one|two|three', 'diff uses the old path for the old commit');
  await page.locator('.history-item', { hasText: 'Rename notes to guide' }).click();
  await page.waitForSelector('.history-diff .diff-path:text-is("notes.md → guide.md")');
  check(true, 'rename commit shows old → new path');

  // Blame at an older commit, under its old name.
  await page.locator('.history-item', { hasText: 'Add notes' }).click();
  await page.click('.history-item.active button:text-is("Blame")');
  await page.waitForSelector('.blame tr.bl');
  check((await page.locator('.file-view header .diff-path').innerText()) === 'notes.md', 'blame of the old path');
  check((await page.locator('.blame .blame-tag').count()) === 1, 'one commit owns every line then');
  await page.click('.file-view button[aria-label="Close file view"]');

  // Working copy blame from the working tree panel.
  await page.click('.row.wip');
  await page.locator('.file-group:has(header:has-text("Unstaged")) .file-row:has(.file-name:text-is("guide.md"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("Blame")');
  await page.waitForSelector('.blame tr.bl');
  check((await page.locator('.blame tr.bl').count()) === 4, 'four lines');
  const tags = await page.locator('.blame .blame-tag').allInnerTexts();
  check(tags.length === 4, 'lines grouped by commit (4 groups)', tags);
  check((await page.locator('.blame .blame-tag.uncommitted').count()) === 1, 'uncommitted line marked');
  check((await page.locator('.blame tr.bl td.code').allTextContents()).join('|') === 'one|TWO|three|four', 'line text');

  // Clicking a commit selects it in the graph.
  await page.locator('.blame button.blame-tag', { hasText: 'Edit guide' }).click();
  await idle(page);
  check((await page.locator('.file-view').count()) === 0, 'blame closes to show the graph');
  check((await page.locator('.row.selected .cell.subject').innerText()) === 'Edit guide', 'commit selected in the graph');

  // Markup in a blamed file is text.
  await row('Bump app to v2').click();
  await page.locator('.file-row:has(.file-name:text-is("page.html"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("Blame at this commit")');
  await page.waitForSelector('.blame td.code span.tk-tag');
  check(
    (await page.locator('.blame tr.bl td.code').nth(1).textContent()) === '<p>Goodbye <img src=x onerror=window.__xss=2> &lt;there&gt;</p>',
    'blame shows markup as text, highlighted',
  );
  check((await page.locator('img').count()) === 0 && (await page.evaluate(() => window.__xss)) === undefined, 'nothing interpreted');
}
