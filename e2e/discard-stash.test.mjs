// Discards can be undone; several working-tree files can be selected and
// stashed together; one file can be applied from a stash.
import fs from 'node:fs';
import { expandSidebar, git, idle, open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  const tool = (label) => page.locator(`.app:not([hidden]) .tool-btn:has-text("${label}")`);
  const unstaged = page.locator('.file-group:has(header:has-text("Unstaged")), .file-group:has([aria-label="Unstaged files"])').first();
  const row = (path) => unstaged.locator(`.file-row[data-path="${path}"]`);
  const readme = fs.readFileSync(`${work}/README.md`, 'utf8');
  await open(page, port, work);
  await page.click('.row.wip');

  // Discard one file from its row button: the dialog says it can be undone.
  await row('README.md').hover();
  await row('README.md').locator('button[aria-label^="Discard"]').click();
  check((await page.locator('.dialog-message').textContent()).includes('You can undo this'), 'discard dialog offers undo');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(fs.readFileSync(`${work}/README.md`, 'utf8') === '# Fixture\n', 'file discarded');
  check(await page.locator('.toast:has-text("Undo with")').count() === 1, 'toast points at undo');
  check((await tool('Undo').getAttribute('data-tip')) === 'Undo: Discard changes to README.md', 'undo names the discard');
  await tool('Undo').click();
  await idle(page);
  check(fs.readFileSync(`${work}/README.md`, 'utf8') === readme, 'undo brings the discarded change back');

  // Select two files with ⌘-click: the header acts on the selection.
  await row('README.md').click();
  await row('notes.txt').click({ modifiers: ['Meta'] });
  check((await unstaged.locator('.file-row.selected').count()) === 2, 'two files selected');
  check((await unstaged.locator('header .selection-count').textContent()) === '2 selected', 'header counts the selection');
  await unstaged.locator('header button:text-is("Stash")').click();
  check((await page.locator('.dialog h2').textContent()) === 'Stash 2 files', 'stash dialog names the files');
  await page.fill('.dialog input[type=text]', 'Two of them');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(!fs.existsSync(`${work}/notes.txt`) && fs.readFileSync(`${work}/README.md`, 'utf8') === '# Fixture\n', 'both files stashed');
  check(git(work, 'diff', '--cached', '--name-only').trim() === 'src/app.txt', 'the staged file stays');
  check(git(work, 'stash', 'list').trim().split('\n').length === 2, 'one new stash');

  // Shift-click selects a range; Escape clears it.
  fs.writeFileSync(`${work}/a.txt`, 'a\n');
  fs.writeFileSync(`${work}/b.txt`, 'b\n');
  fs.writeFileSync(`${work}/c.txt`, 'c\n');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await idle(page);
  await row('a.txt').click();
  await row('c.txt').click({ modifiers: ['Shift'] });
  check((await unstaged.locator('.file-row.selected').count()) === 3, 'shift-click selects a range');
  await page.locator('.file-row.selected').first().click({ button: 'right' });
  check(await page.locator('.menu-item:text-is("Stash 3 files…")').count() === 1, 'context menu acts on the selection');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  check((await unstaged.locator('.file-row.selected').count()) <= 1, 'escape clears the selection');

  // Apply a single file from the new stash.
  await expandSidebar(page);
  await page.click('.sidebar .side-item:has-text("Two of them")');
  await page.waitForSelector('.detail .commit-kind:text-is("Stash")');
  const stashRow = (path) => page.locator(`.detail .file-row:has(.file-name:text-is("${path}"))`);
  check(await stashRow('notes.txt').locator('.status-new').count() === 1, 'the stash lists its untracked file');
  await stashRow('notes.txt').hover();
  await stashRow('notes.txt').locator('button[aria-label^="Apply"]').click();
  await idle(page);
  check(fs.existsSync(`${work}/notes.txt`) && fs.readFileSync(`${work}/README.md`, 'utf8') === '# Fixture\n', 'only that file is applied');
  check(git(work, 'stash', 'list').trim().split('\n').length === 2, 'the stash is kept');

  await stashRow('notes.txt').click();
  await page.waitForSelector('.diff .dl.add');
  check((await page.locator('.diff .dl.add .code').first().textContent()).includes('remember to write tests'), 'its diff shows the untracked file');
}
