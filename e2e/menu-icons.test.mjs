// Every context menu leads each item with an icon, and says a shortcut,
// where one exists, at the right edge. (The commit menu and its submenus:
// menus.test.mjs; a pull request's row: pr-page.test.mjs.)
import { open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await open(page, port, work);
  const top = page.locator('.menu:not(.submenu)');
  /** Opens a menu, and says which of its items have no icon. */
  const bare = async (opening) => {
    await opening();
    await top.waitFor();
    const missing = await top
      .locator(':scope > .menu-item')
      .evaluateAll((items) => items.filter((i) => !i.querySelector('.menu-lead svg')).map((i) => i.textContent));
    const count = await top.locator(':scope > .menu-item').count();
    await page.keyboard.press('Escape');
    await top.waitFor({ state: 'detached' });
    return { count, missing };
  };
  const all = (name, { count, missing }) => check(count > 1 && missing.length === 0, `${name}: every item has an icon`, missing);

  // A folder in the sidebar.
  await page.click('[data-section="local"]');
  all('a sidebar folder', await bare(() => page.locator('.side-folder[data-folder="local:feature/"]').click({ button: 'right' })));

  // A tab, with its rename shortcut at the right edge.
  await page.locator('.tab').click({ button: 'right' });
  const rename = top.locator('.menu-item:has(.menu-label:text-is("Rename tab…"))');
  await rename.waitFor();
  check((await rename.locator('.menu-hint').textContent()) === 'F2', 'rename says its shortcut');
  const [item, hint] = await Promise.all([rename.boundingBox(), rename.locator('.menu-hint').boundingBox()]);
  check(item.x + item.width - (hint.x + hint.width) <= 14, 'at the right edge', [item, hint]);
  await page.keyboard.press('Escape');
  all('a tab', await bare(() => page.locator('.tab').click({ button: 'right' })));
  all('the tab strip’s +', await bare(() => page.click('.tab-add')));

  // Working-tree files, one and several, and pull and push options.
  await page.click('.row.wip');
  const file = (name) => page.locator(`.wip-panel .file-row:has(.file-name:text-is("${name}"))`);
  all('an unstaged file', await bare(() => file('README.md').click({ button: 'right' })));
  all('a staged file', await bare(() => file('app.txt').click({ button: 'right' })));
  await file('README.md').click();
  await page.keyboard.press('Escape');
  await file('notes.txt').click({ modifiers: ['Meta'] });
  all('several files', await bare(() => file('notes.txt').click({ button: 'right' })));
  all('pull options', await bare(() => page.click('button[aria-label="Pull options"]')));
  all('push options', await bare(() => page.click('button[aria-label="Push options"]')));
}
