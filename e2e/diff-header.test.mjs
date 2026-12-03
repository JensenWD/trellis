// The diff's header says where it is: History › the commit's subject (or
// which changes) › the file. How to pick lines is said once, then by the
// line numbers' tooltip.
import { open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await open(page, port, work);
  const crumbs = () => page.locator('.diff > header .diff-crumbs').evaluate((el) => el.textContent.replace(/\s*›\s*/g, ' › ').trim());

  await page.locator('.row:has(.cell.subject:text-is("Validate login input"))').click();
  await page.locator('.commit-panel .file-row:has(.file-name:text-is("login.txt"))').click();
  await page.waitForSelector('.diff tr.dl.add');
  check((await crumbs()) === 'History › Validate login input › src/login.txt', 'a commit diff: History › its subject › the file', await crumbs());
  check((await page.locator('.diff > header .chip').count()) === 0, 'no hash chip');
  check((await page.locator('.diff-hint').count()) === 0, 'nothing to pick in a commit');
  await page.click('.diff-crumbs button:text-is("History")');
  await page.waitForSelector('.diff', { state: 'detached' });
  check(true, 'History goes back to the graph');

  // The working tree: the first diff whose lines can be picked says how.
  await page.click('.row.wip');
  const openFile = async (name) => {
    await page.locator(`.wip-panel .file-row:has(.file-name:text-is("${name}"))`).click();
    await page.waitForSelector('.diff tr.dl.hunk');
  };
  await openFile('README.md');
  check((await crumbs()) === 'History › Unstaged › README.md', 'unstaged changes are named so', await crumbs());
  check((await page.locator('.diff-hint').count()) === 1, 'the first time, a row says how to pick lines');
  const tip = await page.locator('.diff tr.dl.add td.ln').first().getAttribute('data-tip');
  check(/pick this line/.test(tip ?? ''), 'and so does the line number', tip);
  check((await page.locator('.diff tr.dl.ctx td.ln[data-tip]').count()) === 0, 'not on lines that cannot be picked');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.diff', { state: 'detached' });

  await openFile('README.md');
  check((await page.locator('.diff-hint').count()) === 0, 'the next time, only the tooltip says it');
  check(/pick this line/.test((await page.locator('.diff tr.dl.add td.ln').first().getAttribute('data-tip')) ?? ''), 'it still does');
  await page.reload();
  await page.waitForSelector('.row');
  await page.click('.row.wip');
  await openFile('README.md');
  check((await page.locator('.diff-hint').count()) === 0, 'remembered across sessions');
  await page.keyboard.press('Escape');

  // In a file's history the diff has no way back of its own.
  await page.locator('.row:has(.cell.subject:text-is("Validate login input"))').click();
  await page.locator('.commit-panel .file-row:has(.file-name:text-is("login.txt"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("File history")');
  await page.waitForSelector('.history-diff .diff tr.dl.add');
  const embedded = await page.locator('.history-diff .diff-crumbs').evaluate((el) => el.textContent.replace(/\s*›\s*/g, ' › ').trim());
  check(embedded === 'Validate login input › src/login.txt', 'in a file history: its subject › the file', embedded);
}
