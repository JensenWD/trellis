// Context menus: a few grouped items with icons rather than every variant
// flat. Resets and copies are submenus, opened by hovering, clicking or the
// arrow keys; "Check out" is the verb throughout.
import { expandSidebar, idle, open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, port, work);
  const row = (subject) => page.locator(`.row:has(.cell.subject:text-is("${subject}"))`);
  const top = page.locator('.menu:not(.submenu)');
  const sub = page.locator('.menu.submenu');

  await row('Add login form').click({ button: 'right' });
  const labels = await top.locator(':scope > .menu-item').allInnerTexts();
  check(
    JSON.stringify(labels) ===
      JSON.stringify(['Check out this commit', 'Create branch here…', 'Create tag here…', 'Cherry-pick commit', 'Revert commit', 'Reset main to here', 'Copy']),
    'commit menu: seven items, resets and copies grouped',
    labels,
  );
  check((await top.locator(':scope > .menu-item .menu-lead svg').count()) === 7, 'every item has an icon');
  check((await top.locator(':scope > .menu-item[aria-haspopup="menu"]').count()) === 2, 'two of them open submenus');

  // Hover opens the resets, each saying what it keeps.
  await top.locator('.menu-item:has-text("Reset main to here")').hover();
  await sub.waitFor();
  const resets = await sub.locator('.menu-item').allInnerTexts();
  check(resets.length === 3 && resets[0].includes('Soft') && resets[0].includes('staged') && resets[2].includes('Discard'), 'soft, mixed and hard, explained', resets);
  check((await sub.locator('.menu-item.danger').count()) === 1, 'hard is the dangerous one');
  // Moving on to a plain item closes it.
  await top.locator('.menu-item:has-text("Revert commit")').hover();
  check((await sub.count()) === 0, 'hovering another item closes the submenu');

  // The keyboard: down to Copy, right into it, left back out, right and Enter.
  for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowDown');
  check((await page.evaluate(() => document.activeElement?.textContent)) === 'Copy', 'arrow keys move through the items');
  await page.keyboard.press('ArrowRight');
  await sub.waitFor();
  check((await page.evaluate(() => document.activeElement?.closest('.submenu') !== null && document.activeElement.textContent)) === 'Commit hash', 'right arrow opens it on its first item');
  check((await sub.locator('.menu-item:has-text("Link on GitHub")').count()) === 0, 'no GitHub link without a GitHub repository');
  await page.keyboard.press('ArrowLeft');
  check((await sub.count()) === 0, 'left arrow closes it');
  check((await page.evaluate(() => document.activeElement?.textContent)) === 'Copy', 'and goes back to its item');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.toast:has-text("Copied commit hash")');
  check((await top.count()) === 0, 'choosing an item closes both menus');
  const sha = await row('Add login form').getAttribute('data-id');
  check((await page.evaluate(() => navigator.clipboard.readText())) === sha, 'the hash is on the clipboard');

  // Up from a menu just opened goes to its last item.
  await row('Add login form').click({ button: 'right' });
  await page.keyboard.press('ArrowUp');
  check(
    await top.locator('.menu-item:not(:disabled)').last().evaluate((el) => el === document.activeElement),
    'up from a new menu lands on the last item',
  );
  await page.keyboard.press('Escape');

  // On the way to a submenu, the pointer may cross the items between.
  await row('Add login form').click({ button: 'right' });
  const resetItem = top.locator('.menu-item:has-text("Reset main to here")');
  await resetItem.hover();
  await sub.waitFor();
  const from = await resetItem.boundingBox();
  const to = await sub.locator('.menu-item').last().boundingBox();
  const below = await top.locator('.menu-item:has-text("Copy")').boundingBox();
  // Into the item below first, heading right, then on to the submenu.
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.move(from.x + from.width - 30, below.y + below.height / 2, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 4 });
  await page.waitForTimeout(450);
  check((await sub.innerText()).includes('Hard'), 'crossing another item on the way keeps the submenu', await sub.innerText().catch(() => ''));
  await page.keyboard.press('Escape');

  // Resetting from the submenu still asks first (hard) and does it. A
  // submenu the pointer opened is still entered by the right arrow.
  await row('Add login form').click({ button: 'right' });
  await top.locator('.menu-item:has-text("Reset main to here")').click();
  await page.keyboard.press('ArrowRight');
  check(
    await sub.locator('.menu-item').first().evaluate((el) => el === document.activeElement),
    'right arrow enters a submenu the pointer opened',
  );
  await sub.locator('.menu-item:has-text("Hard")').click();
  await page.waitForSelector('.dialog');
  await page.click('.dialog button:has-text("Cancel")');
  check((await page.locator('.dialog').count()) === 0, 'hard reset asks first');

  // Branch menus use "Check out" and group the upstream settings.
  await expandSidebar(page);
  await page.locator('.sidebar [data-ref="refs/heads/feature/search"]').click({ button: 'right' });
  check((await top.locator('.menu-item:text-is("Check out feature/search")').count()) === 1, '"Check out", not "Checkout"');
  await top.locator('.menu-item:has-text("Upstream")').hover();
  check((await sub.locator('.menu-item:text-is("Set upstream…")').count()) === 1, 'upstream settings in a submenu');
  check(await sub.locator('.menu-item:text-is("Unset upstream")').isDisabled(), 'nothing to unset without one');
  await page.keyboard.press('Escape');
  check((await top.count()) === 0 && (await sub.count()) === 0, 'Escape closes everything');
  await idle(page);
}
