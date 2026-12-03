// Remote management from the sidebar and ref menus. Every remote operation
// targets the fixture's own bare repository.
import path from 'node:path';
import { expandSidebar, git, idle, open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  const origin = path.join(path.dirname(work), 'origin.git');
  const other = path.join(path.dirname(work), 'other');
  const remoteRefs = () => git(origin, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean);
  await open(page, port, work);
  await expandSidebar(page);

  const remoteSection = page.locator('.side-section:has(button.side-toggle span:text-is("Remotes"))');
  const group = (name) => remoteSection.locator(`[data-remote="${name}"]`);
  const remoteItem = (remote, label) => remoteSection.locator(`[data-ref="refs/remotes/${remote}/${label}"]`);
  const menu = async (locator, item) => {
    await locator.click({ button: 'right' });
    await page.click(`.menu-item:text-is("${item}")`);
  };
  // An item in one of the menu's submenus (`group`).
  const subMenu = async (locator, group, item) => {
    await locator.click({ button: 'right' });
    await page.hover(`.menu-item:text-is("${group}")`);
    await page.click(`.submenu .menu-item:text-is("${item}")`);
  };
  const dialog = async (fill = {}, confirm) => {
    await page.waitForSelector('.dialog');
    for (const [label, value] of Object.entries(fill)) {
      const field = page.locator(`.dialog label.field:has(span:text-is("${label}")) :is(input, select)`);
      if ((await field.evaluate((el) => el.tagName)) === 'SELECT') await field.selectOption(value);
      else await field.fill(value);
    }
    const title = await page.locator('.dialog h2').innerText();
    const message = (await page.locator('.dialog .dialog-message').count()) ? await page.locator('.dialog .dialog-message').innerText() : '';
    await page.click(confirm ? `.dialog button[type=submit]:text-is("${confirm}")` : '.dialog button[type=submit]');
    await idle(page);
    return { title, message };
  };

  // Add a remote whose name has a slash, and fetch it.
  await remoteSection.locator('button[aria-label="Add remote"]').click();
  await dialog({ Name: 'team/one', URL: origin });
  check(git(work, 'remote').split('\n').includes('team/one'), 'remote added');
  await expandSidebar(page);
  check((await remoteItem('team/one', 'feature/login').count()) === 1, 'its branches are listed under it after the fetch');

  // Rename and edit its URL.
  await menu(group('team/one'), 'Rename…');
  await dialog({ 'New name': 'mirror' });
  check(git(work, 'remote').split('\n').includes('mirror'), 'remote renamed');
  await expandSidebar(page);
  await menu(group('mirror'), 'Edit URL…');
  check((await page.locator('.dialog input').inputValue()) === origin, 'URL dialog shows the current URL');
  await dialog({ URL: other });
  check(git(work, 'remote', 'get-url', 'mirror').trim() === other, 'URL changed');

  // Fetch one remote.
  await menu(group('origin'), 'Fetch origin');
  const fetched = await page.waitForSelector('.toast:has-text("Fetched origin")', { timeout: 15000 }).then(() => true, () => false);
  check(fetched, 'fetched one remote', await page.locator('.toast').allInnerTexts());

  // Delete a remote branch: the confirmation names the remote and the ref.
  check(remoteRefs().includes('refs/heads/feature/login'), 'branch exists on the remote first');
  await menu(remoteItem('origin', 'feature/login'), 'Delete feature/login from origin…');
  const del = await dialog();
  check(del.title === 'Delete feature/login from origin?' && del.message.includes('refs/heads/feature/login'), 'delete names remote and ref', del);
  check(!remoteRefs().includes('refs/heads/feature/login'), 'branch deleted on the remote');
  check(git(work, 'branch', '--list', 'feature/login').trim() !== '', 'local branch kept');

  // Tags: push to a chosen remote, then delete it there.
  const tag = page.locator('.sidebar [data-ref="refs/tags/v0.1.0"]');
  await menu(tag, 'Push tag…');
  await dialog({ Remote: 'origin' });
  check(remoteRefs().includes('refs/tags/v0.1.0'), 'tag pushed to origin');
  await menu(tag, 'Delete tag from a remote…');
  await dialog({ Remote: 'origin' }, 'Next');
  const tagDel = await dialog();
  check(tagDel.title === 'Delete tag v0.1.0 from origin?' && tagDel.message.includes('refs/tags/v0.1.0'), 'tag delete names remote and ref', tagDel);
  check(!remoteRefs().includes('refs/tags/v0.1.0'), 'tag deleted on the remote');
  check(git(work, 'tag', '--list', 'v0.1.0').trim() === 'v0.1.0', 'local tag kept');

  // Upstream of a local branch.
  const local = page.locator('.sidebar [data-ref="refs/heads/feature/search"]');
  await subMenu(local, 'Upstream', 'Set upstream…');
  await dialog({ 'Upstream branch': 'refs/remotes/origin/main' });
  check(git(work, 'rev-parse', '--abbrev-ref', 'feature/search@{upstream}').trim() === 'origin/main', 'upstream set');
  await subMenu(local, 'Upstream', 'Unset upstream');
  await idle(page);
  let unset = false;
  try {
    git(work, 'rev-parse', '--abbrev-ref', 'feature/search@{upstream}');
  } catch {
    unset = true;
  }
  check(unset, 'upstream unset');

  // Remove a remote.
  await menu(group('mirror'), 'Remove…');
  const rm = await dialog();
  check(rm.title === 'Remove remote mirror?', 'remove asks first', rm.title);
  check(!git(work, 'remote').split('\n').includes('mirror'), 'remote removed');
  check((await group('mirror').count()) === 0, 'sidebar updated');
}
