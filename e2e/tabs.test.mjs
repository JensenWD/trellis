// Tabs: drag to reorder (the order is saved and ⌘/Ctrl+1–9 follow it), move
// from the context menu, and give a tab its own name inline (saved, shown in
// the tooltip, the toolbar and the recent lists) or reset it.
import path from 'node:path';
import { git, idle, refresh } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  const hotfix = path.join(path.dirname(work), 'work-hotfix');
  const extra = `${work}-extra`;
  git(work, 'worktree', 'add', '-q', '-b', 'extra', extra, 'main');
  const home = `http://127.0.0.1:${port}/`;

  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const tabs = page.locator('.tab');
  const names = () => page.locator('.tab .tab-name').allInnerTexts();
  const active = () => page.locator('.tab.active .tab-name').innerText();
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('trellis.tabs') ?? '{}').paths);
  const aliases = () => page.evaluate(() => JSON.parse(localStorage.getItem('trellis.aliases') ?? '{}'));
  const shown = async () => {
    await page.waitForSelector('.app:not([hidden]) .row');
    await idle(page);
  };
  const item = (label) => page.locator(`.menu-item:text-is("${label}"), .menu-item:has(.menu-label:text-is("${label}"))`);

  // A saved session of three tabs (no ?repo=, so nothing else opens).
  await page.goto(home);
  await page.waitForSelector('.welcome');
  await page.evaluate(
    (paths) => localStorage.setItem('trellis.tabs', JSON.stringify({ paths, active: paths[0] })),
    [work, hotfix, extra],
  );
  await page.goto(home);
  await shown();
  check(same(await names(), ['work', 'work-hotfix', 'work-extra']), 'three tabs restored in order', await names());
  check((await active()) === 'work', 'first tab active');

  // Escape is for the tab in front: a diff left open in another tab stays.
  await page.locator('.app:not([hidden]) .row.commit').nth(1).click();
  await page.locator('.app:not([hidden]) .detail .file-row').first().click();
  await page.waitForSelector('.app:not([hidden]) .diff');
  await tabs.nth(1).click();
  await shown();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  await tabs.nth(0).click();
  await shown();
  check((await page.locator('.app:not([hidden]) .diff').count()) === 1, "Escape in one tab leaves another tab's diff open");
  await page.keyboard.press('Escape');
  await page.waitForSelector('.app:not([hidden]) .diff', { state: 'detached' });
  check(true, 'and closes it in its own tab');

  // Beside an open diff, Escape first clears a selection of files, then
  // closes the diff. Stepping: once the last file of the list leaves it,
  // there is no next file.
  const front = '.app:not([hidden])';
  const file = (name) => page.locator(`${front} .wip-unstaged .file-row[data-path="${name}"]`);
  await page.click(`${front} .row.wip`);
  await file('notes.txt').click();
  await page.waitForSelector(`${front} .diff`);
  await file('README.md').click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
  await page.waitForSelector(`${front} .selection-count`);
  await page.keyboard.press('Escape');
  await page.waitForSelector(`${front} .selection-count`, { state: 'detached' });
  await page.waitForTimeout(100);
  check((await page.locator(`${front} .diff`).count()) === 1, 'Escape clears the selection of files and leaves the diff open');
  const order = await page.locator(`${front} .wip-unstaged .file-row`).evaluateAll((els) => els.map((e) => e.dataset.path));
  const lastFile = order[order.length - 1];
  await file(lastFile).click();
  await page.waitForSelector(`${front} .diff-path:has-text("${lastFile}")`);
  await file(lastFile).hover();
  await page.click(`${front} button[aria-label="Stage ${lastFile}"]`);
  await file(lastFile).waitFor({ state: 'detached' });
  await idle(page);
  check(await page.locator(`${front} .diff button[aria-label="Next file"]`).isDisabled(), 'after the last file is staged there is no next file');
  check(await page.locator(`${front} .diff button[aria-label="Previous file"]`).isEnabled(), 'and the one before it is a step back');
  git(work, 'reset', '-q');
  await page.keyboard.press('Escape');
  await page.waitForSelector(`${front} .diff`, { state: 'detached' });
  await page.click(`${front} .row.commit >> nth=0`);
  await refresh(page);

  /** Presses on tab `from`, moves to `x` in steps, runs `during`, releases. */
  async function drag(from, x, during) {
    const b = await tabs.nth(from).boundingBox();
    const y = b.y + b.height / 2;
    await page.mouse.move(b.x + b.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 8 });
    await page.waitForSelector('.tab.dragging');
    if (during) await during();
    await page.mouse.up();
    await page.waitForSelector('.tab.dragging', { state: 'detached' });
  }
  const classes = () => tabs.evaluateAll((els) => els.map((e) => e.className));

  // First to middle: past the middle of the second tab, short of the third's.
  let b1 = await tabs.nth(1).boundingBox();
  await drag(0, b1.x + b1.width * 0.75, async () => {
    const c = await classes();
    check(c[0].includes('dragging'), 'dragged tab marked while dragging', c);
    check(c[2].includes('drop-before') && c.filter((x) => /drop-/.test(x)).length === 1, 'drop bar before the third tab', c);
  });
  check(same(await names(), ['work-hotfix', 'work', 'work-extra']), 'drag first to middle', await names());
  check(same(await saved(), [hotfix, work, extra]), 'new order saved');
  check((await active()) === 'work', 'dragging the active tab keeps it active');

  // An inactive tab, first to last: dropping it does not select it.
  const b2 = await tabs.nth(2).boundingBox();
  await drag(0, b2.x + b2.width - 4, async () => {
    const c = await classes();
    check(c[2].includes('drop-after'), 'drop bar after the last tab', c);
  });
  check(same(await names(), ['work', 'work-extra', 'work-hotfix']), 'drag first to last', await names());
  check((await active()) === 'work', 'dropped tab not selected');

  // Last to first.
  const b0 = await tabs.nth(0).boundingBox();
  await drag(2, b0.x + 6);
  check(same(await names(), ['work-hotfix', 'work', 'work-extra']), 'drag last to first', await names());

  // A small drag that stays over the tab changes nothing.
  const bx = await tabs.nth(2).boundingBox();
  await drag(2, bx.x + bx.width / 2 + 12, async () => {
    const c = await classes();
    check(!c.some((x) => /drop-/.test(x)), 'no drop bar over the tab itself', c);
  });
  check(same(await names(), ['work-hotfix', 'work', 'work-extra']), 'drag within the tab is a no-op');

  // Escape cancels a drag (and the release after it does nothing).
  b1 = await tabs.nth(1).boundingBox();
  await drag(0, b1.x + b1.width - 4, async () => {
    await page.keyboard.press('Escape');
    await page.waitForSelector('.tab.dragging', { state: 'detached' });
  });
  check(same(await names(), ['work-hotfix', 'work', 'work-extra']), 'Escape cancels a drag', await names());
  check((await active()) === 'work', 'release after Escape selects nothing');

  // A click without movement still selects.
  await tabs.nth(0).click();
  check((await active()) === 'work-hotfix', 'click selects a tab');
  await shown();

  // The order survives a reload; ⌘/Ctrl+1–9 follow it.
  await page.reload();
  await shown();
  check(same(await names(), ['work-hotfix', 'work', 'work-extra']), 'order restored after reload', await names());
  check(same(await saved(), [hotfix, work, extra]), 'saved order after reload');
  await page.keyboard.press('Control+2');
  check((await active()) === 'work', 'Ctrl+2 selects the second tab in the new order');
  await page.keyboard.press('Control+3');
  check((await active()) === 'work-extra', 'Ctrl+3 selects the third');
  await shown();
  await page.keyboard.press('Control+1');
  check((await active()) === 'work-hotfix', 'Ctrl+1 selects the first');

  // Move left / right from the context menu, disabled at the ends.
  await tabs.nth(0).click({ button: 'right' });
  check(await item('Move tab left').isDisabled(), 'Move tab left disabled on the first tab');
  await item('Move tab right').click();
  check(same(await names(), ['work', 'work-hotfix', 'work-extra']), 'Move tab right', await names());
  check(same(await saved(), [work, hotfix, extra]), 'menu move saved');
  await tabs.nth(2).click({ button: 'right' });
  check(await item('Move tab right').isDisabled(), 'Move tab right disabled on the last tab');
  await item('Move tab left').click();
  check(same(await names(), ['work', 'work-extra', 'work-hotfix']), 'Move tab left', await names());
  check((await page.locator('.menu').count()) === 0, 'menu closed');

  // Rename by double-clicking the name: Enter saves.
  await tabs.nth(0).click();
  await shown();
  await tabs.nth(0).locator('.tab-name').dblclick();
  const input = page.locator('.tab-rename');
  check((await input.count()) === 1 && (await input.inputValue()) === 'work', 'double-click opens the editor with the name');
  check(await input.evaluate((el) => el === document.activeElement), 'editor focused');
  await input.fill('Main checkout');
  await page.keyboard.press('Enter');
  check((await input.count()) === 0, 'Enter closes the editor');
  check((await tabs.nth(0).locator('.tab-name').innerText()) === 'Main checkout', 'tab shows the new name');
  check(same(await aliases(), { [work]: 'Main checkout' }), 'name saved by canonical path', await aliases());
  check((await tabs.nth(0).getAttribute('data-tip')) === `Main checkout\n${work}`, 'tooltip text: name and path');
  const tabFocused = () => page.evaluate(() => document.activeElement?.getAttribute('role') === 'tab');
  check(!(await tabFocused()), 'a mouse rename leaves no focus ring on the tab');
  const repoName = page.locator('.app:not([hidden]) .repo-btn:not(.static) .repo-name');
  check((await repoName.innerText()).includes('Main checkout'), 'toolbar shows the name');
  await tabs.nth(0).locator('.tab-name').hover();
  await page
    .waitForFunction(() => document.querySelector('.tooltip')?.textContent?.includes('Main checkout'), null, { timeout: 5000 })
    .catch(() => undefined);
  const tip = await page.evaluate(() => document.querySelector('.tooltip')?.textContent ?? '');
  check(tip.includes('Main checkout') && tip.includes(work), 'tooltip shows the name and the path', tip);

  // Escape cancels; leaving the editor saves.
  await tabs.nth(0).locator('.tab-name').dblclick();
  await input.fill('Nope');
  await page.keyboard.press('Escape');
  check((await tabs.nth(0).locator('.tab-name').innerText()) === 'Main checkout', 'Escape cancels the rename');
  await tabs.nth(0).locator('.tab-name').dblclick();
  await input.fill('Blurred');
  const bar = await page.locator('.tabs').boundingBox();
  await page.mouse.click(bar.x + bar.width - 30, bar.y + bar.height / 2);
  check((await tabs.nth(0).locator('.tab-name').innerText()) === 'Blurred', 'leaving the editor saves');

  // The name survives a reload.
  await page.reload();
  await shown();
  check((await tabs.nth(0).locator('.tab-name').innerText()) === 'Blurred', 'name restored after reload');
  check((await tabs.nth(0).getAttribute('data-tip')) === `Blurred\n${work}`, 'tooltip after reload');
  check(same(await names(), ['Blurred', 'work-extra', 'work-hotfix']), 'order and name after reload', await names());

  // An empty name goes back to the folder name.
  await tabs.nth(0).locator('.tab-name').dblclick();
  await input.fill('');
  await page.keyboard.press('Enter');
  check((await tabs.nth(0).locator('.tab-name').innerText()) === 'work', 'empty name resets to the folder name');
  check(same(await aliases(), {}), 'name removed from storage', await aliases());
  check((await tabs.nth(0).getAttribute('data-tip')) === work, 'tooltip back to the path');

  // Rename tab… and Reset name from the context menu.
  const hot = tabs.nth(2);
  await hot.click({ button: 'right' });
  check((await item('Reset name').count()) === 0, 'no Reset name without a name');
  await item('Rename tab…').click();
  check(await input.evaluate((el) => el === document.activeElement), 'Rename tab… opens the focused editor');
  await input.fill('Hotfix');
  await page.keyboard.press('Enter');
  check((await hot.locator('.tab-name').innerText()) === 'Hotfix', 'renamed from the menu');
  await hot.click({ button: 'right' });
  await item('Reset name').click();
  check((await hot.locator('.tab-name').innerText()) === 'work-hotfix', 'Reset name');
  check(same(await aliases(), {}), 'reset removes the saved name', await aliases());

  // F2 renames the focused tab; the name shows in the recent lists.
  await tabs.nth(0).focus();
  await page.keyboard.press('F2');
  await input.fill('Main checkout');
  await page.keyboard.press('Enter');
  check((await tabs.nth(0).locator('.tab-name').innerText()) === 'Main checkout', 'F2 renames');
  check(await tabFocused(), 'after F2 and Enter, focus is back on the tab');
  await tabs.nth(0).hover();
  await tabs.nth(0).locator('.tab-close').click();
  await page.click('.tab-add');
  const menuText = await page.locator('.menu-item').allInnerTexts();
  check(menuText.some((t) => t.startsWith('Main checkout') && t.endsWith(work)), 'recent menu shows the name', menuText);
  await page.keyboard.press('Escape');
  const before = await tabs.count();
  await tabs.nth(0).click({ button: 'middle' });
  check((await tabs.count()) === before - 1, 'middle-click still closes a tab');
  for (let i = (await tabs.count()) - 1; i >= 0; i--) {
    await tabs.nth(i).hover();
    await tabs.nth(i).locator('.tab-close').click();
  }
  await page.waitForSelector('.welcome');
  const welcome = page.locator(`.recent-item[data-path="${work}"]`);
  check((await welcome.locator('strong').innerText()) === 'Main checkout', 'welcome screen shows the name');
}
