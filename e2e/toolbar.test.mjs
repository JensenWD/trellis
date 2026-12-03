// The toolbar is one row: where you are as a breadcrumb, the actions with
// their labels beside them, Stash and Pop in one menu, undo and redo in the
// ••• menu, and the commit search at the right edge. The column header is
// gone; a strip above the rows keeps its handles. The tab strip is the
// title bar in the desktop app.
import { open, undoLabel } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await open(page, port, work);
  const bar = page.locator('.app:not([hidden]) .toolbar');
  check(Math.round((await bar.boundingBox()).height) === 44, 'one 44px row', (await bar.boundingBox()).height);
  check((await bar.locator('.crumbs').innerText()).replace(/\s+/g, ' ').startsWith('work / main'), 'repository / branch', await bar.locator('.crumbs').innerText());
  const labels = await bar.locator('.tool-btn').allInnerTexts();
  check(JSON.stringify(labels.map((l) => l.replace(/\d+$/, '').trim())) === JSON.stringify(['Fetch', 'Pull', 'Push', 'Branch', 'Stash']), 'labels beside their icons', labels);
  const fetch = await bar.locator('.tool-btn:has-text("Fetch")').evaluate((el) => {
    const icon = el.querySelector('svg').getBoundingClientRect();
    const text = el.querySelector('.tool-label').getBoundingClientRect();
    return { beside: text.left > icon.right - 1, sameLine: Math.abs(text.top + text.height / 2 - (icon.top + icon.height / 2)) < 3 };
  });
  check(fetch.beside && fetch.sameLine, 'the label beside the icon, not under it', fetch);

  // Stash ▾: stashing and popping, each when it can.
  await bar.locator('.tool-btn:has-text("Stash")').click();
  check(!(await page.locator('.menu-item:text-is("Stash changes…")').isDisabled()), 'stash: there are changes');
  const pop = page.locator('.menu-item:has(.menu-label:text-is("Pop latest stash"))');
  check(!(await pop.isDisabled()) && (await pop.locator('.menu-detail').innerText()).includes('Experiment with caching'), 'pop names the stash it pops');
  await page.keyboard.press('Escape');

  // Undo and redo, out of the first slot: in ••• and on ⌘Z.
  check((await undoLabel(page)) === 'Nothing to undo', 'nothing to undo yet');
  check((await page.locator('.toolbar .tool-btn:has-text("Undo")').count()) === 0, 'no Undo button');

  // The search, at the right edge, and on ⌘F / Ctrl+F.
  const search = bar.locator('.tool-search input[aria-label="Search commits"]');
  check((await search.count()) === 1, 'the commit search is in the toolbar');
  const mac = await page.evaluate(() => /Mac/.test(navigator.platform));
  await page.locator('.row:has(.cell.subject:text-is("Validate login input"))').click();
  await page.keyboard.press(mac ? 'Meta+f' : 'Control+f');
  check(await search.evaluate((el) => el === document.activeElement), 'the shortcut puts you in the search');
  await page.keyboard.type('login');
  check((await page.locator('.row:not(.dim)').count()) > 0 && (await page.locator('.row.dim').count()) > 0, 'it searches the graph');
  await page.keyboard.press('Escape');
  check((await search.inputValue()) === '', 'Escape clears it');
  await page.keyboard.press('Escape');
  check(!(await search.evaluate((el) => el === document.activeElement)), 'and again leaves it');

  // Escape in the search is the search's, even with a diff open over the graph.
  await page.locator('.detail .file-row').first().click();
  await page.waitForSelector('.diff .diff-body');
  await page.keyboard.press(mac ? 'Meta+f' : 'Control+f');
  await page.keyboard.type('x');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  check((await page.locator('.diff').count()) === 1 && (await search.inputValue()) === '', 'clearing and leaving the search keeps the diff open');
  await page.keyboard.press('Escape');
  await page.locator('.diff').waitFor({ state: 'detached' });

  // The title bar: on a Mac the desktop app's tab strip is it, with the
  // window buttons inset at its left. Nothing of that in a browser.
  const html = () => page.evaluate(() => document.documentElement.classList.contains('titlebar-overlay'));
  const inset = () => page.locator('.tabs').evaluate((el) => getComputedStyle(el).paddingLeft);
  check(!(await html()) && (await inset()) === '8px', 'no inset for window buttons in a browser', await inset());
  check((await page.locator('.tabs > .tab-drag[data-tauri-drag-region]').count()) === 1, 'the rest of the strip drags the window');
  await page.evaluate(() => document.documentElement.classList.add('titlebar-overlay'));
  check((await inset()) === '78px', 'room for the window buttons where they are inset', await inset());
  await page.evaluate(() => document.documentElement.classList.remove('titlebar-overlay'));

  // No column header: a few pixels to grab, the names kept for screen readers.
  const head = await page.locator('.graph-head').boundingBox();
  check(head.height <= 8, 'the column header is a strip', head.height);
  check((await page.locator('.graph-head [role=columnheader]').count()) >= 4, 'with its column names in the markup');
}
